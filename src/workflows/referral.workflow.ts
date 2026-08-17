/**
 * Referral workflow (existing system, extended).
 *
 * Runs capacity + BAU rules, then hands the document-waiting rules to the
 * correspondence workflow and waits for a single `correspondenceComplete`
 * signal. Capacity is retriggered exactly once, with the complete picture.
 */
import {
  CancellationScope,
  ChildWorkflowHandle,
  condition,
  defineQuery,
  defineSignal,
  isCancellation,
  ParentClosePolicy,
  proxyActivities,
  setHandler,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import type * as activities from '../activities';
import { correspondenceWorkflowId } from '../shared/ids';
import type {
  BauRuleResult,
  CapacityResult,
  CorrespondenceResult,
  ReferralResult,
  ReferralStatusSnapshot,
  ReferralWorkflowInput,
  WaitingRuleSpec,
} from '../shared/types';
import { ReferralStatus } from '../shared/types';
import { correspondenceWorkflow } from './correspondence.workflow';

/** Sent by the correspondence workflow once, when all rules have settled. */
export const correspondenceCompleteSignal =
  defineSignal<[CorrespondenceResult]>('correspondenceComplete');

/** Application withdrawn — cancel correspondence and cascade to children. */
export const withdrawApplicationSignal =
  defineSignal<[{ reason: string }]>('withdrawApplication');

export const referralStatusQuery = defineQuery<ReferralStatusSnapshot>('referralStatus');

const { calculateCapacity, runBauRule, evaluateWaitingRules, resolveWaitingRuleSpecs } =
  proxyActivities<typeof activities>({
    startToCloseTimeout: '1 minute',
    scheduleToCloseTimeout: '10 minutes',
    retry: {
      initialInterval: '2s',
      backoffCoefficient: 2,
      maximumInterval: '30s',
      maximumAttempts: 5,
    },
  });

/** BAU rules stay synchronous activities here — explicitly not correspondence. */
const BAU_RULES = ['equifax-credit-check', 'bankruptcy-check'];

export async function referralWorkflow(input: ReferralWorkflowInput): Promise<ReferralResult> {
  const { appId, applicant, brokerEmail } = input;

  let status = ReferralStatus.ASSESSING;
  let capacityCalculations = 0;
  let correspondenceOutcome: CorrespondenceResult | undefined;
  let withdrawnReason: string | undefined;
  let waitingRules: WaitingRuleSpec[] = [];
  let correspondenceChildId: string | undefined;
  let correspondenceScope: CancellationScope | undefined;

  setHandler(correspondenceCompleteSignal, (result) => {
    // Idempotent: a redelivered signal must not trigger a second recalculation.
    if (correspondenceOutcome) return;
    correspondenceOutcome = result;
  });

  setHandler(withdrawApplicationSignal, ({ reason }) => {
    if (withdrawnReason) return;
    withdrawnReason = reason;
    // Cancelling the scope the child was started in requests cancellation of
    // the correspondence workflow, which cascades to every rule child.
    correspondenceScope?.cancel();
  });

  setHandler(referralStatusQuery, () => ({
    appId,
    status,
    capacityCalculations,
    correspondenceWorkflowId: correspondenceChildId,
    waitingRuleIds: waitingRules.map((r) => r.ruleId),
  }));

  const runCapacity = (outcomes: CorrespondenceResult['outcomes']) => {
    capacityCalculations += 1;
    return calculateCapacity({ appId, applicant, outcomes, now: new Date().toISOString() });
  };

  // 1. Initial capacity + BAU rules.
  const initialCapacity: CapacityResult = await runCapacity([]);
  const bauRuleResults: BauRuleResult[] = await Promise.all(
    BAU_RULES.map((ruleId) => runBauRule({ appId, ruleId }))
  );

  // 2. Which rules need documents from the broker. Wait durations are
  //    configuration, resolved by an activity rather than read in the sandbox.
  const ruleIds =
    input.waitingRuleIds ?? (await evaluateWaitingRules({ appId, capacity: initialCapacity }));
  waitingRules = ruleIds.length > 0 ? await resolveWaitingRuleSpecs({ ruleIds }) : [];

  if (waitingRules.length === 0) {
    status = ReferralStatus.COMPLETED;
    return { appId, status, initialCapacity, bauRuleResults, capacityCalculations };
  }

  // 3. Hand the waiting rules to correspondence and wait for its single signal.
  status = ReferralStatus.AWAITING_DOCUMENTS;
  correspondenceChildId = correspondenceWorkflowId(appId);
  let correspondenceHandle: ChildWorkflowHandle<typeof correspondenceWorkflow> | undefined;

  try {
    await CancellationScope.cancellable(async () => {
      correspondenceScope = CancellationScope.current();
      correspondenceHandle = await startChild(correspondenceWorkflow, {
        workflowId: correspondenceChildId as string,
        args: [
          {
            appId,
            referralWorkflowId: workflowInfo().workflowId,
            rules: waitingRules,
            brokerEmail,
            childParentClosePolicy: input.childParentClosePolicy,
          },
        ],
        parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
      });
      await condition(() => correspondenceOutcome !== undefined);
    });
  } catch (err) {
    // Withdrawal cancels the scope; anything else is a real failure.
    if (!isCancellation(err)) throw err;
  }

  if (withdrawnReason) {
    // Give correspondence a chance to close (and report cancelled outcomes)
    // before we finish. The wait itself must not be cancellable.
    await CancellationScope.nonCancellable(async () => {
      await correspondenceHandle?.result().catch(() => undefined);
    });
    status = ReferralStatus.WITHDRAWN;
    return {
      appId,
      status,
      initialCapacity,
      bauRuleResults,
      correspondence: correspondenceOutcome,
      capacityCalculations,
    };
  }

  // 4. Exactly one retrigger, with the complete picture.
  status = ReferralStatus.RECALCULATING;
  const outcome = correspondenceOutcome as CorrespondenceResult;
  const finalCapacity = await runCapacity(outcome.outcomes);
  status = outcome.cancelled ? ReferralStatus.WITHDRAWN : ReferralStatus.COMPLETED;

  return {
    appId,
    status,
    initialCapacity,
    finalCapacity,
    bauRuleResults,
    correspondence: outcome,
    capacityCalculations,
  };
}
