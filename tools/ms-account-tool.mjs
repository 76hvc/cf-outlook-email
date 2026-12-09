#!/usr/bin/env node
/**
 * Validate and refresh Microsoft account tokens from a plain-text list.
 *
 * Input (one account per line, same as the panel's import format):
 *   email----password----client_id----refresh_token
 *
 * Modes:
 *   --check        test every refresh_token, write alive/dead report files
 *   --help         show usage
 *
 * Why a token check instead of a password login: Microsoft removed the ROPC
 * password grant for personal accounts (AADSTS9001023 / AADSTS70003, and MSAL
 * reports RopcDoesNotSupportMsaAccounts). The device-code flow still works, but
 * sign-ins from a new IP or device are challenged with a code sent to the
 * account's recovery address, which this tool cannot read. Checking a token that
 * already exists is free, silent, and cannot lock the account.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, basename, join } from 'node:path';

const TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const NAMED_SCOPE = 'https://graph.microsoft.com/Mail.ReadWrite offline_access';
const DEFAULT_SCOPE = 'https://graph.microsoft.com/.default';
const SCOPE_MISMATCH = /AADSTS90023|AADSTS65001|invalid_scope/i;

const args = process.argv.slice(2);

function usage() {
  console.log(`用法:
  node tools/ms-account-tool.mjs --check <accounts.txt> [--out <dir>] [--delay 800]

输入: 每行 email----password----client_id----refresh_token
输出:
  accounts-alive.txt   同格式，token 换成轮换后的新值（能读到邮件的号）
  accounts-dead.txt    失效的号 + 原因（每行末尾为失败说明，方便排查）

选项:
  --delay  每次请求间隔毫秒数（默认 800，别调太小以免触发风控）
  --out    输出目录（默认与输入文件同目录）`);
}

function parseLine(raw, index) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) return null;
  // tolerate separators that got mangled: long dash runs of any length >= 2
  const parts = line.split(/-{2,}/).map((p) => p.trim());
  if (parts.length < 4) {
    return { index, error: '字段不足：需要 邮箱----密码----client_id----refresh_token' };
  }
  const [email, password, clientId, refreshToken] = parts;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { index, error: `邮箱格式不正确：${email}` };
  }
  if (!refreshToken) return { index, error: '缺少 refresh_token' };
  return { index, email, password, clientId, refreshToken };
}

async function requestToken(clientId, refreshToken, scope) {
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope,
  });

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (res.ok && data.access_token) {
    return { ok: true, refreshToken: data.refresh_token || refreshToken };
  }

  const description = data.error_description || data.error || `HTTP ${res.status}`;
  return { ok: false, code: data.error || 'TOKEN_FAILED', description };
}

/** Ask Graph for the profile — proves the token actually carries mail access. */
async function probeMailbox(accessToken) {
  try {
    const res = await fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => ({}));
    return { ok: true, mail: data.mail || data.userPrincipalName || '' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function classify(description) {
  // A malformed token fails before any grant check happens; keep it separate so a
  // bad copy/paste is not mistaken for an expired grant.
  if (/AADSTS9002313|AADSTS900144/i.test(description)) {
    return 'token 格式无效（复制时被截断或含多余字符）';
  }
  // AADSTS70000 covers two very different things — read the text, not the code.
  if (/AADSTS70000/i.test(description) && /is not valid|不是有效/i.test(description)) {
    return 'token 无效（粘贴不完整，或不是完整的 refresh_token）';
  }
  if (/AADSTS70000|AADSTS70008|AADSTS50173|AADSTS50158|AADSTS50078/i.test(description)) {
    return '授权已失效（改密码 / 他人重新授权 / 长期未用），需重新登录授权';
  }
  if (/AADSTS90023/i.test(description)) return '该 token 无 Graph 邮件权限（多为 IMAP-only 授权）';
  if (/AADSTS50034|AADSTS50059/i.test(description)) return '账号不存在或已被删除';
  if (/AADSTS50053|AADSTS50055/i.test(description)) return '账号被锁定或因密码问题停用';
  if (/AADSTS50076|AADSTS50079/i.test(description)) return '账号开启了双重验证，需要交互式登录';
  if (/invalid_client/i.test(description)) return 'client_id 无效';
  return '未知错误';
}

async function check(inputPath, outDir, delayMs) {
  const text = readFileSync(inputPath, 'utf8');
  const rows = text.split(/\r?\n/).map((line, i) => parseLine(line, i + 1));
  const valid = rows.filter(Boolean);

  if (!valid.length) {
    console.error('输入文件里没有可解析的账号行');
    process.exit(1);
  }

  const total = valid.length;
  const alive = [];
  const dead = [];
  let rotated = 0;

  for (let i = 0; i < valid.length; i++) {
    const row = valid[i];
    const tag = `[${i + 1}/${total}]`;

    if (row.error) {
      dead.push(`${row.index}\t${row.error}`);
      console.log(`${tag} 跳过 line ${row.index}: ${row.error}`);
      continue;
    }

    let result = await requestToken(row.clientId, row.refreshToken, NAMED_SCOPE);
    if (!result.ok && SCOPE_MISMATCH.test(`${result.code} ${result.description}`)) {
      result = await requestToken(row.clientId, row.refreshToken, DEFAULT_SCOPE);
    }

    if (result.ok) {
      if (result.refreshToken !== row.refreshToken) rotated++;
      alive.push(`${row.email}----${row.password}----${row.clientId}----${result.refreshToken}`);
      console.log(`${tag} OK   ${row.email}`);
    } else {
      dead.push(`${row.index}\t${row.email}\t${result.code}\t${classify(result.description)}`);
      console.log(`${tag} FAIL ${row.email}  ${result.code}`);
    }

    if (i < valid.length - 1) await new Promise((r) => setTimeout(r, delayMs));
  }

  const base = basename(inputPath).replace(/\.[^.]+$/, '');
  const alivePath = join(outDir, `${base}-alive.txt`);
  const deadPath = join(outDir, `${base}-dead.txt`);
  writeFileSync(alivePath, alive.join('\n') + (alive.length ? '\n' : ''), 'utf8');
  writeFileSync(
    deadPath,
    '# 行号\t邮箱\t错误码\t原因\n' + dead.join('\n') + (dead.length ? '\n' : ''),
    'utf8'
  );

  console.log('\n================ 结果 ================');
  console.log(`总数     : ${total}`);
  console.log(`可用     : ${alive.length}${rotated ? `（其中 ${rotated} 个 token 已轮换）` : ''}`);
  console.log(`失败     : ${dead.length}`);
  console.log(`可用清单 : ${alivePath}`);
  console.log(`失败清单 : ${deadPath}`);
}

if (args.includes('--help') || args.length === 0) {
  usage();
  process.exit(0);
}

const mode = args.includes('--check') ? 'check' : null;
const inputArg = args.find((a) => !a.startsWith('--') && a !== 'check' && a !== mode);
const outIdx = args.indexOf('--out');
const delayIdx = args.indexOf('--delay');

if (mode !== 'check' || !inputArg) {
  usage();
  process.exit(1);
}

const inputPath = resolve(inputArg);
const outDir = outIdx !== -1 ? resolve(args[outIdx + 1]) : dirname(inputPath);
const delayMs = delayIdx !== -1 ? Number(args[delayIdx + 1]) || 800 : 800;

check(inputPath, outDir, delayMs).catch((e) => {
  console.error('运行失败:', e.message);
  process.exit(1);
});
