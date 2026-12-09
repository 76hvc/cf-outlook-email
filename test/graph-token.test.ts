import { describe, it, expect, afterEach, vi } from 'vitest';
import { getAccessToken } from '../src/graph';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// Captures the scope sent on each token request
function stubTokenEndpoint(respond: (scope: string) => any) {
  const scopes: string[] = [];
  globalThis.fetch = vi.fn(async (_input: any, init?: any) => {
    const body = String(init?.body ?? '');
    const scope = decodeURIComponent((/scope=([^&]*)/.exec(body)?.[1] ?? '').replace(/\+/g, ' '));
    scopes.push(scope);
    return respond(scope);
  }) as any;
  return scopes;
}

const ok = (accessToken: string, refresh?: string) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ access_token: accessToken, ...(refresh ? { refresh_token: refresh } : {}) }),
  }) as any;

const fail = (error: string, description: string) =>
  ({
    ok: false,
    status: 400,
    json: async () => ({ error, error_description: description }),
  }) as any;

describe('getAccessToken scopes', () => {
  // AADSTS90023 happens because ".default" asks Entra for "everything granted",
  // which does not match tokens consented with named delegated scopes.
  it('redeems the refresh token with named delegated scopes', async () => {
    const scopes = stubTokenEndpoint(() => ok('at-1'));
    const res = await getAccessToken('cid', 'rt');

    expect(res.token).toBe('at-1');
    expect(scopes[0]).toBe('https://graph.microsoft.com/Mail.ReadWrite offline_access');
    // no fallback attempt when the first one works
    expect(scopes).toHaveLength(1);
  });

  it('returns a rotated refresh token when Microsoft issues one', async () => {
    stubTokenEndpoint(() => ok('at-2', 'rt-new'));
    await expect(getAccessToken('cid', 'rt')).resolves.toMatchObject({
      token: 'at-2',
      newRefreshToken: 'rt-new',
    });
  });

  it('falls back to .default when the named scopes are rejected', async () => {
    const scopes = stubTokenEndpoint((scope) =>
      scope.includes('Mail.ReadWrite') ? fail('invalid_request', 'AADSTS90023: No applicable permissions were found for this user.') : ok('at-3')
    );

    await expect(getAccessToken('cid', 'rt')).resolves.toMatchObject({ token: 'at-3' });
    expect(scopes).toHaveLength(2);
    expect(scopes[1]).toBe('https://graph.microsoft.com/.default');
  });

  it('explains AADSTS90023 when both scope shapes fail', async () => {
    stubTokenEndpoint(() => fail('invalid_request', 'AADSTS90023: No applicable permissions were found for this user.'));

    const res = await getAccessToken('cid', 'rt');
    expect(res.token).toBeUndefined();
    expect(res.error?.code).toBe('SCOPE_MISMATCH');
    expect(res.error?.message).toContain('AADSTS90023');
    // actionable hint for purchased / IMAP-only accounts
    expect(res.error?.message).toContain('重新授权');
  });

  // A dead grant cannot be fixed by changing scope, so it must not trigger the
  // fallback request (shared/purchased accounts hit this constantly).
  it('does not spend a second request on a dead grant', async () => {
    const scopes = stubTokenEndpoint(() =>
      fail('invalid_grant', 'AADSTS70000: The user could not be authenticated as the grant is expired. The user must sign in again.')
    );

    const res = await getAccessToken('cid', 'rt');
    expect(scopes).toHaveLength(1);
    expect(res.error?.code).toBe('GRANT_EXPIRED');
    expect(res.error?.message).toContain('AADSTS70000');
    expect(res.error?.message).toContain('重新授权');
  });

  it('treats a revoked grant the same way', async () => {
    stubTokenEndpoint(() => fail('invalid_grant', 'AADSTS50173: The provided grant has expired due to it being revoked.'));
    const res = await getAccessToken('cid', 'rt');
    expect(res.error?.code).toBe('GRANT_EXPIRED');
  });

  it('still retries once when consent is missing (scope-shaped)', async () => {
    const scopes = stubTokenEndpoint((scope) =>
      scope.includes('Mail.ReadWrite') ? fail('invalid_request', 'AADSTS65001: The user or administrator has not consented to use the application.') : ok('at-9')
    );
    await expect(getAccessToken('cid', 'rt')).resolves.toMatchObject({ token: 'at-9' });
    expect(scopes).toHaveLength(2);
  });

  it('reports network failures without throwing', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('boom');
    }) as any;
    const res = await getAccessToken('cid', 'rt');
    expect(res.error?.code).toBe('NETWORK_ERROR');
  });
});
