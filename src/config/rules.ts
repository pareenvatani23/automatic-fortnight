/**
 * Waiting-rule catalogue.
 *
 * Wait durations and reminder cadence are configuration, not code: the JSON is
 * read outside the workflow (by the starter/activity side) and the resolved
 * `WaitingRuleSpec` is passed into the workflow as input, so a config change
 * never has to be replay-compatible with in-flight runs.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { WaitingRuleSpec } from '../shared/types';

const HOUR_MS = 60 * 60 * 1000;

const ruleConfigSchema = z.object({
  ruleId: z.string().min(1),
  name: z.string().min(1),
  docType: z.string().min(1),
  timeoutHours: z.number().positive(),
  reminderOffsetHours: z.array(z.number().nonnegative()).default([]),
  clarifyOnTimeout: z.boolean().default(false),
  /** Filename/subject keywords used by ingestion to classify attachments. */
  keywords: z.array(z.string()).default([]),
});

const catalogueSchema = z.object({
  waitingRules: z.array(ruleConfigSchema).min(1),
});

export type RuleConfig = z.infer<typeof ruleConfigSchema>;

let cached: RuleConfig[] | undefined;

/**
 * The catalogue lives outside the build output, and `__dirname` differs between
 * running from source (`src/config`) and running compiled (`dist/src/config`),
 * so try both layouts rather than assuming one. RULES_CONFIG_PATH overrides.
 */
export function configPath(): string {
  if (process.env.RULES_CONFIG_PATH) return process.env.RULES_CONFIG_PATH;

  const candidates = [
    path.resolve(__dirname, '../../config/rules.json'), // src/config → repo root
    path.resolve(__dirname, '../../../config/rules.json'), // dist/src/config → app root
    path.resolve(process.cwd(), 'config/rules.json'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `Rule catalogue not found. Looked in:\n  ${candidates.join(
        '\n  '
      )}\nSet RULES_CONFIG_PATH to point at rules.json.`
    );
  }
  return found;
}

export function loadRuleCatalogue(forceReload = false): RuleConfig[] {
  if (!cached || forceReload) {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'));
    const parsed = catalogueSchema.parse(raw);
    const seen = new Set<string>();
    for (const rule of parsed.waitingRules) {
      if (seen.has(rule.ruleId)) {
        throw new Error(`Duplicate ruleId in rules config: ${rule.ruleId}`);
      }
      seen.add(rule.ruleId);
      for (const offset of rule.reminderOffsetHours) {
        if (offset >= rule.timeoutHours) {
          throw new Error(
            `Rule ${rule.ruleId}: reminder offset ${offset}h is not before the ${rule.timeoutHours}h timeout`
          );
        }
      }
    }
    cached = parsed.waitingRules;
  }
  return cached;
}

/** Test-time scaling: makes a 48h wait run in seconds without touching the config file. */
function timeScale(): number {
  const raw = process.env.RULE_TIME_SCALE;
  const value = raw ? Number(raw) : 1;
  return Number.isFinite(value) && value > 0 ? value : 1;
}

export function toWaitingRuleSpec(config: RuleConfig): WaitingRuleSpec {
  const scale = timeScale();
  return {
    ruleId: config.ruleId,
    name: config.name,
    docType: config.docType,
    timeoutMs: Math.round(config.timeoutHours * HOUR_MS * scale),
    reminderOffsetsMs: config.reminderOffsetHours.map((h) => Math.round(h * HOUR_MS * scale)),
    clarifyOnTimeout: config.clarifyOnTimeout,
  };
}

export function resolveWaitingRules(ruleIds: string[]): WaitingRuleSpec[] {
  const catalogue = loadRuleCatalogue();
  return ruleIds.map((ruleId) => {
    const config = catalogue.find((r) => r.ruleId === ruleId);
    if (!config) {
      throw new Error(`Unknown waiting rule: ${ruleId}`);
    }
    return toWaitingRuleSpec(config);
  });
}
