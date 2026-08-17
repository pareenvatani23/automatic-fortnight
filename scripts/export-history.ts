/**
 * Exports the event history of a correspondence cycle as JSON.
 *
 * Temporal's own UI needs a live server, so it cannot be published as a static
 * page. The history can: this pulls the referral workflow, its correspondence
 * workflow and every rule child, flattens each history into a readable timeline
 * (signals, timers, activities, child starts, results) and writes one JSON file
 * that `build-pages.ts` renders.
 *
 *   npx ts-node scripts/export-history.ts --app APP-1001 --out site-data/run.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { temporal } from '@temporalio/proto';
import { temporalConfig } from '../src/config/env';
import {
  correspondenceWorkflowId,
  referralWorkflowId,
  ruleWorkflowId,
} from '../src/shared/ids';

export interface TimelineEvent {
  id: number;
  at: string;
  offsetMs: number;
  type: string;
  detail: string;
}

export interface WorkflowTimeline {
  workflowId: string;
  workflowType: string;
  role: 'referral' | 'correspondence' | 'rule';
  status: string;
  startedAt: string;
  closedAt?: string;
  events: TimelineEvent[];
}

export interface RunExport {
  appId: string;
  exportedAt: string;
  workflows: WorkflowTimeline[];
  summary: {
    rules: Array<{ ruleId: string; status: string; document?: string }>;
    capacityCalculations?: number;
    referralStatus?: string;
  };
}

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

/** Histories carry event types as numeric proto enums; name them. */
const EVENT_TYPE_NAMES = temporal.api.enums.v1.EventType as unknown as Record<number, string>;

/**
 * Pull out the one field per event type that carries meaning. Activity
 * start/complete events only reference the scheduling event by id, so
 * `activityNames` maps those ids back to the activity name.
 */
function describeEvent(
  event: any,
  activityNames: Map<number, string>
): { type: string; detail: string } {
  const rawType =
    typeof event.eventType === 'number'
      ? EVENT_TYPE_NAMES[event.eventType] ?? `event ${event.eventType}`
      : String(event.eventType ?? 'UNKNOWN');
  const type = rawType.replace(/^EVENT_TYPE_/, '').toLowerCase().replace(/_/g, ' ');

  const a = event;
  const scheduledId = Number(
    a.activityTaskStartedEventAttributes?.scheduledEventId ??
      a.activityTaskCompletedEventAttributes?.scheduledEventId ??
      a.activityTaskFailedEventAttributes?.scheduledEventId ??
      0
  );

  const detail =
    a.activityTaskScheduledEventAttributes?.activityType?.name ??
    (scheduledId ? activityNames.get(scheduledId) : undefined) ??
    a.workflowExecutionSignaledEventAttributes?.signalName ??
    a.startChildWorkflowExecutionInitiatedEventAttributes?.workflowId ??
    a.childWorkflowExecutionStartedEventAttributes?.workflowExecution?.workflowId ??
    a.childWorkflowExecutionCompletedEventAttributes?.workflowExecution?.workflowId ??
    a.childWorkflowExecutionCanceledEventAttributes?.workflowExecution?.workflowId ??
    a.signalExternalWorkflowExecutionInitiatedEventAttributes?.signalName ??
    (a.timerStartedEventAttributes
      ? `fires in ${formatDuration(durationMs(a.timerStartedEventAttributes.startToFireTimeout))}`
      : undefined) ??
    '';

  return { type, detail: String(detail ?? '') };
}

function durationMs(duration: any): number {
  if (!duration) return 0;
  const seconds = Number(duration.seconds ?? 0);
  const nanos = Number(duration.nanos ?? 0);
  return seconds * 1000 + nanos / 1e6;
}

function formatDuration(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function toDate(timestamp: any): Date {
  if (!timestamp) return new Date(0);
  if (timestamp instanceof Date) return timestamp;
  const seconds = Number(timestamp.seconds ?? 0);
  const nanos = Number(timestamp.nanos ?? 0);
  return new Date(seconds * 1000 + nanos / 1e6);
}

async function timelineFor(
  client: Client,
  workflowId: string,
  role: WorkflowTimeline['role']
): Promise<WorkflowTimeline | undefined> {
  const handle = client.workflow.getHandle(workflowId);
  let description;
  try {
    description = await handle.describe();
  } catch {
    return undefined;
  }

  const history = await handle.fetchHistory();
  const events = history.events ?? [];
  const start = events.length > 0 ? toDate(events[0].eventTime).getTime() : 0;

  const activityNames = new Map<number, string>();
  for (const event of events as any[]) {
    const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
    if (name) activityNames.set(Number(event.eventId ?? 0), name);
  }

  return {
    workflowId,
    workflowType: description.type,
    role,
    status: description.status.name,
    startedAt: description.startTime.toISOString(),
    closedAt: description.closeTime?.toISOString(),
    events: events.map((event: any) => {
      const at = toDate(event.eventTime);
      const { type, detail } = describeEvent(event, activityNames);
      return {
        id: Number(event.eventId ?? 0),
        at: at.toISOString(),
        offsetMs: at.getTime() - start,
        type,
        detail,
      };
    }),
  };
}

async function main(): Promise<void> {
  const appId = arg('app');
  if (!appId) throw new Error('--app <appId> is required');
  const out = arg('out', 'site-data/run.json') as string;

  const connection = await Connection.connect({ address: temporalConfig.address });
  const client = new Client({ connection, namespace: temporalConfig.namespace });

  const workflows: WorkflowTimeline[] = [];
  const referral = await timelineFor(client, referralWorkflowId(appId), 'referral');
  if (referral) workflows.push(referral);
  const correspondence = await timelineFor(
    client,
    correspondenceWorkflowId(appId),
    'correspondence'
  );
  if (correspondence) workflows.push(correspondence);

  // Rule children are discoverable from the parent's history: every
  // StartChildWorkflowExecutionInitiated event names one.
  const childIds = new Set<string>();
  for (const event of correspondence?.events ?? []) {
    if (event.type.includes('start child workflow') && event.detail) childIds.add(event.detail);
  }
  if (childIds.size === 0) {
    for (const ruleId of ['payslips', 'lease-agreement', 'bank-statements', 'rates-notice']) {
      childIds.add(ruleWorkflowId(appId, ruleId));
    }
  }
  for (const childId of childIds) {
    const child = await timelineFor(client, childId, 'rule');
    if (child) workflows.push(child);
  }

  // Results, read from the workflows themselves rather than reconstructed.
  const summary: RunExport['summary'] = { rules: [] };
  try {
    const referralResult: any = await client.workflow
      .getHandle(referralWorkflowId(appId))
      .result();
    summary.referralStatus = referralResult.status;
    summary.capacityCalculations = referralResult.capacityCalculations;
    for (const outcome of referralResult.correspondence?.outcomes ?? []) {
      summary.rules.push({
        ruleId: outcome.ruleId,
        status: outcome.status,
        document: outcome.document?.filename,
      });
    }
  } catch {
    // Still running, or cancelled — the timelines above are the record.
  }

  const exported: RunExport = {
    appId,
    exportedAt: new Date().toISOString(),
    workflows,
    summary,
  };

  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(exported, null, 2));
  console.log(
    `Exported ${workflows.length} workflow histories (${workflows.reduce(
      (sum, w) => sum + w.events.length,
      0
    )} events) to ${out}`
  );
  await connection.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
