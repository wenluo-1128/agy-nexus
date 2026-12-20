import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import WebSocket from 'ws';

const loadApp = async () => import('../src/app.mjs');
const loadAuth = async () => import('../src/auth.mjs');
const loadSecurity = async () => import('../src/security-store.mjs');

test('HTTP + WebSocket end-to-end auth, bridge pairing, and fleet/conversation APIs on port 0', async () => {
  const { createApp } = await loadApp();
  const { hashPassword } = await loadAuth();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-app-'));
  const publicDir = path.join(tmpDir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>AGY Nexus</title>', 'utf8');

  const app = createApp({
    username: 'admin',
    passwordHash: hashPassword('SuperSecret#99'),
    sessionSecret: 'unit-test-session-secret-1234567890',
    bridgeToken: 'bridge-secret-token-xyz',
    dataDir: tmpDir,
    publicDir,
    secureCookie: false,
  });

  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  let bridgeWs = null;

  try {
    // 1. Public health endpoint works without auth
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.bridgeOnline, false);

    // 2. Protected API rejects unauthenticated requests
    const unauth = await fetch(`${baseUrl}/api/projects`);
    assert.equal(unauth.status, 401);

    // 3. Login rejects wrong password and succeeds with right password
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'SuperSecret#99' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('agy_session='));
    const cookieHeader = setCookie.split(';')[0];

    // 4. Connect fake local bridge over WS with valid token
    bridgeWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bridge`, {
      headers: { Authorization: 'Bearer bridge-secret-token-xyz' },
    });
    await new Promise((resolve, reject) => {
      bridgeWs.once('open', resolve);
      bridgeWs.once('error', reject);
    });
    bridgeWs.send(JSON.stringify({
      type: 'bridge.hello',
      hostname: 'TEST-WIN',
      lsConnected: true,
      capabilities: ['conversations', 'fleet'],
    }));

    bridgeWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'rpc.req') {
        if (msg.method === 'projects.list') {
          bridgeWs.send(JSON.stringify({
            type: 'rpc.res',
            id: msg.id,
            ok: true,
            result: { projects: [{ id: 'p-demo', name: 'admin', folderPath: 'c:/workspace/demo' }] },
          }));
        } else if (msg.method === 'fleet.launch') {
          bridgeWs.send(JSON.stringify({
            type: 'rpc.res',
            id: msg.id,
            ok: true,
            result: {
              fleet: {
                id: 'flt-test-1',
                name: msg.params.name,
                goal: msg.params.goal,
                projectId: msg.params.projectId,
                createdAt: '2026-12-15T12:00:00Z',
                status: 'running',
                agents: msg.params.agents.map((a, idx) => ({
                  ...a,
                  conversationId: `conv-${idx + 1}`,
                  status: 'running',
                })),
              },
            },
          }));
        }
      }
    });

    // Wait briefly for bridge.hello processing
    await new Promise((r) => setTimeout(r, 40));

    // 5. Authenticated /api/projects routes to bridge
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(projRes.status, 200);
    const projData = await projRes.json();
    assert.equal(projData.projects[0].name, 'admin');

    // 6. Launch a multi-agent Fleet and verify persistence
    const fleetRes = await fetch(`${baseUrl}/api/fleets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        name: '并行测试军团',
        goal: '同时执行 3 项任务',
        projectId: 'p-demo',
        agents: [
          { role: '调研员', title: '调研', prompt: '调研需求' },
          { role: '开发员', title: '开发', prompt: '编写代码' },
          { role: '验收官', title: '验收', prompt: '运行测试' },
        ],
      }),
    });
    assert.equal(fleetRes.status, 201);
    const fleetBody = await fleetRes.json();
    assert.equal(fleetBody.fleet.agents.length, 3);
    assert.equal(fleetBody.fleet.agents[2].conversationId, 'conv-3');

    const listFleetsRes = await fetch(`${baseUrl}/api/fleets`, {
      headers: { Cookie: cookieHeader },
    });
    const listFleets = await listFleetsRes.json();
    assert.equal(listFleets.fleets.length, 1);

    // 7. Malformed request URL returns 400 INVALID_URI (not 500 INTERNAL_ERROR)
    const badUrlResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection(port, '127.0.0.1', () => {
        sock.write('GET http://[::1/api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      let buf = '';
      sock.on('data', (d) => { buf += d.toString('utf8'); });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    assert.match(badUrlResp, /^HTTP\/1\.1 400 /);
    assert.match(badUrlResp, /"INVALID_URI"/);

    // 8. Upload payload >= 29MB is rejected at HTTP layer (413) so bridge 32MB WS frame limit is never hit
    const overCapStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/files/upload',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader,
            'Content-Length': String(29 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', () => {});
      req.write('{}');
      req.end();
    });
    assert.equal(overCapStatus, 413);

    // 9. TOTP enable/disable flushes HTTP Set-Cookie response before disconnecting client WS with 4003
    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
      headers: { Cookie: cookieHeader, Origin: baseUrl },
    });
    await new Promise((resolve, reject) => {
      clientWs.once('open', resolve);
      clientWs.once('error', reject);
    });
    const setupRes = await fetch(`${baseUrl}/api/security/totp/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: '{}',
    });
    const { secret } = await setupRes.json();
    const { computeTotp } = await loadSecurity();

    const events = [];
    const wsClosed = new Promise((resolve) => {
      clientWs.once('close', (code) => {
        events.push(`ws:${code}`);
        resolve();
      });
    });
    const enableRes = await fetch(`${baseUrl}/api/security/totp/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ password: 'SuperSecret#99', code: computeTotp(secret) }),
    });
    events.push(`http:${enableRes.status}`);
    await wsClosed;
    assert.equal(enableRes.status, 200);
    assert.equal(events[0], 'http:200', `Expected HTTP Set-Cookie response before WS 4003, got: ${events}`);
  } finally {
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) bridgeWs.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('App v1.4 routes, dynamic APK discovery, gzip compression, voice AI, stop/translate-thinking, and notifications', async () => {
  const { createApp } = await loadApp();
  const { hashPassword } = await loadAuth();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v14-'));
  const dataDir = path.join(rootDir, 'data');
  const publicDir = path.join(rootDir, 'public');
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  // Static files (> 1024 bytes for gzip, < 1024 bytes uncompressed)
  const bigCss = 'body { color: #111; }\n'.repeat(100);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>AGY</title>', 'utf8');
  fs.writeFileSync(path.join(publicDir, 'big.css'), bigCss, 'utf8');

  // Multiple APK versions in dist/ -> must pick highest semver AGY-v1.4.0.apk
  fs.writeFileSync(path.join(distDir, 'AGY-v1.0.0.apk'), Buffer.from('APK100'));
  fs.writeFileSync(path.join(distDir, 'AGY-v1.3.0.apk'), Buffer.from('APK130'));
  fs.writeFileSync(path.join(distDir, 'AGY-v1.4.0.apk'), Buffer.from('APK140-LATEST'));

  const voiceFetchCalls = [];
  const mockFetchFn = async (url, init) => {
    voiceFetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '请帮我检查安卓端登录接口' } }],
      }),
    };
  };

  const app = createApp({
    username: 'admin',
    passwordHash: hashPassword('Strong#Pass2026'),
    sessionSecret: 'v14-session-secret-0123456789abcdef0123456789',
    bridgeToken: 'v14-bridge-token-0123456789abcdef0123456789',
    dataDir,
    publicDir,
    secureCookie: false,
    voiceAi: {
      apiKey: 'sk-env-voice-1234',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      enabled: true,
    },
    fetchFn: mockFetchFn,
  });

  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  let bridgeWs = null;
  const rpcLog = [];

  try {
    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'Strong#Pass2026' }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    // 1. Dynamic APK discovery selects AGY-v1.4.0.apk
    const infoRes = await fetch(`${baseUrl}/api/app/info`, { headers: { Cookie: cookieHeader } });
    assert.equal(infoRes.status, 200);
    const infoJson = await infoRes.json();
    assert.equal(infoJson.androidApkAvailable, true);
    assert.equal(infoJson.filename, 'AGY-v1.4.0.apk');
    assert.equal(infoJson.sizeBytes, Buffer.byteLength('APK140-LATEST'));

    // 2. Static gzip compression for >= 1024 bytes when Accept-Encoding: gzip
    const rawCssRes = await new Promise((resolve, reject) => {
      http.get(
        `${baseUrl}/big.css`,
        { headers: { 'Accept-Encoding': 'gzip' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        }
      ).on('error', reject);
    });
    assert.equal(rawCssRes.headers['content-encoding'], 'gzip');
    assert.equal(rawCssRes.headers.vary, 'Accept-Encoding');
    assert.equal(zlib.gunzipSync(rawCssRes.body).toString('utf8'), bigCss);

    // 3. Bridge connection & RPC handler
    bridgeWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bridge`, {
      headers: { Authorization: 'Bearer v14-bridge-token-0123456789abcdef0123456789' },
    });
    await new Promise((resolve, reject) => {
      bridgeWs.once('open', resolve);
      bridgeWs.once('error', reject);
    });
    bridgeWs.send(JSON.stringify({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true }));

    bridgeWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type !== 'rpc.req') return;
      rpcLog.push({ method: msg.method, params: msg.params });

      if (msg.method === 'conversations.get') {
        if (msg.params.conversationId === 'missing-conv') {
          bridgeWs.send(JSON.stringify({
            type: 'rpc.res',
            id: msg.id,
            ok: false,
            error: { code: 'CONVERSATION_NOT_FOUND', message: 'Not found' },
          }));
          return;
        }
        const bigPayload = 'x'.repeat(1500);
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: {
            conversation: { id: msg.params.conversationId, title: '长会话', padding: bigPayload },
            steps: [],
          },
        }));
      } else if (msg.method === 'conversations.create') {
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: { conversation: { id: 'conv-new-1', title: msg.params.title || '新会话' } },
        }));
      } else if (msg.method === 'conversations.send') {
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: { sent: true },
        }));
      } else if (msg.method === 'conversations.stop') {
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: { stopped: true },
        }));
      } else if (msg.method === 'thoughts.translate') {
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: { translations: { 0: '正在检查代码' } },
        }));
      } else if (msg.method === 'voice.transcribe') {
        bridgeWs.send(JSON.stringify({
          type: 'rpc.res',
          id: msg.id,
          ok: true,
          result: { text: '打开画中画截屏问一下', durationMs: 1100, engine: 'faster-whisper' },
        }));
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    // 4. GET /api/conversations/:id forwards limit & beforeStepIndex, returns gzip for large JSON, and maps CONVERSATION_NOT_FOUND -> 404
    const convGetRaw = await new Promise((resolve, reject) => {
      http.get(
        `${baseUrl}/api/conversations/c-123?limit=50&beforeStepIndex=120`,
        { headers: { Cookie: cookieHeader, 'Accept-Encoding': 'gzip' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      ).on('error', reject);
    });
    assert.equal(convGetRaw.status, 200);
    assert.equal(convGetRaw.headers['content-encoding'], 'gzip');
    const convData = JSON.parse(zlib.gunzipSync(convGetRaw.body).toString('utf8'));
    assert.equal(convData.conversation.id, 'c-123');
    const lastGet = rpcLog.find((r) => r.method === 'conversations.get');
    assert.equal(lastGet.params.limit, 50);
    assert.equal(lastGet.params.beforeStepIndex, 120);

    const missingConvRes = await fetch(`${baseUrl}/api/conversations/missing-conv`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingConvRes.status, 404);

    // 5. POST /api/conversations tracks remote task; POST /api/conversations/:id/stop marks stopping & calls bridge
    const createConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ title: '远程任务1', prompt: '请执行检查' }),
    });
    assert.equal(createConvRes.status, 201);
    assert.equal(app.hub.getActiveRemoteTasksCount(), 1);

    const stopRes = await fetch(`${baseUrl}/api/conversations/conv-new-1/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(stopRes.status, 200);
    assert.equal((await stopRes.json()).stopped, true);
    assert.equal(app.hub.remoteTasks.get('conv-new-1')?.stopping, true);

    // 6. POST /api/conversations/:id/messages tracks remote task, and completion populates /api/notifications/pending
    const msgRes = await fetch(`${baseUrl}/api/conversations/conv-msg-1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ prompt: '继续执行', title: '消息任务' }),
    });
    assert.equal(msgRes.status, 200);
    assert.equal(app.hub.remoteTasks.has('conv-msg-1'), true);

    bridgeWs.send(JSON.stringify({
      type: 'event',
      event: 'conversations.updated',
      data: { conversations: [{ id: 'conv-msg-1', title: '消息任务', runState: 'RUN_STATE_RUNNING' }] },
    }));
    await new Promise((r) => setTimeout(r, 30));
    bridgeWs.send(JSON.stringify({
      type: 'event',
      event: 'conversations.updated',
      data: { conversations: [{ id: 'conv-msg-1', title: '消息任务', summary: '完成啦', runState: 'RUN_STATE_IDLE' }] },
    }));
    await new Promise((r) => setTimeout(r, 30));

    const notifRes = await fetch(`${baseUrl}/api/notifications/pending?sinceSeq=0`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(notifRes.status, 200);
    const notifJson = await notifRes.json();
    assert.equal(notifJson.latestSeq, 1);
    assert.equal(notifJson.events.length, 1);
    assert.equal(notifJson.events[0].conversationId, 'conv-msg-1');

    // 7. POST /api/conversations/:id/translate-thinking
    const transRes = await fetch(`${baseUrl}/api/conversations/conv-msg-1/translate-thinking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ stepIndexes: [0], force: true }),
    });
    assert.equal(transRes.status, 200);
    assert.deepEqual((await transRes.json()).translations, { 0: '正在检查代码' });

    // 8. Voice AI endpoints (/api/voice/config, /api/voice/polish)
    const vcGet = await fetch(`${baseUrl}/api/voice/config`, { headers: { Cookie: cookieHeader } });
    assert.equal(vcGet.status, 200);
    const vcGetJson = await vcGet.json();
    assert.equal(vcGetJson.configured, true);
    assert.equal(vcGetJson.source, 'env');
    assert.equal(vcGetJson.apiKeyMasked, 'sk-••••1234');
    assert.equal('apiKey' in vcGetJson, false);

    // Reject SSRF baseUrl
    const vcBad = await fetch(`${baseUrl}/api/voice/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254/v1' }),
    });
    assert.equal(vcBad.status, 400);

    // Save valid config without leaking key in audit log
    const vcSave = await fetch(`${baseUrl}/api/voice/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-new-secret-8899',
        enabled: true,
        autoPolish: true,
      }),
    });
    assert.equal(vcSave.status, 200);
    const vcSaveJson = await vcSave.json();
    assert.equal(vcSaveJson.source, 'store');
    assert.equal(vcSaveJson.apiKeyMasked, 'sk-••••8899');
    assert.equal('apiKey' in vcSaveJson, false);

    const audits = app.securityStore.getAuditLog(20);
    const voiceAudit = audits.find((a) => a.type === 'voice.config_updated');
    assert.ok(voiceAudit);
    assert.equal(voiceAudit.detail.includes('sk-new-secret-8899'), false);

    // Polish text via mocked fetchFn
    const polishRes = await fetch(`${baseUrl}/api/voice/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ text: '嗯请帮我检查按住端登录接口' }),
    });
    assert.equal(polishRes.status, 200);
    const polishJson = await polishRes.json();
    assert.equal(polishJson.ok, true);
    assert.equal(polishJson.polished, true);
    assert.equal(polishJson.text, '请帮我检查安卓端登录接口');
    assert.equal(voiceFetchCalls.length, 1);

    // 9. POST /api/voice/transcribe forwards audioBase64 to bridge voice.transcribe RPC
    const emptyTrans = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ audioBase64: '' }),
    });
    assert.equal(emptyTrans.status, 400);

    const wavB64 = Buffer.from('RIFFdemoWAVE').toString('base64');
    const sttRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ audioBase64: wavB64, mimeType: 'audio/wav', language: 'zh', durationMs: 1100 }),
    });
    assert.equal(sttRes.status, 200);
    const sttJson = await sttRes.json();
    assert.equal(sttJson.ok, true);
    assert.equal(sttJson.text, '打开画中画截屏问一下');
    assert.equal(sttJson.engine, 'faster-whisper');
  } finally {
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) bridgeWs.close();
    await app.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('DeskDive REST routes and direct voice-command dispatch honor auth, lease lock, and audit rules', async () => {
  const { createApp } = await loadApp();
  const { hashPassword } = await loadAuth();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-deskdive-'));
  const dataDir = path.join(rootDir, 'data');
  const publicDir = path.join(rootDir, 'public');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>AGY</title>', 'utf8');

  const app = createApp({
    username: 'admin',
    passwordHash: hashPassword('DeskDive#Pass2026'),
    sessionSecret: 'dd-session-secret-0123456789abcdef0123456789',
    bridgeToken: 'dd-bridge-token-0123456789abcdef0123456789',
    dataDir,
    publicDir,
    secureCookie: false,
  });

  await app.listen(0, '127.0.0.1');
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  let bridgeWs = null;
  const rpcLog = [];
  let nextTranscript = '帮我点开左下角终端';

  try {
    // 1. Unauthenticated requests rejected with 401
    const unauthStatus = await fetch(`${baseUrl}/api/deskdive/status`);
    assert.equal(unauthStatus.status, 401);
    const unauthVoice = await fetch(`${baseUrl}/api/deskdive/voice-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ text: 'test' }),
    });
    assert.equal(unauthVoice.status, 401);

    // 2. Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'DeskDive#Pass2026' }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    // 3. Connect fake bridge
    bridgeWs = new WebSocket(`ws://127.0.0.1:${port}/ws/bridge`, {
      headers: { Authorization: 'Bearer dd-bridge-token-0123456789abcdef0123456789' },
    });
    await new Promise((resolve, reject) => {
      bridgeWs.once('open', resolve);
      bridgeWs.once('error', reject);
    });
    bridgeWs.send(JSON.stringify({ type: 'bridge.hello', hostname: 'WIN-DD', lsConnected: true }));

    bridgeWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type !== 'rpc.req') return;
      rpcLog.push({ method: msg.method, params: msg.params });

      const reply = (result) => {
        bridgeWs.send(JSON.stringify({ type: 'rpc.res', id: msg.id, ok: true, result }));
      };

      if (msg.method === 'desktop.arm') {
        reply({ armed: msg.params.armed, ttlSec: msg.params.ttlSec });
      } else if (msg.method === 'deskdive.status') {
        reply({ connected: true, state: 'active', paused: false, revision: 3 });
      } else if (msg.method === 'deskdive.observe') {
        reply({ envelope: { revision: 3 }, width: 1920, height: 1080 });
      } else if (msg.method === 'deskdive.annotate') {
        reply({ drawn: (msg.params.shapes || []).length, revision: 4 });
      } else if (msg.method === 'deskdive.act') {
        reply({ executed: true, action: msg.params.action });
      } else if (msg.method === 'deskdive.stop') {
        reply({ stopped: true, clearAnnotations: msg.params.clearAnnotations });
      } else if (msg.method === 'voice.transcribe') {
        reply({ text: nextTranscript, engine: 'antigravity-ls', durationMs: 920 });
      } else if (msg.method === 'conversations.send') {
        reply({ sent: true, conversation: { id: msg.params.conversationId, title: 'DeskDive 测试会话' } });
      } else if (msg.method === 'conversations.create') {
        reply({ conversation: { id: 'conv-dd-created-1', title: msg.params.title } });
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    // 4. GET /api/deskdive/status
    const stRes = await fetch(`${baseUrl}/api/deskdive/status`, { headers: { Cookie: cookieHeader } });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.ok, true);
    assert.equal(stJson.state, 'active');

    // 5. POST /api/deskdive/annotate works even when desktop is locked
    const annRes = await fetch(`${baseUrl}/api/deskdive/annotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ shapes: [{ circle: { center: { x: 0.5, y: 0.5 }, radius_px: 36 } }], baseRevision: 3 }),
    });
    assert.equal(annRes.status, 200);
    const annJson = await annRes.json();
    assert.equal(annJson.ok, true);
    assert.equal(annJson.drawn, 1);

    // Invalid shapes rejected
    const badAnnRes = await fetch(`${baseUrl}/api/deskdive/annotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ shapes: 'not-an-array' }),
    });
    assert.equal(badAnnRes.status, 400);

    // 6. POST /api/deskdive/act returns 403 DESKTOP_LOCKED when locked
    const lockedActRes = await fetch(`${baseUrl}/api/deskdive/act`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ action: 'click', x: 0.2, y: 0.3 }),
    });
    assert.equal(lockedActRes.status, 403);
    const lockedActJson = await lockedActRes.json();
    assert.equal(lockedActJson.code, 'DESKTOP_LOCKED');

    // 7. POST /api/deskdive/stop succeeds even while locked
    const stopRes = await fetch(`${baseUrl}/api/deskdive/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: '',
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.clearAnnotations, true);

    // 8. Unlock desktop -> POST /api/deskdive/act succeeds
    const unlockRes = await fetch(`${baseUrl}/api/desktop/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: '{}',
    });
    assert.equal(unlockRes.status, 200);

    const actRes = await fetch(`${baseUrl}/api/deskdive/act`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ action: 'click', x: 0.2, y: 0.3 }),
    });
    assert.equal(actRes.status, 200);
    const actJson = await actRes.json();
    assert.equal(actJson.ok, true);
    assert.equal(actJson.executed, true);

    // 9. POST /api/deskdive/voice-command validates missing input
    const missingVoiceRes = await fetch(`${baseUrl}/api/deskdive/voice-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({}),
    });
    assert.equal(missingVoiceRes.status, 400);
    assert.equal((await missingVoiceRes.json()).code, 'INVALID_ARGUMENT');

    // 10. POST /api/deskdive/voice-command transcribes audio and dispatches to conversations.send
    const wavB64 = Buffer.from('RIFFdeskdiveWAVE').toString('base64');
    const vcSendRes = await fetch(`${baseUrl}/api/deskdive/voice-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({
        audioBase64: wavB64,
        mimeType: 'audio/wav',
        conversationId: 'conv-existing-1',
        model: 'gemini-2.5-pro',
      }),
    });
    assert.equal(vcSendRes.status, 200);
    const vcSendJson = await vcSendRes.json();
    assert.equal(vcSendJson.ok, true);
    assert.equal(vcSendJson.text, '帮我点开左下角终端');
    assert.equal(vcSendJson.engine, 'antigravity-ls');
    assert.equal(vcSendJson.dispatched, true);
    assert.equal(vcSendJson.conversationId, 'conv-existing-1');

    const sendCall = rpcLog.find((r) => r.method === 'conversations.send');
    assert.ok(sendCall, 'Expected conversations.send RPC');
    assert.equal(sendCall.params.conversationId, 'conv-existing-1');
    assert.equal(sendCall.params.model, 'gemini-2.5-pro');
    assert.ok(sendCall.params.prompt.includes('deskdive_mcp'));
    assert.ok(sendCall.params.prompt.includes('帮我点开左下角终端'));

    // 11. POST /api/deskdive/voice-command creates new conversation when conversationId is omitted
    const vcCreateRes = await fetch(`${baseUrl}/api/deskdive/voice-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ text: '圈出桌面上的设置按钮', projectId: 'p-demo' }),
    });
    assert.equal(vcCreateRes.status, 200);
    const vcCreateJson = await vcCreateRes.json();
    assert.equal(vcCreateJson.ok, true);
    assert.equal(vcCreateJson.engine, 'text');
    assert.equal(vcCreateJson.dispatched, true);
    assert.equal(vcCreateJson.conversationId, 'conv-dd-created-1');

    const createCall = rpcLog.find((r) => r.method === 'conversations.create');
    assert.ok(createCall, 'Expected conversations.create RPC');
    assert.equal(createCall.params.projectId, 'p-demo');
    assert.ok(createCall.params.title.startsWith('DeskDive 语音控桌面: '));
    assert.ok(createCall.params.prompt.includes('deskdive_mcp'));

    // 12. Empty transcript returns dispatched: false without sending/creating
    const countBeforeEmpty = rpcLog.filter((r) => r.method === 'conversations.send' || r.method === 'conversations.create').length;
    nextTranscript = '   ';
    const vcEmptyRes = await fetch(`${baseUrl}/api/deskdive/voice-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ audioBase64: wavB64, mimeType: 'audio/wav' }),
    });
    assert.equal(vcEmptyRes.status, 200);
    const vcEmptyJson = await vcEmptyRes.json();
    assert.equal(vcEmptyJson.ok, true);
    assert.equal(vcEmptyJson.text, '');
    assert.equal(vcEmptyJson.dispatched, false);
    const countAfterEmpty = rpcLog.filter((r) => r.method === 'conversations.send' || r.method === 'conversations.create').length;
    assert.equal(countAfterEmpty, countBeforeEmpty);

    // 13. Audit entries exist and never leak raw audio base64
    const audits = app.securityStore.getAuditLog(30);
    assert.ok(audits.some((a) => a.type === 'deskdive.annotate'));
    assert.ok(audits.some((a) => a.type === 'deskdive.act'));
    assert.ok(audits.some((a) => a.type === 'deskdive.stop'));
    const voiceAudit = audits.find((a) => a.type === 'deskdive.voice_command');
    assert.ok(voiceAudit);
    assert.equal(voiceAudit.detail.includes(wavB64), false);
  } finally {
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) bridgeWs.close();
    await app.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
