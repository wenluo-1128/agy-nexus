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
    hostname: 'DEV-PC',
    platform: 'win32',
    lsConnected: true,
    capabilities: ['conversations', 'desktop_view'],
  });

  assert.equal(hub.isBridgeOnline(), true);
  assert.equal(hub.getBridgeInfo().hostname, 'DEV-PC');

  const rpcPromise = hub.callBridge('projects.list', { limit: 10 });
  const reqMsg = bridgeWs.sent.find((m) => m.type === 'rpc.req');
  assert.ok(reqMsg);
  assert.equal(reqMsg.method, 'projects.list');

  bridgeWs.receive({
    type: 'rpc.res',
    id: reqMsg.id,
    ok: true,
    result: { projects: [{ id: 'p1', name: 'demo' }] },
  });

  const res = await rpcPromise;
  assert.deepEqual(res, { projects: [{ id: 'p1', name: 'demo' }] });
});

test('RelayHub broadcasts bridge events and manages on-demand desktop stream subscription', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ rpcTimeoutMs: 500 });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'DEV-PC', lsConnected: true });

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

test('RelayHub.unlockDesktopAsync aborts lease and disarms bridge if session is revoked mid-flight', async () => {
  const { RelayHub } = await loadHub();
  let currentEpoch = 1;
  const revoked = new Set();
  const hub = new RelayHub({
    rpcTimeoutMs: 500,
    isSessionValid: (meta) => {
      if (!meta) return false;
      if (meta.epoch !== null && meta.epoch !== currentEpoch) return false;
      if (meta.jti && revoked.has(meta.jti)) return false;
      return true;
    },
  });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  let armReqId = null;
  const origSend = bridgeWs.send.bind(bridgeWs);
  bridgeWs.send = (data) => {
    origSend(data);
    const parsed = JSON.parse(String(data));
    if (parsed.type === 'rpc.req' && parsed.method === 'desktop.arm' && parsed.params?.armed === true) {
      armReqId = parsed.id;
    }
  };

  const unlockPromise = hub.unlockDesktopAsync('jti-race', 600, { epoch: 1 });
  assert.ok(armReqId);

  currentEpoch = 2;
  bridgeWs.receive({ type: 'rpc.res', id: armReqId, ok: true, result: { armed: true } });

  await assert.rejects(() => unlockPromise, (err) => err.code === 'UNAUTHORIZED');
  assert.equal(hub.getDesktopLockState('jti-race').unlocked, false);
  const disarmMsg = bridgeWs.sent.find((m) => m.method === 'desktop.arm' && m.params?.armed === false);
  assert.ok(disarmMsg, 'Bridge must be disarmed if session was revoked during unlock');
  hub.closeAll();
});

test('RelayHub.unlockDesktopAsync aborts if owner disconnects last WS tab mid-flight', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ rpcTimeoutMs: 500 });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const ownerWs = new FakeSocket();
  hub.attachClient(ownerWs, { jti: 'jti-tab', exp: Math.floor(Date.now() / 1000) + 3600, epoch: 1 });

  let armReqId = null;
  const origSend = bridgeWs.send.bind(bridgeWs);
  bridgeWs.send = (data) => {
    origSend(data);
    const parsed = JSON.parse(String(data));
    if (parsed.type === 'rpc.req' && parsed.method === 'desktop.arm' && parsed.params?.armed === true) {
      armReqId = parsed.id;
    }
  };

  const unlockPromise = hub.unlockDesktopAsync('jti-tab', 600, { epoch: 1 });
  assert.ok(armReqId);

  // User closes the only browser tab before bridge responds
  ownerWs.close(1000, 'tab closed');
  bridgeWs.receive({ type: 'rpc.res', id: armReqId, ok: true, result: { armed: true } });

  await assert.rejects(() => unlockPromise, (err) => err.code === 'DESKTOP_LOCKED');
  assert.equal(hub.getDesktopLockState('jti-tab').unlocked, false);
  const disarmMsg = bridgeWs.sent.find((m) => m.method === 'desktop.arm' && m.params?.armed === false);
  assert.ok(disarmMsg, 'Bridge must be disarmed if owner WS disconnected mid-flight');
  hub.closeAll();
});

test('RelayHub.sweepClients pings bridgeWs and evicts half-open bridge connections after missed pong', async () => {
  const { RelayHub } = await loadHub();
  let clock = 5_000_000;
  const hub = new RelayHub({ nowFn: () => clock, clientSweepIntervalMs: 60_000 });

  const bridgeWs = new FakeSocket();
  bridgeWs.pingCount = 0;
  bridgeWs.terminated = false;
  bridgeWs.ping = () => {
    bridgeWs.pingCount += 1;
  };
  bridgeWs.terminate = () => {
    bridgeWs.terminated = true;
    bridgeWs.readyState = 3;
  };

  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });
  hub.unlockDesktop('jti-hb', 600);
  assert.equal(hub.isBridgeOnline(), true);

  // First sweep sends ping; bridge responds with pong -> stays online
  hub.sweepClients();
  assert.equal(bridgeWs.pingCount, 1);
  assert.equal(hub.isBridgeOnline(), true);
  clock += 30_000;
  bridgeWs.emit('pong');
  assert.equal(hub.getBridgeInfo().lastSeenAt, clock);

  // Second sweep sends ping; bridge drops silently (no pong) -> third sweep evicts & auto-locks
  hub.sweepClients();
  assert.equal(bridgeWs.pingCount, 2);
  assert.equal(hub.isBridgeOnline(), true);

  clock += 30_000;
  hub.sweepClients();
  assert.equal(bridgeWs.terminated, true);
  assert.equal(hub.isBridgeOnline(), false);
  assert.equal(hub.getDesktopLockState('jti-hb').unlocked, false);
  hub.closeAll();
});

test('RelayHub tracks remote tasks, emits task.completed notifications, suppresses stopped tasks, and caps history at 30', async () => {
  const { RelayHub } = await loadHub();
  let clock = 10_000_000;
  const hub = new RelayHub({ nowFn: () => clock, clientSweepIntervalMs: 60_000 });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const clientWs = new FakeSocket();
  hub.attachClient(clientWs, { jti: 'jti-notif', exp: Math.floor((clock + 3600_000) / 1000), epoch: 1 });
  assert.equal(clientWs.sent[0].type, 'hello');
  assert.equal(clientWs.sent[0].latestNotificationSeq, 0);
  assert.equal(clientWs.sent[0].activeRemoteTasksCount, 0);

  // 1. Standard flow: dispatched -> running -> idle emits task.completed
  hub.trackRemoteTask('conv-1', { title: '修复登录' });
  assert.equal(hub.getActiveRemoteTasksCount(), 1);

  bridgeWs.receive({
    type: 'event',
    event: 'conversations.updated',
    data: {
      conversations: [{ id: 'conv-1', title: '修复登录问题', runState: 'RUN_STATE_RUNNING' }],
    },
  });
  assert.equal(hub.remoteTasks.get('conv-1')?.state, 'running');

  clock += 500;
  bridgeWs.receive({
    type: 'event',
    event: 'conversations.updated',
    data: {
      conversations: [{ id: 'conv-1', title: '修复登录问题', summary: '已完成修复并验证', runState: 'RUN_STATE_IDLE' }],
    },
  });

  assert.equal(hub.getActiveRemoteTasksCount(), 0);
  const completedEvt = clientWs.sent.find((m) => m.type === 'event' && m.event === 'task.completed');
  assert.ok(completedEvt);
  assert.equal(completedEvt.data.seq, 1);
  assert.equal(completedEvt.data.conversationId, 'conv-1');
  assert.equal(completedEvt.data.title, '修复登录问题');
  assert.equal(completedEvt.data.summary, '已完成修复并验证');
  assert.equal(completedEvt.data.status, 'completed');

  // 2. Fast completion (>= 1500ms without intermediate RUNNING) still emits via transcript.delta or conversations.updated
  hub.trackRemoteTask('conv-fast', { title: '快速任务' });
  clock += 1600;
  bridgeWs.receive({
    type: 'event',
    event: 'transcript.delta',
    data: { conversationId: 'conv-fast', runState: 'RUN_STATE_IDLE', steps: [] },
  });
  assert.equal(hub.getActiveRemoteTasksCount(), 0);
  const pendingAfterFast = hub.getPendingNotifications(1);
  assert.equal(pendingAfterFast.latestSeq, 2);
  assert.equal(pendingAfterFast.events.length, 1);
  assert.equal(pendingAfterFast.events[0].conversationId, 'conv-fast');

  // 3. Manually stopped task must NOT emit task.completed
  clientWs.sent.length = 0;
  hub.trackRemoteTask('conv-stop', { title: '停止的任务' });
  bridgeWs.receive({
    type: 'event',
    event: 'transcript.delta',
    data: { conversationId: 'conv-stop', runState: 'RUN_STATE_RUNNING', steps: [] },
  });
  hub.markRemoteTaskStopping('conv-stop');
  bridgeWs.receive({
    type: 'event',
    event: 'conversations.updated',
    data: {
      conversations: [{ id: 'conv-stop', title: '停止的任务', runState: 'RUN_STATE_IDLE' }],
    },
  });
  assert.equal(hub.getActiveRemoteTasksCount(), 0);
  assert.equal(clientWs.sent.some((m) => m.event === 'task.completed'), false);

  // 4. Running task receiving follow-up message resets stopping=false and stays tracked
  hub.trackRemoteTask('conv-followup', { title: '持续会话' });
  bridgeWs.receive({
    type: 'event',
    event: 'transcript.delta',
    data: { conversationId: 'conv-followup', runState: 'RUN_STATE_RUNNING', steps: [] },
  });
  hub.markRemoteTaskStopping('conv-followup');
  hub.trackRemoteTask('conv-followup', { title: '持续会话' });
  assert.equal(hub.remoteTasks.get('conv-followup')?.stopping, false);

  // 5. Zombie cleanup (> 2 hours inactive)
  clock += 2 * 60 * 60 * 1000 + 1000;
  hub.trackRemoteTask('conv-fresh', { title: '新任务' });
  assert.equal(hub.remoteTasks.has('conv-followup'), false);
  assert.equal(hub.remoteTasks.has('conv-fresh'), true);

  // 6. Cap recentNotifications at 30 entries
  for (let i = 0; i < 35; i += 1) {
    const cid = `conv-cap-${i}`;
    hub.trackRemoteTask(cid, { title: `任务-${i}` });
    clock += 1600;
    bridgeWs.receive({
      type: 'event',
      event: 'conversations.updated',
      data: {
        conversations: [{ id: cid, title: `任务-${i}`, runState: 'RUN_STATE_IDLE' }],
      },
    });
  }
  const allNotifs = hub.getPendingNotifications(0);
  assert.equal(allNotifs.events.length, 30);
  assert.equal(allNotifs.latestSeq, 37);

  hub.closeAll();
});

test('RelayHub tolerates up to 2 missed client pings for mobile backgrounding while strictly closing expired sessions and stale bridge', async () => {
  const { RelayHub } = await loadHub();
  let clock = 20_000_000;
  const hub = new RelayHub({ nowFn: () => clock, clientSweepIntervalMs: 60_000 });

  const clientWs = new FakeSocket();
  clientWs.pingCount = 0;
  clientWs.terminated = false;
  clientWs.ping = () => { clientWs.pingCount += 1; };
  clientWs.terminate = () => {
    clientWs.terminated = true;
    clientWs.readyState = 3;
  };

  const expClient = new FakeSocket();
  const expClosed = [];
  expClient.ping = () => {};
  expClient.on('close', (code) => expClosed.push(code));

  hub.attachClient(clientWs, { jti: 'jti-mobile', exp: Math.floor((clock + 3600_000) / 1000), epoch: 1 });
  hub.attachClient(expClient, { jti: 'jti-exp-now', exp: Math.floor((clock + 10_000) / 1000), epoch: 1 });

  // Sweep 1: sends ping, sets alive=false
  hub.sweepClients();
  assert.equal(clientWs.pingCount, 1);
  assert.equal(clientWs.terminated, false);

  // Sweep 2 (missedPings -> 1): stays connected, sends ping
  clock += 20_000; // expClient now expired!
  hub.sweepClients();
  assert.deepEqual(expClosed, [4003]);
  assert.equal(clientWs.terminated, false);
  assert.equal(clientWs.pingCount, 2);

  // Sweep 3 (missedPings -> 2): still stays connected, sends ping
  hub.sweepClients();
  assert.equal(clientWs.terminated, false);
  assert.equal(clientWs.pingCount, 3);

  // Client wakes up and sends pong -> resets missedPings
  clientWs.emit('pong');
  hub.sweepClients();
  assert.equal(clientWs.terminated, false);

  // Now miss 3 sweeps without pong -> terminated on 3rd missed sweep
  hub.sweepClients(); // missedPings=1
  assert.equal(clientWs.terminated, false);
  hub.sweepClients(); // missedPings=2
  assert.equal(clientWs.terminated, false);
  hub.sweepClients(); // missedPings=3 -> evicted
  assert.equal(clientWs.terminated, true);
  assert.equal(hub.clients.size, 0);

  hub.closeAll();
});

test('RelayHub permits 2560p q95 desktop.subscribe streams and defaults to 1600p q84', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ nowFn: () => 50_000_000 });
  assert.equal(hub.lastDesktopConfig.maxWidth, 1600);
  assert.equal(hub.lastDesktopConfig.quality, 84);

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const clientWs = new FakeSocket();
  hub.attachClient(clientWs, { jti: 'j-hd', exp: 99_999_999, epoch: 1 });
  clientWs.receive({
    type: 'desktop.subscribe',
    enabled: true,
    fps: 2,
    quality: 95,
    maxWidth: 2560,
    screenId: '0',
  });

  const cmd = bridgeWs.sent.find((m) => m.method === 'desktop.stream' && m.params?.enabled === true);
  assert.ok(cmd);
  assert.equal(cmd.params.maxWidth, 2560);
  assert.equal(cmd.params.quality, 95);
  hub.closeAll();
});

test('RelayHub permits 30/60fps desktop.subscribe streams (clamped at 60) and drops desktop.frame on slow client backpressure', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ nowFn: () => 60_000_000 });

  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const fastClient = new FakeSocket();
  const slowClient = new FakeSocket();
  fastClient.bufferedAmount = 0;
  slowClient.bufferedAmount = 5 * 1024 * 1024;
  hub.attachClient(fastClient, { jti: 'j-fast', exp: 99_999_999, epoch: 1 });
  hub.attachClient(slowClient, { jti: 'j-slow', exp: 99_999_999, epoch: 1 });

  fastClient.receive({ type: 'desktop.subscribe', enabled: true, fps: 30, quality: 84, maxWidth: 1600 });
  let cmd = bridgeWs.sent.filter((m) => m.method === 'desktop.stream').pop();
  assert.equal(cmd.params.fps, 30);

  slowClient.receive({ type: 'desktop.subscribe', enabled: true, fps: 120, quality: 84, maxWidth: 1600 });
  cmd = bridgeWs.sent.filter((m) => m.method === 'desktop.stream').pop();
  assert.equal(cmd.params.fps, 60);

  bridgeWs.receive({ type: 'event', event: 'desktop.frame', data: { jpegBase64: 'xyz', ts: 42 } });
  assert.equal(fastClient.sent.some((m) => m.event === 'desktop.frame'), true);
  assert.equal(slowClient.sent.some((m) => m.event === 'desktop.frame'), false);

  // Client desktop.ack forwards directly to bridgeWs for end-to-end congestion window control
  fastClient.receive({ type: 'desktop.ack', seq: 17 });
  const ackMsg = bridgeWs.sent.find((m) => m.type === 'desktop.ack');
  assert.ok(ackMsg, 'RelayHub must forward desktop.ack to bridgeWs');
  assert.equal(ackMsg.seq, 17);

  // Client desktop.keyframe triggers desktop.stream with forceKeyframe: true
  fastClient.receive({ type: 'desktop.keyframe' });
  const kfCmd = bridgeWs.sent.filter((m) => m.method === 'desktop.stream').pop();
  assert.equal(kfCmd.params.forceKeyframe, true);

  hub.closeAll();
});

test('RelayHub immediately pushes desktop.stream and watch.set when bridge connects AFTER client subscribed', async () => {
  const { RelayHub } = await loadHub();
  const hub = new RelayHub({ nowFn: () => 70_000_000 });

  // Client connects and subscribes to monitor & watch BEFORE bridgeWs attaches!
  const clientWs = new FakeSocket();
  hub.attachClient(clientWs, { jti: 'j-early', exp: 99_999_999, epoch: 1 });
  clientWs.receive({ type: 'watch.conversation', conversationId: 'conv-early' });
  clientWs.receive({ type: 'desktop.subscribe', enabled: true, fps: 60, quality: 88, maxWidth: 1920, screenId: '0' });

  // 1 second later, Bridge connects and sends bridge.hello
  const bridgeWs = new FakeSocket();
  hub.attachBridge(bridgeWs);
  bridgeWs.receive({ type: 'bridge.hello', hostname: 'WIN', lsConnected: true });

  const watchCmd = bridgeWs.sent.find((m) => m.method === 'watch.set');
  assert.ok(watchCmd, 'Bridge must receive watch.set on late bridge.hello');
  assert.deepEqual(watchCmd.params.conversationIds, ['conv-early']);

  const streamCmd = bridgeWs.sent.find((m) => m.method === 'desktop.stream');
  assert.ok(streamCmd, 'Bridge must receive desktop.stream on late bridge.hello');
  assert.equal(streamCmd.params.enabled, true);
  assert.equal(streamCmd.params.fps, 60);
  assert.equal(streamCmd.params.maxWidth, 1920);
  assert.equal(streamCmd.params.forceKeyframe, true);

  // Client subscribing with preferVp8: true propagates preferVp8 to bridge desktop.stream
  bridgeWs.sent.length = 0;
  clientWs.receive({
    type: 'desktop.subscribe',
    enabled: true,
    fps: 30,
    quality: 84,
    maxWidth: 1600,
    screenId: '0',
    preferVp8: true,
  });
  const vp8Cmd = bridgeWs.sent.find((m) => m.method === 'desktop.stream');
  assert.ok(vp8Cmd, 'Bridge must receive updated desktop.stream when preferVp8 changes');
  assert.equal(vp8Cmd.params.preferVp8, true);

  // Client subscribing with videoCodec: 'vp9_444' propagates full-chroma codec tier to bridge
  bridgeWs.sent.length = 0;
  clientWs.receive({
    type: 'desktop.subscribe',
    enabled: true,
    fps: 30,
    quality: 93,
    maxWidth: 2560,
    screenId: '0',
    preferVp8: true,
    videoCodec: 'vp9_444',
  });
  const vp9Cmd = bridgeWs.sent.find((m) => m.method === 'desktop.stream');
  assert.ok(vp9Cmd, 'Bridge must receive updated desktop.stream when videoCodec changes to vp9_444');
  assert.equal(vp9Cmd.params.videoCodec, 'vp9_444');

  hub.closeAll();
});
