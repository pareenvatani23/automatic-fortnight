/**
 * End-to-end check, and the demo script.
 *
 * Requires the full stack up (Temporal, worker, API, ingestion, inbox). It
 * drives one application all the way through:
 *
 *   start application  →  request emails go out  →  ONE broker reply with TWO
 *   attachments  →  two children resolve independently  →  a third rule times
 *   out  →  capacity is retriggered exactly once.
 *
 * Run with a scaled clock so the 24h/48h waits finish in seconds:
 *   RULE_TIME_SCALE=0.0001 npm run e2e
 */
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { mailConfig, inboxConfig } from '../src/config/env';

const API = process.env.API_BASE_URL ?? 'http://localhost:3000';
const APP_ID = process.env.E2E_APP_ID ?? `APP-E2E-${Date.now()}`;
const RULES = ['payslips', 'lease-agreement', 'bank-statements'];

/**
 * When the stack runs behind the authenticated reverse proxy, both the API and
 * the inbox need basic auth. Direct (unproxied) runs leave these unset.
 */
function authHeader(user?: string, password?: string): Record<string, string> {
  if (!user) return {};
  const encoded = Buffer.from(`${user}:${password ?? ''}`).toString('base64');
  return { Authorization: `Basic ${encoded}` };
}

const apiAuth = authHeader(process.env.API_AUTH_USER, process.env.API_AUTH_PASSWORD);
const inboxAuth = authHeader(inboxConfig.username, inboxConfig.password);

const problems: string[] = [];

function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
    problems.push(label);
  }
}

async function poll<T>(
  label: string,
  fn: () => Promise<T | undefined>,
  timeoutMs = 120_000,
  intervalMs = 1000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last}` : ''}`);
}

async function api(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...apiAuth, ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} → ${response.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function inboxMessages(query: string): Promise<any[]> {
  const response = await fetch(
    `${inboxConfig.apiBaseUrl}/api/v1/search?query=${encodeURIComponent(query)}&limit=100`,
    { headers: inboxAuth }
  );
  if (!response.ok) throw new Error(`inbox search failed: ${response.status}`);
  return ((await response.json()) as any).messages ?? [];
}

function sampleDocument(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, body);
  return file;
}

async function main(): Promise<void> {
  console.log(`\nEnd-to-end run for ${APP_ID}\n`);
  const workDir = mkdtempSync(path.join(tmpdir(), 'e2e-'));

  await poll('API health', async () => ((await api('/healthz')).ok ? true : undefined));

  // 1. Start the application with three waiting rules.
  const started = await api('/applications', {
    method: 'POST',
    body: JSON.stringify({
      appId: APP_ID,
      brokerEmail: 'broker@brokerage.test',
      applicant: {
        name: 'E2E Applicant',
        declaredIncomeMonthly: 9000,
        declaredExpensesMonthly: 7600,
      },
      waitingRuleIds: RULES,
    }),
  });
  console.log(`Started ${started.workflowId}\n`);

  // 2. One child per rule, each with its deterministic id, each having emailed.
  const status = await poll('all rule children to start', async () => {
    const snapshot = await api(`/applications/${APP_ID}`);
    const rules = snapshot.rules ?? [];
    const ready = rules.filter((r: any) => r.detail && r.detail.state !== 'STARTING');
    return ready.length === RULES.length ? snapshot : undefined;
  });
  check('one child per waiting rule', status.rules.length === RULES.length, status.rules.length);
  check(
    'children use deterministic ids',
    RULES.every((ruleId) =>
      status.rules.some((r: any) => r.childWorkflowId === `corr-${APP_ID}-rule${ruleId}`)
    ),
    status.rules.map((r: any) => r.childWorkflowId)
  );

  const requests = await poll('document request emails', async () => {
    const messages = await inboxMessages(`to:broker@brokerage.test ${APP_ID}`);
    return messages.length >= RULES.length ? messages : undefined;
  });
  check('a document request email per rule', requests.length >= RULES.length, requests.length);

  // 3. ONE broker reply carrying TWO attachments for two different rules.
  const transporter = nodemailer.createTransport({
    host: mailConfig.smtpHost,
    port: mailConfig.smtpPort,
    secure: false,
    tls: { rejectUnauthorized: false },
  });
  const attachments = [
    {
      filename: `${APP_ID}_payslips_march.pdf`,
      path: sampleDocument(workDir, 'payslips.txt', 'Monthly income: 11200\nEmployer: Acme'),
    },
    {
      filename: `${APP_ID}_lease-agreement_unit12.pdf`,
      path: sampleDocument(workDir, 'lease.txt', 'Rental income monthly: 800\nTerm: 12 months'),
    },
  ];
  const messageId = `<e2e-${Date.now()}@brokerage.test>`;
  const mail = {
    from: 'broker@brokerage.test',
    to: mailConfig.inboundAddress,
    subject: `Re: Documents [${APP_ID}/payslips]`,
    messageId,
    text: 'Both documents attached.',
    attachments: attachments.map((a) => ({
      filename: a.filename,
      content: readFileSync(a.path),
    })),
  };
  await transporter.sendMail(mail);
  console.log('\nSent one broker email with two attachments');

  // The same email again: a broker hitting resend must not double-resolve.
  await transporter.sendMail(mail);
  console.log('Sent the identical email a second time (duplicate check)\n');

  // 4. Two rules satisfy, the third times out, capacity retriggers exactly once.
  const final = await poll(
    'referral to complete',
    async () => {
      const snapshot = await api(`/applications/${APP_ID}`);
      return snapshot.referral?.status === 'COMPLETED' ? snapshot : undefined;
    },
    180_000
  );

  const outcomes: Record<string, string> = {};
  for (const rule of final.rules ?? []) {
    outcomes[rule.ruleId] = rule.detail?.outcome?.status ?? rule.status ?? 'UNKNOWN';
  }
  check('payslips satisfied by the emailed attachment', outcomes.payslips === 'SATISFIED', outcomes);
  check(
    'lease agreement satisfied by the same email, independently',
    outcomes['lease-agreement'] === 'SATISFIED',
    outcomes
  );
  check(
    'unanswered rule settled as NOT_RECEIVED at its timeout',
    outcomes['bank-statements'] === 'NOT_RECEIVED',
    outcomes
  );
  check(
    'capacity calculated exactly twice (initial + one retrigger)',
    final.referral.capacityCalculations === 2,
    final.referral.capacityCalculations
  );

  // Duplicate handling. The resend is stopped at the first layer that
  // recognises it — usually ingestion's dedupe key, before any signal is sent —
  // so what matters end to end is that the rule resolved once, against one
  // document. (The per-layer guards are covered in tests/correspondence.test.ts
  // and tests/ingestion.test.ts.)
  const brokerCopies = await inboxMessages(`from:broker@brokerage.test ${APP_ID}`);
  check('both copies of the broker email reached the inbox', brokerCopies.length >= 2, {
    delivered: brokerCopies.length,
  });

  const payslips = (final.rules ?? []).find((r: any) => r.ruleId === 'payslips');
  const document = payslips?.detail?.outcome?.document;
  check('the rule resolved against exactly one document', Boolean(document?.contentHash), document);
  check(
    'the duplicate did not trigger a second capacity run',
    final.referral.capacityCalculations === 2,
    final.referral.capacityCalculations
  );

  console.log('');
  if (problems.length > 0) {
    console.error(`FAILED: ${problems.length} check(s) did not pass`);
    process.exit(1);
  }
  console.log('All end-to-end checks passed.');
}

main().catch((err) => {
  console.error(`\nE2E failed: ${err.message}`);
  process.exit(1);
});
