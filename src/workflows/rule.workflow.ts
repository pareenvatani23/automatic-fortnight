/**
 * Rule child workflow — one instance per waiting rule.
 *
 * Workflow id is deterministic (`corr-{appId}-rule{ruleId}`) so email ingestion
 * can signal it directly with no dispatch layer. The rule's whole lifecycle
 * lives here: request email, the wait, reminders, validation, resolution.
 *
 * The outcome goes back to the parent as the *workflow result*, not as a signal.
 * Signals upward are reserved for genuine mid-flight progress.
 */
import {
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import type * as activities from '../activities';
import type {
  DocumentReceivedSignal,
  RuleOutcome,
  RuleStatusSnapshot,
  RuleWorkflowInput,
} from '../shared/types';
import { RuleOutcomeStatus, RuleState } from '../shared/types';

export const documentReceivedSignal =
  defineSignal<[DocumentReceivedSignal]>('documentReceived');

/** Ops escape hatch: settle a rule now without waiting out the timer. */
export const abandonRuleSignal = defineSignal<[{ reason: string }]>('abandonRule');

export const ruleStatusQuery = defineQuery<RuleStatusSnapshot>('ruleStatus');

const { sendDocumentRequestEmail, validateDocument } = proxyActivities<typeof activities>({
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '15 minutes',
  retry: {
    initialInterval: '2s',
    backoffCoefficient: 2,
    maximumInterval: '1 minute',
    maximumAttempts: 5,
  },
});

export async function ruleWorkflow(input: RuleWorkflowInput): Promise<RuleOutcome> {
  const { appId, rule, brokerEmail, correspondenceId } = input;
  const startedAt = Date.now();
  const deadlineAt = new Date(startedAt + rule.timeoutMs).toISOString();

  let state: RuleState = RuleState.STARTING;
  let remindersSent = 0;
  let duplicateSignalsIgnored = 0;
  let resolved = false;
  let outcome: RuleOutcome | undefined;
  let abandonReason: string | undefined;
  let lastRejection: string | undefined;

  /**
   * Idempotency, two independent guards:
   *  - `seenDedupeKeys` / `seenContentHashes` drop a document we have already
   *    taken in (broker resends, at-least-once delivery, ingestion retries).
   *  - `resolved` drops everything after the rule settles, which also covers a
   *    genuine resend arriving under a brand new message id.
   */
  const seenDedupeKeys = new Set<string>();
  const seenContentHashes = new Set<string>();
  const pending: DocumentReceivedSignal[] = [];

  setHandler(documentReceivedSignal, (signal) => {
    if (resolved) {
      duplicateSignalsIgnored += 1;
      return;
    }
    if (seenDedupeKeys.has(signal.dedupeKey) || seenContentHashes.has(signal.contentHash)) {
      duplicateSignalsIgnored += 1;
      return;
    }
    seenDedupeKeys.add(signal.dedupeKey);
    seenContentHashes.add(signal.contentHash);
    pending.push(signal);
  });

  setHandler(abandonRuleSignal, ({ reason }) => {
    if (!resolved) abandonReason = reason;
  });

  setHandler(ruleStatusQuery, () => ({
    appId,
    ruleId: rule.ruleId,
    name: rule.name,
    docType: rule.docType,
    state,
    deadlineAt,
    remindersSent,
    duplicateSignalsIgnored,
    outcome,
  }));

  function settle(status: RuleOutcomeStatus, extra: Partial<RuleOutcome> = {}): RuleOutcome {
    resolved = true;
    state = RuleState.RESOLVED;
    outcome = {
      ruleId: rule.ruleId,
      docType: rule.docType,
      status,
      duplicateSignalsIgnored,
      remindersSent,
      settledAt: new Date().toISOString(),
      ...extra,
    };
    return outcome;
  }

  /** Validate queued documents; returns a settled outcome on the first good one. */
  async function processPending(): Promise<RuleOutcome | undefined> {
    while (pending.length > 0) {
      const signal = pending.shift() as DocumentReceivedSignal;
      state = RuleState.VALIDATING;
      const validation = await validateDocument({
        appId,
        ruleId: rule.ruleId,
        docType: rule.docType,
        filename: signal.filename,
        storageRef: signal.storageRef,
        contentHash: signal.contentHash,
      });
      if (validation.valid) {
        return settle(RuleOutcomeStatus.SATISFIED, {
          document: {
            filename: signal.filename,
            contentHash: signal.contentHash,
            storageRef: signal.storageRef,
            receivedAt: signal.receivedAt,
          },
          extracted: validation.extracted,
        });
      }
      // Rejected: keep waiting out the remaining time for a replacement.
      lastRejection = validation.reason ?? 'Document failed validation';
      state = RuleState.WAITING;
    }
    return undefined;
  }

  async function sendEmail(purpose: string): Promise<void> {
    await sendDocumentRequestEmail({
      appId,
      ruleId: rule.ruleId,
      ruleName: rule.name,
      docType: rule.docType,
      brokerEmail,
      correspondenceId,
      deadlineAt,
      purpose,
    });
  }

  try {
    // 1. Ask the broker for the document. The activity is idempotent, so a
    //    retried-but-already-sent attempt does not mail the broker twice.
    await sendEmail('request');
    state = RuleState.REQUEST_SENT;

    // 2. Race the document against the configured wait. Reminder offsets are
    //    relative to workflow start and are just earlier wake-ups in the race;
    //    every wait is a durable Temporal timer, so a worker restart mid-wait
    //    changes nothing.
    state = RuleState.WAITING;
    const checkpoints = [...new Set([...rule.reminderOffsetsMs, rule.timeoutMs])].sort(
      (a, b) => a - b
    );
    const remindedAt = new Set<number>();

    for (;;) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= rule.timeoutMs) break;

      const nextCheckpoint = checkpoints.find((c) => c > elapsed) ?? rule.timeoutMs;
      const waitMs = Math.max(1, startedAt + nextCheckpoint - Date.now());
      const triggered = await condition(
        () => pending.length > 0 || abandonReason !== undefined,
        waitMs
      );

      if (abandonReason) break;
      if (triggered) {
        const settled = await processPending();
        if (settled) return settled;
        continue; // document rejected — keep waiting for a replacement
      }

      if (nextCheckpoint < rule.timeoutMs && !remindedAt.has(nextCheckpoint)) {
        remindedAt.add(nextCheckpoint);
        remindersSent += 1;
        await sendEmail(`reminder-${remindersSent}`);
      }
    }

    // A document can land while the last activity was running.
    const lateArrival = await processPending();
    if (lateArrival) return lateArrival;

    if (abandonReason) {
      return settle(RuleOutcomeStatus.NOT_RECEIVED, { extracted: { abandonReason } });
    }

    // 3. Nothing usable within the configured wait.
    if (rule.clarifyOnTimeout) {
      await sendEmail('clarify');
    }
    return lastRejection
      ? settle(RuleOutcomeStatus.REJECTED, { extracted: { rejectionReason: lastRejection } })
      : settle(RuleOutcomeStatus.NOT_RECEIVED);
  } catch (err) {
    if (isCancellation(err)) {
      // Cascaded cancel (application withdrawn / correspondence cancelled).
      // Cleanup has to run in a non-cancellable scope, otherwise the activity is
      // rejected before it is scheduled.
      await CancellationScope.nonCancellable(async () => {
        await sendEmail('cancelled').catch(() => undefined);
      });
      settle(RuleOutcomeStatus.CANCELLED);
    }
    throw err;
  }
}
