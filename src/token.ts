// Provider-aware access-token acquisition.
//
// Every call site (email routes, external API, cron, the "test connection"
// action) used to call the Microsoft helper directly. Gmail needs a different
// endpoint plus a client secret, so the branch lives here once.

import { first } from './db';
import { getAccessToken } from './graph';
import { getGmailAccessToken } from './gmail';
import type { AccountRow, AccountProvider, SettingRow } from './types';

export interface TokenResult {
  token?: string;
  // Microsoft rotates refresh tokens; Google does not, so this is undefined there
  newRefreshToken?: string;
  error?: { code: string; message: string };
}

async function setting(db: D1Database, key: string): Promise<string> {
  const row = await first<SettingRow>(db, 'SELECT value FROM settings WHERE key = ?', [key]);
  return (row?.value ?? '').trim();
}

// Google credentials can be deployment-wide (settings) or per-account (the
// client_id column), which keeps the email----password----client_id----refresh_token
// import format working for Gmail too.
async function googleCredentials(
  db: D1Database,
  acc: Pick<AccountRow, 'client_id'>
): Promise<{ clientId: string; clientSecret: string }> {
  const clientId = (acc.client_id || (await setting(db, 'google_client_id'))).trim();
  const clientSecret = await setting(db, 'google_client_secret');
  return { clientId, clientSecret };
}

export function providerOf(acc: Pick<AccountRow, 'provider'>): AccountProvider {
  return acc.provider === 'google' ? 'google' : 'microsoft';
}

export async function acquireToken(
  db: D1Database,
  acc: Pick<AccountRow, 'client_id' | 'refresh_token' | 'provider'>
): Promise<TokenResult> {
  if (providerOf(acc) === 'google') {
    const { clientId, clientSecret } = await googleCredentials(db, acc);
    const res = await getGmailAccessToken(clientId, clientSecret, acc.refresh_token);
    return { token: res.token, error: res.error };
  }
  const res = await getAccessToken(acc.client_id, acc.refresh_token);
  return { token: res.token, newRefreshToken: res.newRefreshToken, error: res.error };
}
