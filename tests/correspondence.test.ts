/**
 * Acceptance criteria for the correspondence workflow, run against a
 * time-skipping Temporal test server: 48h waits complete in milliseconds while
 * still exercising real durable timers, signals, children and cancellation.
 */
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { WorkflowNotFoundError } from '@temporalio/client';
import {
  correspondenceWorkflowId,
  referralWorkflowId,
  ruleWorkflowId,
} from '../src/shared/ids';
import {
  ReferralStatus,
  RuleOutcomeStatus,
  type CorrespondenceResult,
  type DocumentReceivedSignal,
  type ReferralResult,
  type RuleStatusSnapshot,
} from '../src/shared/types';
import { createActivityStubs, createTestWorker, HOUR, TASK_QUEUE, waitingRule } from './helpers';

jest.setTimeout(180_000);

let env: TestWorkflowEnvironment;

beforeAll(async () => {
  // TEMPORAL_TEST_SERVER_PATH lets a sandboxed/offline environment supply the
  // time-skipping server binary instead of downloading it on first run.
  const executablePath = process.env.TEMPORAL_TEST_SERVER_PATH;
  env = await TestWorkflowEnvironment.createTimeSkipping(
    executablePath
      ? { server: { executable: { type: 'existing-path', path: executablePath } } }
      : undefined
  );
});

afterAll(async () => {
  await env?.teardown();
});

function documentSignal(overrides: Partial<DocumentReceivedSignal> = {}): DocumentReceivedSignal {
  return {
    dedupeKey: 'msg-1:payslips',
    messageId: 'msg-1',
    filename: 'payslip.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    contentHash: 'hash-1',
    storageRef: '/documents/hash-1',
    receivedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function startCorrespondence(
  appId: string,
  ruleIds: string[],
  referralId = referralWorkflowId(appId)
) {
  return env.client.workflow.start('correspondenceWorkflow', {
    taskQueue: TASK_QUEUE,
    workflowId: correspondenceWorkflowId(appId),
    args: [
      {
        appId,
        referralWorkflowId: referralId,
        rules: ruleIds.map((id) => waitingRule(id)),
        brokerEmail: 'broker@brokerage.test',
      },
    ],
  });
}

test('N waiting rules produce N children with deterministic ids', async () => {
  const { activities } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-DET';
  const ruleIds = ['payslips', 'lease-agreement', 'bank-statements'];

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ruleIds);

    // Every child must be addressable purely from (appId, ruleId).
    await waitForChildren(appId, ruleIds);

    const status = (await handle.query('correspondenceStatus')) as any;
    expect(status.rules.map((r: any) => r.childWorkflowId)).toEqual([
      'corr-APP-DET-rulepayslips',
      'corr-APP-DET-rulelease-agreement',
      'corr-APP-DET-rulebank-statements',
    ]);

    // Let the timers run out so the workflow finishes and the test can clean up.
    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes).toHaveLength(3);
  });
});

test('one email with multiple attachments resolves multiple children independently', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-FANOUT';

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ['payslips', 'lease-agreement']);
    await waitForChildren(appId, ['payslips', 'lease-agreement']);

    // Ingestion fans one email out into one signal per matching child.
    await env.client.workflow
      .getHandle(ruleWorkflowId(appId, 'payslips'))
      .signal('documentReceived', documentSignal({ dedupeKey: 'email-7:payslips', messageId: 'email-7', contentHash: 'hash-a' }));
    await env.client.workflow
      .getHandle(ruleWorkflowId(appId, 'lease-agreement'))
      .signal(
        'documentReceived',
        documentSignal({
          dedupeKey: 'email-7:lease-agreement',
          messageId: 'email-7',
          filename: 'lease.pdf',
          contentHash: 'hash-b',
        })
      );

    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes.map((o) => o.status)).toEqual([
      RuleOutcomeStatus.SATISFIED,
      RuleOutcomeStatus.SATISFIED,
    ]);
    // Both were validated separately — neither child knows they shared an email.
    expect(log.validations).toHaveLength(2);
  });
});

test('duplicate broker email does not double-resolve a rule', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-DUPE';

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ['payslips']);
    await waitForChildren(appId, ['payslips']);
    const child = env.client.workflow.getHandle(ruleWorkflowId(appId, 'payslips'));

    const signal = documentSignal({ dedupeKey: 'email-9:payslips', contentHash: 'hash-dupe' });
    await child.signal('documentReceived', signal);
    // Same email replayed by ingestion, and the same bytes under a new message id.
    await child.signal('documentReceived', signal);
    await child.signal('documentReceived', {
      ...signal,
      dedupeKey: 'email-10:payslips',
      messageId: 'email-10',
    });

    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes[0].status).toBe(RuleOutcomeStatus.SATISFIED);
    // Validation ran once; the extra signals were counted and dropped.
    expect(log.validations).toHaveLength(1);
    expect(result.outcomes[0].duplicateSignalsIgnored).toBeGreaterThanOrEqual(2);
  });
});

test('a rule with no response settles as NOT_RECEIVED at its configured timeout', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-TIMEOUT';

  await worker.runUntil(async () => {
    const handle = await env.client.workflow.start('correspondenceWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId: correspondenceWorkflowId(appId),
      args: [
        {
          appId,
          referralWorkflowId: referralWorkflowId(appId),
          rules: [
            waitingRule('payslips', { timeoutMs: 48 * HOUR, reminderOffsetsMs: [24 * HOUR] }),
            waitingRule('bank-statements', {
              timeoutMs: 24 * HOUR,
              reminderOffsetsMs: [],
              clarifyOnTimeout: false,
            }),
          ],
          brokerEmail: 'broker@brokerage.test',
        },
      ],
    });

    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes.map((o) => o.status)).toEqual([
      RuleOutcomeStatus.NOT_RECEIVED,
      RuleOutcomeStatus.NOT_RECEIVED,
    ]);

    // Per-rule cadence honoured: payslips got request + reminder + clarification,
    // bank statements only the request.
    const payslipEmails = log.emailsSent.filter((e) => e.ruleId === 'payslips');
    expect(payslipEmails.map((e) => e.purpose)).toEqual(['request', 'reminder-1', 'clarify']);
    const bankEmails = log.emailsSent.filter((e) => e.ruleId === 'bank-statements');
    expect(bankEmails.map((e) => e.purpose)).toEqual(['request']);
  });
});

test('capacity is recalculated exactly once per correspondence cycle', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-ONCE';

  await worker.runUntil(async () => {
    const handle = await env.client.workflow.start('referralWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId: referralWorkflowId(appId),
      args: [
        {
          appId,
          brokerEmail: 'broker@brokerage.test',
          applicant: {
            name: 'Sam Taylor',
            declaredIncomeMonthly: 9000,
            declaredExpensesMonthly: 7600,
          },
          waitingRuleIds: ['payslips', 'lease-agreement'],
        },
      ],
    });

    await waitForChildren(appId, ['payslips', 'lease-agreement']);

    // Two documents landing close together must not cause two retriggers.
    await env.client.workflow
      .getHandle(ruleWorkflowId(appId, 'payslips'))
      .signal('documentReceived', documentSignal({ dedupeKey: 'e:payslips', contentHash: 'h1' }));
    await env.client.workflow
      .getHandle(ruleWorkflowId(appId, 'lease-agreement'))
      .signal('documentReceived', documentSignal({ dedupeKey: 'e:lease', contentHash: 'h2' }));

    const result = (await handle.result()) as ReferralResult;
    expect(result.status).toBe(ReferralStatus.COMPLETED);
    expect(result.capacityCalculations).toBe(2); // initial + exactly one retrigger
    expect(log.capacityCalls).toHaveLength(2);
    expect(log.capacityCalls[0].outcomeCount).toBe(0);
    expect(log.capacityCalls[1].outcomeCount).toBe(2);
    expect(result.finalCapacity?.surplusMonthly).toBeGreaterThan(
      result.initialCapacity.surplusMonthly
    );
  });
});

test('a redelivered correspondenceComplete signal does not retrigger capacity again', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-RESIGNAL';

  await worker.runUntil(async () => {
    const handle = await env.client.workflow.start('referralWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId: referralWorkflowId(appId),
      args: [
        {
          appId,
          brokerEmail: 'broker@brokerage.test',
          applicant: {
            name: 'Sam Taylor',
            declaredIncomeMonthly: 9000,
            declaredExpensesMonthly: 7600,
          },
          waitingRuleIds: ['payslips'],
        },
      ],
    });
    await waitForChildren(appId, ['payslips']);

    const fakeResult: CorrespondenceResult = {
      appId,
      correspondenceRunId: 'run-x',
      outcomes: [],
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      cancelled: false,
      referralSignalled: true,
    };
    await handle.signal('correspondenceComplete', fakeResult);
    await handle.signal('correspondenceComplete', fakeResult);

    const result = (await handle.result()) as ReferralResult;
    expect(result.capacityCalculations).toBe(2);
    expect(log.capacityCalls).toHaveLength(2);
  });
});

test('withdrawal cancels correspondence and cascades to all pending children', async () => {
  const { activities, log } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-WITHDRAW';

  await worker.runUntil(async () => {
    const handle = await env.client.workflow.start('referralWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId: referralWorkflowId(appId),
      args: [
        {
          appId,
          brokerEmail: 'broker@brokerage.test',
          applicant: {
            name: 'Sam Taylor',
            declaredIncomeMonthly: 9000,
            declaredExpensesMonthly: 7600,
          },
          waitingRuleIds: ['payslips', 'lease-agreement'],
          childParentClosePolicy: 'REQUEST_CANCEL',
        },
      ],
    });
    await waitForChildren(appId, ['payslips', 'lease-agreement']);

    await handle.signal('withdrawApplication', { reason: 'customer withdrew' });

    const result = (await handle.result()) as ReferralResult;
    expect(result.status).toBe(ReferralStatus.WITHDRAWN);
    // No retrigger for a withdrawn application.
    expect(result.capacityCalculations).toBe(1);

    // Every child closed, and each ran its cancellation cleanup email.
    for (const ruleId of ['payslips', 'lease-agreement']) {
      const description = await env.client.workflow
        .getHandle(ruleWorkflowId(appId, ruleId))
        .describe();
      expect(['CANCELLED', 'TERMINATED']).toContain(description.status.name);
      expect(
        log.emailsSent.some((e) => e.ruleId === ruleId && e.purpose === 'cancelled')
      ).toBe(true);
    }

    const correspondence = await env.client.workflow
      .getHandle(correspondenceWorkflowId(appId))
      .describe();
    expect(['CANCELLED', 'TERMINATED']).toContain(correspondence.status.name);
  });
});

test('an unmapped document is dispatched by the parent to a matching open rule', async () => {
  const { activities } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-FALLBACK';

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ['payslips', 'lease-agreement']);
    await waitForChildren(appId, ['payslips', 'lease-agreement']);

    await handle.signal('unmappedDocument', {
      dedupeKeyBase: 'email-33',
      messageId: 'email-33',
      filename: 'scan001.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      contentHash: 'hash-unmapped',
      storageRef: '/documents/hash-unmapped',
      receivedAt: new Date().toISOString(),
      docTypeHint: 'lease-agreement',
    });

    const result = (await handle.result()) as CorrespondenceResult;
    const lease = result.outcomes.find((o) => o.ruleId === 'lease-agreement');
    const payslips = result.outcomes.find((o) => o.ruleId === 'payslips');
    expect(lease?.status).toBe(RuleOutcomeStatus.SATISFIED);
    expect(lease?.document?.filename).toBe('scan001.pdf');
    expect(payslips?.status).toBe(RuleOutcomeStatus.NOT_RECEIVED);
  });
});

test('a rejected document keeps the rule open for a replacement', async () => {
  const { activities, log } = createActivityStubs({ invalidHashes: ['bad-hash'] });
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-REJECT';

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ['payslips']);
    await waitForChildren(appId, ['payslips']);
    const child = env.client.workflow.getHandle(ruleWorkflowId(appId, 'payslips'));

    await child.signal(
      'documentReceived',
      documentSignal({ dedupeKey: 'bad:payslips', contentHash: 'bad-hash' })
    );
    await waitFor(async () => log.validations.length === 1);
    await child.signal(
      'documentReceived',
      documentSignal({ dedupeKey: 'good:payslips', contentHash: 'good-hash' })
    );

    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes[0].status).toBe(RuleOutcomeStatus.SATISFIED);
    expect(result.outcomes[0].document?.contentHash).toBe('good-hash');
  });
});

test('a rule child survives worker loss mid-wait and resumes with state intact', async () => {
  const { activities, log } = createActivityStubs();
  const appId = 'APP-CRASH';

  // Worker 1: starts the cycle, sends the request email, then "dies".
  const worker1 = await createTestWorker(env, activities);
  const handle = await worker1.runUntil(async () => {
    const started = await startCorrespondence(appId, ['payslips']);
    await waitForChildren(appId, ['payslips']);
    return started;
  });
  expect(log.emailsSent.filter((e) => e.purpose === 'request')).toHaveLength(1);

  // Nothing but Temporal's history exists between the two workers.
  const worker2: Worker = await createTestWorker(env, activities);
  await worker2.runUntil(async () => {
    const child = env.client.workflow.getHandle(ruleWorkflowId(appId, 'payslips'));

    // State survived: the child is still waiting, on the same deadline.
    const status = (await child.query('ruleStatus')) as RuleStatusSnapshot;
    expect(status.state).toBe('WAITING');

    await child.signal(
      'documentReceived',
      documentSignal({ dedupeKey: 'after-crash', contentHash: 'hash-after-crash' })
    );

    const result = (await handle.result()) as CorrespondenceResult;
    expect(result.outcomes[0].status).toBe(RuleOutcomeStatus.SATISFIED);
    // The request email was not re-sent by the new worker.
    expect(log.emailsSent.filter((e) => e.purpose === 'request')).toHaveLength(1);
  });
});

test('signals after resolution are ignored rather than reopening a rule', async () => {
  const { activities } = createActivityStubs();
  const worker = await createTestWorker(env, activities);
  const appId = 'APP-LATE';

  await worker.runUntil(async () => {
    const handle = await startCorrespondence(appId, ['payslips']);
    await waitForChildren(appId, ['payslips']);
    const child = env.client.workflow.getHandle(ruleWorkflowId(appId, 'payslips'));
    await child.signal(
      'documentReceived',
      documentSignal({ dedupeKey: 'first', contentHash: 'h-first' })
    );
    await handle.result();

    // The child has closed; a late resend must fail loudly at the client rather
    // than silently reopening anything. Ingestion handles this by falling back
    // to the parent.
    await expect(
      child.signal(
        'documentReceived',
        documentSignal({ dedupeKey: 'late', contentHash: 'h-late' })
      )
    ).rejects.toBeInstanceOf(WorkflowNotFoundError);
  });
});

/** Polls until `predicate` is true, using the test env's skipped clock. */
async function waitFor(predicate: () => Promise<boolean> | boolean, attempts = 100): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for condition');
}

async function waitForChildren(appId: string, ruleIds: string[]): Promise<void> {
  for (const ruleId of ruleIds) {
    const child = env.client.workflow.getHandle(ruleWorkflowId(appId, ruleId));
    await waitFor(async () => {
      try {
        const status = (await child.query('ruleStatus')) as RuleStatusSnapshot;
        return status.state === 'WAITING' || status.state === 'REQUEST_SENT';
      } catch {
        return false;
      }
    });
  }
}
