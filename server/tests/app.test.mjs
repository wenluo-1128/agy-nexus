import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const loadApp = async () => import('../src/app.mjs');
const loadAuth = async () => import('../src/auth.mjs');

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
            result: { projects: [{ id: 'p-admin', name: 'admin', folderPath: 'c:/projects/admin' }] },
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
        projectId: 'p-admin',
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
  } finally {
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) bridgeWs.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
