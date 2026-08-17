/**
 * Client for the fake inbox (Mailpit) REST API.
 *
 * Mailpit stands in for whatever the real inbound channel is (an IMAP mailbox,
 * an SES→S3→SNS pipeline, a broker portal webhook). Everything downstream of
 * `fetchUnprocessed` works on parsed MIME, so swapping the source means
 * replacing this file only.
 */
import { inboxConfig } from '../../config/env';

export interface InboxMessageSummary {
  ID: string;
  MessageID: string;
  Read: boolean;
  Subject: string;
  To: Array<{ Name: string; Address: string }>;
  Cc?: Array<{ Name: string; Address: string }>;
  ReplyTo?: Array<{ Name: string; Address: string }>;
  From: { Name: string; Address: string };
  Created: string;
  Attachments: number;
}

export class MailboxClient {
  constructor(
    private readonly baseUrl = inboxConfig.apiBaseUrl,
    private readonly auth = inboxConfig.username
      ? Buffer.from(`${inboxConfig.username}:${inboxConfig.password ?? ''}`).toString('base64')
      : undefined
  ) {}

  private headers(): Record<string, string> {
    return this.auth ? { Authorization: `Basic ${this.auth}` } : {};
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init?.headers ?? {}) },
    });
    if (!response.ok) {
      throw new Error(`Mailbox API ${path} failed: ${response.status} ${response.statusText}`);
    }
    return response;
  }

  /** Unread messages, oldest first, so ingestion processes in arrival order. */
  async listUnread(limit = 50): Promise<InboxMessageSummary[]> {
    const response = await this.request(
      `/api/v1/search?query=${encodeURIComponent('is:unread')}&limit=${limit}`
    );
    const body = (await response.json()) as { messages?: InboxMessageSummary[] };
    return (body.messages ?? []).slice().reverse();
  }

  /** Raw RFC822 source — parsed with mailparser so we see real MIME, not a summary. */
  async fetchRaw(id: string): Promise<string> {
    const response = await this.request(`/api/v1/message/${encodeURIComponent(id)}/raw`);
    return response.text();
  }

  async markRead(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.request('/api/v1/messages', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ IDs: ids, Read: true }),
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.request('/api/v1/info');
      return true;
    } catch {
      return false;
    }
  }
}
