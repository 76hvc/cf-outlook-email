#!/usr/bin/env node
// Gets a Google refresh_token for the Gmail integration, using the OAuth client
// JSON downloaded from Google Cloud ("Desktop app" / installed type).
//
// Why a local script: desktop clients may only redirect to loopback
// (http://localhost), so Google's hosted OAuth Playground cannot be used with
// them. This script opens the consent screen, catches the redirect on a local
// port, exchanges the code and prints the refresh_token.
//
// Usage:
//   pnpm run google:token                        # auto-detect client_secret*.json
//   pnpm run google:token -- F:\client_secret_xxx.json
//   pnpm run google:token -- --check             # validate config, print URL, exit

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { exec } from 'node:child_process';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
// Broadest Gmail scope: read, modify (trash) and send. Narrow if you prefer.
const SCOPE = 'https://mail.google.com/';
const PORTS = [8765, 8766, 8767, 8768];
const CHECK_ONLY = process.argv.includes('--check');
// Useful when running this somewhere headless, or when testing the script itself
const NO_OPEN = process.argv.includes('--no-open');

function fail(msg) {
  console.error(`\n[google-token] ${msg}\n`);
  process.exit(1);
}

// Used from inside the request handler: process.exit() while the server is
// closing trips a libuv assertion on Windows, so just mark the exit code and
// let the (now empty) event loop end by itself.
function failLater(msg) {
  console.error(`\n[google-token] ${msg}\n`);
  process.exitCode = 1;
}

function findClientJson() {
  const explicit = process.argv.slice(2).find((a) => !a.startsWith('-'));
  if (explicit) {
    if (!fs.existsSync(explicit)) fail(`找不到文件：${explicit}`);
    return explicit;
  }
  for (const dir of [process.cwd(), path.resolve(process.cwd(), '..')]) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const hit = entries.find((f) => /^client_secret.*\.json$/i.test(f));
    if (hit) return path.join(dir, hit);
  }
  fail('没找到 client_secret*.json，请把文件路径作为参数传进来');
}

function readClient(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`读取 ${file} 失败：${e.message}`);
  }
  // Google wraps the useful fields in "installed" (desktop) or "web"
  const body = raw.installed ?? raw.web ?? raw;
  const kind = raw.installed ? 'desktop (installed)' : raw.web ? 'web' : 'unknown';
  const { client_id: clientId, client_secret: clientSecret, token_uri: tokenUri } = body;
  if (!clientId || !clientSecret) {
    fail('这个 JSON 里没有 client_id / client_secret，确认是 OAuth 客户端凭据文件');
  }
  return {
    kind,
    clientId,
    clientSecret,
    tokenUri: tokenUri || 'https://oauth2.googleapis.com/token',
  };
}

// PKCE: Google requires it for desktop clients and it costs nothing elsewhere
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

function buildAuthUrl(redirectUri) {
  return (
    `${AUTH_URL}?` +
    new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline', // required to get a refresh_token
      prompt: 'consent', // force a refresh_token even on re-authorization
      code_challenge: challenge,
      code_challenge_method: 'S256',
      include_granted_scopes: 'true',
    }).toString()
  );
}

async function exchange(code, redirectUri) {
  const res = await fetch(client.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }).toString(),
  });
  const data = await res.json();
  if (!res.ok || !data.refresh_token) {
    throw new Error(
      `换取 token 失败：${data.error_description || data.error || res.status}\n` +
        '  常见原因：授权时没点「继续/同意」，或该应用已被撤销授权。重新运行即可。'
    );
  }
  return data;
}

// Confirms the token actually works before it is pasted into the panel
async function verify(accessToken) {
  try {
    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const p = await res.json();
    return { email: p.emailAddress, total: p.messagesTotal };
  } catch {
    return null;
  }
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function startServer(portIndex = 0) {
  if (portIndex >= PORTS.length) fail(`${PORTS.join('/')} 都被占用了，关掉占用的程序再试`);
  const port = PORTS[portIndex];
  const redirectUri = `http://localhost:${port}/`;
  const authUrl = buildAuthUrl(redirectUri);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, redirectUri);
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');

    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h2>授权失败</h2><p>${error}</p><p>关掉这个页面，回终端看原因。</p>`);
      server.close();
      failLater(`Google 返回错误：${error}`);
      return;
    }
    if (!code) {
      res.writeHead(404).end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2>授权成功</h2><p>可以关掉这个页面，回到终端继续。</p>');
    server.close();

    let tokens;
    try {
      tokens = await exchange(code, redirectUri);
    } catch (e) {
      failLater(e instanceof Error ? e.message : String(e));
      return;
    }
    const info = await verify(tokens.access_token);

    console.log('\n================ 复制到面板 ================');
    console.log('Client ID     :', client.clientId);
    console.log('Client Secret : 在 JSON 文件里（填到「系统设置」）');
    console.log('Refresh Token :', tokens.refresh_token);
    console.log('===========================================\n');
    if (info) {
      console.log(`[google-token] 已用新 token 验证通过：${info.email}，共 ${info.total} 封邮件`);
    } else {
      console.log('[google-token] token 已拿到，但没能验证（网络或权限问题）');
    }
    console.log('\n[google-token] 下一步：');
    console.log('  1) 面板 → 系统设置 → 填 Google Client ID / Client Secret → 保存');
    console.log('  2) 面板 → 邮箱账号 → 添加账号 → 邮箱类型选 Gmail → 填邮箱 + Refresh Token');
    console.log('  3) 点「测试」通过后，进「邮件查看」确认能读到邮件\n');
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`[google-token] 端口 ${port} 被占用，换一个…`);
      return startServer(portIndex + 1);
    }
    fail(`本地服务器启动失败：${e.message}`);
  });

  server.listen(port, () => {
    console.log(`\n[google-token] 本地回调已启动：${redirectUri}`);
    console.log('[google-token] 正在打开浏览器；没弹出就手动打开下面的链接：\n');
    console.log(authUrl);
    console.log('\n[google-token] 等待授权…（5 分钟超时）');
    console.log('[google-token] 若授权页报 403 org_internal（「只能在所属组织内使用」）：');
    console.log('  Google Auth Platform → 受众(Audience) → 用户类型改成「外部」，并把你的 Gmail 加进测试用户。\n');
    if (!NO_OPEN) openBrowser(authUrl);
  });

  const timer = setTimeout(() => {
    if (server.listening) {
      server.close();
      fail('等待超时（5 分钟）。重新运行即可。');
    }
  }, 5 * 60 * 1000);
  timer.unref?.();
}

// ---- main ----

const file = findClientJson();
const client = readClient(file);

console.log('[google-token] 凭据文件 :', file);
console.log('[google-token] 类型     :', client.kind);
console.log('[google-token] Client ID:', client.clientId);

if (client.kind === 'web') {
  console.log(
    `\n[google-token] 注意：这是 Web 类型客户端，重定向地址必须已登记。\n` +
      `              请先把 http://localhost:${PORTS[0]}/ 加到「已获授权的重定向 URI」。\n`
  );
}

if (CHECK_ONLY) {
  console.log('\n[google-token] 配置有效。授权链接（--check 模式不启动服务器）：\n');
  console.log(buildAuthUrl(`http://localhost:${PORTS[0]}/`));
  console.log('\n[google-token] 去掉 --check 重新运行即可完成授权。\n');
  process.exit(0);
}

startServer();
