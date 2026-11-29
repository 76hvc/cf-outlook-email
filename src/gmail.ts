// Gmail API client.
//
// Returns the same shapes the Microsoft Graph layer returns, so the route
// handlers stay provider-agnostic: they branch once on `account.provider`.
//
// Notable Gmail differences handled here:
//   - OAuth refresh needs a client_secret (Google requirement); it is stored
//     deployment-wide in settings (google_client_id / google_client_secret).
//   - There are labels, not folders. INBOX / SPAM / TRASH are system labels
//     whose id equals the name.
//   - messages.list returns ids only, so display fields need a metadata fetch
//     per message. That is N+1 subrequests, so a page is capped at
//     GMAIL_PAGE_MAX to stay inside the free tier's 50-per-invocation budget.
//   - The merged view uses a single Gmail search query ("{in:inbox in:spam}")
//     instead of two list calls, which keeps the budget intact.
//   - Bodies arrive as base64url MIME parts that have to be walked.

import { maskToken } from './utils/validation';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1';
const GMAIL_PAGE_MAX = 30;

export interface GmailError {
  code: string;
  message: string;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

// A message in the shape the UI/external API already consume
export interface MailItem {
  id: string;
  subject: string;
  from: { name: string; address: string };
  to?: { name: string; address: string }[];
  cc?: { name: string; address: string }[];
  receivedDateTime: string;
  bodyPreview: string;
  isRead: boolean;
  hasAttachments: boolean;
  body?: { contentType: string; content: string };
}

export interface MailFolder {
  id: string;
  name: string;
  total: number;
  unread: number;
  parent: string | null;
  wellKnown: string | null;
  // Only user labels nest (Gmail uses "/" in the name)
  depth?: number;
}

// ---- token ----

export async function getGmailAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string
): Promise<{ token?: string; error?: GmailError }> {
  if (!clientId || !clientSecret) {
    return {
      error: {
        code: 'CONFIG_MISSING',
        message:
          '未配置 Google 凭据：请在「系统设置」填写 Google Client ID 和 Client Secret（Gmail 换 token 必须带 secret）',
      },
    };
  }
  try {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });

    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as Record<string, string>;
      const raw = err.error_description || err.error || `Token request failed with status ${res.status}`;
      return {
        error: {
          code: 'TOKEN_FAILED',
          // Never echo anything that looks like a token
          message: raw.replace(/[A-Za-z0-9_-]{40,}/g, (m) => maskToken(m)),
        },
      };
    }
    const data = (await res.json()) as { access_token?: string };
    if (!data.access_token) return { error: { code: 'TOKEN_FAILED', message: 'Google 未返回 access_token' } };
    // Google does not rotate refresh tokens, so there is never a new one
    return { token: data.access_token };
  } catch (e) {
    return {
      error: {
        code: 'NETWORK_ERROR',
        message: `Network error during token request: ${e instanceof Error ? e.message : 'unknown'}`,
      },
    };
  }
}

// ---- helpers ----

function decodeBase64Url(data: string): string {
  const s = data.replace(/-/g, '+').replace(/_/g, '/');
  const padded = s.length % 4 ? s + '='.repeat(4 - (s.length % 4)) : s;
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function header(part: GmailPart | undefined, name: string): string {
  const found = part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

// "Someone <a@b.c>" -> { name: 'Someone', address: 'a@b.c' }
export function parseAddress(raw: string): { name: string; address: string } {
  if (!raw) return { name: '', address: '' };
  // Strip a trailing "(comment)" and surrounding quotes
  const cleaned = raw.replace(/\([^)]*\)/g, '').trim();
  const m = /^(.*?)<([^>]+)>/.exec(cleaned);
  if (m) {
    return { name: m[1].trim().replace(/^"|"$/g, ''), address: m[2].trim() };
  }
  return { name: '', address: cleaned };
}

export function parseAddressList(raw: string): { name: string; address: string }[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseAddress);
}

function hasAttachmentPart(part: GmailPart | undefined): boolean {
  if (!part) return false;
  if (part.filename && part.body?.attachmentId) return true;
  return (part.parts ?? []).some(hasAttachmentPart);
}

// Walk the MIME tree and prefer text/html, falling back to text/plain
export function extractGmailBody(payload?: GmailPart): { contentType: string; content: string } {
  let html = '';
  let text = '';
  const walk = (p?: GmailPart) => {
    if (!p) return;
    const data = p.body?.data;
    if (data) {
      if (p.mimeType === 'text/html' && !html) html = decodeBase64Url(data);
      else if (p.mimeType === 'text/plain' && !text) text = decodeBase64Url(data);
    }
    (p.parts ?? []).forEach(walk);
  };
  walk(payload);
  if (html) return { contentType: 'html', content: html };
  return { contentType: 'text', content: text };
}

function toItem(msg: GmailMessage, body?: { contentType: string; content: string }): MailItem {
  const date = msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : '';
  return {
    id: msg.id,
    subject: header(msg.payload, 'Subject') || '(无主题)',
    from: parseAddress(header(msg.payload, 'From')),
    receivedDateTime: date,
    bodyPreview: msg.snippet ?? '',
    isRead: !(msg.labelIds ?? []).includes('UNREAD'),
    hasAttachments: hasAttachmentPart(msg.payload),
    ...(body ? { body } : {}),
  };
}

// ---- API calls ----

async function gmailGet<T>(token: string, path: string): Promise<{ data?: T; error?: GmailError }> {
  try {
    const res = await fetch(`${GMAIL_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) return { error: { code: 'UNAUTHORIZED', message: 'Gmail 令牌无效' } };
    if (res.status === 404) return { error: { code: 'NOT_FOUND', message: '资源不存在' } };
    if (!res.ok) return { error: { code: 'GMAIL_ERROR', message: `Gmail 请求失败: ${res.status}` } };
    return { data: (await res.json()) as T };
  } catch (e) {
    return { error: { code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : 'unknown' } };
  }
}

// Map our folder value onto a Gmail query
function folderQuery(folder: string): { labelIds?: string[]; q?: string } {
  switch (folder) {
    case 'inbox':
      return { labelIds: ['INBOX'] };
    case 'junkemail':
      return { labelIds: ['SPAM'] };
    case 'deleteditems':
      return { labelIds: ['TRASH'] };
    case 'all':
      // One query instead of two list calls keeps the subrequest budget intact
      return { q: '{in:inbox in:spam}' };
    default:
      // A label id straight from the folder picker
      return { labelIds: [folder] };
  }
}

export async function listGmailMessages(
  token: string,
  options: { folder?: string; top?: number; skip?: number; keyword?: string; includeBody?: boolean } = {}
): Promise<{ items?: MailItem[]; hasMore?: boolean; error?: GmailError }> {
  const { folder = 'inbox', top = 20, skip = 0, keyword, includeBody = false } = options;
  const limit = Math.min(top, GMAIL_PAGE_MAX);
  // Gmail has no offset: ask for skip+limit rows and slice, like the Graph
  // merged view does.
  const want = Math.min(skip + limit, 100);

  const params = new URLSearchParams({ maxResults: String(want) });
  const { labelIds, q } = folderQuery(folder);
  if (labelIds) for (const id of labelIds) params.append('labelIds', id);
  const query = [q, keyword].filter(Boolean).join(' ');
  if (query) params.set('q', query);

  const list = await gmailGet<{ messages?: { id: string }[]; nextPageToken?: string }>(
    token,
    `/users/me/messages?${params.toString()}`
  );
  if (list.error) return { error: list.error };

  const ids = (list.data?.messages ?? []).map((m) => m.id);
  if (!ids.length) return { items: [], hasMore: false };

  // Display fields need one call per message. Asking for format=full when the
  // caller wants the body costs the same number of subrequests as metadata.
  const format = includeBody ? 'full' : 'metadata';
  const settled = await Promise.all(
    ids.map((id) =>
      gmailGet<GmailMessage>(
        token,
        `/users/me/messages/${id}?format=${format}` +
          '&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date'
      )
    )
  );
  const items = settled
    .filter((r) => r.data)
    .map((r) => {
      const msg = r.data as GmailMessage;
      return toItem(msg, includeBody ? extractGmailBody(msg.payload) : undefined);
    });

  // Gmail returns newest first already; slicing gives the requested window
  const window = items.slice(skip, skip + limit);
  return { items: window, hasMore: items.length > skip + limit };
}

export async function getGmailMessage(
  token: string,
  id: string
): Promise<{ item?: MailItem; error?: GmailError }> {
  const res = await gmailGet<GmailMessage>(token, `/users/me/messages/${id}?format=full`);
  if (res.error) return { error: res.error };
  const msg = res.data as GmailMessage;
  const body = extractGmailBody(msg.payload);
  const item = toItem(msg, body);
  item.to = parseAddressList(header(msg.payload, 'To'));
  item.cc = parseAddressList(header(msg.payload, 'Cc'));
  return { item };
}

export async function trashGmailMessage(
  token: string,
  id: string
): Promise<{ ok: boolean; error?: GmailError }> {
  try {
    const res = await fetch(`${GMAIL_BASE}/users/me/messages/${id}/trash`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) return { ok: true };
    if (res.status === 404) return { ok: false, error: { code: 'NOT_FOUND', message: '邮件不存在' } };
    return { ok: false, error: { code: 'GMAIL_ERROR', message: `删除失败: ${res.status}` } };
  } catch (e) {
    return {
      ok: false,
      error: { code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : 'unknown' },
    };
  }
}

export interface GmailAttachmentMeta {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

function collectAttachments(part: GmailPart | undefined, out: GmailAttachmentMeta[] = []): GmailAttachmentMeta[] {
  if (!part) return out;
  const id = part.body?.attachmentId;
  if (id && part.filename) {
    out.push({
      id,
      name: part.filename,
      contentType: part.mimeType || 'application/octet-stream',
      size: part.body?.size ?? 0,
    });
  }
  (part.parts ?? []).forEach((p) => collectAttachments(p, out));
  return out;
}

export async function listGmailAttachments(
  token: string,
  id: string
): Promise<{ items?: GmailAttachmentMeta[]; error?: GmailError }> {
  const res = await gmailGet<GmailMessage>(token, `/users/me/messages/${id}?format=full`);
  if (res.error) return { error: res.error };
  return { items: collectAttachments((res.data as GmailMessage).payload) };
}

export async function getGmailAttachment(
  token: string,
  messageId: string,
  attachmentId: string
): Promise<{ attachment?: { name: string; contentType: string; size: number; base64: string }; error?: GmailError }> {
  // The attachment name/type live in the message, the bytes in a separate call
  const meta = await listGmailAttachments(token, messageId);
  if (meta.error) return { error: meta.error };
  const found = (meta.items ?? []).find((a) => a.id === attachmentId);

  const res = await gmailGet<{ data?: string; size?: number }>(
    token,
    `/users/me/messages/${messageId}/attachments/${attachmentId}`
  );
  if (res.error) return { error: res.error };
  if (!res.data?.data) return { error: { code: 'NOT_FOUND', message: '附件不存在' } };

  // Gmail returns base64url; Response() wants standard base64
  const base64 = res.data.data.replace(/-/g, '+').replace(/_/g, '/');
  return {
    attachment: {
      name: found?.name ?? 'attachment',
      contentType: found?.contentType ?? 'application/octet-stream',
      size: found?.size ?? res.data.size ?? 0,
      base64,
    },
  };
}

// System labels we surface as the familiar folders
const SYSTEM_LABELS: Record<string, string> = {
  INBOX: '收件箱',
  SPAM: '垃圾箱',
  TRASH: '已删除',
  SENT: '已发送邮件',
  DRAFT: '草稿',
  STARRED: '已加星标',
  IMPORTANT: '重要',
};

const SYSTEM_WELL_KNOWN: Record<string, string> = {
  INBOX: 'inbox',
  SPAM: 'junkemail',
  TRASH: 'deleteditems',
  SENT: 'sentitems',
  DRAFT: 'drafts',
};

export async function listGmailFolders(
  token: string
): Promise<{ items?: MailFolder[]; error?: GmailError }> {
  const res = await gmailGet<{
    labels?: { id: string; name: string; type?: string; messagesTotal?: number; messagesUnread?: number }[];
  }>(token, '/users/me/labels');
  if (res.error) return { error: res.error };

  const labels = res.data?.labels ?? [];
  const system = labels.filter((l) => l.type === 'system' && SYSTEM_LABELS[l.id]);
  const user = labels.filter((l) => l.type === 'user');

  const toFolder = (
    l: { id: string; name: string; messagesTotal?: number; messagesUnread?: number },
    depth: number
  ): MailFolder => ({
    id: l.id,
    name: SYSTEM_LABELS[l.id] ?? l.name,
    total: l.messagesTotal ?? 0,
    unread: l.messagesUnread ?? 0,
    parent: null,
    wellKnown: SYSTEM_WELL_KNOWN[l.id] ?? null,
    depth,
  });

  const out: MailFolder[] = [];
  // Keep a mail-client order for the system labels we know
  for (const id of ['INBOX', 'DRAFT', 'SENT', 'TRASH', 'SPAM', 'STARRED', 'IMPORTANT']) {
    const hit = system.find((l) => l.id === id);
    if (hit) out.push(toFolder(hit, 0));
  }
  for (const l of user) {
    out.push(toFolder(l, Math.max(0, l.name.split('/').length - 1)));
  }
  return { items: out };
}

export { GMAIL_PAGE_MAX };
