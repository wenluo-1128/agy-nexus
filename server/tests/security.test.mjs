import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const loadSecurity = async () => import('../src/security-store.mjs');
const loadApp = async () => import('../src/app.mjs');
const loadAuth = async () => import('../src/auth.mjs');

test('TOTP RFC 6238 generates valid 6-digit codes and rejects wrong codes', async () => {
  const { generateTotpSecret, computeTotp, verifyTotp } = await loadSecurity();
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{26,32}$/);

  const nowMs = 1_750_000_000_000;
  const code = computeTotp(secret, nowMs);
  assert.match(code, /^\d{6}$/);
  assert.equal(verifyTotp(secret, code, { nowMs }), true);
  assert.equal(verifyTotp(secret, code, { nowMs: nowMs + 25_000 }), true); // adjacent step window
  assert.equal(verifyTotp(secret, '000000', { nowMs }), code === '000000');
  assert.equal(verifyTotp(secret, '12ab56', { nowMs }), false);
});

test('SecurityStore persists sessionEpoch revocation, TOTP config, and audit log', async () => {
  const { SecurityStore, generateTotpSecret } = await loadSecurity();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-'));
  try {
    const file = path.join(dir, 'security.json');
    const store = new SecurityStore(file);
    assert.equal(store.getEpoch(), 1);
    assert.equal(store.isTotpEnabled(), false);

    const nextEpoch = store.revokeAllSessions('127.0.0.1', 'manual-panic');
    assert.equal(nextEpoch, 2);

    const secret = generateTotpSecret();
    store.enableTotp(secret, '127.0.0.1');
    assert.equal(store.isTotpEnabled(), true);

    store.recordAudit({ type: 'login.ok', ip: '1.2.3.4', detail: 'admin' });

    const reloaded = new SecurityStore(file);
    assert.equal(reloaded.getEpoch(), 2);
    assert.equal(reloaded.isTotpEnabled(), true);
    assert.equal(reloaded.getTotpSecret(), secret);
    const logs = reloaded.getAuditLog(10);
    assert.ok(logs.length >= 3);
    assert.equal(logs[0].type, 'login.ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyTotpStep prevents replay within 90s window and SecurityStore encrypts TOTP secret at rest with AES-256-GCM', async () => {
  const { SecurityStore, generateTotpSecret, computeTotp, verifyTotpStep } = await loadSecurity();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-enc-'));
  try {
    const secret = generateTotpSecret();
    const nowMs = 1_750_000_020_000;
    const code = computeTotp(secret, nowMs);

    const first = verifyTotpStep(secret, code, { nowMs });
    assert.equal(first.valid, true);
    assert.equal(typeof first.step, 'number');

    // Replaying the same step within the window is rejected
    const replay = verifyTotpStep(secret, code, { nowMs: nowMs + 10_000, lastUsedStep: first.step });
    assert.equal(replay.valid, false);
    assert.equal(replay.step, null);

    // Next 30s window code succeeds
    const nextCode = computeTotp(secret, nowMs + 30_000);
    const nextCheck = verifyTotpStep(secret, nextCode, { nowMs: nowMs + 30_000, lastUsedStep: first.step });
    assert.equal(nextCheck.valid, true);
    assert.ok(nextCheck.step > first.step);

    // AES-256-GCM encryption at rest via HKDF(sessionSecret)
    const file = path.join(dir, 'security.json');
    const sessionSecret = 'super-strong-session-secret-0123456789abcdef';
    const store = new SecurityStore(file, { sessionSecret });
    store.enableTotp(secret, '127.0.0.1', { usedStep: first.step });

    const rawOnDisk = fs.readFileSync(file, 'utf8');
    assert.equal(rawOnDisk.includes(secret), false, 'Plaintext TOTP secret must NOT appear on disk');
    const diskJson = JSON.parse(rawOnDisk);
    assert.ok(typeof diskJson.totpSecretEnc === 'string' && diskJson.totpSecretEnc.startsWith('enc:v1:'));
    assert.equal(diskJson.lastTotpStep, first.step);

    // Reload decrypts seamlessly
    const reloaded = new SecurityStore(file, { sessionSecret });
    assert.equal(reloaded.isTotpEnabled(), true);
    assert.equal(reloaded.getTotpSecret(), secret);
    assert.equal(reloaded.getLastTotpStep(), first.step);

    // JTI revocation persistence & pruning
    const nowSec = Math.floor(Date.now() / 1000);
    reloaded.revokeJti('jti-active', nowSec + 3600);
    reloaded.revokeJti('jti-expired', nowSec - 10);
    assert.equal(reloaded.isJtiRevoked('jti-active'), true);
    assert.equal(reloaded.isJtiRevoked('jti-expired'), false);

    // Legacy plaintext security.json migrates automatically on load
    const legacyFile = path.join(dir, 'legacy-security.json');
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({ sessionEpoch: 3, totpEnabled: true, totpSecret: secret, auditLog: [] }),
      'utf8'
    );
    const migrated = new SecurityStore(legacyFile, { sessionSecret });
    assert.equal(migrated.isTotpEnabled(), true);
    assert.equal(migrated.getTotpSecret(), secret);
    const migratedDisk = fs.readFileSync(legacyFile, 'utf8');
    assert.equal(migratedDisk.includes(secret), false, 'Migrated security.json must not retain plaintext secret');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('App enforces SameSite=Strict, Origin/Sec-Fetch-Site/Content-Type CSRF guard, CSP/HSTS/SVG headers, hardened TOTP, desktop lease, jti logout, and APK auth', async () => {
  const { createApp } = await loadApp();
  const { hashPassword } = await loadAuth();
  const { computeTotp, generateTotpSecret } = await loadSecurity();
  const { default: WebSocket } = await import('ws');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-app-'));
  const publicDir = path.join(tmpDir, 'public');
  const distDir = path.join(tmpDir, 'dist');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>AGY</title>', 'utf8');
  fs.writeFileSync(path.join(publicDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'SECRET_OUTSIDE', 'utf8');
  const apkPath = path.join(distDir, 'AGY-v1.0.0.apk');
  fs.writeFileSync(apkPath, Buffer.from('PK\x03\x04FAKE_APK_BYTES'));
  try {
    fs.symlinkSync(path.join(outsideDir, 'leak.txt'), path.join(publicDir, 'escape.txt'));
  } catch {
    // Windows without symlink privilege skips symlink test gracefully
  }

  const app = createApp({
    username: 'admin',
    passwordHash: hashPassword('Strong#Pass2026'),
    sessionSecret: 'sec-test-secret-0123456789abcdef',
    bridgeToken: 'bridge-tok-0123456789abcdef012345',
    dataDir: tmpDir,
    publicDir,
    apkPath,
    secureCookie: false,
  });

  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  let bridgeWs = null;
  let clientWs = null;

  try {
    // 1. Static headers (CSP, COOP, CORP, Permissions-Policy, SVG sandbox) & traversal guards
    const home = await fetch(`${baseUrl}/`);
    const csp = home.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("worker-src 'self'"));
    assert.ok(csp.includes("manifest-src 'self'"));
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(home.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(home.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.ok((home.headers.get('permissions-policy') || '').includes('microphone=(self)'));

    const svgRes = await fetch(`${baseUrl}/icon.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    const badTraversal = await fetch(`${baseUrl}/..%5Coutside%5Cleak.txt`);
    assert.equal(badTraversal.status, 403);
    if (fs.existsSync(path.join(publicDir, 'escape.txt'))) {
      const symRes = await fetch(`${baseUrl}/escape.txt`);
      assert.equal(symRes.status, 403);
    }

    // 2. Unauthenticated /api/auth/me does NOT leak totpRequired; /api/health hides bridgeOnline for proxied public IP
    const anonMe = await (await fetch(`${baseUrl}/api/auth/me`)).json();
    assert.equal(anonMe.authenticated, false);
    assert.equal('totpRequired' in anonMe, false);

    const proxiedHealth = await (
      await fetch(`${baseUrl}/api/health`, { headers: { 'X-Real-IP': '203.0.113.55' } })
    ).json();
    assert.equal(proxiedHealth.ok, true);
    assert.equal('bridgeOnline' in proxiedHealth, false);

    // Unauthenticated logout does NOT write audit log
    const auditBeforeAnonLogout = app.securityStore.getAuditLog(50).length;
    const anonLogout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
    assert.equal(anonLogout.status, 200);
    assert.equal(app.securityStore.getAuditLog(50).length, auditBeforeAnonLogout);

    // 3. Login sets SameSite=Strict cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026' }),
    });
    assert.equal(loginRes.status, 200);
    const rawCookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(rawCookie.includes('SameSite=Strict'));
    const cookie = rawCookie.split(';')[0];

    // Second independent session to verify cross-session isolation
    const loginResOther = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026' }),
    });
    const otherCookie = (loginResOther.headers.get('set-cookie') || '').split(';')[0];

    // 4. CSRF guards: cross-origin Origin, Sec-Fetch-Site, and non-JSON Content-Type with body
    const evilPost = await fetch(`${baseUrl}/api/security/revoke-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(evilPost.status, 403);

    const evilSecFetch = await fetch(`${baseUrl}/api/desktop/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    });
    assert.equal(evilSecFetch.status, 403);

    const evilContentType = await fetch(`${baseUrl}/api/desktop/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: cookie, Origin: baseUrl },
      body: '{"x":1}',
    });
    assert.equal(evilContentType.status, 415);

    // Malformed URI encoding returns 400
    const badUri = await fetch(`${baseUrl}/api/conversations/%E0%A4%A`, {
      headers: { Cookie: cookie },
    });
    assert.equal(badUri.status, 400);

    // 5. /ws/client requires Origin header; rejects missing Origin with 403
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
            headers: { Cookie: cookie },
          });
          ws.once('open', () => { ws.close(); resolve(); });
          ws.once('error', reject);
        }),
      /403/
    );

    clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    await new Promise((resolve, reject) => {
      clientWs.once('open', resolve);
      clientWs.once('error', reject);
    });

    // 6. Desktop control lease lock endpoints
    const lockInit = await (await fetch(`${baseUrl}/api/desktop/lock-state`, { headers: { Cookie: cookie } })).json();
    assert.equal(lockInit.unlocked, false);

    // Control while locked -> 403 DESKTOP_LOCKED
    const ctrlLocked = await fetch(`${baseUrl}/api/desktop/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ action: 'click', x: 0.5, y: 0.5 }),
    });
    assert.equal(ctrlLocked.status, 403);
    assert.equal((await ctrlLocked.json()).code, 'DESKTOP_LOCKED');

    // Connect bridge to verify desktop.arm & control forwarding & error redaction
    const bridgeReceived = [];
    bridgeWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bridge`, {
      headers: { Authorization: 'Bearer bridge-tok-0123456789abcdef012345' },
    });
    await new Promise((resolve, reject) => {
      bridgeWs.once('open', resolve);
      bridgeWs.once('error', reject);
    });
    bridgeWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      bridgeReceived.push(msg);
      if (msg.type === 'rpc.req') {
        if (msg.method === 'desktop.arm') {
          bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: true, result: { armed: Boolean(msg.params?.armed) } }));
        } else if (msg.method === 'desktop.control') {
          bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: true, result: { ok: true } }));
        } else if (msg.method === 'files.read' && msg.params.relPath === '.env') {
          bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: false, error: { code: 'SENSITIVE_FILE_BLOCKED', message: 'Blocked' } }));
        } else if (msg.method === 'files.read' && msg.params.relPath === 'report.txt') {
          bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: true, result: { name: 'report.txt', mime: 'text/plain', encoding: 'utf8', content: 'ok' } }));
        } else if (msg.method === 'projects.list') {
          bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'C:\\Users\\secret\\stacktrace' } }));
        }
      }
    });
    bridgeWs.send(JSON.stringify({ type: 'bridge.hello', hostname: 'SEC-WIN', lsConnected: true }));
    await new Promise((r) => setTimeout(r, 30));

    // Unlock desktop for session 1
    const unlockRes = await fetch(`${baseUrl}/api/desktop/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(unlockRes.status, 200);
    const unlockBody = await unlockRes.json();
    assert.equal(unlockBody.unlocked, true);
    assert.equal(unlockBody.ttlSec, 600);
    assert.ok(unlockBody.expiresAt);
    assert.ok(bridgeReceived.some((m) => m.method === 'desktop.arm' && m.params?.armed === true));

    // Opening and closing a second WS tab for the same session keeps the lease alive
    const secondTabWs = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    await new Promise((resolve, reject) => {
      secondTabWs.once('open', resolve);
      secondTabWs.once('error', reject);
    });
    secondTabWs.close();
    await new Promise((r) => setTimeout(r, 30));
    const stillUnlocked = await (await fetch(`${baseUrl}/api/desktop/lock-state`, { headers: { Cookie: cookie } })).json();
    assert.equal(stillUnlocked.unlocked, true);

    // Session 1 can control; Session 2 (otherCookie) gets 403 DESKTOP_LOCKED
    const ctrlOk = await fetch(`${baseUrl}/api/desktop/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ action: 'click', x: 0.5, y: 0.5 }),
    });
    assert.equal(ctrlOk.status, 200);

    const ctrlOther = await fetch(`${baseUrl}/api/desktop/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: baseUrl },
      body: JSON.stringify({ action: 'click', x: 0.5, y: 0.5 }),
    });
    assert.equal(ctrlOther.status, 403);

    // Explicit lock clears lease
    const lockRes = await fetch(`${baseUrl}/api/desktop/lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(lockRes.status, 200);
    assert.equal((await lockRes.json()).unlocked, false);

    // 7. File download security headers + error mapping/redaction
    const dlRes = await fetch(`${baseUrl}/api/files/download?projectId=p1&relPath=report.txt`, {
      headers: { Cookie: cookie },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('cache-control'), 'no-store');
    assert.equal(dlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(dlRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    const sensRes = await fetch(`${baseUrl}/api/files/read?projectId=p1&relPath=.env`, {
      headers: { Cookie: cookie },
    });
    assert.equal(sensRes.status, 403);
    assert.equal((await sensRes.json()).code, 'SENSITIVE_FILE_BLOCKED');

    const redacted500 = await fetch(`${baseUrl}/api/projects`, { headers: { Cookie: cookie } });
    assert.equal(redacted500.status, 500);
    const body500 = await redacted500.json();
    assert.equal(body500.error.includes('C:\\Users\\secret'), false);

    // 8. Authenticated APK info and download routes
    const unauthApk = await fetch(`${baseUrl}/api/app/android-apk`);
    assert.equal(unauthApk.status, 401);
    const appInfo = await (await fetch(`${baseUrl}/api/app/info`, { headers: { Cookie: cookie } })).json();
    assert.equal(appInfo.androidApkAvailable, true);
    assert.equal(appInfo.filename, 'AGY-v1.0.0.apk');
    assert.equal(appInfo.sizeBytes, 18);

    const apkRes = await fetch(`${baseUrl}/api/app/android-apk`, { headers: { Cookie: cookie } });
    assert.equal(apkRes.status, 200);
    assert.equal(apkRes.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.ok((apkRes.headers.get('content-disposition') || '').includes('AGY-v1.0.0.apk'));
    assert.equal(apkRes.headers.get('cache-control'), 'no-store');

    // 9. Authenticated logout revokes ONLY that session's jti and closes its WS
    const wsClosedPromise = new Promise((resolve) => clientWs.once('close', (code) => resolve(code)));
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);
    const closeCode = await wsClosedPromise;
    assert.equal(closeCode, 4003);

    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json()).authenticated, false);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: otherCookie } })).json()).authenticated, true);

    // 10. Hardened TOTP setup/enable/disable flow using otherCookie
    const setupRes = await fetch(`${baseUrl}/api/security/totp/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(setupRes.status, 200);
    const { secret, otpauthUrl } = await setupRes.json();
    assert.ok(secret && otpauthUrl.startsWith('otpauth://totp/'));

    // Forged body.secret is IGNORED (fails because code is for forged secret, not server pending secret)
    const forgedSecret = generateTotpSecret();
    const forgedEnable = await fetch(`${baseUrl}/api/security/totp/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: baseUrl },
      body: JSON.stringify({ secret: forgedSecret, password: 'Strong#Pass2026', code: computeTotp(forgedSecret) }),
    });
    assert.equal(forgedEnable.status, 400);

    // Missing password is rejected (401)
    const noPassEnable = await fetch(`${baseUrl}/api/security/totp/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: baseUrl },
      body: JSON.stringify({ code: computeTotp(secret) }),
    });
    assert.equal(noPassEnable.status, 401);

    // Valid enable succeeds (using step S-1 so we can also test login at S and disable at S+1!), bumps epoch, and returns fresh session cookie
    const nowRef = Date.now();
    const usedEnableCode = computeTotp(secret, nowRef - 30_000);
    const enableRes = await fetch(`${baseUrl}/api/security/totp/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie, Origin: baseUrl },
      body: JSON.stringify({ password: 'Strong#Pass2026', code: usedEnableCode }),
    });
    assert.equal(enableRes.status, 200);
    const freshCookie = (enableRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(freshCookie && freshCookie !== otherCookie);

    // Old otherCookie was invalidated by epoch bump; freshCookie works
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: otherCookie } })).json()).authenticated, false);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: freshCookie } })).json()).authenticated, true);

    // Setup while already enabled returns 409
    const dupSetup = await fetch(`${baseUrl}/api/security/totp/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: freshCookie, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(dupSetup.status, 409);

    // Login without TOTP returns 401 requireTotp: true
    const loginNoTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026' }),
    });
    assert.equal(loginNoTotp.status, 401);
    assert.equal((await loginNoTotp.json()).requireTotp, true);

    // Replaying the same TOTP code used during enable MUST be rejected!
    const replayLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026', totpCode: usedEnableCode }),
    });
    assert.equal(replayLogin.status, 401);

    // Step S succeeds on login
    const stepSCode = computeTotp(secret, nowRef);
    const loginWithTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026', totpCode: stepSCode }),
    });
    assert.equal(loginWithTotp.status, 200);
    const cookie2 = (loginWithTotp.headers.get('set-cookie') || '').split(';')[0];

    // Disable without TOTP code or with replayed step S is rejected (401)
    const disableNoCode = await fetch(`${baseUrl}/api/security/totp/disable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2, Origin: baseUrl },
      body: JSON.stringify({ password: 'Strong#Pass2026' }),
    });
    assert.equal(disableNoCode.status, 401);

    const disableReplay = await fetch(`${baseUrl}/api/security/totp/disable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2, Origin: baseUrl },
      body: JSON.stringify({ password: 'Strong#Pass2026', code: stepSCode }),
    });
    assert.equal(disableReplay.status, 401);

    // Disable with valid password + fresh step S+1 succeeds, bumps epoch, and issues fresh cookie
    const disableOk = await fetch(`${baseUrl}/api/security/totp/disable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2, Origin: baseUrl },
      body: JSON.stringify({ password: 'Strong#Pass2026', code: computeTotp(secret, nowRef + 30_000) }),
    });
    assert.equal(disableOk.status, 200);
    const disableBody = await disableOk.json();
    assert.equal(disableBody.totpEnabled, false);
    const cookie3 = (disableOk.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie3 && cookie3 !== cookie2);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie2 } })).json()).authenticated, false);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie3 } })).json()).authenticated, true);

    // Global revoke invalidates ALL sessions immediately
    const revokeRes = await fetch(`${baseUrl}/api/security/revoke-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie3, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: freshCookie } })).json()).authenticated, false);
    assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie3 } })).json()).authenticated, false);
  } finally {
    if (clientWs && clientWs.readyState === WebSocket.OPEN) clientWs.close();
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) bridgeWs.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('App enforces HSTS & strict wss-only CSP when secureCookie=true, non-upload 256KB body cap, and /ws/bridge auth rate limit', async () => {
  const { createApp } = await loadApp();
  const { hashPassword } = await loadAuth();
  const { default: WebSocket } = await import('ws');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-prod-'));
  const publicDir = path.join(tmpDir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>Prod</title>', 'utf8');

  const app = createApp({
    username: 'admin',
    passwordHash: hashPassword('Strong#Pass2026'),
    sessionSecret: 'prod-test-secret-0123456789abcdef',
    bridgeToken: 'bridge-prod-token-0123456789abcdef',
    dataDir: tmpDir,
    publicDir,
    secureCookie: true,
    allowedOrigins: ['https://agy.example.com'],
  });

  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // HSTS and no plain ws: in connect-src when secureCookie=true
    const home = await fetch(`${baseUrl}/`);
    assert.ok((home.headers.get('strict-transport-security') || '').includes('max-age=31536000'));
    const csp = home.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("connect-src 'self' wss:;"));
    assert.equal(csp.includes(' ws:'), false);

    // Login using allowedOrigins
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://agy.example.com' },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    // Non-upload JSON endpoint caps body at 256KB -> 413
    const hugePrompt = 'x'.repeat(270 * 1024);
    const tooBig = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://agy.example.com' },
      body: JSON.stringify({ projectId: 'p1', prompt: hugePrompt }),
    });
    assert.equal(tooBig.status, 413);

    // /ws/bridge failed auth attempts rate-limited after threshold
    const statuses = [];
    for (let i = 0; i < 12; i += 1) {
      const code = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/bridge`, {
          headers: { Authorization: 'Bearer wrong-token' },
        });
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.once('error', () => resolve(0));
      });
      statuses.push(code);
    }
    assert.ok(statuses.includes(401));
    assert.ok(statuses.includes(429), `Expected 429 rate limit on /ws/bridge, got: ${statuses}`);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
