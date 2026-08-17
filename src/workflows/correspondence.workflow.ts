/**
 * Correspondence workflow — one per application, pure orchestrator.
 *
 * Responsibilities:
 *  - spawn one child per waiting rule with a deterministic id,
 *  - aggregate child results,
 *  - signal the referral workflow exactly once when every rule has settled,
 *  - dispatch documents ingestion could not map to a rule itself,
 *  - cascade cancellation to children.
 *
 * It deliberately does no capacity work: children never retrigger capacity, and
 * neither does this workflow. One signal, one retrigger, no races when two
 * documents land seconds apart.
 */
import {
  ChildWorkflowHandle,
  CancellationScope,
  defineQuery,
  defineSignal,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  ParentClosePolicy,
  setHandler,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import { ruleWorkflowId } from '../shared/ids';
import type {
  ChildClosePolicy,
  CorrespondenceResult,
  CorrespondenceStatusSnapshot,
  CorrespondenceWorkflowInput,
  RuleOutcome,
  UnmappedDocumentSignal,
  WaitingRuleSpec,
} from '../shared/types';
import { RuleOutcomeStatus } from '../shared/types';
import { correspondenceCompleteSignal } from './referral.workflow';
import { documentReceivedSignal, ruleWorkflow } from './rule.workflow';

/**
 * Fallback path: ingestion could not decide which rule an attachment belongs
 * to, so it hands the document to the parent, which knows the rule semantics
 * (which rules are still open, and what document types they want).
 */
export const unmappedDocumentSignal =
  defineSignal<[UnmappedDocumentSignal]>('unmappedDocument');

export const correspondenceStatusQuery =
  defineQuery<CorrespondenceStatusSnapshot>('correspondenceStatus');

function toParentClosePolicy(policy: ChildClosePolicy | undefined): ParentClosePolicy {
  switch (policy) {
    case 'TERMINATE':
      return ParentClosePolicy.TERMINATE;
    case 'ABANDON':
      return ParentClosePolicy.ABANDON;
    default:
      return ParentClosePolicy.REQUEST_CANCEL;
  }
}

export async function correspondenceWorkflow(
  input: CorrespondenceWorkflowInput
): Promise<CorrespondenceResult> {
  const { appId, referralWorkflowId, rules, brokerEmail } = input;
  const startedAt = new Date().toISOString();
  const correspondenceId = workflowInfo().runId;

  const settled = new Map<string, RuleOutcome>();
  let referralSignalled = false;

  const childIdFor = (rule: WaitingRuleSpec) => ruleWorkflowId(appId, rule.ruleId);

  setHandler(correspondenceStatusQuery, () => ({
    appId,
    startedAt,
    rules: rules.map((rule) => {
      const outcome = settled.get(rule.ruleId);
      return {
        ruleId: rule.ruleId,
        name: rule.name,
        docType: rule.docType,
        childWorkflowId: childIdFor(rule),
        settled: outcome !== undefined,
        status: outcome?.status,
      };
    }),
    referralSignalled,
  }));

  // Unmapped documents are dispatched to a still-open child whose docType
  // matches the hint; when nothing matches we drop it and leave it to ops (the
  // document is already stored, and the query shows what is still open).
  setHandler(unmappedDocumentSignal, (doc) => {
    const candidates = rules.filter((rule) => !settled.has(rule.ruleId));
    const match =
      candidates.find((rule) => rule.docType === doc.docTypeHint) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (!match) return;

    // Fire-and-forget: signal handlers must not block the workflow task.
    void getExternalWorkflowHandle(childIdFor(match))
      .signal(documentReceivedSignal, {
        dedupeKey: `${doc.dedupeKeyBase}:${match.ruleId}`,
        messageId: doc.messageId,
        filename: doc.filename,
        contentType: doc.contentType,
        sizeBytes: doc.sizeBytes,
        contentHash: doc.contentHash,
        storageRef: doc.storageRef,
        receivedAt: doc.receivedAt,
        viaParentFallback: true,
      })
      .catch(() => {
        // The child may have settled between the query and the signal; the
        // duplicate/late-signal guards in the child make this safe to ignore.
      });
  });

  const children: Array<{
    rule: WaitingRuleSpec;
    handle: ChildWorkflowHandle<typeof ruleWorkflow>;
  }> = [];

  try {
    // Deterministic ids: ingestion can signal `corr-{appId}-rule{ruleId}`
    // without ever asking us for a handle.
    for (const rule of rules) {
      const handle = await startChild(ruleWorkflow, {
        workflowId: childIdFor(rule),
        args: [{ appId, rule, brokerEmail, correspondenceId }],
        parentClosePolicy: toParentClosePolicy(input.childParentClosePolicy),
        // A rule must not outlive its wait by much, even if a worker wedges.
        workflowExecutionTimeout: rule.timeoutMs + 60 * 60 * 1000,
      });
      children.push({ rule, handle });
    }

    // Await every child. Results arrive as workflow results, not signals.
    await Promise.all(
      children.map(async ({ rule, handle }) => {
        try {
          settled.set(rule.ruleId, await handle.result());
        } catch (err) {
          if (isCancellation(err)) throw err;
          // A child that fails outright must not strand the application: record
          // it as not-received so the referral still gets its single retrigger.
          settled.set(rule.ruleId, {
            ruleId: rule.ruleId,
            docType: rule.docType,
            status: RuleOutcomeStatus.NOT_RECEIVED,
            duplicateSignalsIgnored: 0,
            remindersSent: 0,
            settledAt: new Date().toISOString(),
            extracted: { failure: (err as Error).message?.slice(0, 500) ?? 'child failed' },
          });
        }
      })
    );

    const result: CorrespondenceResult = {
      appId,
      correspondenceRunId: correspondenceId,
      outcomes: rules.map(
        (rule) =>
          settled.get(rule.ruleId) ?? {
            ruleId: rule.ruleId,
            docType: rule.docType,
            status: RuleOutcomeStatus.NOT_RECEIVED,
            duplicateSignalsIgnored: 0,
            remindersSent: 0,
            settledAt: new Date().toISOString(),
          }
      ),
      startedAt,
      completedAt: new Date().toISOString(),
      cancelled: false,
      referralSignalled: false,
    };

    // Exactly one signal upward, after every rule has settled. A referral that
    // has already closed must not fail the cycle: the outcomes are recorded in
    // this workflow's result either way, and `referralSignalled` says which
    // happened.
    try {
      await getExternalWorkflowHandle(referralWorkflowId).signal(
        correspondenceCompleteSignal,
        result
      );
      referralSignalled = true;
    } catch (err) {
      if (isCancellation(err)) throw err;
      log.warn('Referral workflow could not be signalled', {
        referralWorkflowId,
        error: String(err),
      });
    }
    result.referralSignalled = referralSignalled;
    return result;
  } catch (err) {
    if (isCancellation(err)) {
      // Children are cancelled by Temporal through the parent's cancellation
      // scope; this only reports the cycle as cancelled. The report itself has
      // to be sent from a non-cancellable scope.
      const cancelledResult: CorrespondenceResult = {
        appId,
        correspondenceRunId: correspondenceId,
        outcomes: rules.map(
          (rule) =>
            settled.get(rule.ruleId) ?? {
              ruleId: rule.ruleId,
              docType: rule.docType,
              status: RuleOutcomeStatus.CANCELLED,
              duplicateSignalsIgnored: 0,
              remindersSent: 0,
              settledAt: new Date().toISOString(),
            }
        ),
        startedAt,
        completedAt: new Date().toISOString(),
        cancelled: true,
        referralSignalled: false,
      };
      await CancellationScope.nonCancellable(async () => {
        await getExternalWorkflowHandle(referralWorkflowId)
          .signal(correspondenceCompleteSignal, cancelledResult)
          .then(() => {
            referralSignalled = true;
          })
          .catch(() => undefined);
      });
    }
    throw err;
  }
}
