/** Environment-driven configuration for the worker and the two services. */
import type { ChildClosePolicy } from '../shared/types';

export const TASK_QUEUE = process.env.TEMPORAL_TASK_QUEUE ?? 'correspondence';

export const temporalConfig = {
  address: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  namespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
  taskQueue: TASK_QUEUE,
};

export const mailConfig = {
  /** SMTP host/port of the outbound relay (Mailpit in dev, a real relay in prod). */
  smtpHost: process.env.SMTP_HOST ?? 'localhost',
  smtpPort: Number(process.env.SMTP_PORT ?? 1025),
  smtpUser: process.env.SMTP_USER,
  smtpPassword: process.env.SMTP_PASSWORD,
  from: process.env.MAIL_FROM ?? 'loans-correspondence@example-bank.test',
  /** Address brokers reply to; ingestion only processes mail sent here. */
  inboundAddress: process.env.MAIL_INBOUND_ADDRESS ?? 'documents@example-bank.test',
};

export const inboxConfig = {
  /** Mailpit REST API base URL. */
  apiBaseUrl: process.env.MAILBOX_API_URL ?? 'http://localhost:8025',
  username: process.env.MAILBOX_API_USER,
  password: process.env.MAILBOX_API_PASSWORD,
  pollIntervalMs: Number(process.env.INGESTION_POLL_INTERVAL_MS ?? 5000),
};

export const storageConfig = {
  /** Where ingestion writes attachment bytes; workflows only ever see the reference. */
  documentDir: process.env.DOCUMENT_STORE_DIR ?? '/tmp/correspondence-documents',
};

export const apiConfig = {
  port: Number(process.env.API_PORT ?? 3000),
};

/**
 * How children are treated when the correspondence workflow closes.
 * REQUEST_CANCEL lets children run their cleanup (final "we no longer need this"
 * email); TERMINATE is immediate and is the right choice where a withdrawn
 * application must stop all outbound contact instantly.
 *
 * Resolved by the *starter*, not inside the workflow — workflow code must not
 * read the environment, and a policy change must not alter replay of a run that
 * already started.
 */
export function parentClosePolicyFromEnv(): ChildClosePolicy {
  const raw = (process.env.CHILD_PARENT_CLOSE_POLICY ?? 'REQUEST_CANCEL').toUpperCase();
  return raw === 'TERMINATE' || raw === 'ABANDON' ? raw : 'REQUEST_CANCEL';
}
