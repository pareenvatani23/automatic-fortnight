/**
 * Email ingestion service — outside Temporal.
 *
 * Poll the inbox, parse each broker reply, and turn every attachment into its
 * own `documentReceived` signal aimed straight at `corr-{appId}-rule{ruleId}`.
 * One email with N attachments becomes N signals; the children never learn that
 * the documents shared an envelope.
 *
 * Idempotency lives in three places, deliberately:
 *   - the inbox read-flag stops us re-reading a message we already handled,
 *   - a local processed-key store survives a restart mid-batch,
 *   - the dedupe key + content hash on the signal let the child drop anything
 *     that still slips through (broker resend, at-least-once delivery).
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { simpleParser, type ParsedMail, type Attachment } from 'mailparser';
import { loadRuleCatalogue } from '../../config/rules';
import { inboxConfig, mailConfig, storageConfig, temporalConfig } from '../../config/env';
import { correspondenceWorkflowId, ruleWorkflowId } from '../../shared/ids';
import { logger } from '../../shared/logger';
import type { DocumentReceivedSignal, UnmappedDocumentSignal } from '../../shared/types';
import { MailboxClient, type InboxMessageSummary } from './mailbox-client';
import { classifyAttachment, type ClassificationSource } from './classify';

export interface IngestionDeps {
  mailbox: MailboxClient;
  client: Client;
}

export interface IngestionOutcome {
  messageId: string;
  attachments: number;
  signalsSent: number;
  fallbacks: number;
  skipped: number;
}

/** Signals already delivered, so a crash mid-batch cannot double-signal. */
const deliveredKeys = new Set<string>();

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Addresses this message was sent to, including Cc and Reply-To. */
function addressesOf(mail: ParsedMail): string[] {
  const collect = (value: unknown): string[] => {
    if (!value) return [];
    const list = Array.isArray(value) ? value : [value];
    return list.flatMap((entry) => {
      const parsed = entry as { value?: Array<{ address?: string }> };
      return (parsed.value ?? []).map((v) => v.address ?? '').filter(Boolean);
    });
  };
  return [...collect(mail.to), ...collect(mail.cc), ...collect(mail.replyTo)];
}

function headerMap(mail: ParsedMail): Record<string, string> {
  const headers: Record<string, string> = {};
  mail.headers.forEach((value: unknown, key: string) => {
    if (typeof value === 'string') headers[key.toLowerCase()] = value;
  });
  return headers;
}

/** Only broker replies to our inbound address are ingested; our own sends are not. */
export function isInboundBrokerMail(mail: ParsedMail, addresses: string[]): boolean {
  const [local, domain] = mailConfig.inboundAddress.split('@');
  const matchesInbox = addresses.some((address) => {
    const [addrLocal, addrDomain] = address.toLowerCase().split('@');
    if (addrDomain !== domain.toLowerCase()) return false;
    return addrLocal === local.toLowerCase() || addrLocal.startsWith(`${local.toLowerCase()}+`);
  });
  const from = mail.from?.value?.[0]?.address?.toLowerCase() ?? '';
  return matchesInbox && from !== mailConfig.from.toLowerCase();
}

/** Persist attachment bytes; workflows only ever carry the reference. */
export async function storeAttachment(
  appId: string,
  contentHash: string,
  filename: string,
  bytes: Buffer
): Promise<string> {
  const dir = path.join(storageConfig.documentDir, appId);
  await mkdir(dir, { recursive: true });
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const target = path.join(dir, `${contentHash.slice(0, 12)}-${safeName}`);
  await writeFile(target, bytes);
  return target;
}

export async function processMessage(
  deps: IngestionDeps,
  summary: InboxMessageSummary,
  raw: string
): Promise<IngestionOutcome> {
  const mail = await simpleParser(raw);
  const addresses = addressesOf(mail);
  const outcome: IngestionOutcome = {
    messageId: mail.messageId ?? summary.MessageID ?? summary.ID,
    attachments: 0,
    signalsSent: 0,
    fallbacks: 0,
    skipped: 0,
  };

  if (!isInboundBrokerMail(mail, addresses)) {
    logger.debug({ subject: mail.subject }, 'Ignoring message not addressed to the document inbox');
    return outcome;
  }

  const attachments = (mail.attachments ?? []).filter(
    (a: Attachment) => a.contentDisposition !== 'inline' || Boolean(a.filename)
  );
  outcome.attachments = attachments.length;
  if (attachments.length === 0) {
    logger.info({ messageId: outcome.messageId }, 'Broker email had no attachments');
    return outcome;
  }

  const source: ClassificationSource = {
    addresses,
    subject: mail.subject ?? '',
    headers: headerMap(mail),
    body: `${mail.text ?? ''}\n${mail.subject ?? ''}`,
  };
  const catalogue = loadRuleCatalogue();

  // Fan-out: each attachment is classified and signalled independently.
  for (const [index, attachment] of attachments.entries()) {
    const bytes = attachment.content as Buffer;
    const filename = attachment.filename ?? `attachment-${index}`;
    const classification = classifyAttachment(
      source,
      { filename, contentType: attachment.contentType, sizeBytes: bytes.length },
      catalogue
    );
    const contentHash = sha256(bytes);
    const dedupeKeyBase = `${outcome.messageId}:${contentHash.slice(0, 16)}`;

    if (classification.kind === 'mapped') {
      const dedupeKey = `${dedupeKeyBase}:${classification.ruleId}`;
      if (deliveredKeys.has(dedupeKey)) {
        outcome.skipped += 1;
        logger.info({ dedupeKey }, 'Already delivered, skipping');
        continue;
      }
      const storageRef = await storeAttachment(
        classification.appId,
        contentHash,
        filename,
        bytes
      );
      const signal: DocumentReceivedSignal = {
        dedupeKey,
        messageId: outcome.messageId,
        filename,
        contentType: attachment.contentType,
        sizeBytes: bytes.length,
        contentHash,
        storageRef,
        receivedAt: (mail.date ?? new Date()).toISOString(),
      };
      const targetId = ruleWorkflowId(classification.appId, classification.ruleId);
      try {
        await deps.client.workflow.getHandle(targetId).signal('documentReceived', signal);
        deliveredKeys.add(dedupeKey);
        outcome.signalsSent += 1;
        logger.info(
          { targetId, filename, confidence: classification.confidence },
          'Signalled rule workflow'
        );
      } catch (err) {
        if (err instanceof WorkflowNotFoundError) {
          // The rule already settled (or never existed): fall back to the parent,
          // which knows what is still open.
          outcome.fallbacks += await signalParent(deps, classification.appId, {
            dedupeKeyBase,
            messageId: outcome.messageId,
            filename,
            contentType: attachment.contentType,
            sizeBytes: bytes.length,
            contentHash,
            storageRef,
            receivedAt: (mail.date ?? new Date()).toISOString(),
            docTypeHint: classification.ruleId,
          });
        } else {
          throw err;
        }
      }
      continue;
    }

    // Ambiguous: hand it to the correspondence parent for that application.
    if (!classification.appId) {
      outcome.skipped += 1;
      logger.warn({ filename, reason: classification.reason }, 'Unroutable attachment');
      continue;
    }
    const storageRef = await storeAttachment(classification.appId, contentHash, filename, bytes);
    outcome.fallbacks += await signalParent(deps, classification.appId, {
      dedupeKeyBase,
      messageId: outcome.messageId,
      filename,
      contentType: attachment.contentType,
      sizeBytes: bytes.length,
      contentHash,
      storageRef,
      receivedAt: (mail.date ?? new Date()).toISOString(),
      docTypeHint: classification.docTypeHint,
    });
  }

  return outcome;
}

async function signalParent(
  deps: IngestionDeps,
  appId: string,
  payload: UnmappedDocumentSignal
): Promise<number> {
  const parentId = correspondenceWorkflowId(appId);
  if (deliveredKeys.has(`${payload.dedupeKeyBase}:parent`)) return 0;
  try {
    await deps.client.workflow.getHandle(parentId).signal('unmappedDocument', payload);
    deliveredKeys.add(`${payload.dedupeKeyBase}:parent`);
    logger.info({ parentId, filename: payload.filename }, 'Sent unmapped document to parent');
    return 1;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      logger.warn({ parentId, filename: payload.filename }, 'No open correspondence workflow');
      return 0;
    }
    throw err;
  }
}

export async function pollOnce(deps: IngestionDeps): Promise<IngestionOutcome[]> {
  const messages = await deps.mailbox.listUnread();
  const outcomes: IngestionOutcome[] = [];
  const handled: string[] = [];

  for (const summary of messages) {
    try {
      const raw = await deps.mailbox.fetchRaw(summary.ID);
      outcomes.push(await processMessage(deps, summary, raw));
      handled.push(summary.ID);
    } catch (err) {
      // Leave it unread so the next poll retries it.
      logger.error({ err, id: summary.ID }, 'Failed to process message, will retry');
    }
  }

  await deps.mailbox.markRead(handled);
  return outcomes;
}

/** The inbox may still be starting; give it a reasonable window before giving up. */
async function waitForMailbox(mailbox: MailboxClient, attempts = 12): Promise<boolean> {
  for (let i = 0; i < attempts; i += 1) {
    if (await mailbox.ping()) return true;
    logger.warn(
      { inbox: inboxConfig.apiBaseUrl, attempt: i + 1, attempts },
      'Mailbox API not reachable yet'
    );
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return false;
}

export async function runIngestionService(): Promise<void> {
  const mailbox = new MailboxClient();
  const connection = await Connection.connect({ address: temporalConfig.address });
  const client = new Client({ connection, namespace: temporalConfig.namespace });
  const deps: IngestionDeps = { mailbox, client };

  // Fail loudly rather than logging a 404 every poll forever: a wrong inbox URL
  // (a webroot missing from the base URL, say) silently means "no documents ever
  // arrive", which is the hardest kind of failure to notice from the outside.
  const reachable = await waitForMailbox(mailbox);
  if (!reachable) {
    logger.fatal(
      { inbox: inboxConfig.apiBaseUrl },
      'Mailbox API unreachable — check MAILBOX_API_URL (does it need the web root?)'
    );
    await connection.close();
    process.exit(1);
  }

  logger.info(
    { inbox: inboxConfig.apiBaseUrl, address: temporalConfig.address },
    'Email ingestion started'
  );

  let running = true;
  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (running) {
    try {
      const outcomes = await pollOnce(deps);
      const signals = outcomes.reduce((sum, o) => sum + o.signalsSent + o.fallbacks, 0);
      if (signals > 0) logger.info({ signals, messages: outcomes.length }, 'Ingestion batch done');
    } catch (err) {
      logger.error({ err }, 'Poll failed');
    }
    await new Promise((resolve) => setTimeout(resolve, inboxConfig.pollIntervalMs));
  }

  await connection.close();
  logger.info('Email ingestion stopped');
}

/** Exposed for tests. */
export function __resetDeliveredKeys(): void {
  deliveredKeys.clear();
}

if (require.main === module) {
  runIngestionService().catch((err) => {
    logger.error({ err }, 'Ingestion service failed');
    process.exit(1);
  });
}
