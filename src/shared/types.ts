/**
 * Types shared between workflows, activities and the services outside Temporal.
 *
 * Everything in here crosses a workflow boundary (arguments, signals, queries,
 * results), so it must stay JSON-serialisable and backwards compatible: adding
 * optional fields is safe, changing the meaning of an existing field is not.
 */

/** How a waiting rule finished. */
export enum RuleOutcomeStatus {
  /** Document arrived and passed validation. */
  SATISFIED = 'SATISFIED',
  /** The configured wait elapsed without a usable document. */
  NOT_RECEIVED = 'NOT_RECEIVED',
  /** A document arrived but failed validation and no replacement arrived in time. */
  REJECTED = 'REJECTED',
  /** The rule was cancelled (e.g. application withdrawn). */
  CANCELLED = 'CANCELLED',
}

/** Lifecycle of a rule child workflow, exposed via query for ops tooling. */
export enum RuleState {
  STARTING = 'STARTING',
  REQUEST_SENT = 'REQUEST_SENT',
  WAITING = 'WAITING',
  VALIDATING = 'VALIDATING',
  RESOLVED = 'RESOLVED',
}

/** A rule that needs a document from the broker before capacity can be finalised. */
export interface WaitingRuleSpec {
  ruleId: string;
  /** Human readable name, used in emails and ops tooling. */
  name: string;
  /** Document class this rule is waiting for (payslips, lease-agreement, ...). */
  docType: string;
  /** Total wait before the rule settles as NOT_RECEIVED, in milliseconds. */
  timeoutMs: number;
  /**
   * Offsets from workflow start at which to send a reminder, in milliseconds.
   * Empty means "no reminders, single email at the start".
   */
  reminderOffsetsMs: number[];
  /** Send a final clarification email when the wait expires. */
  clarifyOnTimeout: boolean;
}

/** Payload of the `documentReceived` signal sent by email ingestion. */
export interface DocumentReceivedSignal {
  /**
   * Stable per-(email, rule) key used to drop duplicates. Ingestion builds it
   * from the RFC822 message id and the rule id.
   */
  dedupeKey: string;
  /** Inbound email message id, kept for audit/traceability. */
  messageId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** SHA-256 of the attachment bytes; catches genuine resends with a new message id. */
  contentHash: string;
  /** Where ingestion stored the attachment bytes (URI/key, not the bytes themselves). */
  storageRef: string;
  receivedAt: string;
  /** Set when the parent dispatched an attachment ingestion could not map itself. */
  viaParentFallback?: boolean;
}

/** Payload of the `unmappedDocument` signal — ingestion could not pick a rule. */
export interface UnmappedDocumentSignal extends Omit<DocumentReceivedSignal, 'dedupeKey'> {
  /** Best guess at the document class, may be empty. */
  docTypeHint?: string;
  /** Dedupe key without the rule component; the parent completes it. */
  dedupeKeyBase: string;
}

/** Result of a single waiting rule, returned by the child workflow. */
export interface RuleOutcome {
  ruleId: string;
  docType: string;
  status: RuleOutcomeStatus;
  /** Document that satisfied the rule, when there is one. */
  document?: {
    filename: string;
    contentHash: string;
    storageRef: string;
    receivedAt: string;
  };
  /** Structured facts extracted from the document, fed back into capacity. */
  extracted?: Record<string, number | string>;
  /** Number of duplicate signals ignored — surfaced for observability. */
  duplicateSignalsIgnored: number;
  remindersSent: number;
  settledAt: string;
}

/** Aggregate handed back to the referral workflow, exactly once. */
export interface CorrespondenceResult {
  appId: string;
  correspondenceRunId: string;
  outcomes: RuleOutcome[];
  startedAt: string;
  completedAt: string;
  /** True when the correspondence cycle was cancelled rather than settled. */
  cancelled: boolean;
  /**
   * Whether the `correspondenceComplete` signal reached the referral workflow.
   * False means the referral had already closed (or never existed) — the cycle
   * still completes and its result stays in history for ops to act on.
   */
  referralSignalled: boolean;
}

export interface RuleWorkflowInput {
  appId: string;
  rule: WaitingRuleSpec;
  brokerEmail: string;
  /** Correlation id echoed into emails so replies can be mapped back. */
  correspondenceId: string;
}

/** Mirror of Temporal's ParentClosePolicy, resolved outside the workflow sandbox. */
export type ChildClosePolicy = 'REQUEST_CANCEL' | 'TERMINATE' | 'ABANDON';

export interface CorrespondenceWorkflowInput {
  appId: string;
  referralWorkflowId: string;
  rules: WaitingRuleSpec[];
  brokerEmail: string;
  /** Per-environment choice; defaults to REQUEST_CANCEL when omitted. */
  childParentClosePolicy?: ChildClosePolicy;
}

export interface ReferralWorkflowInput {
  appId: string;
  brokerEmail: string;
  applicant: {
    name: string;
    declaredIncomeMonthly: number;
    declaredExpensesMonthly: number;
  };
  /**
   * Rules the caller already knows need documents. When omitted the workflow
   * asks the rule engine activity which waiting rules apply.
   */
  waitingRuleIds?: string[];
  /** Per-environment child close policy, passed through to correspondence. */
  childParentClosePolicy?: ChildClosePolicy;
}

export interface CapacityResult {
  appId: string;
  /** Monthly surplus available to service the loan. */
  surplusMonthly: number;
  verifiedIncomeMonthly: number;
  verifiedExpensesMonthly: number;
  /** Which document-derived facts were available at calculation time. */
  evidenceUsed: string[];
  calculatedAt: string;
}

export enum ReferralStatus {
  ASSESSING = 'ASSESSING',
  AWAITING_DOCUMENTS = 'AWAITING_DOCUMENTS',
  RECALCULATING = 'RECALCULATING',
  COMPLETED = 'COMPLETED',
  WITHDRAWN = 'WITHDRAWN',
}

export interface ReferralResult {
  appId: string;
  status: ReferralStatus;
  initialCapacity: CapacityResult;
  finalCapacity?: CapacityResult;
  bauRuleResults: BauRuleResult[];
  correspondence?: CorrespondenceResult;
  /** How many times capacity was calculated in total (1 initial + at most 1 retrigger). */
  capacityCalculations: number;
}

export interface BauRuleResult {
  ruleId: string;
  passed: boolean;
  detail: string;
}

/** Snapshot returned by the rule child workflow's `ruleStatus` query. */
export interface RuleStatusSnapshot {
  appId: string;
  ruleId: string;
  name: string;
  docType: string;
  state: RuleState;
  /** ISO timestamp at which the wait expires. Callers compute "time remaining". */
  deadlineAt: string;
  remindersSent: number;
  duplicateSignalsIgnored: number;
  outcome?: RuleOutcome;
}

/** Snapshot returned by the correspondence workflow's `correspondenceStatus` query. */
export interface CorrespondenceStatusSnapshot {
  appId: string;
  startedAt: string;
  rules: Array<{
    ruleId: string;
    name: string;
    docType: string;
    childWorkflowId: string;
    settled: boolean;
    status?: RuleOutcomeStatus;
  }>;
  referralSignalled: boolean;
}

/** Snapshot returned by the referral workflow's `referralStatus` query. */
export interface ReferralStatusSnapshot {
  appId: string;
  status: ReferralStatus;
  capacityCalculations: number;
  correspondenceWorkflowId?: string;
  waitingRuleIds: string[];
}
