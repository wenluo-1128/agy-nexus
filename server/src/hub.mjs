import crypto from 'node:crypto';

const WS_OPEN = 1;
const DEFAULT_MAX_PENDING_RPC = 64;
const DEFAULT_MAX_CLIENTS = 10;
const DEFAULT_MAX_DESKTOP_INPUTS_PER_SEC = 40;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
const MAX_DESKTOP_LEASE_SEC = 600;
const MAX_CLIENT_MISSED_PINGS = 3;
const MAX_RECENT_NOTIFICATIONS = 30;
const REMOTE_TASK_ZOMBIE_TTL_MS = 2 * 60 * 60 * 1000;
const FAST_COMPLETE_MIN_AGE_MS = 1500;
const MAX_DESKTOP_FRAME_BUFFERED_BYTES = 768 * 1024;
const CODEC_RANK = { '': 0, vp8: 1, vp9: 2, vp9_444: 3 };
const RANK_TO_CODEC = ['', 'vp8', 'vp9', 'vp9_444'];

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== WS_OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

export class RelayHub {
  constructor({
    rpcTimeoutMs = 30_000,
    maxPendingRpc = DEFAULT_MAX_PENDING_RPC,
    maxClients = DEFAULT_MAX_CLIENTS,
    maxDesktopInputsPerSec = DEFAULT_MAX_DESKTOP_INPUTS_PER_SEC,
    clientSweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
    nowFn = () => Date.now(),
    isSessionValid = null,
    onAudit = null,
  } = {}) {
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.maxPendingRpc = maxPendingRpc;
    this.maxClients = maxClients;
    this.maxDesktopInputsPerSec = maxDesktopInputsPerSec;
    this.nowFn = nowFn;
    this.isSessionValid = typeof isSessionValid === 'function' ? isSessionValid : null;
    this.onAudit = typeof onAudit === 'function' ? onAudit : null;

    this.bridgeWs = null;
    this.bridgeAlive = false;
    this.bridgeInfo = {
      online: false,
      bridgeId: null,
      hostname: null,
      platform: null,
      lsConnected: false,
      capabilities: [],
      connectedAt: null,
      lastSeenAt: null,
      activeWatchers: 0,
      desktopArmed: false,
      desktopArmedUntil: null,
    };
    this.pendingRpc = new Map();
    this.clients = new Map();
    this.lastWatchKey = '';
    this.lastDesktopConfig = {
      enabled: false,
      fps: 1.5,
      quality: 84,
      maxWidth: 1600,
      screenId: '0',
      preferVp8: false,
      videoCodec: '',
    };
    this._droppedDesktopFrame = false;

    this.desktopLease = null; // { jti, expiresAtMs }
    this.desktopLeaseTimer = null;
    this._leaseSeq = 0;
    this._pendingUnlocks = new Map(); // jti -> in-flight count

    this.remoteTasks = new Map(); // conversationId -> { state, title, dispatchedAt, lastUpdateAt, stopping }
    this.notificationSeq = 0;
    this.recentNotifications = [];

    this._sweepTimer = setInterval(() => {
      this.sweepClients();
    }, clientSweepIntervalMs);
    if (typeof this._sweepTimer.unref === 'function') {
      this._sweepTimer.unref();
    }
  }

  isBridgeOnline() {
    return Boolean(this.bridgeWs && this.bridgeWs.readyState === WS_OPEN);
  }

  getBridgeInfo() {
    return {
      ...this.bridgeInfo,
      online: this.isBridgeOnline(),
      connectedClients: this.clients.size,
    };
  }

  _clearLeaseTimer() {
    if (this.desktopLeaseTimer) {
      clearTimeout(this.desktopLeaseTimer);
      this.desktopLeaseTimer = null;
    }
  }

  isDesktopUnlockedFor(jti) {
    if (!this.desktopLease) return false;
    if (this.nowFn() >= this.desktopLease.expiresAtMs) {
      this.lockDesktop('expired');
      return false;
    }
    return Boolean(jti && this.desktopLease.jti === jti);
  }

  getDesktopLockState(jti = null) {
    if (this.desktopLease && this.nowFn() >= this.desktopLease.expiresAtMs) {
      this.lockDesktop('expired');
    }
    if (!this.desktopLease) {
      return { unlocked: false, expiresAt: null };
    }
    if (jti !== null && this.desktopLease.jti !== jti) {
      return { unlocked: false, expiresAt: null };
    }
    return {
      unlocked: true,
      expiresAt: new Date(this.desktopLease.expiresAtMs).toISOString(),
    };
  }

  _notifyOwnerLockChanged(jti, state) {
    if (!jti) return;
    const payload = { type: 'event', event: 'desktop.lock_changed', data: state };
    for (const [clientWs, meta] of this.clients.entries()) {
      if (meta.jti === jti) {
        safeSend(clientWs, payload);
      }
    }
  }

  _setDesktopLease(ownerJti, clampedTtl) {
    const expiresAtMs = this.nowFn() + clampedTtl * 1000;
    this.desktopLease = { jti: ownerJti, expiresAtMs };
    this._clearLeaseTimer();
    this.desktopLeaseTimer = setTimeout(() => {
      this.lockDesktop('expired');
    }, clampedTtl * 1000);
    if (typeof this.desktopLeaseTimer.unref === 'function') {
      this.desktopLeaseTimer.unref();
    }
    const res = {
      unlocked: true,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSec: clampedTtl,
    };
    this._notifyOwnerLockChanged(ownerJti, res);
    return res;
  }

  async unlockDesktopAsync(jti, ttlSec = MAX_DESKTOP_LEASE_SEC, { epoch = null } = {}) {
    const clampedTtl = Math.max(1, Math.min(MAX_DESKTOP_LEASE_SEC, Math.floor(Number(ttlSec) || MAX_DESKTOP_LEASE_SEC)));
    const ownerJti = String(jti || '');
    const mySeq = ++this._leaseSeq;
    const wasOnline = this.isBridgeOnline();
    if (ownerJti) {
      this._pendingUnlocks.set(ownerJti, (this._pendingUnlocks.get(ownerJti) || 0) + 1);
    }
    try {
      if (wasOnline) {
        await this.callBridge('desktop.arm', { armed: true, ttlSec: clampedTtl }, { timeoutMs: 8000 });
      }
    } finally {
      if (ownerJti) {
        const left = (this._pendingUnlocks.get(ownerJti) || 1) - 1;
        if (left <= 0) this._pendingUnlocks.delete(ownerJti);
        else this._pendingUnlocks.set(ownerJti, left);
      }
    }

    if (this.isSessionValid && !this.isSessionValid({ jti: ownerJti || null, epoch })) {
      if (mySeq === this._leaseSeq) {
        this._fireBridgeCommand('desktop.arm', { armed: false, ttlSec: 0 });
      }
      const err = new Error('Session expired or revoked');
      err.status = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    if (mySeq !== this._leaseSeq || (wasOnline && !this.isBridgeOnline())) {
      const err = new Error('Desktop unlock aborted');
      err.status = 409;
      err.code = 'DESKTOP_LOCKED';
      throw err;
    }

    return this._setDesktopLease(ownerJti, clampedTtl);
  }

  unlockDesktop(jti, ttlSec = MAX_DESKTOP_LEASE_SEC) {
    const clampedTtl = Math.max(1, Math.min(MAX_DESKTOP_LEASE_SEC, Math.floor(Number(ttlSec) || MAX_DESKTOP_LEASE_SEC)));
    const ownerJti = String(jti || '');
    this._leaseSeq += 1;
    this._fireBridgeCommand('desktop.arm', { armed: true, ttlSec: clampedTtl });
    return this._setDesktopLease(ownerJti, clampedTtl);
  }

  lockDesktop(reason = 'manual') {
    this._leaseSeq += 1;
    const wasUnlocked = Boolean(this.desktopLease);
    this.desktopLease = null;
    this._clearLeaseTimer();
    this._fireBridgeCommand('desktop.arm', { armed: false, ttlSec: 0 });
    if (wasUnlocked) {
      this.broadcastEvent('desktop.locked', { reason });
    }
    return { unlocked: false, expiresAt: null };
  }

  lockDesktopIfOwner(jti, reason = 'owner_disconnected') {
    const ownsActive = Boolean(jti && this.desktopLease && this.desktopLease.jti === jti);
    const ownsPending = Boolean(jti && this._pendingUnlocks.has(jti));
    if (ownsActive || ownsPending) {
      if (reason === 'ws_disconnect' || reason === 'ws_timeout') {
        // Keep lease alive if this same authenticated session still has another open WS tab/connection
        for (const meta of this.clients.values()) {
          if (meta.jti === jti) return null;
        }
      }
      return this.lockDesktop(reason);
    }
    return null;
  }

  attachBridge(ws) {
    if (this.bridgeWs && this.bridgeWs !== ws) {
      const old = this.bridgeWs;
      this.bridgeWs = null;
      this._rejectAllPending('Bridge replaced by newer connection');
      this.lockDesktop('bridge_replaced');
      try {
        old.close(4001, 'Replaced by new bridge connection');
      } catch {
        // ignore
      }
    } else if (this.desktopLease) {
      this.lockDesktop('bridge_reconnected');
    }

    this.bridgeWs = ws;
    this.bridgeAlive = true;
    this.bridgeInfo = {
      online: true,
      bridgeId: null,
      hostname: null,
      platform: null,
      lsConnected: false,
      capabilities: [],
      connectedAt: new Date().toISOString(),
      lastSeenAt: this.nowFn(),
      activeWatchers: 0,
      desktopArmed: false,
      desktopArmedUntil: null,
    };

    ws.on('pong', () => {
      if (this.bridgeWs !== ws) return;
      this.bridgeAlive = true;
      this.bridgeInfo.lastSeenAt = this.nowFn();
    });

    ws.on('message', (raw) => {
      this._onBridgeMessage(ws, raw);
    });

    ws.on('close', () => {
      if (this.bridgeWs !== ws) return;
      this._detachCurrentBridge('Local Antigravity bridge disconnected', 'bridge_disconnected');
    });

    ws.on('error', () => {
      // handled by close
    });
  }

  _detachCurrentBridge(rpcErrorMsg, lockReason) {
    this.bridgeWs = null;
    this.bridgeAlive = false;
    this.bridgeInfo.online = false;
    this.bridgeInfo.lsConnected = false;
    this.bridgeInfo.desktopArmed = false;
    this.bridgeInfo.desktopArmedUntil = null;
    this.lastWatchKey = '';
    this.lastDesktopConfig = {
      enabled: false,
      fps: 1.5,
      quality: 84,
      maxWidth: 1600,
      screenId: '0',
      preferVp8: false,
      videoCodec: '',
    };
    this._droppedDesktopFrame = false;
    this._rejectAllPending(rpcErrorMsg);
    this.lockDesktop(lockReason);
    this.broadcastEvent('bridge.status', this.getBridgeInfo());
  }

  _onBridgeMessage(ws, raw) {
    if (this.bridgeWs !== ws) return;
    this.bridgeAlive = true;
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    this.bridgeInfo.lastSeenAt = this.nowFn();

    if (msg.type === 'ping') {
      safeSend(ws, { type: 'pong', ts: msg.ts || this.nowFn() });
      return;
    }

    if (msg.type === 'bridge.hello') {
      this.bridgeInfo = {
        ...this.bridgeInfo,
        online: true,
        bridgeId: typeof msg.bridgeId === 'string' && msg.bridgeId ? msg.bridgeId.slice(0, 128) : 'local-antigravity',
        hostname: typeof msg.hostname === 'string' && msg.hostname ? msg.hostname.slice(0, 128) : 'Windows Host',
        platform: typeof msg.platform === 'string' && msg.platform ? msg.platform.slice(0, 32) : 'win32',
        lsConnected: Boolean(msg.lsConnected),
        capabilities: Array.isArray(msg.capabilities)
          ? msg.capabilities.filter((c) => typeof c === 'string').slice(0, 32)
          : [],
        lastSeenAt: this.nowFn(),
        desktopArmed: false,
        desktopArmedUntil: null,
      };
      this.lastWatchKey = '';
      this.lastDesktopConfig = {
        enabled: false,
        fps: 1.5,
        quality: 84,
        maxWidth: 1600,
        screenId: '0',
        preferVp8: false,
      };
      this._droppedDesktopFrame = false;
      this.broadcastEvent('bridge.status', this.getBridgeInfo());
      this._syncWatchState();
      this._syncDesktopStreamState({ forceKeyframe: true });
      return;
    }

    if (msg.type === 'rpc.res' && typeof msg.id === 'string') {
      const entry = this.pendingRpc.get(msg.id);
      if (!entry) return;
      this.pendingRpc.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(msg.error?.message || 'Bridge RPC failed');
        err.code = msg.error?.code || 'BRIDGE_ERROR';
        entry.reject(err);
      }
      return;
    }

    if (msg.type === 'event' && typeof msg.event === 'string') {
      if (msg.event === 'bridge.status' && msg.data && typeof msg.data === 'object') {
        const d = msg.data;
        if (typeof d.lsConnected === 'boolean') this.bridgeInfo.lsConnected = d.lsConnected;
        if (typeof d.hostname === 'string' && d.hostname) this.bridgeInfo.hostname = d.hostname.slice(0, 128);
        if (typeof d.activeWatchers === 'number' && Number.isFinite(d.activeWatchers)) {
          this.bridgeInfo.activeWatchers = Math.max(0, Math.floor(d.activeWatchers));
        }
        if (typeof d.desktopArmed === 'boolean') this.bridgeInfo.desktopArmed = d.desktopArmed;
        if (d.desktopArmedUntil === null || (typeof d.desktopArmedUntil === 'number' && Number.isFinite(d.desktopArmedUntil))) {
          this.bridgeInfo.desktopArmedUntil = d.desktopArmedUntil;
        }
        this.broadcastEvent('bridge.status', this.getBridgeInfo());
        return;
      }
      if (msg.event === 'desktop.frame') {
        let droppedAny = false;
        let sentAny = false;
        for (const [clientWs, meta] of this.clients.entries()) {
          if (meta.desktop.enabled) {
            if (Number(clientWs.bufferedAmount || 0) > MAX_DESKTOP_FRAME_BUFFERED_BYTES) {
              droppedAny = true;
              continue;
            }
            if (safeSend(clientWs, { type: 'event', event: 'desktop.frame', data: msg.data })) {
              sentAny = true;
            }
          }
        }
        if (droppedAny) {
          this._droppedDesktopFrame = true;
        } else if (sentAny && this._droppedDesktopFrame) {
          this._droppedDesktopFrame = false;
          this._syncDesktopStreamState({ forceKeyframe: true });
        }
        return;
      }
      if (msg.event === 'transcript.delta') {
        const targetCid = msg.data?.conversationId;
        for (const [clientWs, meta] of this.clients.entries()) {
          if (!targetCid || !meta.watchedConversationId || meta.watchedConversationId === targetCid) {
            safeSend(clientWs, { type: 'event', event: 'transcript.delta', data: msg.data });
          }
        }
        if (targetCid && typeof msg.data?.runState === 'string') {
          this._advanceRemoteTask(targetCid, msg.data.runState);
        }
        return;
      }
      this.broadcastEvent(msg.event, msg.data);
      if (msg.event === 'conversations.updated' && Array.isArray(msg.data?.conversations)) {
        for (const conv of msg.data.conversations) {
          if (conv && typeof conv.id === 'string' && conv.id) {
            this._advanceRemoteTask(conv.id, conv.runState, {
              title: conv.title,
              summary: conv.summary,
              updateTime: conv.updateTime,
            });
          }
        }
      }
    }
  }

  _rejectAllPending(message) {
    for (const [id, entry] of this.pendingRpc.entries()) {
      clearTimeout(entry.timer);
      const err = new Error(message);
      err.code = 'BRIDGE_OFFLINE';
      entry.reject(err);
      this.pendingRpc.delete(id);
    }
  }

  callBridge(method, params = {}, { timeoutMs } = {}) {
    if (!this.isBridgeOnline()) {
      const err = new Error('Local Antigravity bridge is offline');
      err.code = 'BRIDGE_OFFLINE';
      return Promise.reject(err);
    }
    if (this.pendingRpc.size >= this.maxPendingRpc) {
      const err = new Error('Too many pending bridge RPC requests');
      err.code = 'TOO_MANY_PENDING_RPC';
      err.status = 429;
      return Promise.reject(err);
    }
    const id = crypto.randomUUID();
    const effectiveTimeout = timeoutMs || this.rpcTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        const err = new Error(`Bridge RPC timed out: ${method}`);
        err.code = 'RPC_TIMEOUT';
        reject(err);
      }, effectiveTimeout);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingRpc.set(id, { resolve, reject, timer, method });
      const sent = safeSend(this.bridgeWs, { type: 'rpc.req', id, method, params });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        const err = new Error('Failed to send RPC to local bridge');
        err.code = 'BRIDGE_OFFLINE';
        reject(err);
      }
    });
  }

  _fireBridgeCommand(method, params) {
    if (!this.isBridgeOnline()) return;
    const id = `auto-${crypto.randomUUID()}`;
    safeSend(this.bridgeWs, { type: 'rpc.req', id, method, params });
  }

  attachClient(ws, session = null, { ip = '' } = {}) {
    if (this.clients.size >= this.maxClients) {
      try {
        ws.close(4008, 'Too many connected clients');
      } catch {
        // ignore
      }
      return false;
    }

    const meta = {
      watchedConversationId: null,
      desktop: {
        enabled: false,
        fps: 1.5,
        quality: 84,
        maxWidth: 1600,
        screenId: '0',
        preferVp8: false,
        videoCodec: '',
        updatedAt: 0,
      },
      jti: typeof session?.jti === 'string' && session.jti ? session.jti : null,
      exp: typeof session?.exp === 'number' && Number.isFinite(session.exp) ? session.exp : null,
      epoch: typeof session?.epoch === 'number' && Number.isFinite(session.epoch) ? session.epoch : null,
      ip: String(ip || ''),
      alive: true,
      missedPings: 0,
      inputTimestamps: [],
    };
    this.clients.set(ws, meta);
    safeSend(ws, {
      type: 'hello',
      bridge: this.getBridgeInfo(),
      desktopLock: this.getDesktopLockState(meta.jti),
      latestNotificationSeq: this.notificationSeq,
      activeRemoteTasksCount: this.getActiveRemoteTasksCount(),
    });

    ws.on('pong', () => {
      meta.alive = true;
      meta.missedPings = 0;
    });

    ws.on('message', (raw) => {
      meta.alive = true;
      meta.missedPings = 0;
      this._onClientMessage(ws, raw);
    });

    ws.on('close', () => {
      const existed = this.clients.delete(ws);
      if (existed) {
        if (meta.jti) {
          this.lockDesktopIfOwner(meta.jti, 'ws_disconnect');
        }
        this._syncWatchState();
        this._syncDesktopStreamState();
      }
    });

    ws.on('error', () => {
      // handled by close
    });
    return true;
  }

  _onClientMessage(ws, raw) {
    const meta = this.clients.get(ws);
    if (!meta) return;
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      safeSend(ws, { type: 'pong', ts: msg.ts || this.nowFn() });
      return;
    }

    if (msg.type === 'watch.conversation') {
      meta.watchedConversationId = typeof msg.conversationId === 'string' && msg.conversationId ? msg.conversationId : null;
      this._syncWatchState();
      return;
    }

    if (msg.type === 'unwatch.conversation') {
      meta.watchedConversationId = null;
      this._syncWatchState();
      return;
    }

    if (msg.type === 'desktop.subscribe') {
      const wasEnabled = Boolean(meta.desktop?.enabled);
      const cleanScreenId =
        typeof msg.screenId === 'string' && /^[a-zA-Z0-9_-]{1,16}$/.test(msg.screenId)
          ? msg.screenId
          : '0';
      const nextEnabled = Boolean(msg.enabled);
      const rawCodec = typeof msg.videoCodec === 'string' ? msg.videoCodec.trim().toLowerCase() : '';
      const cleanCodec =
        rawCodec === 'vp9_444' || rawCodec === 'vp9' || rawCodec === 'vp8'
          ? rawCodec
          : msg.preferVp8
          ? 'vp8'
          : '';
      meta.desktop = {
        enabled: nextEnabled,
        fps: Math.max(0.5, Math.min(60, Number(msg.fps) || 1.5)),
        quality: Math.max(20, Math.min(95, Number(msg.quality) || 84)),
        maxWidth: Math.max(480, Math.min(2560, Number(msg.maxWidth) || 1600)),
        screenId: cleanScreenId,
        preferVp8: Boolean(cleanCodec),
        videoCodec: cleanCodec,
        updatedAt: this.nowFn(),
      };
      this._syncDesktopStreamState({ forceKeyframe: !wasEnabled && nextEnabled });
      return;
    }

    if (msg.type === 'desktop.ack') {
      const seq = Number(msg.seq);
      if (Number.isFinite(seq) && seq > 0 && this.isBridgeOnline()) {
        safeSend(this.bridgeWs, { type: 'desktop.ack', seq: Math.floor(seq) });
      }
      return;
    }

    if (msg.type === 'desktop.keyframe') {
      if (meta.desktop?.enabled) {
        this._syncDesktopStreamState({ forceKeyframe: true });
      }
      return;
    }

    if (msg.type === 'desktop.input') {
      if (!this.isDesktopUnlockedFor(meta.jti)) {
        safeSend(ws, {
          type: 'event',
          event: 'desktop.locked',
          data: {
            code: 'DESKTOP_LOCKED',
            reason: 'locked',
            error: '请先解锁触控后再操控桌面',
          },
        });
        return;
      }

      const now = this.nowFn();
      meta.inputTimestamps = meta.inputTimestamps.filter((t) => now - t < 1000);
      if (meta.inputTimestamps.length >= this.maxDesktopInputsPerSec) {
        return;
      }
      meta.inputTimestamps.push(now);

      const action = String(msg.action || '').trim().toLowerCase();
      if (this.onAudit) {
        if (action === 'type') {
          this.onAudit({
            type: 'desktop.input.type',
            ip: meta.ip,
            detail: `len=${String(msg.text || '').length}`,
          });
        } else if (action === 'hotkey') {
          const summary = Array.isArray(msg.keys)
            ? msg.keys.slice(0, 6).map((k) => String(k).slice(0, 16)).join('+')
            : '';
          this.onAudit({
            type: 'desktop.input.hotkey',
            ip: meta.ip,
            detail: summary,
          });
        }
      }

      if (!this.isBridgeOnline()) return;
      const cleanScreenId =
        typeof msg.screenId === 'string' && /^[a-zA-Z0-9_-]{1,16}$/.test(msg.screenId)
          ? msg.screenId
          : undefined;
      this._fireBridgeCommand('desktop.control', {
        action: msg.action,
        x: msg.x,
        y: msg.y,
        dx: msg.dx,
        dy: msg.dy,
        text: msg.text,
        key: msg.key,
        keys: msg.keys,
        ...(cleanScreenId ? { screenId: cleanScreenId } : {}),
      });
    }
  }

  sweepClients() {
    const nowSec = Math.floor(this.nowFn() / 1000);
    let removedAny = false;

    for (const [clientWs, meta] of Array.from(this.clients.entries())) {
      const expired = meta.exp !== null && nowSec >= meta.exp;
      const invalid = this.isSessionValid ? !this.isSessionValid(meta) : false;
      if (expired || invalid) {
        this.clients.delete(clientWs);
        removedAny = true;
        if (meta.jti) {
          this.lockDesktopIfOwner(meta.jti, 'session_expired');
        }
        try {
          clientWs.close(4003, 'Session expired or revoked');
        } catch {
          // ignore
        }
        continue;
      }

      if (typeof clientWs.ping === 'function') {
        if (!meta.alive) {
          meta.missedPings += 1;
          if (meta.missedPings >= MAX_CLIENT_MISSED_PINGS) {
            this.clients.delete(clientWs);
            removedAny = true;
            if (meta.jti) {
              this.lockDesktopIfOwner(meta.jti, 'ws_timeout');
            }
            try {
              if (typeof clientWs.terminate === 'function') {
                clientWs.terminate();
              } else {
                clientWs.close(4002, 'Heartbeat timeout');
              }
            } catch {
              // ignore
            }
          } else {
            try {
              clientWs.ping();
            } catch {
              // ignore
            }
          }
        } else {
          meta.alive = false;
          meta.missedPings = 0;
          try {
            clientWs.ping();
          } catch {
            // ignore
          }
        }
      }
    }

    if (removedAny) {
      this._syncWatchState();
      this._syncDesktopStreamState();
    }

    if (this.bridgeWs && typeof this.bridgeWs.ping === 'function') {
      if (!this.bridgeAlive) {
        const staleWs = this.bridgeWs;
        this._detachCurrentBridge('Local Antigravity bridge heartbeat timeout', 'bridge_timeout');
        try {
          if (typeof staleWs.terminate === 'function') {
            staleWs.terminate();
          } else {
            staleWs.close(4002, 'Bridge heartbeat timeout');
          }
        } catch {
          // ignore
        }
      } else {
        this.bridgeAlive = false;
        try {
          this.bridgeWs.ping();
        } catch {
          // ignore
        }
      }
    }
  }

  disconnectClientsByJti(jti, reason = 'Session logged out') {
    if (!jti) return;
    let removedAny = false;
    for (const [clientWs, meta] of Array.from(this.clients.entries())) {
      if (meta.jti === jti) {
        this.clients.delete(clientWs);
        removedAny = true;
        try {
          clientWs.close(4003, reason);
        } catch {
          // ignore
        }
      }
    }
    this.lockDesktopIfOwner(jti, 'logout');
    if (removedAny) {
      this._syncWatchState();
      this._syncDesktopStreamState();
    }
  }

  _syncWatchState() {
    if (!this.isBridgeOnline()) return;
    const watched = [];
    for (const meta of this.clients.values()) {
      if (meta.watchedConversationId && !watched.includes(meta.watchedConversationId)) {
        watched.push(meta.watchedConversationId);
      }
    }
    const nextKey = watched.join(',');
    if (nextKey === this.lastWatchKey) return;
    this.lastWatchKey = nextKey;
    this._fireBridgeCommand('watch.set', {
      conversationId: watched[0] || null,
      conversationIds: watched,
    });
  }

  disconnectAllClients(reason = 'Session revoked') {
    this.lockDesktop('revoke_all');
    for (const clientWs of Array.from(this.clients.keys())) {
      try {
        clientWs.close(4003, reason);
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this._syncWatchState();
    this._syncDesktopStreamState();
  }

  _syncDesktopStreamState({ forceKeyframe = false } = {}) {
    if (!this.isBridgeOnline()) return;
    let anyEnabled = false;
    let minCodecRank = 3;
    let maxFps = 1.0;
    let maxQuality = 50;
    let maxWidth = 800;
    let activeScreenId = '0';
    let latestScreenTs = -1;

    for (const meta of this.clients.values()) {
      if (meta.desktop.enabled) {
        anyEnabled = true;
        const cRank = CODEC_RANK[meta.desktop.videoCodec || (meta.desktop.preferVp8 ? 'vp8' : '')] ?? 0;
        minCodecRank = Math.min(minCodecRank, cRank);
        maxFps = Math.max(maxFps, meta.desktop.fps);
        maxQuality = Math.max(maxQuality, meta.desktop.quality);
        maxWidth = Math.max(maxWidth, meta.desktop.maxWidth);
        const ts = meta.desktop.updatedAt || 0;
        if (ts >= latestScreenTs) {
          latestScreenTs = ts;
          activeScreenId = meta.desktop.screenId || '0';
        }
      }
    }

    const videoCodec = anyEnabled ? RANK_TO_CODEC[minCodecRank] || '' : '';
    const preferVp8 = Boolean(videoCodec);
    const codecChanged =
      anyEnabled &&
      (videoCodec !== (this.lastDesktopConfig.videoCodec || '') ||
        preferVp8 !== Boolean(this.lastDesktopConfig.preferVp8));
    const shouldForceKf = Boolean((forceKeyframe || codecChanged) && anyEnabled);
    const next = {
      enabled: anyEnabled,
      fps: maxFps,
      quality: maxQuality,
      maxWidth,
      screenId: activeScreenId,
      preferVp8,
      videoCodec,
    };
    const changed =
      shouldForceKf ||
      next.enabled !== this.lastDesktopConfig.enabled ||
      (anyEnabled &&
        (next.fps !== this.lastDesktopConfig.fps ||
          next.quality !== this.lastDesktopConfig.quality ||
          next.maxWidth !== this.lastDesktopConfig.maxWidth ||
          next.screenId !== this.lastDesktopConfig.screenId ||
          next.preferVp8 !== this.lastDesktopConfig.preferVp8 ||
          next.videoCodec !== this.lastDesktopConfig.videoCodec));

    if (changed) {
      this.lastDesktopConfig = next;
      this._fireBridgeCommand('desktop.stream', shouldForceKf ? { ...next, forceKeyframe: true } : next);
    }
  }

  _pruneStaleRemoteTasks(now = this.nowFn()) {
    for (const [cid, task] of this.remoteTasks.entries()) {
      if (now - task.lastUpdateAt > REMOTE_TASK_ZOMBIE_TTL_MS) {
        this.remoteTasks.delete(cid);
      }
    }
  }

  trackRemoteTask(conversationId, { title = '' } = {}) {
    const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!cid) return null;
    const now = this.nowFn();
    this._pruneStaleRemoteTasks(now);

    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 120) : '';
    const existing = this.remoteTasks.get(cid);
    if (existing) {
      const next = {
        state: existing.state === 'running' ? 'running' : 'dispatched',
        title: cleanTitle || existing.title,
        dispatchedAt: now,
        lastUpdateAt: now,
        stopping: false,
      };
      this.remoteTasks.set(cid, next);
      return { ...next };
    }

    const entry = {
      state: 'dispatched',
      title: cleanTitle,
      dispatchedAt: now,
      lastUpdateAt: now,
      stopping: false,
    };
    this.remoteTasks.set(cid, entry);
    return { ...entry };
  }

  markRemoteTaskStopping(conversationId) {
    const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!cid) return false;
    const task = this.remoteTasks.get(cid);
    if (!task) return false;
    task.stopping = true;
    task.lastUpdateAt = this.nowFn();
    return true;
  }

  getActiveRemoteTasksCount() {
    this._pruneStaleRemoteTasks();
    return this.remoteTasks.size;
  }

  getPendingNotifications(sinceSeq = 0) {
    this._pruneStaleRemoteTasks();
    const floor = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
    return {
      latestSeq: this.notificationSeq,
      activeRemoteTasksCount: this.remoteTasks.size,
      events: this.recentNotifications.filter((evt) => evt.seq > floor),
    };
  }

  _advanceRemoteTask(conversationId, rawRunState, { title = '', summary = '', updateTime = '' } = {}) {
    const task = this.remoteTasks.get(conversationId);
    if (!task) return;
    const state = String(rawRunState || '').trim().toUpperCase();
    const now = this.nowFn();

    if (state === 'RUN_STATE_RUNNING' || state === 'RUNNING' || state === 'IN_PROGRESS') {
      if (!task.stopping) {
        task.state = 'running';
        task.lastUpdateAt = now;
        if (typeof title === 'string' && title.trim()) {
          task.title = title.trim().slice(0, 120);
        }
      }
      return;
    }

    if (state === 'RUN_STATE_IDLE' || state === 'IDLE' || state === 'DONE' || state === 'COMPLETED') {
      if (task.stopping) {
        this.remoteTasks.delete(conversationId);
        return;
      }

      const parsedUpdate = updateTime ? Date.parse(updateTime) : NaN;
      const updateFresh = !updateTime || Number.isNaN(parsedUpdate) || parsedUpdate >= task.dispatchedAt - 1000;
      const fastCompleted = now - task.dispatchedAt >= FAST_COMPLETE_MIN_AGE_MS && updateFresh;

      if (task.state === 'running' || fastCompleted) {
        const convTitle = typeof title === 'string' ? title.trim() : '';
        const convSummary = typeof summary === 'string' ? summary.trim() : '';
        const event = {
          id: crypto.randomUUID(),
          seq: ++this.notificationSeq,
          conversationId,
          title: convTitle || task.title || '任务',
          summary: convSummary || '桌面端已完成处理',
          status: 'completed',
          completedAt: now,
        };
        this.recentNotifications.push(event);
        if (this.recentNotifications.length > MAX_RECENT_NOTIFICATIONS) {
          this.recentNotifications = this.recentNotifications.slice(-MAX_RECENT_NOTIFICATIONS);
        }
        this.remoteTasks.delete(conversationId);
        this.broadcastEvent('task.completed', event);
      }
    }
  }

  broadcastEvent(event, data) {
    const payload = { type: 'event', event, data };
    for (const clientWs of this.clients.keys()) {
      safeSend(clientWs, payload);
    }
  }

  closeAll() {
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    this._clearLeaseTimer();
    this.desktopLease = null;
    this._rejectAllPending('Server shutting down');
    if (this.bridgeWs) {
      try {
        this.bridgeWs.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      this.bridgeWs = null;
    }
    for (const clientWs of Array.from(this.clients.keys())) {
      try {
        clientWs.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
