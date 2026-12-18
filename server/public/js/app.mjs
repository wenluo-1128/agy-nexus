import { NexusSocket, api, setUnauthorizedHandler } from './api.mjs';
import { closeOverlay, hasOpenOverlay, showToast } from './components/modal.mjs';
import { clear, createBrandMark, createIcon, el, triggerHaptic } from './dom.mjs';
import {
  countRunningConversations,
  createLruCache,
  createStore,
  isRunningState,
  mergePaginatedSteps,
  pickPrimaryQuota,
} from './state.mjs';
import { createChatView, createConversationListPanel } from './views/chat.mjs';
import { openFilesDrawer } from './views/files.mjs';
import { createFleetView } from './views/fleet.mjs';
import { renderLoginView } from './views/login.mjs';
import { createMonitorView, createPipWidget } from './views/monitor.mjs';
import { openSettingsDrawer } from './views/settings.mjs';

const THEME_KEY = 'agy_nexus_theme_v2';
const PIP_WIDTH_KEY = 'agy_pip_width';

function loadSavedPipWidth() {
  const maxW = typeof window !== 'undefined' ? Math.max(220, Math.min(720, window.innerWidth - 20)) : 320;
  const defW = typeof window !== 'undefined' && window.innerWidth >= 960 ? 280 : 220;
  try {
    const n = Number(localStorage.getItem(PIP_WIDTH_KEY));
    if (Number.isFinite(n) && n >= 180) return Math.min(maxW, Math.round(n));
  } catch {
    // ignore
  }
  return Math.min(maxW, defW);
}

function loadSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage restrictions
  }
  return 'light';
}

function applyTheme(theme) {
  const clean = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = clean;
  const meta = document.getElementById('meta-theme-color');
  if (meta) {
    meta.setAttribute('content', clean === 'dark' ? '#141413' : '#F7F5F0');
  }
  try {
    localStorage.setItem(THEME_KEY, clean);
  } catch {
    // ignore
  }
  // Sync theme with Native Android WebView bridge when available
  try {
    window.AgyNative?.setTheme?.(clean);
  } catch {
    // ignore
  }
  return clean;
}

function makeCaptureFilename() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `desktop-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.jpg`;
}

function buildConvDetailRecord(detail, prev = null, mode = 'initial') {
  const steps = Array.isArray(detail?.steps)
    ? mergePaginatedSteps(prev?.steps || [], detail.steps)
    : prev?.steps || [];
  const oldestStepIndex = steps.length > 0 ? (steps[0].stepIndex ?? 0) : -1;
  const lastStepIndex = steps.length > 0 ? (steps[steps.length - 1].stepIndex ?? -1) : -1;
  const totalSteps = Number.isFinite(Number(detail?.totalSteps))
    ? Math.max(steps.length, Number(detail.totalSteps))
    : Math.max(steps.length, prev?.totalSteps || 0);

  let hasMore = Boolean(prev?.hasMore);
  if (mode === 'initial') {
    hasMore = detail?.hasMore !== undefined ? Boolean(detail.hasMore) : oldestStepIndex > 0;
  } else if (mode === 'older') {
    if (Array.isArray(detail?.steps) && detail.steps.length === 0) {
      hasMore = false;
    } else {
      hasMore = detail?.hasMore !== undefined ? Boolean(detail.hasMore) : oldestStepIndex > 0;
    }
  } else if (mode === 'tail') {
    if (prev && prev.hasMore !== undefined) {
      hasMore = Boolean(prev.hasMore);
    } else if (detail?.hasMore !== undefined) {
      hasMore = Boolean(detail.hasMore);
    } else {
      hasMore = oldestStepIndex > 0;
    }
  }

  const foldBeforeStepIndex =
    mode === 'older'
      ? prev?.foldBeforeStepIndex ??
        (prev && Number.isFinite(Number(prev.oldestStepIndex)) ? Number(prev.oldestStepIndex) : null)
      : prev?.foldBeforeStepIndex ?? null;

  return {
    conversation: detail?.conversation || prev?.conversation || null,
    steps,
    subagents: Array.isArray(detail?.subagents) ? detail.subagents : (prev?.subagents || []),
    artifacts: Array.isArray(detail?.artifacts) ? detail.artifacts : (prev?.artifacts || []),
    workspacePath: detail?.workspacePath ?? prev?.workspacePath ?? '',
    tokens: detail?.tokens ?? prev?.tokens ?? null,
    totalSteps,
    hasMore,
    oldestStepIndex,
    lastStepIndex,
    foldBeforeStepIndex,
  };
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swRefreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swRefreshing) return;
    swRefreshing = true;
    window.location.reload();
  });
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    reg.update?.().catch(() => {});
  }).catch(() => {});
}

function boot() {
  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  const initialTheme = applyTheme(loadSavedTheme());
  registerServiceWorker();

  const store = createStore({
    authenticated: false,
    username: null,
    totpRequired: false,
    theme: initialTheme,
    wsConnected: false,
    wsShowOfflineBanner: false,
    hasConnectedOnce: false,
    bridge: { online: false, hostname: '', lsConnected: false, capabilities: [] },
    activeTab: 'chat', // 'chat' | 'fleet' | 'monitor'
    projects: [],
    conversations: [],
    fleets: [],
    quotas: [],
    models: [],
    filterProjectId: '',
    runningOnly: false,
    includeArchived: false,
    searchQuery: '',
    activeConversationId: null,
    activeConversation: null,
    loadingConversation: false,
    loadingOlderConversation: false,
    composerModel: '',
    queuedAttachments: [],
    pipOpen: false,
    pipWidth: loadSavedPipWidth(),
    monitorUnlocked: false,
    monitorExpiresAt: null,
    monitorMaxWidth: 2560,
    monitorQuality: 93,
    monitorFps: 3,
    monitorScreenId: '0',
    monitorScreens: [],
    deferredInstallPrompt: null,
  });

  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    store.setState({ deferredInstallPrompt: ev });
  });

  let socket = null;
  let shellMounted = false;
  let shellUnsub = null;
  let shellNodes = null;
  const prevRunStates = new Map();
  let pendingAttachmentQueue = [];
  let lastInitialLoadAt = 0;
  let lastActiveReloadAt = 0;
  let activeReloadInFlight = null;

  // Decoupled desktop frame bus (zero global store churn per video frame)
  const SUPPORTS_VP8_WEBCODECS =
    typeof globalThis.VideoDecoder === 'function' && typeof globalThis.EncodedVideoChunk === 'function';
  let preferredDesktopCodec = SUPPORTS_VP8_WEBCODECS ? 'vp8' : '';
  if (SUPPORTS_VP8_WEBCODECS && typeof globalThis.VideoDecoder.isConfigSupported === 'function') {
    (async () => {
      for (const [tier, wc] of [
        ['vp9_444', 'vp09.01.10.08'],
        ['vp9', 'vp09.00.10.08'],
        ['vp8', 'vp8'],
      ]) {
        try {
          const res = await globalThis.VideoDecoder.isConfigSupported({
            codec: wc,
            optimizeForLatency: true,
          });
          if (res?.supported) {
            if (preferredDesktopCodec !== tier) {
              preferredDesktopCodec = tier;
              actions?.syncDesktopStream?.();
            }
            return;
          }
        } catch {
          // try next tier
        }
      }
    })();
  }
  let latestDesktopFrame = null;
  let latestFullKeyframe = null;
  let p2pDesktopActive = false;
  let p2pControlSender = null;
  let p2pParamsUpdater = null;
  const frameSubscribers = new Set();
  function publishDesktopFrame(frame) {
    if (!frame || (!frame.jpegBase64 && !frame.vp8Base64)) return;
    latestDesktopFrame = frame;
    if (frame.jpegBase64 && !frame.patch) {
      latestFullKeyframe = frame;
    }
    for (const fn of frameSubscribers) {
      try {
        fn(frame);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  // SWR LRU cache for up to 20 recently viewed conversations
  const convDetailCache = createLruCache(20);
  let captureBusy = false;

  // Silent reconnect grace timer (3.5s) & notification seq tracking
  let disconnectGraceTimer = null;
  let lastNotifiedSeq = 0;
  const recentCompletedToastAt = new Map();

  function syncNativeAuthState(conversationsList = store.getState().conversations) {
    const st = store.getState();
    const authed = Boolean(st.authenticated);
    const activeRemoteTasksCount = authed ? countRunningConversations(conversationsList) : 0;
    try {
      window.AgyNative?.setAuthState?.(authed, activeRemoteTasksCount, authed ? lastNotifiedSeq : 0);
    } catch {
      // ignore
    }
  }

  function handleTaskCompletedEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const seqNum = Number(evt.seq);
    if (Number.isFinite(seqNum) && seqNum > 0) {
      if (seqNum <= lastNotifiedSeq) return;
      lastNotifiedSeq = seqNum;
    }
    const cid = String(evt.conversationId || '');
    const id = String(evt.id || (Number.isFinite(seqNum) && seqNum > 0 ? `seq-${seqNum}` : `${cid || 'task'}-${Date.now()}`));
    const title = String(evt.title || '任务已完成');
    const summary = String(evt.summary || '');

    if (cid) recentCompletedToastAt.set(cid, Date.now());

    if (window.AgyNative && typeof window.AgyNative.notifyTaskCompleted === 'function') {
      try {
        window.AgyNative.notifyTaskCompleted(id, cid, title, summary);
      } catch {
        // ignore
      }
    } else {
      const st = store.getState();
      if (!cid || cid !== st.activeConversationId || st.activeTab !== 'chat') {
        triggerHaptic();
        showToast(`「${title.slice(0, 18)}」已完成`, {
          type: 'success',
          duration: 4200,
          actionLabel: cid ? '查看' : '',
          onClick: cid ? () => actions.selectConversation(cid) : null,
        });
      }
    }
    syncNativeAuthState();
  }

  async function syncPendingNotifications() {
    if (!store.getState().authenticated) return;
    try {
      const res = await api.getPendingNotifications(lastNotifiedSeq);
      const events = Array.isArray(res?.notifications)
        ? res.notifications
        : Array.isArray(res?.events)
        ? res.events
        : [];
      for (const evt of events) {
        const seqNum = Number(evt?.seq);
        if (!Number.isFinite(seqNum) || seqNum > lastNotifiedSeq) {
          handleTaskCompletedEvent(evt);
        }
      }
      const latestSeq = Number(res?.latestSeq);
      if (Number.isFinite(latestSeq) && latestSeq > lastNotifiedSeq) {
        lastNotifiedSeq = latestSeq;
        syncNativeAuthState();
      }
    } catch {
      // ignore if endpoint unavailable or offline
    }
  }

  function trackRunTransitions(conversations) {
    if (!Array.isArray(conversations)) return;
    const activeCid = store.getState().activeConversationId;
    const now = Date.now();
    for (const c of conversations) {
      if (!c || !c.id) continue;
      const wasRunning = prevRunStates.get(c.id);
      const nowRunning = isRunningState(c.runState);
      if (wasRunning === true && !nowRunning) {
        const lastToastTs = recentCompletedToastAt.get(c.id) || 0;
        if (now - lastToastTs > 5000) {
          recentCompletedToastAt.set(c.id, now);
          const title = (c.title || '未命名会话').slice(0, 18);
          triggerHaptic();
          if (c.id !== activeCid || store.getState().activeTab !== 'chat') {
            showToast(`「${title}」已完成`, {
              type: 'success',
              duration: 4200,
              actionLabel: '点击查看',
              onClick: () => actions.selectConversation(c.id),
            });
          }
        }
      }
      prevRunStates.set(c.id, nowRunning);
    }
    syncNativeAuthState(conversations);
  }

  const actions = {
    setTheme(theme) {
      const clean = applyTheme(theme);
      store.setState({ theme: clean });
    },

    toggleTheme() {
      const next = store.getState().theme === 'dark' ? 'light' : 'dark';
      actions.setTheme(next);
    },

    syncDesktopStream(forcePause = false) {
      if (!socket) return;
      const st = store.getState();
      const hidden = Boolean(forcePause) || document.visibilityState === 'hidden';
      const wantsStream = !hidden && st.authenticated && (st.activeTab === 'monitor' || st.pipOpen);
      const isPipOnly = st.pipOpen && st.activeTab !== 'monitor';
      const pipLarge = isPipOnly && (st.pipWidth || 220) >= 320;
      const targetFps = isPipOnly ? Math.max(3, Math.min(30, st.monitorFps || 30)) : st.monitorFps;
      const targetQuality = isPipOnly ? (pipLarge ? 90 : 86) : st.monitorQuality;
      const targetMaxWidth = isPipOnly ? (pipLarge ? 1920 : 1280) : st.monitorMaxWidth;
      const targetScreenId = st.monitorScreenId || '0';

      if (wantsStream && p2pDesktopActive && typeof p2pParamsUpdater === 'function') {
        p2pParamsUpdater({ fps: targetFps, maxWidth: targetMaxWidth, screenId: targetScreenId });
      }

      // Pause cloud WebSocket frame relay when direct WebRTC P2P video is actively playing (0 KB/s cloud relay!)
      socket.subscribeDesktop({
        enabled: Boolean(wantsStream && !p2pDesktopActive),
        fps: targetFps,
        quality: targetQuality,
        maxWidth: targetMaxWidth,
        screenId: targetScreenId,
        preferVp8: Boolean(preferredDesktopCodec),
        videoCodec: preferredDesktopCodec,
      });
    },

    downgradeDesktopCodec() {
      const next =
        preferredDesktopCodec === 'vp9_444'
          ? 'vp9'
          : preferredDesktopCodec === 'vp9'
          ? 'vp8'
          : '';
      if (next !== preferredDesktopCodec) {
        preferredDesktopCodec = next;
        actions.syncDesktopStream();
      }
    },

    setP2pDesktopBridge({ active = false, sendControl = null, updateParams = null } = {}) {
      const nextActive = Boolean(active);
      const changed = p2pDesktopActive !== nextActive;
      p2pDesktopActive = nextActive;
      p2pControlSender = nextActive && typeof sendControl === 'function' ? sendControl : null;
      p2pParamsUpdater = nextActive && typeof updateParams === 'function' ? updateParams : null;
      if (changed) {
        actions.syncDesktopStream();
      }
    },

    subscribeDesktopFrame(fn) {
      if (typeof fn !== 'function') return () => {};
      frameSubscribers.add(fn);
      if (latestDesktopFrame) {
        try {
          fn(latestDesktopFrame);
        } catch {
          // ignore
        }
      }
      return () => {
        frameSubscribers.delete(fn);
      };
    },

    getLatestDesktopFrame() {
      return latestDesktopFrame;
    },

    pushDesktopFrame(frame) {
      publishDesktopFrame(frame);
    },

    ackDesktopFrame(seq) {
      if (socket) socket.ackDesktopFrame(seq);
    },

    requestDesktopKeyframe() {
      if (socket) socket.requestDesktopKeyframe();
    },

    togglePip() {
      const next = !store.getState().pipOpen;
      store.setState({ pipOpen: next });
      actions.syncDesktopStream();
      if (next) showToast('已开启桌面悬浮画中画', { duration: 1500 });
    },

    async captureDesktopToChat() {
      if (captureBusy) return false;
      captureBusy = true;
      try {
        const st = store.getState();
        showToast('正在截屏并附加到对话…', { duration: 1600 });
        let jpegBase64 = '';
        try {
          const snap = await api.desktopSnapshot({
            maxWidth: 1920,
            quality: 90,
            screenId: st.monitorScreenId || '0',
          });
          jpegBase64 = snap?.jpegBase64 || '';
          if (snap?.jpegBase64) publishDesktopFrame(snap);
        } catch {
          jpegBase64 = latestFullKeyframe?.jpegBase64 || '';
        }
        if (!jpegBase64) {
          throw new Error('暂未获取到桌面画面，请稍后重试');
        }
        const projectId =
          st.activeConversation?.conversation?.projectId ||
          st.filterProjectId ||
          st.projects?.[0]?.id ||
          '';
        const filename = makeCaptureFilename();
        const uploaded = await api.uploadFile({
          projectId,
          filename,
          contentBase64: jpegBase64,
        });
        triggerHaptic();
        actions.attachScreenshotAndOpenChat({
          name: uploaded.filename || filename,
          path: uploaded.savedPath || uploaded.relPath || filename,
          relPath: uploaded.relPath || '',
          projectId,
          isImage: true,
          previewUrl: `data:image/jpeg;base64,${jpegBase64}`,
        });
        return true;
      } catch (err) {
        showToast(err?.message || '截屏附加失败', { type: 'error' });
        return false;
      } finally {
        captureBusy = false;
      }
    },

    async syncDesktopLockState() {
      try {
        const res = await api.getDesktopLockState();
        store.setState({
          monitorUnlocked: Boolean(res?.unlocked),
          monitorExpiresAt: res?.unlocked ? res.expiresAt || null : null,
        });
      } catch {
        // endpoint may not be reachable if offline
      }
    },

    async unlockDesktop() {
      try {
        const res = await api.unlockDesktop();
        const expiresAt =
          res?.expiresAt || (res?.ttlSec ? Date.now() + Number(res.ttlSec) * 1000 : Date.now() + 600_000);
        store.setState({ monitorUnlocked: true, monitorExpiresAt: expiresAt });
        triggerHaptic();
        showToast('远程触控已解锁，10分钟内有效', { type: 'success', duration: 2200 });
      } catch (err) {
        showToast(err?.message || '解锁远程触控失败', { type: 'error' });
      }
    },

    async lockDesktop() {
      try {
        await api.lockDesktop();
        store.setState({ monitorUnlocked: false, monitorExpiresAt: null });
        showToast('已切回只读监看模式', { duration: 1600 });
      } catch (err) {
        showToast(err?.message || '锁定失败', { type: 'error' });
      }
    },

    sendDesktopInput(payload) {
      const st = store.getState();
      const fullPayload = {
        ...payload,
        ...(payload?.screenId ? {} : { screenId: st.monitorScreenId || '0' }),
      };
      if (p2pDesktopActive && p2pControlSender && p2pControlSender(fullPayload)) {
        return;
      }
      const sent = socket ? socket.sendDesktopInput(fullPayload) : false;
      if (!sent) {
        api.desktopControl(fullPayload).catch((err) => {
          if (err?.status === 403 || err?.code === 'DESKTOP_LOCKED') {
            store.setState({ monitorUnlocked: false, monitorExpiresAt: null });
          }
          showToast(err?.message || '远程指令发送失败', { type: 'error' });
        });
      }
    },

    attachScreenshotAndOpenChat(attachment) {
      pendingAttachmentQueue.push(attachment);
      const st = store.getState();
      if (st.activeTab === 'chat' && st.activeConversationId) {
        store.setState((prev) => ({
          queuedAttachmentsTick: (prev.queuedAttachmentsTick || 0) + 1,
        }));
      } else {
        store.setState((prev) => ({
          activeTab: 'chat',
          queuedAttachmentsTick: (prev.queuedAttachmentsTick || 0) + 1,
        }));
        actions.syncDesktopStream();
      }
      showToast('已截屏并附加到输入框，直接输入问题即可', { type: 'success', duration: 2400 });
    },

    drainQueuedAttachments() {
      if (pendingAttachmentQueue.length === 0) return [];
      const out = pendingAttachmentQueue;
      pendingAttachmentQueue = [];
      return out;
    },

    switchTab(tab) {
      if (!['chat', 'fleet', 'monitor'].includes(tab)) return;
      store.setState({ activeTab: tab });
      actions.syncDesktopStream();
      if (tab === 'fleet') {
        actions.refreshFleets();
      } else if (tab === 'monitor') {
        actions.syncDesktopLockState();
      }
    },

    startNewConversation() {
      actions.clearActiveConversation();
      store.setState({ activeTab: 'chat' });
      actions.syncDesktopStream();
      if (shellNodes?.chatView?.focusInstantComposer) {
        shellNodes.chatView.focusInstantComposer();
      }
    },

    async refreshProjects() {
      try {
        const res = await api.projects();
        store.setState({ projects: Array.isArray(res.projects) ? res.projects : [] });
      } catch {
        // bridge might be offline
      }
    },

    async refreshConversations(overrides = {}) {
      const st = store.getState();
      const includeArchived = overrides.includeArchived ?? st.includeArchived;
      try {
        const res = await api.listConversations({
          includeArchived: includeArchived ? '1' : '',
          pageSize: 80,
        });
        if (Array.isArray(res.conversations)) {
          trackRunTransitions(res.conversations);
          store.setState({ conversations: res.conversations });
        }
      } catch {
        // bridge might be offline
      }
    },

    async refreshFleets() {
      try {
        const res = await api.listFleets();
        if (Array.isArray(res.fleets)) {
          store.setState({ fleets: res.fleets });
        }
      } catch {
        // ignore
      }
    },

    async refreshQuota(force = false) {
      try {
        const res = await api.quota(force);
        store.setState({
          quotas: Array.isArray(res.quotas) ? res.quotas : store.getState().quotas,
          models: Array.isArray(res.models) ? res.models : store.getState().models,
        });
      } catch {
        // ignore if bridge offline
      }
    },

    async loadAllInitial(force = false) {
      const now = Date.now();
      if (!force && now - lastInitialLoadAt < 2500) return;
      lastInitialLoadAt = now;
      await Promise.allSettled([
        actions.refreshProjects(),
        actions.refreshConversations(),
        actions.refreshFleets(),
        actions.refreshQuota(false),
        actions.syncDesktopLockState(),
      ]);
    },

    async selectConversation(id) {
      if (!id) return;
      const cached = convDetailCache.get(id);
      if (cached) {
        store.setState({
          activeTab: 'chat',
          activeConversationId: id,
          activeConversation: cached,
          loadingConversation: false,
          loadingOlderConversation: false,
        });
      } else {
        store.setState({
          activeTab: 'chat',
          activeConversationId: id,
          activeConversation: null,
          loadingConversation: true,
          loadingOlderConversation: false,
        });
      }
      actions.syncDesktopStream();
      if (socket) socket.watchConversation(id);
      try {
        const hasTail = Boolean(cached && Number.isFinite(cached.lastStepIndex) && cached.lastStepIndex >= 0);
        const detail = hasTail
          ? await api.getConversation(id, cached.lastStepIndex)
          : await api.getConversation(id, undefined, { limit: 80 });
        const nextRec = buildConvDetailRecord(detail, cached || null, hasTail ? 'tail' : 'initial');
        convDetailCache.set(id, nextRec);
        if (store.getState().activeConversationId !== id) return;
        store.setState({
          activeConversation: nextRec,
          loadingConversation: false,
        });
      } catch (err) {
        if (store.getState().activeConversationId === id) {
          store.setState({ loadingConversation: false });
          if (!cached) {
            showToast(err?.message || '加载会话详情失败', { type: 'error' });
          }
        }
      }
    },

    async loadOlderMessages(id) {
      if (!id) return false;
      const st = store.getState();
      if (st.loadingOlderConversation) return false;
      const cached = convDetailCache.get(id) || (st.activeConversationId === id ? st.activeConversation : null);
      if (!cached || !cached.hasMore) return false;
      const oldest = cached.oldestStepIndex;
      if (!Number.isFinite(oldest) || oldest <= 0) return false;

      store.setState({ loadingOlderConversation: true });
      try {
        const detail = await api.getConversation(id, undefined, {
          beforeStepIndex: oldest,
          limit: 180,
        });
        const nextRec = buildConvDetailRecord(detail, cached, 'older');
        convDetailCache.set(id, nextRec);
        if (store.getState().activeConversationId === id) {
          store.setState({
            activeConversation: nextRec,
            loadingOlderConversation: false,
          });
        } else {
          store.setState({ loadingOlderConversation: false });
        }
        return true;
      } catch (err) {
        store.setState({ loadingOlderConversation: false });
        showToast(err?.message || '加载更早消息失败', { type: 'error' });
        return false;
      }
    },

    jumpToConversation(id) {
      if (!id) return;
      actions.selectConversation(id);
    },

    applyThinkingTranslations(cid, items) {
      if (!cid || !Array.isArray(items) || items.length === 0) return;
      const patchSteps = items
        .filter((it) => it && it.thinkingZh)
        .map((it) => ({
          stepIndex: it.stepIndex,
          thinkingZh: it.thinkingZh,
          thinkingTranslating: false,
          thinkingTranslateError: '',
        }));
      if (patchSteps.length === 0) return;
      const st = store.getState();
      const baseRec =
        (st.activeConversationId === cid ? st.activeConversation : null) || convDetailCache.get(cid);
      if (baseRec) {
        const updatedRec = buildConvDetailRecord({ steps: patchSteps }, baseRec, 'tail');
        convDetailCache.set(cid, updatedRec);
        if (st.activeConversationId === cid) {
          store.setState({ activeConversation: updatedRec });
        }
      }
    },

    clearActiveConversation() {
      if (socket) socket.watchConversation(null);
      store.setState({
        activeConversationId: null,
        activeConversation: null,
        loadingConversation: false,
        loadingOlderConversation: false,
      });
    },

    async reloadActiveConversation(force = false) {
      const id = store.getState().activeConversationId;
      if (!id) return;
      const now = Date.now();
      if (!force && (activeReloadInFlight || now - lastActiveReloadAt < 2000)) return;
      lastActiveReloadAt = now;
      const task = (async () => {
        try {
          const prev = convDetailCache.get(id) || store.getState().activeConversation;
          const useTail = !force && prev && Number.isFinite(prev.lastStepIndex) && prev.lastStepIndex >= 0;
          const detail = useTail
            ? await api.getConversation(id, prev.lastStepIndex)
            : await api.getConversation(id, undefined, { limit: 80 });
          const nextRec = buildConvDetailRecord(detail, prev || null, 'tail');
          convDetailCache.set(id, nextRec);
          if (store.getState().activeConversationId === id) {
            store.setState({ activeConversation: nextRec });
          }
        } catch {
          // ignore transient refresh failure
        } finally {
          if (activeReloadInFlight === task) activeReloadInFlight = null;
        }
      })();
      activeReloadInFlight = task;
      await task;
    },

    async onConversationDeleted(deletedId) {
      convDetailCache.delete(deletedId);
      if (store.getState().activeConversationId === deletedId) {
        actions.clearActiveConversation();
      }
      await actions.refreshConversations();
    },

    openFilesDrawer(opts = {}) {
      openFilesDrawer({ store, ...opts });
    },

    openSettingsDrawer() {
      openSettingsDrawer({ store, actions });
    },

    async promptPwaInstall() {
      const promptEv = store.getState().deferredInstallPrompt;
      if (!promptEv) return;
      try {
        promptEv.prompt();
        await promptEv.userChoice;
      } catch {
        // ignore
      } finally {
        store.setState({ deferredInstallPrompt: null });
      }
    },

    async logout() {
      try {
        await api.logout();
      } catch {
        // ignore
      }
      actions.forceSignedOut();
    },

    // Red-Team Hardened Wipe: clear ALL sensitive in-memory state on sign-out / revoke
    forceSignedOut() {
      closeOverlay();
      if (disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      if (socket) {
        socket.disconnect();
        socket = null;
      }
      if (shellUnsub) {
        shellUnsub();
        shellUnsub = null;
      }
      shellMounted = false;
      shellNodes = null;
      prevRunStates.clear();
      pendingAttachmentQueue = [];
      convDetailCache.clear();
      latestDesktopFrame = null;
      latestFullKeyframe = null;
      p2pDesktopActive = false;
      p2pControlSender = null;
      p2pParamsUpdater = null;
      lastNotifiedSeq = 0;
      recentCompletedToastAt.clear();
      try {
        window.AgyNative?.setAuthState?.(false, 0, 0);
      } catch {
        // ignore
      }
      store.setState({
        authenticated: false,
        username: null,
        wsConnected: false,
        wsShowOfflineBanner: false,
        hasConnectedOnce: false,
        bridge: { online: false, hostname: '', lsConnected: false, capabilities: [] },
        conversations: [],
        projects: [],
        fleets: [],
        quotas: [],
        models: [],
        activeConversation: null,
        activeConversationId: null,
        loadingConversation: false,
        loadingOlderConversation: false,
        queuedAttachments: [],
        monitorUnlocked: false,
        monitorExpiresAt: null,
        pipOpen: false,
      });
      mountLogin();
    },
  };

  // Native Android Back Button & Lifecycle Hooks
  window.__agyHandleBack = () => {
    if (typeof window.__agyCancelVoiceIfOpen === 'function' && window.__agyCancelVoiceIfOpen()) {
      return true;
    }
    if (typeof window.__agyExitMonitorFullscreenIfOpen === 'function' && window.__agyExitMonitorFullscreenIfOpen()) {
      return true;
    }
    if (hasOpenOverlay()) {
      closeOverlay();
      return true;
    }
    const st = store.getState();
    if (!st.authenticated) return false;
    if (window.innerWidth < 960 && st.activeTab === 'chat' && st.activeConversationId) {
      actions.clearActiveConversation();
      return true;
    }
    if (st.activeTab !== 'chat') {
      actions.switchTab('chat');
      return true;
    }
    return false;
  };

  window.__agyOnAppResume = () => {
    if (!store.getState().authenticated) return;
    actions.syncDesktopStream(false);
    if (socket) socket.ensureConnected();
    actions.refreshConversations();
    actions.reloadActiveConversation(false);
    syncPendingNotifications();
  };

  window.__agyOnAppPause = () => {
    actions.syncDesktopStream(true);
  };

  window.__agyOpenConversation = (cid) => {
    if (cid && store.getState().authenticated) {
      actions.selectConversation(cid);
    }
  };

  setUnauthorizedHandler(() => {
    if (store.getState().authenticated) {
      showToast('会话已失效，请重新登录', { type: 'error' });
      actions.forceSignedOut();
    }
  });

  document.addEventListener('visibilitychange', () => {
    actions.syncDesktopStream();
    if (document.visibilityState === 'visible' && store.getState().authenticated) {
      socket?.ensureConnected?.();
    }
  });

  function startSocket() {
    if (socket) socket.disconnect();
    socket = new NexusSocket({
      onStatus(connected, meta = {}) {
        if (connected) {
          if (disconnectGraceTimer) {
            clearTimeout(disconnectGraceTimer);
            disconnectGraceTimer = null;
          }
          store.setState((prev) => ({
            wsConnected: true,
            wsShowOfflineBanner: false,
            hasConnectedOnce: prev.hasConnectedOnce || true,
          }));
          actions.syncDesktopStream();
          if (meta.reconnected) {
            actions.refreshConversations();
            actions.refreshFleets();
            actions.reloadActiveConversation();
            actions.syncDesktopLockState();
            syncPendingNotifications();
          }
        } else {
          store.setState({ wsConnected: false });
          if (!disconnectGraceTimer && store.getState().hasConnectedOnce) {
            disconnectGraceTimer = setTimeout(() => {
              disconnectGraceTimer = null;
              const cur = store.getState();
              if (!cur.wsConnected && cur.authenticated) {
                store.setState({ wsShowOfflineBanner: true });
              }
            }, 3500);
          }
        }
      },
      async onRevoked() {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          try {
            const me = await api.me();
            if (me && me.authenticated) {
              // Current tab received a fresh session cookie (e.g. after 2FA toggle) — reconnect cleanly
              startSocket();
              return;
            }
          } catch {
            // fall through to retry or sign-out
          }
        }
        showToast('所有会话已被远程吊销，请重新登录', { type: 'error' });
        actions.forceSignedOut();
      },
      onEvent(event, data) {
        if (event === 'hello') {
          const bridgeData = data?.bridge || data || {};
          const prevOnline = Boolean(store.getState().bridge?.online);
          const nextBridge = { ...store.getState().bridge, ...bridgeData };
          const patch = { bridge: nextBridge };
          if (data && data.desktopLock && typeof data.desktopLock === 'object') {
            patch.monitorUnlocked = Boolean(data.desktopLock.unlocked);
            patch.monitorExpiresAt = data.desktopLock.unlocked ? data.desktopLock.expiresAt || null : null;
          }
          const seq = Number(data?.lastNotificationSeq ?? data?.latestSeq ?? 0);
          if (Number.isFinite(seq) && seq > lastNotifiedSeq) {
            lastNotifiedSeq = seq;
          }
          store.setState(patch);
          syncNativeAuthState();
          if (!prevOnline && nextBridge.online) {
            actions.loadAllInitial();
          }
          return;
        }

        if (event === 'task.completed') {
          handleTaskCompletedEvent(data);
          return;
        }

        if (event === 'bridge.status') {
          const prevOnline = Boolean(store.getState().bridge?.online);
          const nextBridge = { ...store.getState().bridge, ...(data || {}) };
          store.setState({ bridge: nextBridge });
          if (!prevOnline && nextBridge.online) {
            actions.loadAllInitial();
          }
          return;
        }

        if (event === 'conversations.updated' && data && Array.isArray(data.conversations)) {
          trackRunTransitions(data.conversations);
          store.setState({ conversations: data.conversations });
          return;
        }

        if (event === 'transcript.delta' && data && data.conversationId) {
          const st = store.getState();
          const cid = data.conversationId;
          const baseRec =
            (st.activeConversationId === cid ? st.activeConversation : null) ||
            convDetailCache.get(cid) ||
            { conversation: { id: cid }, steps: [] };
          const nextConv = {
            ...(baseRec.conversation || { id: cid }),
            runState: data.runState || baseRec.conversation?.runState,
          };
          const updatedRec = buildConvDetailRecord(
            {
              conversation: nextConv,
              steps: data.steps,
              subagents: data.subagents,
              artifacts: data.artifacts,
              totalSteps: data.totalSteps,
            },
            baseRec,
            'tail'
          );
          convDetailCache.set(cid, updatedRec);
          if (st.activeConversationId === cid) {
            store.setState({ activeConversation: updatedRec });
          }
          if (data.runState && Array.isArray(st.conversations)) {
            const updatedList = st.conversations.map((c) =>
              c.id === cid ? { ...c, runState: data.runState } : c
            );
            trackRunTransitions(updatedList);
            store.setState({ conversations: updatedList });
          }
          return;
        }

        if (event === 'thinking.translated' && data && data.conversationId) {
          const cid = data.conversationId;
          const items = Array.isArray(data.translations)
            ? data.translations
            : data.stepIndex !== undefined
            ? [{ stepIndex: data.stepIndex, thinkingZh: data.thinkingZh, error: data.error }]
            : [];
          if (items.length === 0) return;
          const patchSteps = items.map((it) => ({
            stepIndex: it.stepIndex,
            ...(it.thinkingZh
              ? { thinkingZh: it.thinkingZh, thinkingTranslating: false, thinkingTranslateError: '' }
              : {}),
            ...(it.error ? { thinkingTranslating: false, thinkingTranslateError: String(it.error) } : {}),
          }));
          const st = store.getState();
          const baseRec =
            (st.activeConversationId === cid ? st.activeConversation : null) || convDetailCache.get(cid);
          if (baseRec) {
            const updatedRec = buildConvDetailRecord({ steps: patchSteps }, baseRec, 'tail');
            convDetailCache.set(cid, updatedRec);
            if (st.activeConversationId === cid) {
              store.setState({ activeConversation: updatedRec });
            }
          }
          return;
        }

        if (event === 'fleet.updated' && data?.fleet?.id) {
          const prev = store.getState().fleets || [];
          const idx = prev.findIndex((f) => f.id === data.fleet.id);
          const next = idx >= 0 ? prev.map((f, i) => (i === idx ? data.fleet : f)) : [data.fleet, ...prev];
          store.setState({ fleets: next });
          return;
        }

        if (event === 'desktop.frame' && (data?.jpegBase64 || data?.vp8Base64)) {
          publishDesktopFrame(data);
          const st = store.getState();
          if (Array.isArray(data.monitors) && data.monitors.length > 0) {
            const sig = data.monitors.map((m) => `${m.id}:${m.width}x${m.height}`).join('|');
            const prevSig = (st.monitorScreens || []).map((m) => `${m.id}:${m.width}x${m.height}`).join('|');
            if (sig !== prevSig) {
              store.setState({ monitorScreens: data.monitors });
            }
          }
          return;
        }

        if (event === 'desktop.locked') {
          const wasUnlocked = Boolean(store.getState().monitorUnlocked);
          store.setState({ monitorUnlocked: false, monitorExpiresAt: null });
          if (wasUnlocked || data?.code === 'DESKTOP_LOCKED') {
            showToast(data?.error || '触控已切回只读锁定，请重新点「解锁触控」', { duration: 2400 });
          }
          return;
        }

        if (event === 'desktop.lock_changed' && data) {
          store.setState({
            monitorUnlocked: Boolean(data.unlocked),
            monitorExpiresAt: data.unlocked ? data.expiresAt || null : null,
          });
          return;
        }

        if (event === 'quota.updated' && data) {
          store.setState({
            quotas: Array.isArray(data.quotas) ? data.quotas : store.getState().quotas,
            models: Array.isArray(data.models) ? data.models : store.getState().models,
          });
        }
      },
    });
    socket.connect();
  }

  function mountLogin() {
    clear(appRoot);
    appRoot.appendChild(
      renderLoginView({
        onLoggedIn: (res) => {
          store.setState({
            authenticated: true,
            username: res.username || null,
            bridge: res.bridge || store.getState().bridge,
          });
          mountShell();
          startSocket();
          actions.loadAllInitial();
        },
      })
    );
  }

  function mountShell() {
    if (shellMounted) return;
    shellMounted = true;
    clear(appRoot);

    // --- Mobile-Only Minimal Top Header (Hidden on Desktop & Hidden inside Mobile Chat Detail) ---
    const mobileStatusDot = el('span', { className: 'status-dot' });
    const mobileStatusTag = el('span', { className: 'status-inline-tag', style: { display: 'none' } });
    const mobileQuotaBtn = el('button', {
      type: 'button',
      className: 'quota-pill',
      title: '查看模型额度与设置',
      style: { display: 'none' },
      onClick: () => actions.openSettingsDrawer(),
    });
    const mobilePipBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '桌面画中画',
        'aria-label': '桌面画中画',
        onClick: () => actions.togglePip(),
      },
      createIcon('pip', 17)
    );
    const mobileSettingsBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '工作台设置',
        'aria-label': '工作台设置',
        onClick: () => actions.openSettingsDrawer(),
      },
      createIcon('settings', 17)
    );

    const topHeader = el(
      'header',
      { className: 'top-header' },
      el(
        'div',
        { className: 'header-left' },
        el('div', { className: 'brand-mark' }, createBrandMark(22), el('span', { text: 'AGY' })),
        mobileStatusDot,
        mobileStatusTag
      ),
      el('div', { className: 'header-right' }, mobileQuotaBtn, mobilePipBtn, mobileSettingsBtn)
    );

    // --- Desktop Full-Height Left Rail (288px) ---
    const railStatusDot = el('span', { className: 'status-dot' });
    const railNewBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '发起新对话',
        'aria-label': '发起新对话',
        onClick: () => actions.startNewConversation(),
      },
      createIcon('plus', 17)
    );

    const railHeader = el(
      'div',
      { className: 'rail-header' },
      el(
        'div',
        { className: 'rail-header-left' },
        el('div', { className: 'brand-mark' }, createBrandMark(22), el('span', { text: 'AGY' })),
        railStatusDot
      ),
      railNewBtn
    );

    const railNavBtns = {};
    const railNav = el(
      'nav',
      { className: 'rail-nav', 'aria-label': '主导航' },
      [
        { id: 'chat', label: '会话', icon: 'chat' },
        { id: 'fleet', label: '军团', icon: 'fleet' },
        { id: 'monitor', label: '监工', icon: 'monitor' },
      ].map((t) => {
        const b = el(
          'button',
          {
            type: 'button',
            className: 'rail-nav-btn',
            onClick: () => actions.switchTab(t.id),
          },
          createIcon(t.icon, 14),
          el('span', { text: t.label })
        );
        railNavBtns[t.id] = b;
        return b;
      })
    );

    const railConvPanel = createConversationListPanel({
      store,
      actions,
      showHeaderNewBtn: false,
      showMobileQuickDispatch: false,
    });

    const railQuotaBtn = el('button', {
      type: 'button',
      className: 'quota-pill',
      title: '查看模型额度',
      onClick: () => actions.openSettingsDrawer(),
      text: '--%',
    });

    const railPipBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '开关桌面画中画',
        'aria-label': '桌面画中画',
        onClick: () => actions.togglePip(),
      },
      createIcon('pip', 16)
    );

    const railThemeBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '切换亮色 / 暗黑主题',
        'aria-label': '切换主题',
        onClick: () => actions.toggleTheme(),
      },
      createIcon(store.getState().theme === 'dark' ? 'sun' : 'moon', 16)
    );

    const railSettingsBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn is-compact',
        title: '工作台设置',
        'aria-label': '工作台设置',
        onClick: () => actions.openSettingsDrawer(),
      },
      createIcon('settings', 16)
    );

    const railFooter = el(
      'div',
      { className: 'rail-footer' },
      railQuotaBtn,
      el('div', { className: 'rail-footer-actions' }, railPipBtn, railThemeBtn, railSettingsBtn)
    );

    const desktopRail = el(
      'aside',
      { className: 'desktop-rail' },
      railHeader,
      railNav,
      el('div', { className: 'rail-conv-host' }, railConvPanel.root),
      railFooter
    );

    // Subtle connection banner inside main canvas (hidden when healthy)
    const connBannerText = el('span');
    const connBanner = el(
      'div',
      { className: 'conn-banner', style: { display: 'none' } },
      connBannerText,
      el('button', {
        type: 'button',
        className: 'conn-banner-btn',
        text: '立即刷新',
        onClick: () => {
          actions.loadAllInitial();
          actions.reloadActiveConversation();
        },
      })
    );

    // Views
    const chatView = createChatView({ store, actions });
    const fleetView = createFleetView({ store, actions });
    const monitorView = createMonitorView({ store, actions });
    const pipWidget = createPipWidget({ store, actions });

    const mainCanvas = el(
      'main',
      { className: 'main-canvas' },
      connBanner,
      chatView.root,
      fleetView.root,
      monitorView.root
    );

    // Mobile 3-Tab Bottom Bar with Terracotta Pill Backdrop + Cutout Badge
    const tabBtns = {};
    const chatRunningBadge = el('span', { className: 'tab-badge', style: { display: 'none' } });
    const mobileTabbar = el(
      'nav',
      { className: 'mobile-tabbar', 'aria-label': '底部导航' },
      [
        { id: 'chat', label: '会话', icon: 'chat', badge: chatRunningBadge },
        { id: 'fleet', label: '军团', icon: 'fleet' },
        { id: 'monitor', label: '监工', icon: 'monitor' },
      ].map((t) => {
        const b = el(
          'button',
          {
            type: 'button',
            className: 'tab-btn',
            onClick: () => actions.switchTab(t.id),
          },
          el('span', { className: 'tab-icon-wrap' }, createIcon(t.icon, 19), t.badge || null),
          el('span', { text: t.label })
        );
        tabBtns[t.id] = b;
        return b;
      })
    );

    const shell = el(
      'div',
      { className: 'nexus-shell' },
      topHeader,
      el('div', { className: 'shell-body' }, desktopRail, mainCanvas),
      mobileTabbar,
      pipWidget.root
    );

    appRoot.appendChild(shell);
    shellNodes = {
      topHeader,
      mobileStatusDot,
      mobileStatusTag,
      mobileQuotaBtn,
      mobilePipBtn,
      railStatusDot,
      railQuotaBtn,
      railPipBtn,
      railThemeBtn,
      railNavBtns,
      tabBtns,
      mobileTabbar,
      chatRunningBadge,
      connBanner,
      connBannerText,
      railConvPanel,
      chatView,
      fleetView,
      monitorView,
      pipWidget,
    };

    function renderAll(state) {
      if (!shellNodes) return;

      const bridgeOnline = Boolean(state.bridge?.online);
      const running = countRunningConversations(state.conversations);

      // Status dots (quiet & clean, with 3.5s reconnect grace period)
      let dotCls = 'status-dot is-warn';
      let hostTitle = '正在恢复连接…';
      if (bridgeOnline && state.wsConnected) {
        dotCls = running > 0 ? 'status-dot is-pulse' : 'status-dot is-live';
        hostTitle = `${state.bridge.hostname || '桌面已在线'}${running > 0 ? ` · ${running} 运行中` : ''}`;
        mobileStatusTag.style.display = 'none';
      } else if (state.wsConnected) {
        dotCls = 'status-dot is-warn';
        hostTitle = '桌面桥接离线';
        mobileStatusTag.style.display = 'inline';
        mobileStatusTag.className = 'status-inline-tag is-warn';
        mobileStatusTag.textContent = '桌面离线';
      } else if (state.wsShowOfflineBanner) {
        dotCls = 'status-dot is-danger';
        hostTitle = '实时通道重连中…';
        mobileStatusTag.style.display = 'inline';
        mobileStatusTag.className = 'status-inline-tag is-danger';
        mobileStatusTag.textContent = '重连中';
      } else {
        mobileStatusTag.style.display = 'none';
      }

      mobileStatusDot.className = dotCls;
      railStatusDot.className = dotCls;
      railStatusDot.title = hostTitle;

      // Subtle offline / reconnect banner inside canvas (only after 3.5s grace period)
      if (!state.wsConnected && state.hasConnectedOnce && state.wsShowOfflineBanner) {
        connBanner.style.display = 'flex';
        connBanner.className = 'conn-banner is-danger';
        connBannerText.textContent = '实时通道已断开，正在自动重连…';
      } else if (state.wsConnected && !bridgeOnline) {
        connBanner.style.display = 'flex';
        connBanner.className = 'conn-banner';
        connBannerText.textContent = '桌面端 Antigravity 桥接暂未在线';
      } else {
        connBanner.style.display = 'none';
      }

      // Quiet Quota % in rail footer & mobile top header
      const primaryQuota = pickPrimaryQuota(state.quotas);
      if (primaryQuota && primaryQuota.remainingPercent !== undefined) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(primaryQuota.remainingPercent))));
        const qCls = pct <= 15 ? 'quota-pill is-danger' : pct <= 35 ? 'quota-pill is-warn' : 'quota-pill';
        railQuotaBtn.style.visibility = 'visible';
        railQuotaBtn.className = qCls;
        railQuotaBtn.textContent = `额度 ${pct}%`;

        mobileQuotaBtn.style.display = 'inline-flex';
        mobileQuotaBtn.className = qCls;
        mobileQuotaBtn.textContent = `${pct}%`;
      } else {
        railQuotaBtn.style.visibility = 'hidden';
        mobileQuotaBtn.style.display = 'none';
      }

      // PiP highlight & theme icon
      mobilePipBtn.className = state.pipOpen ? 'icon-btn is-compact is-active' : 'icon-btn is-compact';
      railPipBtn.className = state.pipOpen ? 'icon-btn is-compact is-active' : 'icon-btn is-compact';
      clear(railThemeBtn);
      railThemeBtn.appendChild(createIcon(state.theme === 'dark' ? 'sun' : 'moon', 16));

      // Active navigation tabs
      for (const id of ['chat', 'fleet', 'monitor']) {
        railNavBtns[id].className = state.activeTab === id ? 'rail-nav-btn is-active' : 'rail-nav-btn';
        tabBtns[id].className = state.activeTab === id ? 'tab-btn is-active' : 'tab-btn';
      }

      if (running > 0) {
        chatRunningBadge.style.display = 'inline-flex';
        chatRunningBadge.textContent = String(running);
      } else {
        chatRunningBadge.style.display = 'none';
      }

      // Mobile Chat Detail: hide BOTH global top header AND bottom bar -> zero double-header!
      const inMobileChatDetail =
        window.innerWidth < 960 && state.activeTab === 'chat' && Boolean(state.activeConversationId);
      topHeader.className = inMobileChatDetail ? 'top-header is-hidden' : 'top-header';
      mobileTabbar.className = inMobileChatDetail ? 'mobile-tabbar is-hidden' : 'mobile-tabbar';

      // Switch visible main view
      chatView.root.style.display = state.activeTab === 'chat' ? 'flex' : 'none';
      fleetView.root.style.display = state.activeTab === 'fleet' ? 'block' : 'none';
      monitorView.root.style.display = state.activeTab === 'monitor' ? 'block' : 'none';

      // Render panels
      railConvPanel.render(state);
      if (state.activeTab === 'chat') chatView.render(state);
      if (state.activeTab === 'fleet') fleetView.render(state);
      if (state.activeTab === 'monitor') monitorView.render(state);
      pipWidget.render(state);
    }

    shellUnsub = store.subscribe(renderAll);
    renderAll(store.getState());
    syncNativeAuthState();

    try {
      const pendingCid = window.AgyNative?.consumePendingConversationId?.();
      if (pendingCid) {
        actions.selectConversation(pendingCid);
      }
    } catch {
      // ignore
    }

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (shellMounted) renderAll(store.getState());
      }, 90);
    });
  }

  // Bootstrap authentication state
  api
    .me()
    .then((me) => {
      store.setState({
        authenticated: Boolean(me.authenticated),
        username: me.username || null,
        totpRequired: Boolean(me.totpRequired),
        bridge: me.bridge || store.getState().bridge,
        monitorUnlocked: Boolean(me.desktopLock?.unlocked),
        monitorExpiresAt: me.desktopLock?.unlocked ? me.desktopLock.expiresAt || null : null,
      });
      if (me.authenticated) {
        mountShell();
        startSocket();
        actions.loadAllInitial();
      } else {
        mountLogin();
      }
    })
    .catch(() => {
      mountLogin();
    });
}

boot();
