/**
 * Deterministic workflow ids.
 *
 * These are load-bearing: email ingestion signals a rule child directly by id,
 * with no dispatch table and no lookup service in between. Changing a format
 * here breaks in-flight correspondence, so treat them as a wire contract.
 */

/** Characters that are safe in a workflow id and in our id parser. */
const SAFE = /[^A-Za-z0-9._-]/g;

export function sanitiseIdPart(value: string): string {
  return value.replace(SAFE, '_');
}

export function referralWorkflowId(appId: string): string {
  return `referral-${sanitiseIdPart(appId)}`;
}

export function correspondenceWorkflowId(appId: string): string {
  return `correspondence-${sanitiseIdPart(appId)}`;
}

export function ruleWorkflowId(appId: string, ruleId: string): string {
  return `corr-${sanitiseIdPart(appId)}-rule${sanitiseIdPart(ruleId)}`;
}

/** Inverse of {@link ruleWorkflowId}, used by ops tooling and tests. */
export function parseRuleWorkflowId(
  workflowId: string
): { appId: string; ruleId: string } | undefined {
  const match = /^corr-(.+)-rule(.+)$/.exec(workflowId);
  if (!match) return undefined;
  return { appId: match[1], ruleId: match[2] };
}
