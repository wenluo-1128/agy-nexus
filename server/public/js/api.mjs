let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

async function request(url, { method = 'GET', body, signal } = {}) {
  const headers = {};
  const init = {
    method,
    credentials: 'same-origin',
    headers,
    signal,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch {
    const err = new Error('网络连接失败，请检查网络或服务状态');
    err.code = 'NETWORK_ERROR';
    throw err;
  }

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    if (res.status === 401 && data?.code === 'UNAUTHORIZED' && unauthorizedHandler) {
      unauthorizedHandler();
    }
    const err = new Error(data?.error || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = data?.code || 'HTTP_ERROR';
    err.data = data;
    throw err;
  }

  return data || { ok: true };
}

function toQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export const api = {
  health: () => request('/api/health'),
  appInfo: () => request('/api/app/info'),
  me: () => request('/api/auth/me'),
  login: ({ username, password, totpCode }) =>
    request('/api/auth/login', { method: 'POST', body: { username, password, totpCode } }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),

  securityStatus: () => request('/api/security/status'),
  securityAudit: (limit = 50) => request(`/api/security/audit${toQuery({ limit })}`),
  revokeAllSessions: () => request('/api/security/revoke-all', { method: 'POST' }),
  totpSetup: () => request('/api/security/totp/setup', { method: 'POST' }),
  totpEnable: ({ code, password }) =>
    request('/api/security/totp/enable', { method: 'POST', body: { code, password } }),
  totpDisable: ({ password, code }) =>
    request('/api/security/totp/disable', { method: 'POST', body: { password, code } }),

  status: () => request('/api/status'),
  quota: (force = false) => request(`/api/quota${force ? '?force=1' : ''}`),
  projects: () => request('/api/projects'),

  listConversations: (params = {}) => request(`/api/conversations${toQuery(params)}`),
  createConversation: (payload) => request('/api/conversations', { method: 'POST', body: payload }),
  getConversation: (id, sinceStepIndex, opts = {}) => {
    const queryObj = {};
    if (sinceStepIndex !== null && sinceStepIndex !== undefined) {
      queryObj.sinceStepIndex = sinceStepIndex;
    }
    if (opts && opts.limit !== null && opts.limit !== undefined) {
      queryObj.limit = opts.limit;
    }
    if (opts && opts.beforeStepIndex !== null && opts.beforeStepIndex !== undefined) {
      queryObj.beforeStepIndex = opts.beforeStepIndex;
    }
    return request(`/api/conversations/${encodeURIComponent(id)}${toQuery(queryObj)}`);
  },
  sendMessage: (id, payload) =>
    request(`/api/conversations/${encodeURIComponent(id)}/messages`, { method: 'POST', body: payload }),
  stopConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} }),
  translateThinking: (id, payload = {}) =>
    request(`/api/conversations/${encodeURIComponent(id)}/translate-thinking`, { method: 'POST', body: payload }),
  updateConversation: (id, annotations) =>
    request(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { annotations },
    }),
  deleteConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getVoiceConfig: () => request('/api/voice/config'),
  saveVoiceConfig: (payload) => request('/api/voice/config', { method: 'POST', body: payload }),
  polishVoice: (payload) => request('/api/voice/polish', { method: 'POST', body: payload }),
  transcribeVoice: (payload) => request('/api/voice/transcribe', { method: 'POST', body: payload }),
  getPendingNotifications: (sinceSeq) =>
    request(`/api/notifications/pending${toQuery(sinceSeq !== undefined && sinceSeq !== null ? { sinceSeq } : {})}`),

  listFleets: () => request('/api/fleets'),
  launchFleet: (payload) => request('/api/fleets', { method: 'POST', body: payload }),
  broadcastFleet: (id, payload) =>
    request(`/api/fleets/${encodeURIComponent(id)}/broadcast`, { method: 'POST', body: payload }),
  synthesizeFleet: (id, payload = {}) =>
    request(`/api/fleets/${encodeURIComponent(id)}/synthesize`, { method: 'POST', body: payload }),
  deleteFleet: (id) => request(`/api/fleets/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listFiles: (params = {}) => request(`/api/files${toQuery(params)}`),
  readFile: (params = {}) => request(`/api/files/read${toQuery(params)}`),
  downloadFileUrl: (params = {}) => `/api/files/download${toQuery(params)}`,
  uploadFile: ({ projectId, filename, contentBase64 }) =>
    request('/api/files/upload', { method: 'POST', body: { projectId, filename, contentBase64 } }),

  getDesktopLockState: () => request('/api/desktop/lock-state'),
  unlockDesktop: () => request('/api/desktop/unlock', { method: 'POST', body: {} }),
  lockDesktop: () => request('/api/desktop/lock', { method: 'POST', body: {} }),
  desktopSnapshot: ({ maxWidth = 1600, quality = 86, screenId = '' } = {}) =>
    request(`/api/desktop/snapshot${toQuery({ maxWidth, quality, ...(screenId ? { screenId } : {}) })}`),
  desktopControl: (payload) => request('/api/desktop/control', { method: 'POST', body: payload }),
  desktopWebrtcOffer: (payload) => request('/api/desktop/webrtc', { method: 'POST', body: { action: 'offer', ...payload } }),
  desktopWebrtcClose: () => request('/api/desktop/webrtc', { method: 'POST', body: { action: 'close' } }),

  deskdiveStatus: () => request('/api/deskdive/status'),
  deskdiveObserve: (payload = {}) => request('/api/deskdive/observe', { method: 'POST', body: payload }),
  deskdiveAnnotate: (payload = {}) => request('/api/deskdive/annotate', { method: 'POST', body: payload }),
  deskdiveAct: (payload = {}) => request('/api/deskdive/act', { method: 'POST', body: payload }),
  deskdiveStop: (payload = {}) => request('/api/deskdive/stop', { method: 'POST', body: payload }),
  deskdiveVoiceCommand: (payload = {}) => request('/api/deskdive/voice-command', { method: 'POST', body: payload }),
};

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

export class NexusSocket {
  constructor({ onEvent, onStatus, onRevoked } = {}) {
    this.onEvent = onEvent || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onRevoked = onRevoked || (() => {});
    this.ws = null;
    this.stopped = true;
    this.hasConnectedOnce = false;
    this.retryMs = 1000;
    this.retryTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.lastMessageAt = Date.now();
    this.watchedConversationId = null;
    this.desktopSub = {
      enabled: false,
      fps: 1.5,
      quality: 55,
      maxWidth: 960,
      screenId: '0',
      preferVp8: false,
      videoCodec: '',
    };
  }

  connect() {
    this.stopped = false;
    this._clearTimers();
    this._open();
  }

  disconnect() {
    this.stopped = true;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.onStatus(false, { reconnected: false });
  }

  ensureConnected() {
    if (this.stopped) return;
    const state = this.ws ? this.ws.readyState : -1;
    if (!this.ws || (state !== WebSocket.OPEN && state !== WebSocket.CONNECTING)) {
      this._clearTimers();
      this.retryMs = 1000;
      this._open();
      return;
    }
    if (state === WebSocket.OPEN) {
      const sentAt = Date.now();
      this.send({ type: 'ping', ts: sentAt });
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.stopped) return;
        if (this.lastMessageAt < sentAt) {
          const stale = this.ws;
          this.ws = null;
          this._clearTimers();
          this.retryMs = 1000;
          this.onStatus(false, { reconnected: false });
          try {
            stale?.close?.(4000, 'Ping timeout');
          } catch {
            // ignore
          }
          this._open();
        }
      }, 2500);
    }
  }

  _clearTimers() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  _open() {
    if (this.stopped) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/client`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      const reconnected = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.retryMs = 1000;
      this.onStatus(true, { reconnected });
      this._flushSubscriptions();
      this.pingTimer = setInterval(() => {
        this.send({ type: 'ping', ts: Date.now() });
      }, 20_000);
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'hello') {
        this.onEvent('hello', {
          bridge: msg.bridge,
          desktopLock: msg.desktopLock,
          lastNotificationSeq: msg.lastNotificationSeq,
          latestSeq: msg.latestSeq,
        });
      } else if (msg.type === 'event' && msg.event) {
        this.onEvent(msg.event, msg.data);
      }
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._clearTimers();
      this.onStatus(false, { reconnected: false });
      if (ev.code === 4003) {
        this.stopped = true;
        this.onRevoked();
        return;
      }
      if (!this.stopped) {
        const wait = this.retryMs;
        this.retryMs = Math.min(12_000, Math.round(this.retryMs * 1.6));
        this.retryTimer = setTimeout(() => this._open(), wait);
      }
    });

    ws.addEventListener('error', () => {
      // handled by close
    });
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  _flushSubscriptions() {
    if (this.watchedConversationId) {
      this.send({ type: 'watch.conversation', conversationId: this.watchedConversationId });
    }
    if (this.desktopSub.enabled) {
      this.send({ type: 'desktop.subscribe', ...this.desktopSub });
    }
  }

  watchConversation(conversationId) {
    const next = conversationId || null;
    if (this.watchedConversationId === next) return;
    this.watchedConversationId = next;
    if (next) {
      this.send({ type: 'watch.conversation', conversationId: next });
    } else {
      this.send({ type: 'unwatch.conversation' });
    }
  }

  subscribeDesktop(config) {
    const next = {
      enabled: Boolean(config?.enabled),
      fps: Number(config?.fps) || 1.5,
      quality: Number(config?.quality) || 55,
      maxWidth: Number(config?.maxWidth) || 960,
      screenId: String(config?.screenId || '0'),
      preferVp8: Boolean(config?.preferVp8),
      videoCodec: typeof config?.videoCodec === 'string' ? config.videoCodec : '',
    };
    const same =
      this.desktopSub.enabled === next.enabled &&
      this.desktopSub.fps === next.fps &&
      this.desktopSub.quality === next.quality &&
      this.desktopSub.maxWidth === next.maxWidth &&
      this.desktopSub.screenId === next.screenId &&
      this.desktopSub.preferVp8 === next.preferVp8 &&
      this.desktopSub.videoCodec === next.videoCodec;
    if (same) return;
    this.desktopSub = next;
    this.send({ type: 'desktop.subscribe', ...next });
  }

  sendDesktopInput(payload) {
    return this.send({ type: 'desktop.input', ...payload });
  }

  ackDesktopFrame(seq) {
    if (!Number.isFinite(Number(seq)) || Number(seq) <= 0) return false;
    return this.send({ type: 'desktop.ack', seq: Math.floor(Number(seq)) });
  }

  requestDesktopKeyframe() {
    return this.send({ type: 'desktop.keyframe' });
  }
}
