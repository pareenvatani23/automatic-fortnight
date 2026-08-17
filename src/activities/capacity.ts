/**
 * Capacity calculation and the BAU (synchronous) rules.
 *
 * These stay activities of the referral workflow — correspondence is explicitly
 * not involved in them.
 */
import { log } from '@temporalio/activity';
import { loadRuleCatalogue, resolveWaitingRules } from '../config/rules';
import type {
  BauRuleResult,
  CapacityResult,
  ReferralWorkflowInput,
  RuleOutcome,
  WaitingRuleSpec,
} from '../shared/types';
import { RuleOutcomeStatus } from '../shared/types';

export interface CalculateCapacityInput {
  appId: string;
  applicant: ReferralWorkflowInput['applicant'];
  /** Empty on the first pass; populated on the single post-correspondence retrigger. */
  outcomes: RuleOutcome[];
  now: string;
}

/**
 * Income/expense capacity. Declared figures are used until a document verifies
 * them; verified figures from correspondence override the declared ones.
 */
export async function calculateCapacity(input: CalculateCapacityInput): Promise<CapacityResult> {
  let income = input.applicant.declaredIncomeMonthly;
  let expenses = input.applicant.declaredExpensesMonthly;
  const evidenceUsed: string[] = [];

  for (const outcome of input.outcomes) {
    if (outcome.status !== RuleOutcomeStatus.SATISFIED || !outcome.extracted) continue;
    const facts = outcome.extracted;
    const verifiedIncome = numeric(facts, [
      'verified_monthly_income',
      'monthly_income',
      'net_monthly_income',
      'rental_income_monthly',
    ]);
    const verifiedExpenses = numeric(facts, ['monthly_expenses', 'verified_monthly_expenses']);

    if (verifiedIncome !== undefined) {
      if (outcome.docType === 'lease-agreement') {
        // Rental income is additive to salary rather than a replacement.
        income += verifiedIncome;
      } else {
        income = verifiedIncome;
      }
      evidenceUsed.push(`${outcome.ruleId}:income`);
    }
    if (verifiedExpenses !== undefined) {
      expenses = verifiedExpenses;
      evidenceUsed.push(`${outcome.ruleId}:expenses`);
    }
  }

  const result: CapacityResult = {
    appId: input.appId,
    verifiedIncomeMonthly: round2(income),
    verifiedExpensesMonthly: round2(expenses),
    surplusMonthly: round2(income - expenses),
    evidenceUsed,
    calculatedAt: input.now,
  };
  log.info('Capacity calculated', { appId: input.appId, surplus: result.surplusMonthly, evidenceUsed });
  return result;
}

function numeric(
  facts: Record<string, number | string>,
  keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = facts[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Synchronous, in-line rules. Explicitly out of scope for correspondence. */
export async function runBauRule(input: {
  appId: string;
  ruleId: string;
}): Promise<BauRuleResult> {
  // Stand-in for Equifax / bankruptcy register calls. Real implementations get
  // the same activity timeouts and retry policy configured by the caller.
  log.info('Running BAU rule', input);
  return {
    ruleId: input.ruleId,
    passed: true,
    detail: `${input.ruleId} check completed for ${input.appId}`,
  };
}

/**
 * Rule engine: which waiting rules apply to this application. Reads the
 * catalogue outside the workflow sandbox so wait durations stay configuration.
 */
export async function evaluateWaitingRules(input: {
  appId: string;
  capacity: CapacityResult;
}): Promise<string[]> {
  const catalogue = loadRuleCatalogue();
  // Demo policy: a thin surplus means we want everything verified; a healthy
  // surplus only needs payslips. Real deployments plug their rule engine here.
  const thin = input.capacity.surplusMonthly < 2000;
  const ruleIds = thin
    ? catalogue.map((r) => r.ruleId)
    : catalogue.filter((r) => r.ruleId === 'payslips').map((r) => r.ruleId);
  log.info('Waiting rules evaluated', { appId: input.appId, ruleIds });
  return ruleIds;
}

/**
 * Resolves rule ids to full specs (timeouts, reminder cadence). Runs as an
 * activity so that changing the config file never has to be replay-compatible:
 * the resolved spec is recorded in history when the rule starts.
 */
export async function resolveWaitingRuleSpecs(input: {
  ruleIds: string[];
}): Promise<WaitingRuleSpec[]> {
  return resolveWaitingRules(input.ruleIds);
}
