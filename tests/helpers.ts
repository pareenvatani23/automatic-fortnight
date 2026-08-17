/**
 * Shared test scaffolding: a time-skipping Temporal environment plus activity
 * doubles, so tests exercise real workflow code (timers, signals, children,
 * cancellation) without SMTP or a document store.
 */
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, type Runtime } from '@temporalio/worker';
import path from 'node:path';
import type { WaitingRuleSpec } from '../src/shared/types';

export const HOUR = 60 * 60 * 1000;
export const TASK_QUEUE = 'correspondence-test';

export interface ActivityCallLog {
  capacityCalls: Array<{ appId: string; outcomeCount: number }>;
  emailsSent: Array<{ appId: string; ruleId: string; purpose: string }>;
  validations: Array<{ ruleId: string; contentHash: string }>;
}

export interface StubOptions {
  /** Content hashes that should fail validation. */
  invalidHashes?: string[];
  rules?: Record<string, WaitingRuleSpec[]>;
}

export function createActivityStubs(options: StubOptions = {}) {
  const log: ActivityCallLog = { capacityCalls: [], emailsSent: [], validations: [] };
  const invalid = new Set(options.invalidHashes ?? []);

  const activities = {
    async calculateCapacity(input: any) {
      log.capacityCalls.push({ appId: input.appId, outcomeCount: input.outcomes.length });
      const verifiedIncome = input.outcomes
        .filter((o: any) => o.status === 'SATISFIED')
        .reduce(
          (sum: number, o: any) => sum + Number(o.extracted?.monthly_income ?? 0),
          input.applicant.declaredIncomeMonthly
        );
      return {
        appId: input.appId,
        verifiedIncomeMonthly: verifiedIncome,
        verifiedExpensesMonthly: input.applicant.declaredExpensesMonthly,
        surplusMonthly: verifiedIncome - input.applicant.declaredExpensesMonthly,
        evidenceUsed: input.outcomes.map((o: any) => o.ruleId),
        calculatedAt: new Date().toISOString(),
      };
    },
    async runBauRule(input: any) {
      return { ruleId: input.ruleId, passed: true, detail: 'ok' };
    },
    async evaluateWaitingRules() {
      return [];
    },
    async resolveWaitingRuleSpecs(input: { ruleIds: string[] }) {
      return input.ruleIds.map((ruleId) => waitingRule(ruleId));
    },
    async sendDocumentRequestEmail(input: any) {
      log.emailsSent.push({
        appId: input.appId,
        ruleId: input.ruleId,
        purpose: input.purpose,
      });
      return { messageId: `msg-${log.emailsSent.length}`, idempotencyKey: 'k', deduplicated: false };
    },
    async validateDocument(input: any) {
      log.validations.push({ ruleId: input.ruleId, contentHash: input.contentHash });
      if (invalid.has(input.contentHash)) {
        return { valid: false, reason: 'unreadable', extracted: {} };
      }
      return { valid: true, extracted: { monthly_income: 1000, docType: input.docType } };
    },
  };

  return { activities, log };
}

export function waitingRule(ruleId: string, overrides: Partial<WaitingRuleSpec> = {}): WaitingRuleSpec {
  return {
    ruleId,
    name: `Rule ${ruleId}`,
    docType: ruleId,
    timeoutMs: 48 * HOUR,
    reminderOffsetsMs: [24 * HOUR],
    clarifyOnTimeout: true,
    ...overrides,
  };
}

export async function createTestWorker(
  env: TestWorkflowEnvironment,
  activities: Record<string, unknown>,
  taskQueue = TASK_QUEUE
): Promise<Worker> {
  return Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowsPath: path.resolve(__dirname, '../src/workflows/index.ts'),
    activities,
    // Keep sticky cache off so each workflow task replays history: this is what
    // makes "worker died mid-wait" behave like the real thing in tests.
    maxCachedWorkflows: 0,
  });
}

export type { TestWorkflowEnvironment, Runtime };
