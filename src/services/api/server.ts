/**
 * Operations / demo API.
 *
 * Thin wrapper over the Temporal client: start an application, inspect what a
 * correspondence cycle is waiting on, withdraw an application, and (for
 * environments with no SMTP path) push a raw MIME email straight into ingestion.
 */
import express, { type Request, type Response } from 'express';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { z } from 'zod';
import { apiConfig, mailConfig, parentClosePolicyFromEnv, temporalConfig } from '../../config/env';
import { loadRuleCatalogue } from '../../config/rules';
import {
  correspondenceWorkflowId,
  referralWorkflowId,
  ruleWorkflowId,
} from '../../shared/ids';
import { logger } from '../../shared/logger';
import type {
  CorrespondenceStatusSnapshot,
  ReferralStatusSnapshot,
  RuleStatusSnapshot,
} from '../../shared/types';
import { MailboxClient } from '../ingestion/mailbox-client';
import { processMessage } from '../ingestion/service';

const startSchema = z.object({
  appId: z.string().min(1),
  brokerEmail: z.string().email().default('broker@brokerage.test'),
  applicant: z.object({
    name: z.string().min(1),
    declaredIncomeMonthly: z.number().nonnegative(),
    declaredExpensesMonthly: z.number().nonnegative(),
  }),
  waitingRuleIds: z.array(z.string()).optional(),
});

export async function createServer(client: Client) {
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.text({ type: ['message/rfc822', 'text/plain'], limit: '25mb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.get('/rules', (_req, res) => res.json({ rules: loadRuleCatalogue() }));

  /** Start a referral (and therefore, eventually, a correspondence cycle). */
  app.post('/applications', async (req: Request, res: Response) => {
    const parsed = startSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const input = parsed.data;
    const handle = await client.workflow.start('referralWorkflow', {
      taskQueue: temporalConfig.taskQueue,
      workflowId: referralWorkflowId(input.appId),
      args: [{ ...input, childParentClosePolicy: parentClosePolicyFromEnv() }],
    });
    logger.info({ workflowId: handle.workflowId }, 'Referral started');
    return res.status(201).json({
      workflowId: handle.workflowId,
      runId: handle.firstExecutionRunId,
      correspondenceWorkflowId: correspondenceWorkflowId(input.appId),
      inboundAddress: mailConfig.inboundAddress,
    });
  });

  /** Everything ops needs about one application, in one call. */
  app.get('/applications/:appId', async (req: Request, res: Response) => {
    const { appId } = req.params;
    const referral = await queryOrUndefined<ReferralStatusSnapshot>(
      client,
      referralWorkflowId(appId),
      'referralStatus'
    );
    if (!referral) return res.status(404).json({ error: `Unknown application ${appId}` });

    const correspondence = await queryOrUndefined<CorrespondenceStatusSnapshot>(
      client,
      correspondenceWorkflowId(appId),
      'correspondenceStatus'
    );

    const rules = await Promise.all(
      (correspondence?.rules ?? []).map(async (rule) => {
        const snapshot = await queryOrUndefined<RuleStatusSnapshot>(
          client,
          ruleWorkflowId(appId, rule.ruleId),
          'ruleStatus'
        );
        if (!snapshot) return { ...rule, detail: null };
        const remainingMs = Math.max(0, Date.parse(snapshot.deadlineAt) - Date.now());
        return {
          ...rule,
          detail: {
            ...snapshot,
            remainingMs,
            // "waiting on lease agreement, 36h remaining"
            summary: `${snapshot.state.toLowerCase()} on ${snapshot.name}, ${formatDuration(
              remainingMs
            )} remaining`,
          },
        };
      })
    );

    return res.json({ referral, correspondence, rules });
  });

  /** Withdraw: cancels correspondence, which cascades to every pending child. */
  app.post('/applications/:appId/withdraw', async (req: Request, res: Response) => {
    const { appId } = req.params;
    const reason = (req.body?.reason as string) ?? 'withdrawn by customer';
    try {
      await client.workflow
        .getHandle(referralWorkflowId(appId))
        .signal('withdrawApplication', { reason });
      return res.json({ ok: true, appId, reason });
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) {
        return res.status(404).json({ error: `Unknown application ${appId}` });
      }
      throw err;
    }
  });

  /** Ops escape hatch: settle one rule now instead of waiting out its timer. */
  app.post('/applications/:appId/rules/:ruleId/abandon', async (req, res) => {
    const { appId, ruleId } = req.params;
    const reason = (req.body?.reason as string) ?? 'abandoned by ops';
    try {
      await client.workflow
        .getHandle(ruleWorkflowId(appId, ruleId))
        .signal('abandonRule', { reason });
      return res.json({ ok: true, appId, ruleId, reason });
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) {
        return res.status(404).json({ error: `Rule ${ruleId} is not open for ${appId}` });
      }
      throw err;
    }
  });

  /**
   * Push a raw MIME message through ingestion without SMTP. Useful in
   * environments where port 25/1025 is closed, and in tests.
   */
  app.post('/ingest/raw-email', async (req: Request, res: Response) => {
    const raw = typeof req.body === 'string' ? req.body : (req.body?.raw as string);
    if (!raw) return res.status(400).json({ error: 'Expected raw MIME body' });
    const outcome = await processMessage(
      { client, mailbox: new MailboxClient() },
      { ID: 'inline', MessageID: 'inline' } as never,
      raw
    );
    return res.json(outcome);
  });

  return app;
}

async function queryOrUndefined<T>(
  client: Client,
  workflowId: string,
  queryName: string
): Promise<T | undefined> {
  try {
    return (await client.workflow.getHandle(workflowId).query(queryName)) as T;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return undefined;
    // A completed workflow can still be queried; anything else is a real error,
    // but ops tooling should degrade rather than 500 the whole page.
    logger.warn({ err, workflowId, queryName }, 'Query failed');
    return undefined;
  }
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '0m';
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.round((ms % 3_600_000) / 60_000);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

async function main(): Promise<void> {
  const connection = await Connection.connect({ address: temporalConfig.address });
  const client = new Client({ connection, namespace: temporalConfig.namespace });
  const app = await createServer(client);
  app.listen(apiConfig.port, () => {
    logger.info({ port: apiConfig.port }, 'API listening');
  });
}

if (require.main === module) {
  main().catch((err) => {
    logger.error({ err }, 'API failed to start');
    process.exit(1);
  });
}
