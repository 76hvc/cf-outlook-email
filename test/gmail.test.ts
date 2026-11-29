import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  parseAddress,
  parseAddressList,
  extractGmailBody,
  getGmailAccessToken,
  listGmailMessages,
  listGmailFolders,
  getGmailMessage,
  trashGmailMessage,
  GMAIL_PAGE_MAX,
} from '../src/gmail';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// Base64url without padding, as Gmail returns it
function b64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('address parsing', () => {
  it('splits "Name <addr>" and bare addresses', () => {
    expect(parseAddress('Alice <alice@example.com>')).toEqual({
      name: 'Alice',
      address: 'alice@example.com',
    });
    expect(parseAddress('"Smith, Bob" <bob@example.com>')).toMatchObject({ address: 'bob@example.com' });
    expect(parseAddress('plain@example.com')).toEqual({ name: '', address: 'plain@example.com' });
    expect(parseAddress('')).toEqual({ name: '', address: '' });
  });

  it('splits a recipient header on commas outside quotes', () => {
    const list = parseAddressList('a@x.com, Bee <b@y.com>');
    expect(list.map((r) => r.address)).toEqual(['a@x.com', 'b@y.com']);
  });
});

describe('body extraction', () => {
  // Gmail nests the interesting parts under multipart/alternative
  it('prefers text/html and decodes base64url', () => {
    const body = extractGmailBody({
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: b64url('plain version') } },
        { mimeType: 'text/html', body: { data: b64url('<b>rich</b> version') } },
      ],
    });
    expect(body).toEqual({ contentType: 'html', content: '<b>rich</b> version' });
  });

  it('falls back to text/plain', () => {
    const body = extractGmailBody({
      mimeType: 'multipart/mixed',
      parts: [{ mimeType: 'text/plain', body: { data: b64url('只有纯文本') } }],
    });
    expect(body).toEqual({ contentType: 'text', content: '只有纯文本' });
  });

  it('returns empty content for a message with no readable part', () => {
    expect(extractGmailBody(undefined)).toEqual({ contentType: 'text', content: '' });
  });
});

describe('token exchange', () => {
  it('posts client_id + secret + refresh_token and returns the access token', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any, init?: any) => {
      calls.push(String(input));
      expect(String(init?.body)).toContain('grant_type=refresh_token');
      expect(String(init?.body)).toContain('client_secret=sec');
      return { ok: true, status: 200, json: async () => ({ access_token: 'at' }) } as any;
    }) as any;

    await expect(getGmailAccessToken('cid', 'sec', 'rt')).resolves.toEqual({ token: 'at' });
    expect(calls[0]).toContain('oauth2.googleapis.com/token');
  });

  it('reports a missing client secret instead of calling Google', async () => {
    globalThis.fetch = vi.fn() as any;
    const res = await getGmailAccessToken('cid', '', 'rt');
    expect(res.token).toBeUndefined();
    expect(res.error?.code).toBe('CONFIG_MISSING');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('surfaces Google errors without echoing token-like strings', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant', error_description: 'Token has been expired ' + 'x'.repeat(60) }),
    })) as any;

    const res = await getGmailAccessToken('cid', 'sec', 'rt');
    expect(res.error?.code).toBe('TOKEN_FAILED');
    expect(res.error?.message).not.toContain('x'.repeat(60));
  });
});

describe('message listing', () => {
  function stubGmail(messages: { id: string }[], meta: Record<string, any>) {
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/messages?')) {
        return { ok: true, status: 200, json: async () => ({ messages }) } as any;
      }
      const id = /\/messages\/([^?]+)/.exec(url)?.[1] ?? '';
      return { ok: true, status: 200, json: async () => meta[id] } as any;
    }) as any;
    return urls;
  }

  const message = (id: string, dateMs: number, extra: Record<string, unknown> = {}) => ({
    id,
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'preview ' + id,
    internalDate: String(dateMs),
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'Subject', value: 'subject ' + id },
        { name: 'From', value: 'Sender <s@x.com>' },
      ],
    },
    ...extra,
  });

  it('maps metadata into the panel shape', async () => {
    stubGmail([{ id: 'm1' }], { m1: message('m1', 1700000000000) });
    const res = await listGmailMessages('tok', { folder: 'inbox', top: 5 });

    expect(res.error).toBeUndefined();
    expect(res.items).toHaveLength(1);
    expect(res.items![0]).toMatchObject({
      id: 'm1',
      subject: 'subject m1',
      from: { name: 'Sender', address: 's@x.com' },
      bodyPreview: 'preview m1',
      isRead: false, // UNREAD present
      hasAttachments: false,
    });
    expect(res.items![0].receivedDateTime).toBe(new Date(1700000000000).toISOString());
  });

  it('caps the page size to stay inside the subrequest budget', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => ({ id: 'm' + i }));
    const meta = Object.fromEntries(ids.map((m, i) => [m.id, message(m.id, 1700000000000 + i)]));
    const urls = stubGmail(ids, meta);

    const res = await listGmailMessages('tok', { folder: 'inbox', top: 50 });
    expect(res.items!.length).toBeLessThanOrEqual(GMAIL_PAGE_MAX);
    // 1 list + one metadata call per message
    expect(urls.filter((u) => u.includes('format=metadata')).length).toBeLessThanOrEqual(GMAIL_PAGE_MAX);
  });

  it('uses one query for the merged view instead of two listings', async () => {
    const urls = stubGmail([], {});
    await listGmailMessages('tok', { folder: 'all', top: 5 });
    expect(urls).toHaveLength(1);
    // URLSearchParams encodes the space as "+", which Gmail reads as a separator
    expect(decodeURIComponent(urls[0])).toMatch(/q=\{in:inbox[+ ]in:spam\}/);
  });

  it('asks for full bodies only when requested', async () => {
    const urls = stubGmail([{ id: 'm1' }], { m1: message('m1', 1700000000000, { payload: {
      mimeType: 'text/plain',
      headers: [{ name: 'Subject', value: 's' }, { name: 'From', value: 'a@b.c' }],
      body: { data: b64url('full body') },
    } }) });

    const plain = await listGmailMessages('tok', { folder: 'inbox', top: 1 });
    expect(plain.items![0].body).toBeUndefined();

    urls.length = 0;
    const withBody = await listGmailMessages('tok', { folder: 'inbox', top: 1, includeBody: true });
    expect(urls.some((u) => u.includes('format=full'))).toBe(true);
    expect(withBody.items![0].body?.content).toBe('full body');
  });

  it('detects attachments from the part tree', async () => {
    stubGmail([{ id: 'm1' }], {
      m1: message('m1', 1700000000000, {
        payload: {
          mimeType: 'multipart/mixed',
          headers: [{ name: 'Subject', value: 's' }, { name: 'From', value: 'a@b.c' }],
          parts: [{ mimeType: 'application/pdf', filename: 'a.pdf', body: { attachmentId: 'att1', size: 10 } }],
        },
      }),
    });
    const res = await listGmailMessages('tok', { folder: 'inbox', top: 1 });
    expect(res.items![0].hasAttachments).toBe(true);
  });

  it('maps our folder names onto Gmail labels', async () => {
    const urls = stubGmail([], {});
    await listGmailMessages('tok', { folder: 'junkemail', top: 5 });
    expect(decodeURIComponent(urls[0])).toContain('labelIds=SPAM');
  });
});

describe('message detail', () => {
  it('returns body, to and cc', async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('format=full')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm1',
            labelIds: ['INBOX'],
            snippet: 'snip',
            internalDate: '1700000000000',
            payload: {
              mimeType: 'multipart/alternative',
              headers: [
                { name: 'Subject', value: 'hi' },
                { name: 'From', value: 'a@x.com' },
                { name: 'To', value: 'b@y.com, c@z.com' },
                { name: 'Cc', value: 'd@w.com' },
              ],
              parts: [{ mimeType: 'text/html', body: { data: b64url('<p>hi</p>') } }],
            },
          }),
        } as any;
      }
      return { ok: false, status: 500, json: async () => ({}) } as any;
    }) as any;

    const res = await getGmailMessage('tok', 'm1');
    expect(res.item!.body).toEqual({ contentType: 'html', content: '<p>hi</p>' });
    expect(res.item!.to!.map((r) => r.address)).toEqual(['b@y.com', 'c@z.com']);
    expect(res.item!.cc!.map((r) => r.address)).toEqual(['d@w.com']);
    expect(res.item!.isRead).toBe(true);
  });
});

describe('trash', () => {
  it('posts to the trash endpoint', async () => {
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      urls.push(String(input));
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any;

    await expect(trashGmailMessage('tok', 'm1')).resolves.toEqual({ ok: true });
    expect(urls[0]).toContain('/messages/m1/trash');
  });

  it('reports a missing message', async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })) as any;
    const res = await trashGmailMessage('tok', 'gone');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('NOT_FOUND');
  });
});

describe('folder listing', () => {
  it('translates system labels and keeps user labels with depth', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        labels: [
          { id: 'INBOX', name: 'Inbox', type: 'system', messagesTotal: 10, messagesUnread: 3 },
          { id: 'SPAM', name: 'Spam', type: 'system', messagesTotal: 4, messagesUnread: 4 },
          { id: 'TRASH', name: 'Trash', type: 'system', messagesTotal: 0 },
          { id: 'Label_1', name: 'Work/Reports', type: 'user', messagesTotal: 2 },
        ],
      }),
    })) as any;

    const res = await listGmailFolders('tok');
    const byId = Object.fromEntries((res.items ?? []).map((f) => [f.id, f]));

    expect(byId['INBOX']).toMatchObject({ name: '收件箱', total: 10, unread: 3, wellKnown: 'inbox' });
    expect(byId['SPAM']).toMatchObject({ name: '垃圾箱', wellKnown: 'junkemail' });
    expect(byId['Label_1']).toMatchObject({ name: 'Work/Reports', depth: 1, wellKnown: null });
    // System labels come first, in mail-client order
    expect((res.items ?? [])[0].id).toBe('INBOX');
  });
});
