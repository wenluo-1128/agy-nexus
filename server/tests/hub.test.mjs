import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const loadHub = async () => import('../src/hub.mjs');

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1; // OPEN
    this.sent = [];
    this.closed = false;
  }
  send(data) {
    this.sent.push(JSON.parse(String(data)));
  }
  close(code, reason) {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, reason);
  }
  receive(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj), 'utf8'));
  }
}

test('RelayHub routes RPC calls to connected bridge and resolves responses', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ rpcTimeoutMs: 500 });

  assert.equal(hub.isBridgeOnline(), false);
  await assert.rejects(() => hub.callBridge('projects.list', {}), /offline/i);

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({
    type: 'bridge.hello',
    bridgeId: 'win-1',
    hostname: 'ADMIN-PC',
    platform: 'win32',
    lsConnected: true,
    capabilities: ['conversations', 'desktop_view'],
  });

  assert.equal(hub.isBridgeOnline(), true);
  assert.equal(hub.getBridgeInfo().hostname, 'ADMIN-PC');

  const rpcPromise = hub.callBridge('projects.list', { limit: 10 });
  const reqMsg = bridgeWs.sent.find((m) => m.type === 'rpc.req');
  assert.ok(reqMsg);
  assert.equal(reqMsg.method, 'projects.list');

  bridgeWs.receive({
    type: 'rpc.res',
    id: reqMsg.id,
    ok: true,
    result: { projects: [{ id: 'p1', name: 'admin' }] },
  });

  const res = await rpcPromise;
  assert.deepEqual(res, { projects: [{ id: 'p1', name: 'admin' }] });
});

test('RelayHub broadcasts bridge events and manages on-demand desktop stream subscription', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ rpcTimeoutMs: 500 });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'ADMIN-PC', lsConnected: true });

  const client1 = new FakeSocket();
  const client2 = new FakeSocket();
  hub.attachClient(client1);
  hub.attachClient(client2);

  // Both receive initial hello
  assert.equal(client1.sent[0].type, 'hello');
  assert.equal(client1.sent[0].bridge.online, true);

  // Client 1 subscribes to desktop stream -> bridge receives desktop.stream enabled=true
  client1.receive({ type: 'desktop.subscribe', enabled: true, fps: 2, quality: 60, maxWidth: 960 });
  const enableCmd = bridgeWs.sent.find((m) => m.type === 'rpc.req' && m.method === 'desktop.stream');
  assert.ok(enableCmd);
  assert.equal(enableCmd.params.enabled, true);
  assert.equal(enableCmd.params.fps, 2);

  // Desktop frame only goes to subscribed client1, NOT unsubscribed client2
  bridgeWs.receive({ type: 'event', event: 'desktop.frame', data: { jpegBase64: 'abc', ts: 1 } });
  assert.ok(client1.sent.some((m) => m.event === 'desktop.frame'));
  assert.equal(client2.sent.some((m) => m.event === 'desktop.frame'), false);

  // General conversation update goes to BOTH clients
  bridgeWs.receive({ type: 'event', event: 'conversations.updated', data: { runningCount: 3 } });
  assert.ok(client1.sent.some((m) => m.event === 'conversations.updated'));
  assert.ok(client2.sent.some((m) => m.event === 'conversations.updated'));

  // When last desktop subscriber disconnects, bridge is told desktop.stream enabled=false
  bridgeWs.sent.length = 0;
  client1.close(1000, 'bye');
  const disableCmd = bridgeWs.sent.find((m) => m.type === 'rpc.req' && m.method === 'desktop.stream');
  assert.ok(disableCmd);
  assert.equal(disableCmd.params.enabled, false);
});

test('RelayHub rejects pending RPC calls when bridge disconnects', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ rpcTimeoutMs: 2000 });
  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);

  const pending = hub.callBridge('conversations.list', {});
  bridgeWs.close(1006, 'dropped');
  await assert.rejects(() => pending, /disconnected|offline/i);
  assert.equal(hub.isBridgeOnline(), false);
});

test('RelayHub enforces desktop control lease lock, rate limit, audit callback, and auto-lock on disconnect', async () => {
  const { RelayHub } = await loadHub();
  let clock = 1_000_000;
  const audits = [];
  const hub = new RelayHub({
    rpcTimeoutMs: 500,
    nowFn: () => clock,
    onAudit: (evt) => audits.push(evt),
  });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const c1 = new FakeSocket();
  const c2 = new FakeSocket();
  hub.attachClient(c1, { jti: 'jti-1', exp: Math.floor((clock + 3600_000) / 1000), epoch: 1 }, { ip: '1.1.1.1' });
  hub.attachClient(c2, { jti: 'jti-2', exp: Math.floor((clock + 3600_000) / 1000), epoch: 1 }, { ip: '2.2.2.2' });

  // Locked by default: WS desktop.input rejected and NOT forwarded
  bridgeWs.sent.length = 0;
  c1.receive({ type: 'desktop.input', action: 'click', x: 0.5, y: 0.5 });
  assert.equal(bridgeWs.sent.some((m) => m.method === 'desktop.control'), false);
  assert.ok(c1.sent.some((m) => m.event === 'desktop.locked'));

  // Unlock for jti-1 -> sends desktop.arm to bridge
  const lease = hub.unlockDesktop('jti-1', 600);
  assert.equal(lease.unlocked, true);
  assert.equal(lease.ttlSec, 600);
  const armCmd = bridgeWs.sent.find((m) => m.method === 'desktop.arm');
  assert.ok(armCmd);
  assert.equal(armCmd.params.armed, true);
  assert.equal(armCmd.params.ttlSec, 600);

  // c1 (owner) input forwarded with screenId; type & hotkey audited without raw secret text
  bridgeWs.sent.length = 0;
  c1.receive({ type: 'desktop.subscribe', enabled: true, fps: 2, quality: 72, maxWidth: 1280, screenId: '1' });
  const subCmd = bridgeWs.sent.find((m) => m.method === 'desktop.stream');
  assert.ok(subCmd && subCmd.params.screenId === '1');

  bridgeWs.sent.length = 0;
  c1.receive({ type: 'desktop.input', action: 'click', x: 0.4, y: 0.6, screenId: '1' });
  c1.receive({ type: 'desktop.input', action: 'type', text: 'TopSecretPassword123' });
  c1.receive({ type: 'desktop.input', action: 'hotkey', keys: ['ctrl', 'c'] });
  const ctrlCmds = bridgeWs.sent.filter((m) => m.method === 'desktop.control');
  assert.equal(ctrlCmds.length, 3);
  assert.equal(ctrlCmds[0].params.screenId, '1');
  const typeAudit = audits.find((a) => a.type === 'desktop.input.type');
  assert.ok(typeAudit);
  assert.equal(typeAudit.detail.includes('TopSecretPassword123'), false);
  assert.ok(typeAudit.detail.includes('20'));
  const hotkeyAudit = audits.find((a) => a.type === 'desktop.input.hotkey');
  assert.ok(hotkeyAudit && hotkeyAudit.detail.includes('ctrl+c'));

  // c2 (different jti) still blocked even while jti-1 holds lease
  bridgeWs.sent.length = 0;
  c2.receive({ type: 'desktop.input', action: 'click', x: 0.1, y: 0.1 });
  assert.equal(bridgeWs.sent.some((m) => m.method === 'desktop.control'), false);
  assert.ok(c2.sent.some((m) => m.event === 'desktop.locked'));

  // Per-client input rate limit (<= 40 events/sec)
  bridgeWs.sent.length = 0;
  clock += 2000;
  for (let i = 0; i < 55; i += 1) {
    c1.receive({ type: 'desktop.input', action: 'move', x: 0.2, y: 0.2 });
  }
  assert.equal(bridgeWs.sent.filter((m) => m.method === 'desktop.control').length, 40);

  // Disconnecting lease owner WS immediately auto-locks and disarms bridge
  bridgeWs.sent.length = 0;
  c1.close(1000, 'bye');
  assert.equal(hub.getDesktopLockState('jti-1').unlocked, false);
  const disarmCmd = bridgeWs.sent.find((m) => m.method === 'desktop.arm' && m.params.armed === false);
  assert.ok(disarmCmd);

  // Re-unlock for jti-2, then bridge disconnect immediately auto-locks
  hub.unlockDesktop('jti-2', 600);
  assert.equal(hub.getDesktopLockState('jti-2').unlocked, true);
  bridgeWs.close(1006, 'drop');
  assert.equal(hub.getDesktopLockState('jti-2').unlocked, false);
  hub.closeAll();
});

test('RelayHub whitelists bridge.status fields, enforces pendingRpc cap, and sweeps expired WS sessions', async () => {
  const { RelayHub } = await loadHub();
  let clock = 2_000_000;
  const revoked = new Set();
  const hub = new RelayHub({
    rpcTimeoutMs: 5000,
    maxPendingRpc: 2,
    nowFn: () => clock,
    isSessionValid: (meta) => !revoked.has(meta.jti),
  });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  // Malicious bridge.status cannot inject arbitrary fields
  bridgeWs.receive({
    type: 'event',
    event: 'bridge.status',
    data: { lsConnected: false, hostname: 'WIN-2', activeWatchers: 3, injectedEvil: 'pwned', connectedClients: 999 },
  });
  const info = hub.getBridgeInfo();
  assert.equal(info.lsConnected, false);
  assert.equal(info.hostname, 'WIN-2');
  assert.equal(info.activeWatchers, 3);
  assert.equal(info.injectedEvil, undefined);
  assert.equal(info.connectedClients, 0);

  // Pending RPC cap
  const p1 = hub.callBridge('m1', {});
  const p2 = hub.callBridge('m2', {});
  await assert.rejects(() => hub.callBridge('m3', {}), (err) => err.code === 'TOO_MANY_PENDING_RPC');
  p1.catch(() => {});
  p2.catch(() => {});

  // WS session expiry & jti revocation sweep closes sockets with 4003
  const ws1 = new FakeSocket();
  const ws2 = new FakeSocket();
  const closedEvents = [];
  ws1.on('close', (code) => closedEvents.push(['ws1', code]));
  ws2.on('close', (code) => closedEvents.push(['ws2', code]));

  hub.attachClient(ws1, { jti: 'j-exp', exp: Math.floor((clock + 10_000) / 1000), epoch: 1 });
  hub.attachClient(ws2, { jti: 'j-rev', exp: Math.floor((clock + 600_000) / 1000), epoch: 1 });

  revoked.add('j-rev');
  clock += 15_000;
  hub.sweepClients();

  assert.deepEqual(closedEvents.sort(), [['ws1', 4003], ['ws2', 4003]]);
  assert.equal(hub.clients.size, 0);
  hub.closeAll();
});
