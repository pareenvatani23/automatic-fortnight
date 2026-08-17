/**
 * Outbound email activities.
 *
 * Idempotency: Temporal retries an activity whose completion was not recorded
 * before the worker died, so "send email" can run twice for one logical send.
 * Every send carries an `X-Correspondence-Idempotency-Key` derived from
 * (appId, ruleId, purpose, attempt-independent sequence). A real relay
 * (SES/SendGrid) dedupes on that header; here we additionally keep a local
 * sent-key set so a retry inside the same worker is a no-op, and the key is
 * visible in the message so duplicates are identifiable downstream.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import { log } from '@temporalio/activity';
import { mailConfig } from '../config/env';

export interface SendDocumentRequestInput {
  appId: string;
  ruleId: string;
  ruleName: string;
  docType: string;
  brokerEmail: string;
  correspondenceId: string;
  deadlineAt: string;
  /** 'request' for the initial ask, 'reminder-N' for nudges, 'clarify' at timeout. */
  purpose: string;
}

export interface SendResult {
  messageId: string;
  idempotencyKey: string;
  deduplicated: boolean;
}

let transporter: Transporter | undefined;

function getTransporter(): Transporter {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: mailConfig.smtpHost,
      port: mailConfig.smtpPort,
      secure: false,
      // Mailpit and most dev relays accept unauthenticated submission.
      auth: mailConfig.smtpUser
        ? { user: mailConfig.smtpUser, pass: mailConfig.smtpPassword }
        : undefined,
      tls: { rejectUnauthorized: false },
    });
  }
  return transporter;
}

/** Process-local record of sends, keyed by idempotency key. */
const sentKeys = new Map<string, string>();

export function idempotencyKeyFor(input: SendDocumentRequestInput): string {
  return `${input.appId}:${input.ruleId}:${input.purpose}`;
}

/**
 * Reply-To carries the routing hint. Brokers reply to the address they were
 * mailed from, so plus-addressing the reply-to gives ingestion an unambiguous
 * (appId, ruleId) mapping even when the attachment filename is useless.
 */
export function replyToAddress(appId: string, ruleId: string): string {
  const [local, domain] = mailConfig.inboundAddress.split('@');
  return `${local}+${appId}.${ruleId}@${domain}`;
}

export async function sendDocumentRequestEmail(
  input: SendDocumentRequestInput
): Promise<SendResult> {
  const idempotencyKey = idempotencyKeyFor(input);
  const existing = sentKeys.get(idempotencyKey);
  if (existing) {
    log.info('Skipping duplicate send', { idempotencyKey });
    return { messageId: existing, idempotencyKey, deduplicated: true };
  }

  const subject = subjectFor(input);
  const info = await getTransporter().sendMail({
    from: mailConfig.from,
    to: input.brokerEmail,
    replyTo: replyToAddress(input.appId, input.ruleId),
    subject,
    text: bodyFor(input),
    headers: {
      'X-Correspondence-Idempotency-Key': idempotencyKey,
      'X-Correspondence-App-Id': input.appId,
      'X-Correspondence-Rule-Id': input.ruleId,
      'X-Correspondence-Id': input.correspondenceId,
    },
  });

  sentKeys.set(idempotencyKey, info.messageId);
  log.info('Sent correspondence email', {
    idempotencyKey,
    messageId: info.messageId,
    to: input.brokerEmail,
  });
  return { messageId: info.messageId, idempotencyKey, deduplicated: false };
}

function subjectFor(input: SendDocumentRequestInput): string {
  const tag = `[${input.appId}/${input.ruleId}]`;
  switch (true) {
    case input.purpose.startsWith('reminder'):
      return `Reminder: ${input.ruleName} still outstanding ${tag}`;
    case input.purpose === 'clarify':
      return `No documents received: ${input.ruleName} ${tag}`;
    case input.purpose === 'cancelled':
      return `No longer required: ${input.ruleName} ${tag}`;
    default:
      return `Document required: ${input.ruleName} ${tag}`;
  }
}

function bodyFor(input: SendDocumentRequestInput): string {
  const tag = `[${input.appId}/${input.ruleId}]`;
  if (input.purpose === 'cancelled') {
    return [
      `Application ${input.appId} no longer requires: ${input.ruleName}.`,
      'You can disregard our earlier request. No action is needed.',
      '',
      tag,
    ].join('\n');
  }
  if (input.purpose === 'clarify') {
    return [
      `We did not receive "${input.ruleName}" for application ${input.appId} before the deadline`,
      `(${input.deadlineAt}). The assessment has continued without it.`,
      'If the document is on its way, reply to this email and we will review it manually.',
      '',
      tag,
    ].join('\n');
  }
  const lead = input.purpose.startsWith('reminder')
    ? `This is a reminder that we are still waiting for "${input.ruleName}".`
    : `We need "${input.ruleName}" to complete the assessment of application ${input.appId}.`;
  return [
    lead,
    '',
    `Document type: ${input.docType}`,
    `Please reply to this email with the document attached by ${input.deadlineAt}.`,
    `Name the attachment ${input.appId}_${input.ruleId}_<anything>.pdf so it is routed automatically,`,
    'or simply reply to this message and we will match it from the reply address.',
    '',
    tag,
  ].join('\n');
}

/** Exposed for tests so the process-local dedupe cache can be reset. */
export function __resetSentKeys(): void {
  sentKeys.clear();
}
