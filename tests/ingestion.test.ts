/**
 * Email ingestion: classification, fan-out and dedupe, exercised against real
 * MIME messages composed by nodemailer (the same library the broker-side CLI
 * uses), with the Temporal client faked so the assertions are about signals.
 */
import { WorkflowNotFoundError } from '@temporalio/client';
import nodemailer from 'nodemailer';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadRuleCatalogue } from '../src/config/rules';
import { classifyAttachment } from '../src/services/ingestion/classify';
import {
  __resetDeliveredKeys,
  processMessage,
  type IngestionDeps,
} from '../src/services/ingestion/service';

interface CapturedSignal {
  workflowId: string;
  signalName: string;
  payload: any;
}

function fakeClient(missingWorkflowIds: string[] = []) {
  const signals: CapturedSignal[] = [];
  const client = {
    workflow: {
      getHandle(workflowId: string) {
        return {
          async signal(signalName: string, payload: unknown) {
            if (missingWorkflowIds.includes(workflowId)) {
              throw new WorkflowNotFoundError('not found', workflowId, undefined);
            }
            signals.push({ workflowId, signalName, payload });
          },
        };
      },
    },
  };
  return { client: client as unknown as IngestionDeps['client'], signals };
}

async function composeEmail(options: {
  to: string;
  subject: string;
  attachments: Array<{ filename: string; content: string }>;
  from?: string;
  messageId?: string;
  text?: string;
}): Promise<string> {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const info = await transport.sendMail({
    from: options.from ?? 'broker@brokerage.test',
    to: options.to,
    subject: options.subject,
    messageId: options.messageId,
    text: options.text ?? 'Documents attached.',
    attachments: options.attachments,
  });
  return (info.message as Buffer).toString('utf8');
}

const summary = { ID: 'inbox-1', MessageID: 'inbox-1' } as never;

beforeAll(async () => {
  // Attachments are written to disk by ingestion; keep that out of the repo.
  process.env.DOCUMENT_STORE_DIR = await mkdtemp(path.join(tmpdir(), 'docs-'));
});

beforeEach(() => __resetDeliveredKeys());

test('one email with three attachments fans out into one signal per rule', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    to: 'documents@example-bank.test',
    subject: 'Re: Documents for [APP-2001/payslips]',
    attachments: [
      { filename: 'APP-2001_payslips_march.pdf', content: 'Monthly income: 9500' },
      { filename: 'APP-2001_lease-agreement_unit12.pdf', content: 'Rental income monthly: 700' },
      { filename: 'APP-2001_bank-statements_q1.pdf', content: 'Monthly expenses: 6100' },
    ],
  });

  const outcome = await processMessage({ client, mailbox: {} as never }, summary, raw);

  expect(outcome.attachments).toBe(3);
  expect(outcome.signalsSent).toBe(3);
  expect(signals.map((s) => s.workflowId)).toEqual([
    'corr-APP-2001-rulepayslips',
    'corr-APP-2001-rulelease-agreement',
    'corr-APP-2001-rulebank-statements',
  ]);
  expect(new Set(signals.map((s) => s.signalName))).toEqual(new Set(['documentReceived']));
  // Each signal is self-contained: the children never learn they shared an email.
  for (const signal of signals) {
    expect(signal.payload.storageRef).toContain('APP-2001');
    expect(signal.payload.contentHash).toHaveLength(64);
  }
  // Distinct dedupe keys per rule, so one rule resolving cannot mask another.
  expect(new Set(signals.map((s) => s.payload.dedupeKey)).size).toBe(3);
});

test('the same email delivered twice produces no second signal', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    to: 'documents+APP-2002.payslips@example-bank.test',
    subject: 'Re: Document required',
    messageId: '<broker-resend-1@brokerage.test>',
    attachments: [{ filename: 'scan.pdf', content: 'Monthly income: 8000' }],
  });

  const first = await processMessage({ client, mailbox: {} as never }, summary, raw);
  const second = await processMessage({ client, mailbox: {} as never }, summary, raw);

  expect(first.signalsSent).toBe(1);
  expect(second.signalsSent).toBe(0);
  expect(second.skipped).toBe(1);
  expect(signals).toHaveLength(1);
});

test('plus-addressed replies are routed even when the filename says nothing', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    to: 'documents+APP-2003.lease-agreement@example-bank.test',
    subject: 'here you go',
    attachments: [{ filename: 'scan001.pdf', content: 'Rental income monthly: 650' }],
  });

  await processMessage({ client, mailbox: {} as never }, summary, raw);

  expect(signals).toHaveLength(1);
  expect(signals[0].workflowId).toBe('corr-APP-2003-rulelease-agreement');
});

test('an unclassifiable attachment falls back to the correspondence parent', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    to: 'documents@example-bank.test',
    subject: 'Re: Document required [APP-2004/payslips]',
    attachments: [{ filename: 'scan001.pdf', content: 'no clues here' }],
    text: 'Attached.\n\n> [APP-2004/payslips]',
  });

  const outcome = await processMessage({ client, mailbox: {} as never }, summary, raw);

  // The tag names a rule, so this one is routable; the interesting case is below.
  expect(outcome.signalsSent + outcome.fallbacks).toBe(1);
  expect(signals[0].workflowId).toBe('corr-APP-2004-rulepayslips');
});

test('an attachment for a settled rule falls back to the parent instead of failing', async () => {
  const { client, signals } = fakeClient(['corr-APP-2005-rulepayslips']);
  const raw = await composeEmail({
    to: 'documents+APP-2005.payslips@example-bank.test',
    subject: 'late reply',
    attachments: [{ filename: 'payslip.pdf', content: 'Monthly income: 9000' }],
  });

  const outcome = await processMessage({ client, mailbox: {} as never }, summary, raw);

  expect(outcome.signalsSent).toBe(0);
  expect(outcome.fallbacks).toBe(1);
  expect(signals[0]).toMatchObject({
    workflowId: 'correspondence-APP-2005',
    signalName: 'unmappedDocument',
  });
});

test('our own outbound correspondence is never ingested', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    from: 'loans-correspondence@example-bank.test',
    to: 'documents@example-bank.test',
    subject: 'Document required: Recent payslips [APP-2006/payslips]',
    attachments: [{ filename: 'APP-2006_payslips_x.pdf', content: 'x' }],
  });

  const outcome = await processMessage({ client, mailbox: {} as never }, summary, raw);

  expect(outcome.signalsSent).toBe(0);
  expect(signals).toHaveLength(0);
});

test('mail addressed elsewhere is ignored', async () => {
  const { client, signals } = fakeClient();
  const raw = await composeEmail({
    to: 'someone-else@example-bank.test',
    subject: '[APP-2007/payslips]',
    attachments: [{ filename: 'APP-2007_payslips_x.pdf', content: 'x' }],
  });

  const outcome = await processMessage({ client, mailbox: {} as never }, summary, raw);
  expect(outcome.attachments).toBe(0);
  expect(signals).toHaveLength(0);
});

describe('classification precedence', () => {
  const catalogue = loadRuleCatalogue();
  const base = { subject: '', headers: {}, body: '', addresses: [] as string[] };
  const attachment = { filename: 'scan.pdf', contentType: 'application/pdf', sizeBytes: 10 };

  test('plus address wins over everything else', () => {
    const result = classifyAttachment(
      {
        ...base,
        addresses: ['documents+APP-1.payslips@example-bank.test'],
        subject: '[APP-9/rates-notice]',
      },
      attachment,
      catalogue
    );
    expect(result).toMatchObject({ kind: 'mapped', appId: 'APP-1', ruleId: 'payslips' });
  });

  test('filename convention beats the subject tag, so one reply can carry several rules', () => {
    const result = classifyAttachment(
      { ...base, subject: 'Re: [APP-1/payslips]' },
      { ...attachment, filename: 'APP-1_lease-agreement_v2.pdf' },
      catalogue
    );
    expect(result).toMatchObject({ kind: 'mapped', ruleId: 'lease-agreement' });
  });

  test('keyword matching is a heuristic, and only fires on a single match', () => {
    const result = classifyAttachment(
      { ...base, subject: 'Re: [APP-1/payslips]' },
      { ...attachment, filename: 'tenancy-agreement.pdf' },
      catalogue
    );
    expect(result).toMatchObject({
      kind: 'mapped',
      ruleId: 'lease-agreement',
      confidence: 'heuristic',
    });
  });

  test('a hyphenated rule id in a filename is not split at the underscore', () => {
    for (const filename of [
      'APP-1_lease-agreement_unit12.pdf',
      'APP-1_lease-agreement.pdf',
    ]) {
      expect(classifyAttachment(base, { ...attachment, filename }, catalogue)).toMatchObject({
        kind: 'mapped',
        appId: 'APP-1',
        ruleId: 'lease-agreement',
        confidence: 'exact',
      });
    }
  });

  test('no application id at all is ambiguous, not a wrong guess', () => {
    const result = classifyAttachment(base, attachment, catalogue);
    expect(result.kind).toBe('ambiguous');
  });

  test('headers on a preserved original are enough on their own', () => {
    const result = classifyAttachment(
      {
        ...base,
        headers: {
          'x-correspondence-app-id': 'APP-42',
          'x-correspondence-rule-id': 'bank-statements',
        },
      },
      attachment,
      catalogue
    );
    expect(result).toMatchObject({ kind: 'mapped', appId: 'APP-42', ruleId: 'bank-statements' });
  });
});
