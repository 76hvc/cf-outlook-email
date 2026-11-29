// Provider-neutral message access.
//
// Microsoft Graph and Gmail return different shapes for the same concepts
// (from.emailAddress.address vs from.address), so both are normalised here and
// every caller — panel routes, external API, cron push — consumes one shape.

import type { AccountRow, GraphMailMessage } from './types';
import { fetchEmails } from './graph';
import { listGmailMessages } from './gmail';

export interface NormalizedMail {
  id: string;
  subject: string;
  from: { name: string; address: string };
  receivedDateTime: string;
  bodyPreview: string;
  isRead: boolean;
  hasAttachments: boolean;
  body?: { contentType: string; content: string };
}

export interface MailError {
  code: string;
  message: string;
}

export function fromGraph(m: GraphMailMessage): NormalizedMail {
  return {
    id: m.id,
    subject: m.subject ?? '(无主题)',
    from: {
      name: m.from?.emailAddress?.name ?? '',
      address: m.from?.emailAddress?.address ?? '未知',
    },
    receivedDateTime: m.receivedDateTime,
    bodyPreview: m.bodyPreview ?? '',
    isRead: m.isRead,
    hasAttachments: m.hasAttachments,
    ...(m.body ? { body: { contentType: m.body.contentType, content: m.body.content } } : {}),
  };
}

export interface ListOptions {
  folder?: string;
  top?: number;
  skip?: number;
  keyword?: string;
  includeBody?: boolean;
}

// Fetch one page from whichever backend serves the account
export async function listMail(
  acc: Pick<AccountRow, 'provider'>,
  token: string,
  opts: ListOptions
): Promise<{ items: NormalizedMail[]; hasMore: boolean; error?: MailError }> {
  if (acc.provider === 'google') {
    const res = await listGmailMessages(token, opts);
    return {
      items: (res.items ?? []) as NormalizedMail[],
      hasMore: res.hasMore ?? false,
      error: res.error,
    };
  }
  const res = await fetchEmails(token, opts);
  return {
    items: (res.items ?? []).map(fromGraph),
    hasMore: res.hasMore ?? false,
    error: res.error,
  };
}
