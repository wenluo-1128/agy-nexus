import { api } from '../api.mjs';
import { showToast } from '../components/modal.mjs';
import { clear, createIcon, el, triggerHaptic } from '../dom.mjs';

const QUALITY_PRESETS = [
  { id: 'std', label: '流畅 1280p', short: '1280p', maxWidth: 1280, quality: 78 },
  { id: 'hd', label: '高清 1600p', short: '1600p', maxWidth: 1600, quality: 84 },
  { id: 'fhd', label: '超清 2K', short: '1920p', maxWidth: 1920, quality: 88 },
  { id: 'raw', label: '原画 2560p', short: '原画', maxWidth: 2560, quality: 93 },
];

const FPS_OPTIONS = [3, 30, 60];

const HOTKEYS = [
  { label: 'Enter', payload: { action: 'key', key: 'Return' } },
  { label: 'Esc', payload: { action: 'key', key: 'Escape' } },
  { label: 'Tab', payload: { action: 'key', key: 'Tab' } },
  { label: '⌫', payload: { action: 'key', key: 'BackSpace' } },
  { label: 'Ctrl+C', payload: { action: 'hotkey', keys: ['ctrl', 'c'] } },
  { label: 'Ctrl+V', payload: { action: 'hotkey', keys: ['ctrl', 'v'] } },
  { label: 'Ctrl+Z', payload: { action: 'hotkey', keys: ['ctrl', 'z'] } },
  { label: 'Alt+Tab', payload: { action: 'hotkey', keys: ['alt', 'tab'] } },
  { label: 'Win', payload: { action: 'key', key: 'Win' } },
  { label: '↑', payload: { action: 'key', key: 'Up' } },
  { label: '↓', payload: { action: 'key', key: 'Down' } },
];

function computeNormalizedCoords(viewportEl, imgEl, clientX, clientY) {
  const vpRect = viewportEl.getBoundingClientRect();
  const rect = imgEl.getBoundingClientRect();
  const targetRect = rect.width > 0 && rect.height > 0 ? rect : vpRect;
  if (targetRect.width <= 0 || targetRect.height <= 0) return null;

  const natW = imgEl.videoWidth || imgEl.naturalWidth || imgEl.width || 16;
  const natH = imgEl.videoHeight || imgEl.naturalHeight || imgEl.height || 9;
  const boxRatio = targetRect.width / targetRect.height;
  const imgRatio = natW / natH;

  let drawW = targetRect.width;
  let drawH = targetRect.height;
  let offX = 0;
  let offY = 0;

  if (imgRatio > boxRatio) {
    drawH = targetRect.width / imgRatio;
    offY = (targetRect.height - drawH) / 2;
  } else {
    drawW = targetRect.height * imgRatio;
    offX = (targetRect.width - drawW) / 2;
  }

  const x = (clientX - targetRect.left - offX) / drawW;
  const y = (clientY - targetRect.top - offY) / drawH;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;

  return {
    x: Math.max(0, Math.min(1, Number(x.toFixed(4)))),
    y: Math.max(0, Math.min(1, Number(y.toFixed(4)))),
    relPxX: clientX - vpRect.left,
    relPxY: clientY - vpRect.top,
  };
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function decodeJpegSource(b64) {
  if (typeof createImageBitmap === 'function' && typeof Blob !== 'undefined') {
    const blob = new Blob([base64ToUint8(b64)], { type: 'image/jpeg' });
    return createImageBitmap(blob);
  }
  return new Promise((resolve, reject) => {
    const fallback = el('img', { decoding: 'async', draggable: 'false' });
    fallback.onload = () => resolve(fallback);
    fallback.onerror = reject;
    fallback.src = `data:image/jpeg;base64,${b64}`;
  });
}

function resolveWebCodecsString(frameCodec) {
  if (frameCodec === 'vp9_444') return 'vp09.01.10.08';
  if (frameCodec === 'vp9') return 'vp09.00.10.08';
  return 'vp8';
}

function isVideoPacketCodec(frameCodec) {
  return frameCodec === 'vp9_444' || frameCodec === 'vp9' || frameCodec === 'vp8';
}

// Shared FIFO offscreen Canvas compositor for hardware WebCodecs VP9-YUV444/VP9/VP8 stream + JPEG fallback + end-to-end ACK
const desktopCompositor = (() => {
  let masterCanvas = null;
  let masterCtx = null;
  let hasKeyframe = false;
  let curScreenId = '0';
  let lastSig = '';
  let lastKeyframeRequestAt = 0;
  let decodeChain = Promise.resolve();
  let vp8Decoder = null;
  let vp8NeedKeyframe = true;
  let vp8ConfiguredSize = '';
  let vp8ConfiguredCodec = '';
  let vp8ErrorCount = 0;
  let lastVp8Seq = 0;
  let pendingVp8ScreenId = '0';
  let activeActions = null;
  const listeners = new Set();

  function ensureCanvas() {
    if (!masterCanvas && typeof document !== 'undefined') {
      masterCanvas = document.createElement('canvas');
      masterCtx = masterCanvas.getContext('2d', { alpha: false });
      if (masterCtx) {
        masterCtx.imageSmoothingEnabled = true;
        masterCtx.imageSmoothingQuality = 'high';
      }
    }
    return masterCtx;
  }

  function requestKeyframeThrottled(actions) {
    const act = actions || activeActions;
    const now = Date.now();
    if (now - lastKeyframeRequestAt > 400) {
      lastKeyframeRequestAt = now;
      act?.requestDesktopKeyframe?.();
    }
  }

  function resetVp8Decoder() {
    vp8NeedKeyframe = true;
    vp8ConfiguredSize = '';
    vp8ConfiguredCodec = '';
    if (vp8Decoder) {
      try {
        if (vp8Decoder.state !== 'closed') vp8Decoder.close();
      } catch {
        // ignore
      }
      vp8Decoder = null;
    }
  }

  function ensureVp8Decoder(wcCodec, sizeKey) {
    if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
      return null;
    }
    if (vp8Decoder && vp8Decoder.state === 'closed') {
      vp8Decoder = null;
    }
    if (!vp8Decoder) {
      vp8Decoder = new VideoDecoder({
        output: (videoFrame) => {
          vp8ErrorCount = 0;
          try {
            const ctx = ensureCanvas();
            if (ctx && masterCanvas) {
              const fw = videoFrame.displayWidth || videoFrame.codedWidth || 1920;
              const fh = videoFrame.displayHeight || videoFrame.codedHeight || 1080;
              if (masterCanvas.width !== fw || masterCanvas.height !== fh) {
                masterCanvas.width = fw;
                masterCanvas.height = fh;
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
              }
              ctx.drawImage(videoFrame, 0, 0, fw, fh);
              hasKeyframe = true;
              curScreenId = pendingVp8ScreenId || curScreenId || '0';
            }
          } finally {
            try {
              videoFrame.close();
            } catch {
              // ignore
            }
          }
          notify();
        },
        error: () => {
          vp8ErrorCount += 1;
          const failedHigherTier = vp8ConfiguredCodec && vp8ConfiguredCodec !== 'vp8';
          resetVp8Decoder();
          if (failedHigherTier && vp8ErrorCount >= 2) {
            vp8ErrorCount = 0;
            activeActions?.downgradeDesktopCodec?.();
          } else {
            requestKeyframeThrottled();
          }
        },
      });
    }
    const targetWc = wcCodec || vp8ConfiguredCodec || 'vp8';
    const codecMismatch = Boolean(vp8ConfiguredCodec && vp8ConfiguredCodec !== targetWc);
    const sizeMismatch = Boolean(sizeKey && vp8ConfiguredSize && vp8ConfiguredSize !== sizeKey);
    if (vp8Decoder.state !== 'configured' || codecMismatch || sizeMismatch) {
      vp8Decoder.configure({ codec: targetWc, optimizeForLatency: true });
      vp8ConfiguredCodec = targetWc;
      vp8ConfiguredSize = sizeKey || vp8ConfiguredSize;
      vp8NeedKeyframe = true;
    }
    return vp8Decoder;
  }

  function notify() {
    if (!hasKeyframe || !masterCanvas) return;
    const info = {
      canvas: masterCanvas,
      width: masterCanvas.width,
      height: masterCanvas.height,
      screenId: curScreenId,
    };
    for (const fn of listeners) {
      try {
        fn(info);
      } catch {
        // ignore
      }
    }
  }

  function blitTo(targetCanvas) {
    if (!hasKeyframe || !masterCanvas || !targetCanvas) return false;
    if (targetCanvas.width !== masterCanvas.width || targetCanvas.height !== masterCanvas.height) {
      targetCanvas.width = masterCanvas.width;
      targetCanvas.height = masterCanvas.height;
    }
    const ctx = targetCanvas.getContext('2d', { alpha: false });
    if (!ctx) return false;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(masterCanvas, 0, 0);
    return true;
  }

  function ingest(frame, actions) {
    if (!frame || (!frame.jpegBase64 && !frame.vp8Base64)) return;
    if (actions) activeActions = actions;
    const ctx = ensureCanvas();
    if (!ctx) return;

    if (isVideoPacketCodec(frame.codec) && frame.vp8Base64) {
      const sig = `${frame.codec}:${frame.seq || 0}:${frame.ts || 0}:${frame.vp8Base64.length}`;
      if (sig === lastSig) {
        if (hasKeyframe) notify();
        return;
      }
      lastSig = sig;

      const isKey = Boolean(frame.keyframe);
      const wcCodec = resolveWebCodecsString(frame.codec);
      const sizeKey = `${frame.codec}:${frame.width || 0}x${frame.height || 0}:${frame.screenId || '0'}`;
      const seqNum = Number(frame.seq) || 0;

      if (!isKey && seqNum > 0 && seqNum <= lastVp8Seq) {
        actions?.ackDesktopFrame?.(seqNum);
        return;
      }

      const decoder = ensureVp8Decoder(wcCodec, isKey ? sizeKey : '');
      if (!decoder) {
        if (seqNum) actions?.ackDesktopFrame?.(seqNum);
        return;
      }

      const gapDetected =
        !isKey &&
        (vp8NeedKeyframe ||
          vp8ConfiguredCodec !== wcCodec ||
          (vp8ConfiguredSize && vp8ConfiguredSize !== sizeKey) ||
          (lastVp8Seq > 0 && seqNum > 0 && seqNum !== lastVp8Seq + 1) ||
          decoder.decodeQueueSize > 4);

      if (gapDetected) {
        if (seqNum) actions?.ackDesktopFrame?.(seqNum);
        vp8NeedKeyframe = true;
        requestKeyframeThrottled(actions);
        return;
      }

      try {
        if (isKey) {
          vp8ConfiguredCodec = wcCodec;
          vp8ConfiguredSize = sizeKey;
          vp8NeedKeyframe = false;
        }
        if (seqNum > 0) {
          lastVp8Seq = seqNum;
        }
        pendingVp8ScreenId = frame.screenId || '0';
        const chunk = new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: (seqNum || 1) * 16666,
          data: base64ToUint8(frame.vp8Base64),
        });
        decoder.decode(chunk);
        if (seqNum) actions?.ackDesktopFrame?.(seqNum);
      } catch {
        if (seqNum) actions?.ackDesktopFrame?.(seqNum);
        const failedHigher = wcCodec !== 'vp8';
        resetVp8Decoder();
        if (failedHigher) {
          actions?.downgradeDesktopCodec?.();
        } else {
          requestKeyframeThrottled(actions);
        }
      }
      return;
    }

    const sig = `${frame.seq || 0}:${frame.ts || 0}:${frame.jpegBase64.length}`;
    if (sig === lastSig) {
      if (hasKeyframe) notify();
      return;
    }
    lastSig = sig;

    decodeChain = decodeChain
      .then(async () => {
        if (frame.patch && frame.keyframe === false) {
          const mismatch =
            !hasKeyframe ||
            masterCanvas.width !== frame.width ||
            masterCanvas.height !== frame.height ||
            (frame.screenId && curScreenId && frame.screenId !== curScreenId);
          if (mismatch) {
            if (frame.seq) actions?.ackDesktopFrame?.(frame.seq);
            const now = Date.now();
            if (now - lastKeyframeRequestAt > 600) {
              lastKeyframeRequestAt = now;
              actions?.requestDesktopKeyframe?.();
            }
            return;
          }
          const bmp = await decodeJpegSource(frame.jpegBase64);
          try {
            ctx.drawImage(bmp, frame.patch.x, frame.patch.y, frame.patch.w, frame.patch.h);
          } finally {
            bmp.close?.();
          }
        } else {
          const bmp = await decodeJpegSource(frame.jpegBase64);
          try {
            const fw = frame.width || bmp.width || 1600;
            const fh = frame.height || bmp.height || 900;
            if (masterCanvas.width !== fw || masterCanvas.height !== fh) {
              masterCanvas.width = fw;
              masterCanvas.height = fh;
            }
            ctx.drawImage(bmp, 0, 0, fw, fh);
            hasKeyframe = true;
            curScreenId = frame.screenId || '0';
          } finally {
            bmp.close?.();
          }
        }

        if (frame.seq) {
          actions?.ackDesktopFrame?.(frame.seq);
        }
        notify();
      })
      .catch(() => {
        if (frame.seq) actions?.ackDesktopFrame?.(frame.seq);
      });
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    ingest,
    blitTo,
    subscribe,
    isReady: () => hasKeyframe && Boolean(masterCanvas),
    getDimensions: () => ({
      width: masterCanvas?.width || 0,
      height: masterCanvas?.height || 0,
    }),
  };
})();

// Shared WebRTC P2P direct video + DataChannel engine with automatic Cloud Relay fallback
const desktopP2pClient = (() => {
  let pc = null;
  let dc = null;
  let mediaStream = null;
  let connected = false;
  let connecting = false;
  let cooldownUntil = 0;
  let connectGuardTimer = null;
  let bootstrapTimer = null;
  let bootstrapBusy = false;
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  function sendControl(payload) {
    if (!connected || !dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function updateParams(params) {
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify({ type: 'stream.params', ...params }));
      return true;
    } catch {
      return false;
    }
  }

  function teardown({ actions = null, cooldownMs = 0, notifyRemote = false } = {}) {
    if (connectGuardTimer) {
      clearTimeout(connectGuardTimer);
      connectGuardTimer = null;
    }
    const hadPc = pc;
    pc = null;
    dc = null;
    mediaStream = null;
    connected = false;
    connecting = false;
    if (cooldownMs > 0) {
      cooldownUntil = Date.now() + cooldownMs;
    }
    if (hadPc) {
      try {
        hadPc.ontrack = null;
        hadPc.onconnectionstatechange = null;
        hadPc.close();
      } catch {
        // ignore
      }
    }
    actions?.setP2pDesktopBridge?.({ active: false });
    if (notifyRemote) {
      api.desktopWebrtcClose().catch(() => {});
    }
    notify();
  }

  function waitForIceGather(peer, maxWaitMs = 420) {
    if (peer.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        peer.removeEventListener?.('icegatheringstatechange', onState);
        resolve();
      };
      const onState = () => {
        if (peer.iceGatheringState === 'complete') finish();
      };
      peer.addEventListener?.('icegatheringstatechange', onState);
      setTimeout(finish, maxWaitMs);
    });
  }

  async function ensureActive({ store, actions }) {
    const st = store.getState();
    const wants =
      typeof document !== 'undefined' &&
      document.visibilityState !== 'hidden' &&
      st.authenticated &&
      Boolean(st.bridge?.online) &&
      (st.activeTab === 'monitor' || st.pipOpen);

    if (!wants) {
      if (pc || connecting) {
        teardown({ actions, notifyRemote: true });
      }
      return;
    }

    // Immediate first-frame snapshot safeguard so viewer never stalls on "正在连接桌面画面…"
    if (!connected && !desktopCompositor.isReady() && !bootstrapBusy && !bootstrapTimer) {
      bootstrapTimer = setTimeout(async () => {
        bootstrapTimer = null;
        const cur = store.getState();
        if (connected || desktopCompositor.isReady() || bootstrapBusy || !cur.bridge?.online) return;
        if (cur.activeTab !== 'monitor' && !cur.pipOpen) return;
        bootstrapBusy = true;
        try {
          const snap = await api.desktopSnapshot({
            maxWidth: cur.monitorMaxWidth || 1600,
            quality: cur.monitorQuality || 82,
            screenId: cur.monitorScreenId || '0',
          });
          if (snap?.jpegBase64) {
            actions.pushDesktopFrame?.(snap);
          }
        } catch {
          // stream will continue retrying
        } finally {
          bootstrapBusy = false;
        }
      }, 350);
    }

    if (typeof RTCPeerConnection !== 'function') return;
    if (pc || connecting || Date.now() < cooldownUntil) return;

    connecting = true;
    let localPc = null;
    try {
      localPc = new RTCPeerConnection({
        iceServers: [{ urls: ['stun:stun.miwifi.com:3478', 'stun:stun.cloudflare.com:3478'] }],
      });
      pc = localPc;

      const ctrlDc = localPc.createDataChannel('control', { ordered: true });
      dc = ctrlDc;
      ctrlDc.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg?.type === 'desktop.locked') {
            store.setState({ monitorUnlocked: false, monitorExpiresAt: null });
            showToast('触控已切回只读锁定，请重新点「解锁触控」', { duration: 2200 });
          }
        } catch {
          // ignore
        }
      };
      ctrlDc.onopen = () => {
        const cur = store.getState();
        updateParams({
          fps: cur.monitorFps || 30,
          maxWidth: cur.monitorMaxWidth || 1600,
          screenId: cur.monitorScreenId || '0',
        });
      };

      localPc.addTransceiver('video', { direction: 'recvonly' });
      localPc.ontrack = (ev) => {
        if (pc !== localPc) return;
        mediaStream =
          (ev.streams && ev.streams[0]) ||
          (typeof MediaStream !== 'undefined' ? new MediaStream([ev.track]) : null);
        notify();
      };

      localPc.onconnectionstatechange = () => {
        if (pc !== localPc) return;
        const cst = localPc.connectionState;
        if (cst === 'connected') {
          if (connectGuardTimer) {
            clearTimeout(connectGuardTimer);
            connectGuardTimer = null;
          }
          connected = true;
          connecting = false;
          actions?.setP2pDesktopBridge?.({
            active: true,
            sendControl,
            updateParams,
          });
          notify();
        } else if (cst === 'failed' || cst === 'disconnected' || cst === 'closed') {
          teardown({ actions, cooldownMs: 300_000 });
        }
      };

      const offer = await localPc.createOffer();
      await localPc.setLocalDescription(offer);
      await waitForIceGather(localPc, 420);
      if (pc !== localPc) return;

      const cur = store.getState();
      const res = await api.desktopWebrtcOffer({
        sdp: localPc.localDescription.sdp,
        type: localPc.localDescription.type,
        fps: Math.max(3, cur.monitorFps || 30),
        maxWidth: cur.monitorMaxWidth || 1600,
        screenId: cur.monitorScreenId || '0',
      });
      if (pc !== localPc) return;
      if (!res?.ok || !res?.sdp) {
        teardown({ actions, cooldownMs: 300_000 });
        return;
      }

      await localPc.setRemoteDescription({ type: res.type || 'answer', sdp: res.sdp });
      connecting = false;
      connectGuardTimer = setTimeout(() => {
        if (pc === localPc && localPc.connectionState !== 'connected') {
          teardown({ actions, cooldownMs: 300_000, notifyRemote: true });
        }
      }, 4500);
    } catch {
      if (pc === localPc || !pc) {
        teardown({ actions, cooldownMs: 300_000 });
      }
    }
  }

  function attachVideo(videoEl) {
    if (!videoEl || !connected || !mediaStream) return false;
    videoEl.muted = true;
    videoEl.playsInline = true;
    if (videoEl.srcObject !== mediaStream) {
      videoEl.srcObject = mediaStream;
      videoEl.play?.().catch?.(() => {});
    }
    return true;
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    ensureActive,
    attachVideo,
    subscribe,
    isConnected: () => connected && Boolean(mediaStream),
  };
})();

function encodeMonitorPcmToWavBase64(chunks, inputSampleRate, targetRate = 16000) {
  let totalLen = 0;
  for (let i = 0; i < chunks.length; i += 1) totalLen += chunks[i].length;
  if (!totalLen) return '';

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }

  const ratio = Math.max(1, (Number(inputSampleRate) || targetRate) / targetRate);
  const outLen = Math.max(1, Math.floor(totalLen / ratio));
  const buf = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(buf);

  const writeStr = (pos, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, outLen * 2, true);

  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const i0 = Math.min(totalLen - 1, Math.floor(srcPos));
    const i1 = Math.min(totalLen - 1, i0 + 1);
    const frac = srcPos - i0;
    const sample = merged[i0] + (merged[i1] - merged[i0]) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function formatMonitorVoiceEngine(engine) {
  const e = String(engine || '').toLowerCase();
  if (e === 'antigravity-ls') return '反重力识别';
  if (e === 'cloud-whisper') return '云端 Whisper';
  if (e.includes('whisper')) return '本地 Whisper';
  return '语音识别';
}

// Shared DeskDive direct voice-command controller (shared by Monitor toolbar and PiP bar)
const deskdiveVoiceBus = (() => {
  let state = 'idle'; // 'idle' | 'listening' | 'processing'
  let mode = 'none'; // 'native' | 'web-pcm' | 'none'
  let startedAt = 0;
  let webRec = null;
  let finalizeTimer = null;
  let bannerTimer = null;
  let banner = { visible: false, kind: 'info', text: '' };
  let activeToken = 0;
  let latestCtx = { store: null, actions: null };
  const listeners = new Set();

  function notify() {
    const snap = { state, banner: { ...banner } };
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch {
        // ignore
      }
    }
  }

  function showBanner(kind, text, autoHideMs = 0) {
    if (bannerTimer) {
      clearTimeout(bannerTimer);
      bannerTimer = null;
    }
    banner = { visible: Boolean(text), kind, text: String(text || '') };
    notify();
    if (autoHideMs > 0) {
      bannerTimer = setTimeout(() => {
        bannerTimer = null;
        if (state === 'idle') {
          banner = { visible: false, kind: 'info', text: '' };
          notify();
        }
      }, autoHideMs);
    }
  }

  function clearNativeOverride() {
    if (typeof window !== 'undefined' && window.__agyActiveVoiceOverride?.__owner === 'deskdive-monitor') {
      window.__agyActiveVoiceOverride = null;
    }
  }

  function teardownWebRec() {
    const rec = webRec;
    webRec = null;
    if (!rec) return null;
    try {
      rec.processor?.disconnect();
    } catch {
      // ignore
    }
    try {
      rec.source?.disconnect();
    } catch {
      // ignore
    }
    try {
      rec.stream?.getTracks?.().forEach((t) => t.stop());
    } catch {
      // ignore
    }
    try {
      rec.audioCtx?.close?.().catch?.(() => {});
    } catch {
      // ignore
    }
    return rec;
  }

  function resetIdle() {
    if (finalizeTimer) {
      clearTimeout(finalizeTimer);
      finalizeTimer = null;
    }
    teardownWebRec();
    clearNativeOverride();
    state = 'idle';
    mode = 'none';
    notify();
  }

  async function submitAudio(audioBase64, mimeType, durationMs, token) {
    if (!audioBase64) {
      if (token === activeToken) {
        resetIdle();
        showBanner('error', '未采集到有效语音，请靠近麦克风重试', 2600);
      }
      return;
    }
    state = 'processing';
    showBanner('processing', '识别中…');
    try {
      const st = latestCtx.store?.getState?.() || {};
      const conv = st.activeConversation?.conversation;
      const res = await api.deskdiveVoiceCommand({
        audioBase64,
        mimeType: mimeType || 'audio/wav',
        language: 'zh',
        durationMs: Number(durationMs) || 0,
        conversationId: st.activeConversationId || '',
        projectId: conv?.projectId || st.filterProjectId || st.projects?.[0]?.id || '',
        model: st.composerModel || undefined,
      });
      if (token !== activeToken) return;
      const text = String(res?.text || '').trim();
      resetIdle();
      if (!text || res?.dispatched === false) {
        showBanner('error', '没有听清刚才的内容，请再试一次', 2600);
        return;
      }
      triggerHaptic();
      const eng = formatMonitorVoiceEngine(res?.engine);
      const short = text.length > 26 ? `${text.slice(0, 26)}…` : text;
      const msg = `${eng}：「${short}」→ 已直传执行`;
      showBanner('success', msg, 4200);
      showToast(msg, { type: 'success', duration: 2800 });
      latestCtx.actions?.refreshConversations?.();
    } catch (err) {
      if (token !== activeToken) return;
      resetIdle();
      const errMsg = err?.message || '语音控桌面发送失败';
      showBanner('error', errMsg, 3600);
      showToast(errMsg, { type: 'error', duration: 3000 });
    }
  }

  async function startWebPcm(token) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('当前浏览器不支持录音');
    }
    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }
    const source = audioCtx.createMediaStreamSource(stream);
    const processor = audioCtx.createScriptProcessor(2048, 1, 1);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    const chunks = [];
    processor.onaudioprocess = (ev) => {
      if (token !== activeToken || state !== 'listening') return;
      const ch = ev.inputBuffer.getChannelData(0);
      if (ch && ch.length) chunks.push(new Float32Array(ch));
    };
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);
    webRec = { stream, audioCtx, source, processor, chunks, sampleRate: audioCtx.sampleRate || 48000 };
    mode = 'web-pcm';
    state = 'listening';
    startedAt = Date.now();
    showBanner('listening', '正在聆听… 再次点击立即直控电脑');
  }

  function stop() {
    if (state !== 'listening') return;
    const token = activeToken;
    const durationMs = Math.max(0, Date.now() - startedAt);
    state = 'processing';
    showBanner('processing', '识别中…');
    if (mode === 'native') {
      try {
        window.AgyNative?.stopVoiceInput?.();
      } catch {
        // ignore
      }
      finalizeTimer = setTimeout(() => {
        if (token === activeToken && state === 'processing') {
          resetIdle();
          showBanner('error', '语音处理超时，请重试', 2800);
        }
      }, 15_000);
    } else if (mode === 'web-pcm') {
      const rec = teardownWebRec();
      const wavB64 = rec ? encodeMonitorPcmToWavBase64(rec.chunks, rec.sampleRate, 16000) : '';
      submitAudio(wavB64, 'audio/wav', durationMs, token);
    }
  }

  function toggle({ store, actions }) {
    latestCtx = { store, actions };
    if (state === 'processing') return;
    if (state === 'listening') {
      stop();
      return;
    }

    const token = ++activeToken;
    if (typeof window !== 'undefined' && window.AgyNative && typeof window.AgyNative.startVoiceInput === 'function') {
      mode = 'native';
      state = 'listening';
      startedAt = Date.now();
      window.__agyActiveVoiceOverride = {
        __owner: 'deskdive-monitor',
        onState: (s) => {
          if (token !== activeToken) return;
          if (String(s) === 'recognizing') {
            state = 'processing';
            showBanner('processing', '识别中…');
          } else if (String(s) === 'idle' && state === 'listening') {
            resetIdle();
          }
        },
        onRms: () => {},
        onAudioReady: async (mimeType = 'audio/wav', durationMs = 0) => {
          if (token !== activeToken) return;
          if (finalizeTimer) {
            clearTimeout(finalizeTimer);
            finalizeTimer = null;
          }
          let audioB64 = '';
          try {
            audioB64 = String(window.AgyNative?.consumeLastVoiceAudioBase64?.() || '');
          } catch {
            audioB64 = '';
          }
          await submitAudio(audioB64, mimeType, durationMs, token);
        },
        onError: (msg) => {
          if (token !== activeToken) return;
          resetIdle();
          if (msg) showBanner('error', String(msg), 3000);
        },
      };
      showBanner('listening', '正在聆听… 再次点击立即直控电脑');
      try {
        window.AgyNative.startVoiceInput();
      } catch {
        resetIdle();
        showBanner('error', '无法调起手机麦克风，请检查录音权限', 3000);
      }
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      startWebPcm(token).catch((err) => {
        if (token !== activeToken) return;
        resetIdle();
        const msg = err?.name === 'NotAllowedError' ? '请允许浏览器使用麦克风权限' : err?.message || '无法启动麦克风';
        showBanner('error', msg, 3000);
      });
      return;
    }

    showBanner('error', '当前环境不支持麦克风录音', 2800);
  }

  function cancelIfActive() {
    if (state === 'idle' && !window.__agyActiveVoiceOverride) return;
    activeToken += 1;
    if (mode === 'native') {
      try {
        window.AgyNative?.cancelVoiceInput?.();
      } catch {
        // ignore
      }
    }
    resetIdle();
  }

  function subscribe(fn) {
    listeners.add(fn);
    fn({ state, banner: { ...banner } });
    return () => listeners.delete(fn);
  }

  return { toggle, cancelIfActive, subscribe };
})();

function formatDeskDiveChipMeta(status) {
  if (!status || status.unavailable || status.connected === false) {
    return { text: '未连接', cls: 'deskdive-status-chip is-offline' };
  }
  const s = String(status.state || '').toLowerCase();
  if (s === 'terminated' || s === 'stopped' || status.terminated) {
    return { text: '已急停', cls: 'deskdive-status-chip is-danger' };
  }
  if (s === 'paused' || status.paused) {
    return { text: '物理暂停', cls: 'deskdive-status-chip is-warn' };
  }
  return { text: 'DeskDive 就绪', cls: 'deskdive-status-chip is-ready' };
}

function formatLeaseRemaining(expiresAt) {
  if (!expiresAt) return '触控已解锁 · 10分钟内有效';
  const ts = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return '触控已解锁 · 10分钟内有效';
  const remSec = Math.max(0, Math.floor((ts - Date.now()) / 1000));
  if (remSec <= 0) return '触控租约已到期';
  const mins = Math.ceil(remSec / 60);
  if (remSec < 60) return `触控已解锁 · 剩余 ${remSec} 秒`;
  return `触控已解锁 · ${mins}分钟内有效`;
}

export function createMonitorView({ store, actions }) {
  const root = el('div', { className: 'page-scroll' });
  const container = el('div', { className: 'page-container is-wide' });
  root.appendChild(container);

  const local = {
    controlMode: 'direct', // 'direct' | 'trackpad' | 'annotate'
    tapAction: 'click', // 'click' | 'dblclick' | 'rclick'
    cursorX: 0.5,
    cursorY: 0.5,
    lastMoveSentAt: 0,
    lastFrameTs: 0,
    popoverOpen: false,
    lockBusy: false,
    captureBusy: false,
    leaseTimer: null,
    isFullscreen: false,
    fsLandscape: true,
    fsHudCollapsed: false,
    fsKeyboardOpen: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    prevStreamPreset: null,
    deskdiveStatus: null,
    deskdiveBusy: false,
    deskdiveStatusFetchedAt: 0,
    wasMonitorActive: false,
  };

  const imgEl = el('canvas', {
    className: 'monitor-img',
    'aria-label': 'Windows 桌面实时画面',
    draggable: 'false',
    style: { display: 'none' },
  });
  const videoEl = el('video', {
    className: 'monitor-img',
    'aria-label': 'Windows 桌面 P2P 实时画面',
    autoplay: true,
    playsinline: true,
    muted: true,
    draggable: 'false',
    style: { display: 'none' },
  });
  videoEl.addEventListener('loadedmetadata', () => syncMonitorCanvasDisplay());
  videoEl.addEventListener('playing', () => syncMonitorCanvasDisplay());
  const emptyOverlay = el(
    'div',
    { className: 'empty-state' },
    el('div', { className: 'empty-icon' }, createIcon('monitor', 22)),
    el('p', { className: 'empty-title', text: '正在连接桌面画面…' }),
    el('p', { className: 'empty-desc', text: '优先尝试 P2P 低延迟直连，不可达时自动切换云中继。' })
  );
  const cursorDot = el('div', {
    className: 'monitor-cursor-dot',
    style: { left: '50%', top: '50%', display: 'none' },
  });
  const voiceBannerEl = el('div', {
    className: 'monitor-voice-banner',
    style: { display: 'none' },
    role: 'status',
    'aria-live': 'polite',
  });

  const viewport = el('div', { className: 'monitor-viewport' }, videoEl, imgEl, emptyOverlay, cursorDot, voiceBannerEl);

  function getActiveMonitorMedia() {
    if (desktopP2pClient.isConnected() && videoEl.style.display !== 'none' && videoEl.videoWidth > 0) {
      return videoEl;
    }
    return imgEl;
  }

  function spawnRipple(px, py) {
    const ripple = el('div', {
      className: 'tap-ripple',
      style: { left: `${px}px`, top: `${py}px` },
    });
    viewport.appendChild(ripple);
    setTimeout(() => {
      if (ripple.parentNode) ripple.parentNode.removeChild(ripple);
    }, 450);
  }

  function dispatchControl(payload) {
    const st = store.getState();
    if (!st.monitorUnlocked) {
      showToast(
        local.isFullscreen ? '当前为只读监看，请先点顶部「解锁触控」' : '当前为只读监看，请先点「解锁触控」',
        { duration: 1800 }
      );
      return;
    }
    actions.sendDesktopInput(payload);
  }

  const fsZoomLabel = el('button', {
    type: 'button',
    className: 'fs-hud-btn is-zoom-badge',
    title: '点按重置缩放',
    text: '1.0×',
  });

  function applyViewportTransform() {
    local.zoom = Math.max(1, Math.min(3, Number(local.zoom) || 1));
    if (local.zoom <= 1.01) {
      local.zoom = 1;
      local.panX = 0;
      local.panY = 0;
      imgEl.style.transform = '';
      videoEl.style.transform = '';
    } else {
      const vpRect = viewport.getBoundingClientRect();
      const maxPanX = ((local.zoom - 1) * (vpRect.width || 640)) / 2;
      const maxPanY = ((local.zoom - 1) * (vpRect.height || 360)) / 2;
      local.panX = Math.max(-maxPanX, Math.min(maxPanX, local.panX));
      local.panY = Math.max(-maxPanY, Math.min(maxPanY, local.panY));
      const tf = `translate(${local.panX.toFixed(1)}px, ${local.panY.toFixed(1)}px) scale(${local.zoom.toFixed(3)})`;
      imgEl.style.transform = tf;
      videoEl.style.transform = tf;
    }
    fsZoomLabel.textContent = `${local.zoom.toFixed(1)}×`;
  }

  function setZoom(nextZoom) {
    local.zoom = Math.max(1, Math.min(3, Number(nextZoom) || 1));
    applyViewportTransform();
  }

  function resetZoom() {
    local.zoom = 1;
    local.panX = 0;
    local.panY = 0;
    applyViewportTransform();
  }

  // Direct touch / pinch-zoom / zoomed-pan / mouse interaction on viewport
  let pressTimer = null;
  let longPressed = false;
  let activePointerId = null;
  const activePointers = new Map();
  let pinchActive = false;
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchLastMidX = 0;
  let pinchLastMidY = 0;
  let downX = 0;
  let downY = 0;
  let downButton = 0;
  let lastSingleX = 0;
  let lastSingleY = 0;
  let panDragged = false;

  viewport.addEventListener('contextmenu', (ev) => ev.preventDefault());
  viewport.addEventListener('dragstart', (ev) => ev.preventDefault());

  viewport.addEventListener('pointerdown', (ev) => {
    const isMouse = ev.pointerType === 'mouse';
    if (isMouse && ev.button !== 0 && ev.button !== 2) {
      return;
    }
    ev.preventDefault();
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (activePointers.size === 2) {
      clearTimeout(pressTimer);
      pinchActive = true;
      panDragged = true;
      activePointerId = null;
      const pts = Array.from(activePointers.values());
      pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      pinchStartZoom = local.zoom;
      pinchLastMidX = (pts[0].x + pts[1].x) / 2;
      pinchLastMidY = (pts[0].y + pts[1].y) / 2;
      return;
    }

    if (activePointers.size > 2) {
      clearTimeout(pressTimer);
      return;
    }

    const st = store.getState();
    downX = ev.clientX;
    downY = ev.clientY;
    downButton = ev.button || 0;
    lastSingleX = ev.clientX;
    lastSingleY = ev.clientY;
    panDragged = false;
    pinchActive = false;

    if (!st.monitorUnlocked && local.controlMode !== 'annotate') {
      return;
    }
    if (local.controlMode !== 'direct' && local.controlMode !== 'annotate') return;

    const coords = computeNormalizedCoords(viewport, getActiveMonitorMedia(), ev.clientX, ev.clientY);
    if (!coords) return;

    if (!isMouse || local.zoom > 1.01) {
      activePointerId = ev.pointerId;
      try {
        viewport.setPointerCapture(ev.pointerId);
      } catch {
        // ignore if browser declines capture
      }
    }

    longPressed = false;
    clearTimeout(pressTimer);
    // Touch long-press emits right-click; desktop mice have an actual right button
    if (!isMouse && local.controlMode === 'direct') {
      pressTimer = setTimeout(() => {
        if (panDragged || pinchActive) return;
        longPressed = true;
        local.cursorX = coords.x;
        local.cursorY = coords.y;
        spawnRipple(coords.relPxX, coords.relPxY);
        triggerHaptic();
        dispatchControl({ action: 'rclick', x: coords.x, y: coords.y });
        showToast('已发送右键点击', { duration: 1200 });
      }, 520);
    }
  });

  viewport.addEventListener('pointermove', (ev) => {
    if (!activePointers.has(ev.pointerId)) return;
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (activePointers.size === 2) {
      ev.preventDefault();
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      local.zoom = pinchStartZoom * (dist / pinchStartDist);
      local.panX += midX - pinchLastMidX;
      local.panY += midY - pinchLastMidY;
      pinchLastMidX = midX;
      pinchLastMidY = midY;
      applyViewportTransform();
      return;
    }

    if (activePointers.size === 1 && !pinchActive && local.zoom > 1.01) {
      const dx = ev.clientX - lastSingleX;
      const dy = ev.clientY - lastSingleY;
      lastSingleX = ev.clientX;
      lastSingleY = ev.clientY;
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 10) {
        panDragged = true;
        clearTimeout(pressTimer);
      }
      if (panDragged) {
        local.panX += dx;
        local.panY += dy;
        applyViewportTransform();
      }
    }
  });

  viewport.addEventListener('pointerup', (ev) => {
    clearTimeout(pressTimer);
    const isMouse = ev.pointerType === 'mouse';
    const wasPinch = pinchActive;
    activePointers.delete(ev.pointerId);
    if (activePointers.size === 0) {
      pinchActive = false;
    }

    if (activePointerId === ev.pointerId) {
      try {
        viewport.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      activePointerId = null;
    }

    if (wasPinch || activePointers.size > 0 || panDragged || longPressed) return;

    const st = store.getState();
    if (local.controlMode === 'annotate') {
      const coords = computeNormalizedCoords(viewport, getActiveMonitorMedia(), ev.clientX, ev.clientY);
      if (!coords) return;
      spawnRipple(coords.relPxX, coords.relPxY);
      triggerHaptic();
      sendDeskDiveAnnotateAt(coords.x, coords.y);
      return;
    }
    if (!st.monitorUnlocked) {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) <= 10) {
        showToast(
          local.isFullscreen ? '当前为只读监看，请先点顶部「解锁触控」' : '当前为只读监看，请先点上方「解锁触控」',
          { duration: 2000 }
        );
      }
      return;
    }
    if (local.controlMode !== 'direct') return;
    const coords = computeNormalizedCoords(viewport, getActiveMonitorMedia(), ev.clientX, ev.clientY);
    if (!coords) return;

    local.cursorX = coords.x;
    local.cursorY = coords.y;
    spawnRipple(coords.relPxX, coords.relPxY);
    triggerHaptic();
    const act = isMouse && (ev.button === 2 || downButton === 2) ? 'rclick' : local.tapAction;
    dispatchControl({ action: act, x: coords.x, y: coords.y });
  });

  const handlePointerEnd = (ev) => {
    clearTimeout(pressTimer);
    activePointers.delete(ev.pointerId);
    if (activePointers.size === 0) {
      pinchActive = false;
    }
    if (activePointerId === ev.pointerId) {
      activePointerId = null;
    }
  };
  viewport.addEventListener('pointercancel', handlePointerEnd);

  viewport.addEventListener(
    'wheel',
    (ev) => {
      if (ev.ctrlKey) {
        ev.preventDefault();
        setZoom(local.zoom + (ev.deltaY < 0 ? 0.25 : -0.25));
        return;
      }
      const st = store.getState();
      if (!st.monitorUnlocked) return;
      const coords = computeNormalizedCoords(viewport, getActiveMonitorMedia(), ev.clientX, ev.clientY);
      if (!coords) return;
      ev.preventDefault();
      dispatchControl({ action: 'scroll', x: coords.x, y: coords.y, dy: ev.deltaY < 0 ? 3 : -3 });
    },
    { passive: false }
  );

  // Toolbar controls
  const resBadge = el('span', { className: 'muted-sm', style: { fontVariantNumeric: 'tabular-nums' }, text: '' });
  const lockBtn = el('button', { type: 'button', className: 'lock-pill' });
  const leaseLabel = el('span', { className: 'lease-meta', style: { display: 'none' } });
  const modeGroup = el('div', { className: 'seg-group', style: { display: 'none' } });
  const tapTypeGroup = el('div', { className: 'seg-group', style: { display: 'none' } });
  const screenGroup = el('div', { className: 'seg-group', style: { display: 'none' } });

  const deskdiveChip = el('span', { className: 'deskdive-status-chip is-offline', text: '未连接' });
  const annotateToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
    title: '点按桌面画面直接在电脑上画红圈提示（不移动鼠标）',
    text: '标注',
    onClick: () => {
      local.controlMode = local.controlMode === 'annotate' ? 'direct' : 'annotate';
      triggerHaptic();
      showToast(
        local.controlMode === 'annotate'
          ? '标注模式已开启：轻点画面直接在电脑屏幕画圈'
          : '已退出标注模式',
        { duration: 1800 }
      );
      render(store.getState());
    },
  });
  const clearAnnotateBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
    title: '清除电脑屏幕上的 HUD 标注',
    text: '清标注',
    onClick: async () => {
      if (local.deskdiveBusy) return;
      local.deskdiveBusy = true;
      clearAnnotateBtn.disabled = true;
      try {
        await api.deskdiveAnnotate({ shapes: [] });
        triggerHaptic();
        showToast('已清除屏幕标注', { type: 'success', duration: 1400 });
      } catch (err) {
        showToast(err?.message || '清除标注失败', { type: 'error' });
      } finally {
        local.deskdiveBusy = false;
        clearAnnotateBtn.disabled = false;
      }
    },
  });
  const deskdiveStopBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger-soft btn-sm is-danger',
    title: '紧急停止 DeskDive 操作并清除标注',
    text: '急停',
    onClick: async () => {
      if (local.deskdiveBusy) return;
      local.deskdiveBusy = true;
      deskdiveStopBtn.disabled = true;
      try {
        await api.deskdiveStop({ clearAnnotations: true });
        triggerHaptic();
        local.deskdiveStatus = { ...(local.deskdiveStatus || {}), state: 'stopped', connected: true };
        showToast('已触发 DeskDive 急停并清标注', { type: 'success', duration: 2200 });
        render(store.getState());
      } catch (err) {
        showToast(err?.message || '急停指令失败', { type: 'error' });
      } finally {
        local.deskdiveBusy = false;
        deskdiveStopBtn.disabled = false;
      }
    },
  });
  const deskdiveVoiceIcon = createIcon('mic', 14);
  const deskdiveVoiceText = el('span', { text: '语音控桌面' });
  const deskdiveVoiceBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary btn-sm deskdive-voice-pill',
      title: '语音控桌面：说完免确认直接驱动 DeskDive',
      'aria-label': '语音控桌面',
      onClick: () => deskdiveVoiceBus.toggle({ store, actions }),
    },
    deskdiveVoiceIcon,
    deskdiveVoiceText
  );
  const deskdiveGroup = el(
    'div',
    { className: 'deskdive-toolbar-group' },
    deskdiveChip,
    annotateToggleBtn,
    clearAnnotateBtn,
    deskdiveStopBtn,
    deskdiveVoiceBtn
  );

  async function refreshDeskDiveStatusQuietly(force = false) {
    const now = Date.now();
    if (!force && now - local.deskdiveStatusFetchedAt < 10_000) return;
    local.deskdiveStatusFetchedAt = now;
    try {
      const res = await api.deskdiveStatus();
      local.deskdiveStatus = res || { unavailable: true };
    } catch {
      local.deskdiveStatus = { unavailable: true };
    }
    const meta = formatDeskDiveChipMeta(local.deskdiveStatus);
    deskdiveChip.className = meta.cls;
    deskdiveChip.textContent = meta.text;
  }

  async function sendDeskDiveAnnotateAt(x, y) {
    try {
      await api.deskdiveAnnotate({
        shapes: [
          { circle: { center: { x, y }, radius_px: 36 } },
          { label: { at: { x, y: Math.max(0.02, y - 0.05) }, text: '看这里' } },
        ],
      });
      showToast('已在电脑屏幕画圈标注', { type: 'success', duration: 1200 });
    } catch (err) {
      showToast(err?.message || '标注失败', { type: 'error' });
    }
  }

  deskdiveVoiceBus.subscribe(({ state: vState, banner }) => {
    const isListening = vState === 'listening';
    const isProcessing = vState === 'processing';
    deskdiveVoiceBtn.disabled = isProcessing;
    deskdiveVoiceBtn.className = isListening
      ? 'btn btn-danger btn-sm deskdive-voice-pill is-recording'
      : isProcessing
      ? 'btn btn-secondary btn-sm deskdive-voice-pill is-processing'
      : 'btn btn-secondary btn-sm deskdive-voice-pill';
    deskdiveVoiceText.textContent = isListening
      ? '说完点停'
      : isProcessing
      ? '识别中…'
      : '语音控桌面';

    if (banner?.visible && banner.text) {
      voiceBannerEl.style.display = 'inline-flex';
      voiceBannerEl.className = `monitor-voice-banner is-${banner.kind || 'info'}`;
      voiceBannerEl.textContent = banner.text;
    } else {
      voiceBannerEl.style.display = 'none';
      voiceBannerEl.textContent = '';
    }
  });

  async function selectMonitorScreen(screenId, label = '') {
    const nextId = String(screenId || '0');
    const st = store.getState();
    store.setState({ monitorScreenId: nextId });
    actions.syncDesktopStream();
    triggerHaptic();
    if (label) {
      showToast(`已切换到${label}`, { duration: 1100 });
    }
    try {
      const snap = await api.desktopSnapshot({
        maxWidth: st.monitorMaxWidth,
        quality: st.monitorQuality,
        screenId: nextId,
      });
      if (snap?.jpegBase64) {
        actions.pushDesktopFrame?.(snap);
      }
    } catch {
      // stream loop will refresh next tick
    }
  }

  // Compact quality/FPS popover
  const streamTriggerBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
  });
  const qualityGroup = el('div', { className: 'seg-group' });
  const fpsGroup = el('div', { className: 'seg-group' });
  const streamPopover = el(
    'div',
    { className: 'monitor-popover', style: { display: 'none' } },
    el('div', { className: 'field' }, el('span', { className: 'field-label', text: '清晰度' }), qualityGroup),
    el('div', { className: 'field' }, el('span', { className: 'field-label', text: '刷新帧率' }), fpsGroup)
  );
  const popoverWrap = el('div', { className: 'monitor-popover-wrap' }, streamTriggerBtn, streamPopover);

  streamTriggerBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    local.popoverOpen = !local.popoverOpen;
    streamPopover.style.display = local.popoverOpen ? 'flex' : 'none';
  });

  document.addEventListener('click', (ev) => {
    if (local.popoverOpen && !popoverWrap.contains(ev.target)) {
      local.popoverOpen = false;
      streamPopover.style.display = 'none';
    }
  });

  // Killer Feature: Capture Desktop Screenshot -> Upload -> Jump to Chat with Attachment Ready!
  const captureAskBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      onClick: async () => {
        if (local.captureBusy) return;
        local.captureBusy = true;
        captureAskBtn.disabled = true;
        try {
          if (local.isFullscreen) {
            exitFullscreen();
          }
          await actions.captureDesktopToChat?.();
        } finally {
          local.captureBusy = false;
          captureAskBtn.disabled = false;
        }
      },
    },
    createIcon('camera', 14),
    el('span', { text: '截屏问 AI' })
  );

  const snapshotBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact',
      title: '单帧刷新',
      'aria-label': '单帧刷新',
      onClick: async () => {
        snapshotBtn.disabled = true;
        try {
          const st = store.getState();
          const frame = await api.desktopSnapshot({
            maxWidth: st.monitorMaxWidth,
            quality: st.monitorQuality,
            screenId: st.monitorScreenId || '0',
          });
          actions.pushDesktopFrame?.(frame);
          showToast('已刷新单帧画面', { duration: 1200 });
        } catch (err) {
          showToast(err?.message || '获取截屏失败', { type: 'error' });
        } finally {
          snapshotBtn.disabled = false;
        }
      },
    },
    createIcon('refresh', 15)
  );

  // Trackpad + Quick text + Hotkeys (HIDDEN when Locked!)
  let padDragging = false;
  let padMoved = false;
  let lastPadX = 0;
  let lastPadY = 0;

  const trackpadSurface = el(
    'div',
    { className: 'trackpad-surface' },
    el('strong', { text: '精准触控板' }),
    el('span', { text: '单指滑动移动光标 · 轻点左键点击' })
  );

  trackpadSurface.addEventListener('pointerdown', (ev) => {
    if (!store.getState().monitorUnlocked) return;
    padDragging = true;
    padMoved = false;
    lastPadX = ev.clientX;
    lastPadY = ev.clientY;
    trackpadSurface.setPointerCapture(ev.pointerId);
  });

  trackpadSurface.addEventListener('pointermove', (ev) => {
    if (!padDragging || !store.getState().monitorUnlocked) return;
    const dx = ev.clientX - lastPadX;
    const dy = ev.clientY - lastPadY;
    if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) padMoved = true;
    lastPadX = ev.clientX;
    lastPadY = ev.clientY;

    const rect = trackpadSurface.getBoundingClientRect();
    const scaleX = 1.35 / Math.max(180, rect.width);
    const scaleY = 1.35 / Math.max(120, rect.height);
    local.cursorX = Math.max(0, Math.min(1, local.cursorX + dx * scaleX));
    local.cursorY = Math.max(0, Math.min(1, local.cursorY + dy * scaleY));

    cursorDot.style.left = `${(local.cursorX * 100).toFixed(2)}%`;
    cursorDot.style.top = `${(local.cursorY * 100).toFixed(2)}%`;

    const now = Date.now();
    if (now - local.lastMoveSentAt >= 65) {
      local.lastMoveSentAt = now;
      dispatchControl({
        action: 'move',
        x: Number(local.cursorX.toFixed(4)),
        y: Number(local.cursorY.toFixed(4)),
      });
    }
  });

  trackpadSurface.addEventListener('pointerup', (ev) => {
    if (!padDragging) return;
    padDragging = false;
    try {
      trackpadSurface.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    if (!padMoved && store.getState().monitorUnlocked) {
      dispatchControl({
        action: 'click',
        x: Number(local.cursorX.toFixed(4)),
        y: Number(local.cursorY.toFixed(4)),
      });
    }
  });

  const trackpadWrap = el('div', { className: 'col-gap', style: { display: 'none' } });
  const padActionBtns = el(
    'div',
    { className: 'pill-strip' },
    [
      { label: '左键单击', payload: () => ({ action: 'click', x: local.cursorX, y: local.cursorY }) },
      { label: '双击', payload: () => ({ action: 'dblclick', x: local.cursorX, y: local.cursorY }) },
      { label: '右键', payload: () => ({ action: 'rclick', x: local.cursorX, y: local.cursorY }) },
      { label: '向上滚动', payload: () => ({ action: 'scroll', x: local.cursorX, y: local.cursorY, dy: 3 }) },
      { label: '向下滚动', payload: () => ({ action: 'scroll', x: local.cursorX, y: local.cursorY, dy: -3 }) },
    ].map((btnCfg) =>
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: btnCfg.label,
        onClick: () => dispatchControl(btnCfg.payload()),
      })
    )
  );
  trackpadWrap.appendChild(trackpadSurface);
  trackpadWrap.appendChild(padActionBtns);

  const textInput = el('input', {
    type: 'text',
    className: 'input',
    placeholder: '输入文本直接发送到电脑当前焦点窗口…',
  });
  const sendTextBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-sm',
    text: '发送',
    onClick: () => {
      const text = textInput.value;
      if (!text) return;
      dispatchControl({ action: 'type', text });
      textInput.value = '';
      showToast('已发送文本到桌面窗口', { duration: 1200 });
    },
  });
  textInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      sendTextBtn.click();
    }
  });

  const hotkeyStrip = el('div', { className: 'hotkey-strip' });
  HOTKEYS.forEach((hk) => {
    hotkeyStrip.appendChild(
      el('button', {
        type: 'button',
        className: 'hotkey-pill',
        text: hk.label,
        onClick: () => dispatchControl(hk.payload),
      })
    );
  });

  const controlsPanel = el(
    'section',
    { className: 'card monitor-controls-panel', style: { display: 'none' } },
    trackpadWrap,
    el('div', { className: 'row-gap' }, textInput, sendTextBtn),
    hotkeyStrip
  );

  // Fullscreen entry/exit buttons + floating HUD (siblings of viewport so taps NEVER leak to desktop)
  const fsEnterBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      title: '放大到全屏操作',
      'aria-label': '全屏操作',
      onClick: () => enterFullscreen(),
    },
    createIcon('expand', 14),
    el('span', { text: '全屏' })
  );

  const viewportExpandBtn = el(
    'button',
    {
      type: 'button',
      className: 'viewport-fs-fab',
      title: '全屏操作',
      'aria-label': '全屏操作',
      style: { display: 'none' },
      onClick: () => enterFullscreen(),
    },
    createIcon('expand', 16)
  );

  const fsLockBtn = el('button', { type: 'button', className: 'fs-hud-btn' });
  const fsTapBtn = el('button', {
    type: 'button',
    className: 'fs-hud-btn',
    title: '切换点击模式',
    onClick: () => {
      const order = ['click', 'dblclick', 'rclick'];
      const next = order[(order.indexOf(local.tapAction) + 1) % order.length];
      local.tapAction = next;
      render(store.getState());
    },
  });

  const fsZoomOutBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-icon',
      title: '缩小画面',
      'aria-label': '缩小画面',
      onClick: () => setZoom(local.zoom - 0.5),
    },
    createIcon('minus', 14)
  );
  fsZoomLabel.addEventListener('click', () => {
    resetZoom();
    showToast('画面已重置 1.0×', { duration: 1000 });
  });
  const fsZoomInBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-icon',
      title: '放大画面',
      'aria-label': '放大画面',
      onClick: () => setZoom(local.zoom + 0.5),
    },
    createIcon('plus', 14)
  );

  const fsKeyboardBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn',
      title: '悬浮输入与快捷键',
      'aria-label': '悬浮键盘',
      onClick: () => {
        local.fsKeyboardOpen = !local.fsKeyboardOpen;
        render(store.getState());
        if (local.fsKeyboardOpen) {
          setTimeout(() => fsKeyInput.focus(), 50);
        }
      },
    },
    createIcon('keyboard', 14),
    el('span', { text: '键盘' })
  );

  const fsRotateBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-icon',
      title: '切换横屏 / 竖屏',
      'aria-label': '旋转屏幕',
      onClick: () => toggleFsOrientation(),
    },
    createIcon('rotate', 14)
  );

  const fsCaptureBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-icon',
      title: '截屏问 AI',
      'aria-label': '截屏问 AI',
      onClick: () => captureAskBtn.click(),
    },
    createIcon('camera', 14)
  );

  const fsHideHudBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-icon',
      title: '收起控制条',
      'aria-label': '收起控制条',
      onClick: () => {
        local.fsHudCollapsed = true;
        local.fsKeyboardOpen = false;
        render(store.getState());
      },
    },
    createIcon('chevronUp', 14)
  );

  const fsExitBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-btn is-exit',
      title: '退出全屏',
      'aria-label': '退出全屏',
      onClick: () => exitFullscreen(),
    },
    createIcon('minimize', 14),
    el('span', { text: '退出' })
  );

  const fsScreenBtn = el('button', {
    type: 'button',
    className: 'fs-hud-btn',
    title: '切换电脑显示器',
    style: { display: 'none' },
    onClick: () => {
      const st = store.getState();
      const screens = st.monitorScreens || [];
      if (screens.length <= 1) return;
      const idx = screens.findIndex((s) => s.id === (st.monitorScreenId || '0'));
      const next = screens[(idx + 1) % screens.length];
      selectMonitorScreen(next.id, next.label);
    },
  });

  const fsQualityBtn = el('button', {
    type: 'button',
    className: 'fs-hud-btn',
    title: '一键切换画面清晰度',
    text: '原画',
    onClick: () => {
      const st = store.getState();
      const idx = QUALITY_PRESETS.findIndex((q) => q.maxWidth === st.monitorMaxWidth);
      const next = QUALITY_PRESETS[(idx + 1 + QUALITY_PRESETS.length) % QUALITY_PRESETS.length];
      local.prevStreamPreset = null;
      store.setState({ monitorMaxWidth: next.maxWidth, monitorQuality: next.quality });
      actions.syncDesktopStream();
      showToast(`清晰度已切换为 ${next.label}`, { duration: 1100 });
    },
  });

  const fsHud = el(
    'div',
    { className: 'fs-hud', style: { display: 'none' } },
    fsLockBtn,
    fsTapBtn,
    fsScreenBtn,
    fsQualityBtn,
    el('span', { className: 'fs-hud-divider' }),
    fsZoomOutBtn,
    fsZoomLabel,
    fsZoomInBtn,
    el('span', { className: 'fs-hud-divider' }),
    fsKeyboardBtn,
    fsRotateBtn,
    fsCaptureBtn,
    fsHideHudBtn,
    fsExitBtn
  );

  const fsHudRestoreBtn = el(
    'button',
    {
      type: 'button',
      className: 'fs-hud-restore',
      title: '展开全屏控制条',
      'aria-label': '展开全屏控制条',
      style: { display: 'none' },
      onClick: () => {
        local.fsHudCollapsed = false;
        render(store.getState());
      },
    },
    createIcon('sliders', 15),
    el('span', { text: '工具' })
  );

  const fsKeyInput = el('input', {
    type: 'text',
    className: 'fs-key-input',
    placeholder: '输入文字发送到电脑当前焦点窗口…',
  });
  const fsSendTextBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-sm',
    text: '发送',
    onClick: () => {
      const text = fsKeyInput.value;
      if (!text) return;
      dispatchControl({ action: 'type', text });
      fsKeyInput.value = '';
      showToast('已发送文本到桌面窗口', { duration: 1200 });
    },
  });
  fsKeyInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      fsSendTextBtn.click();
    }
  });
  const fsHotkeyStrip = el('div', { className: 'hotkey-strip' });
  HOTKEYS.forEach((hk) => {
    fsHotkeyStrip.appendChild(
      el('button', {
        type: 'button',
        className: 'fs-hotkey-pill',
        text: hk.label,
        onClick: () => dispatchControl(hk.payload),
      })
    );
  });
  const fsKeyDeck = el(
    'div',
    { className: 'fs-key-deck', style: { display: 'none' } },
    el('div', { className: 'row-gap' }, fsKeyInput, fsSendTextBtn),
    fsHotkeyStrip
  );

  // Guard overlay controls from ever leaking pointer events into viewport
  for (const overlayEl of [viewportExpandBtn, fsHud, fsHudRestoreBtn, fsKeyDeck]) {
    overlayEl.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    overlayEl.addEventListener('pointerup', (ev) => ev.stopPropagation());
  }

  const toolbarEl = el(
    'div',
    { className: 'monitor-toolbar' },
    el('div', { className: 'monitor-group' }, lockBtn, leaseLabel, screenGroup, modeGroup, tapTypeGroup),
    el('div', { className: 'monitor-group' }, deskdiveGroup, popoverWrap, fsEnterBtn)
  );

  const stageCard = el(
    'section',
    { className: 'card monitor-stage-card' },
    toolbarEl,
    viewport,
    viewportExpandBtn,
    fsHud,
    fsHudRestoreBtn,
    fsKeyDeck
  );

  function toggleFsOrientation() {
    local.fsLandscape = !local.fsLandscape;
    try {
      window.AgyNative?.setFullscreen?.(true, local.fsLandscape);
    } catch {
      // ignore
    }
    if (!window.AgyNative?.setFullscreen && screen?.orientation?.lock) {
      screen.orientation.lock(local.fsLandscape ? 'landscape' : 'portrait').catch(() => {});
    }
    showToast(local.fsLandscape ? '已切换横屏模式' : '已切换竖屏模式', { duration: 1200 });
  }

  function enterFullscreen() {
    if (local.isFullscreen) return;
    local.isFullscreen = true;
    local.fsHudCollapsed = false;
    local.fsKeyboardOpen = false;
    local.fsLandscape = window.innerWidth < 960;

    stageCard.classList.add('is-fullscreen');
    document.body.appendChild(stageCard);

    const st = store.getState();
    if (st.monitorMaxWidth < 2560 || st.monitorQuality < 93) {
      local.prevStreamPreset = { maxWidth: st.monitorMaxWidth, quality: st.monitorQuality };
      store.setState({ monitorMaxWidth: 2560, monitorQuality: 93 });
      actions.syncDesktopStream();
    }

    if (window.AgyNative && typeof window.AgyNative.setFullscreen === 'function') {
      try {
        window.AgyNative.setFullscreen(true, local.fsLandscape);
      } catch {
        // ignore
      }
    } else {
      try {
        stageCard.requestFullscreen?.()?.catch?.(() => {});
      } catch {
        // ignore
      }
      if (local.fsLandscape && screen?.orientation?.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    }

    resetZoom();
    triggerHaptic();
    render(store.getState());
  }

  function exitFullscreen() {
    if (!local.isFullscreen) return;
    local.isFullscreen = false;
    local.fsHudCollapsed = false;
    local.fsKeyboardOpen = false;
    resetZoom();

    stageCard.classList.remove('is-fullscreen');
    if (stageCard.parentNode !== container) {
      container.insertBefore(stageCard, controlsPanel);
    }

    if (local.prevStreamPreset) {
      const prev = local.prevStreamPreset;
      local.prevStreamPreset = null;
      store.setState({ monitorMaxWidth: prev.maxWidth, monitorQuality: prev.quality });
      actions.syncDesktopStream();
    }

    if (window.AgyNative && typeof window.AgyNative.setFullscreen === 'function') {
      try {
        window.AgyNative.setFullscreen(false, false);
      } catch {
        // ignore
      }
    } else {
      if (document.fullscreenElement === stageCard) {
        try {
          document.exitFullscreen?.()?.catch?.(() => {});
        } catch {
          // ignore
        }
      }
      try {
        screen?.orientation?.unlock?.();
      } catch {
        // ignore
      }
    }

    render(store.getState());
  }

  document.addEventListener('fullscreenchange', () => {
    if (local.isFullscreen && !window.AgyNative?.setFullscreen && document.fullscreenElement !== stageCard) {
      exitFullscreen();
    }
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && local.isFullscreen) {
      const tag = String(document.activeElement?.tagName || '').toLowerCase();
      if (tag !== 'input' && tag !== 'textarea') {
        exitFullscreen();
      }
    }
  });

  if (typeof window !== 'undefined') {
    window.__agyExitMonitorFullscreenIfOpen = () => {
      if (!local.isFullscreen) return false;
      exitFullscreen();
      return true;
    };
  }

  // Build static shell once
  container.appendChild(
    el(
      'div',
      { className: 'section-head' },
      el('h1', { className: 'section-title', text: '桌面监工' }),
      el('div', { className: 'row-gap' }, resBadge, captureAskBtn, snapshotBtn)
    )
  );

  container.appendChild(stageCard);

  container.appendChild(controlsPanel);

  function syncLeaseTimer(unlocked, expiresAt) {
    if (local.leaseTimer) {
      clearInterval(local.leaseTimer);
      local.leaseTimer = null;
    }
    if (!unlocked) return;
    local.leaseTimer = setInterval(() => {
      const st = store.getState();
      if (!st.monitorUnlocked) {
        clearInterval(local.leaseTimer);
        local.leaseTimer = null;
        return;
      }
      if (st.monitorExpiresAt) {
        const ts = typeof st.monitorExpiresAt === 'number' ? st.monitorExpiresAt : Date.parse(st.monitorExpiresAt);
        if (Number.isFinite(ts) && Date.now() >= ts) {
          store.setState({ monitorUnlocked: false, monitorExpiresAt: null });
          showToast('触控解锁租约已到期，已自动切回只读', { duration: 2200 });
          return;
        }
      }
      leaseLabel.textContent = formatLeaseRemaining(st.monitorExpiresAt);
    }, 15_000);
  }

  function syncMonitorCanvasDisplay() {
    if (desktopP2pClient.attachVideo(videoEl) && videoEl.videoWidth > 0) {
      videoEl.style.display = 'block';
      imgEl.style.display = 'none';
      emptyOverlay.style.display = 'none';
      resBadge.className = 'p2p-pill';
      resBadge.textContent = `P2P 直连 · ${videoEl.videoWidth}×${videoEl.videoHeight}`;
      viewportExpandBtn.style.display = !local.isFullscreen ? 'inline-flex' : 'none';
      return;
    }
    videoEl.style.display = 'none';
    resBadge.className = 'muted-sm';
    if (desktopCompositor.blitTo(imgEl)) {
      const dims = desktopCompositor.getDimensions();
      imgEl.style.display = 'block';
      emptyOverlay.style.display = 'none';
      resBadge.textContent = `${desktopP2pClient.isConnected() ? 'P2P 直连 · ' : ''}${dims.width || '?'}×${dims.height || '?'}`;
      viewportExpandBtn.style.display = !local.isFullscreen ? 'inline-flex' : 'none';
    } else {
      imgEl.style.display = 'none';
      emptyOverlay.style.display = 'flex';
      resBadge.textContent = store.getState().bridge?.online ? '' : '桌面离线';
      viewportExpandBtn.style.display = 'none';
    }
  }

  desktopCompositor.subscribe(() => {
    if (store.getState().activeTab === 'monitor' || local.isFullscreen) {
      syncMonitorCanvasDisplay();
    }
  });

  desktopP2pClient.subscribe(() => {
    if (store.getState().activeTab === 'monitor' || local.isFullscreen) {
      syncMonitorCanvasDisplay();
    }
  });

  actions.subscribeDesktopFrame?.((frame) => {
    if (frame && (frame.jpegBase64 || frame.vp8Base64)) {
      desktopCompositor.ingest(frame, actions);
    }
  });

  function render(state) {
    desktopP2pClient.ensureActive({ store, actions });
    const monitorActive = state.activeTab === 'monitor';
    if (monitorActive && !local.wasMonitorActive) {
      local.wasMonitorActive = true;
      refreshDeskDiveStatusQuietly(true);
    } else if (!monitorActive && local.wasMonitorActive) {
      local.wasMonitorActive = false;
      deskdiveVoiceBus.cancelIfActive();
    }
    if (local.isFullscreen && state.activeTab !== 'monitor') {
      exitFullscreen();
      return;
    }
    const unlocked = Boolean(state.monitorUnlocked);
    const chipMeta = formatDeskDiveChipMeta(local.deskdiveStatus);
    deskdiveChip.className = chipMeta.cls;
    deskdiveChip.textContent = chipMeta.text;
    annotateToggleBtn.className =
      local.controlMode === 'annotate' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';

    // Blit latest composited desktop canvas (and ingest initial snapshot if present)
    const frame = actions.getLatestDesktopFrame?.() || null;
    if (frame && (frame.jpegBase64 || frame.vp8Base64)) {
      desktopCompositor.ingest(frame, actions);
    }
    syncMonitorCanvasDisplay();

    // Real Server Lease Lock button
    clear(lockBtn);
    lockBtn.className = unlocked ? 'lock-pill is-unlocked' : 'lock-pill';
    lockBtn.disabled = local.lockBusy;
    lockBtn.appendChild(createIcon(unlocked ? 'unlock' : 'lock', 14));
    lockBtn.appendChild(
      el('span', {
        text: local.lockBusy
          ? '切换中…'
          : unlocked
          ? '锁定触控'
          : '解锁触控',
      })
    );
    lockBtn.onclick = async () => {
      if (local.lockBusy) return;
      local.lockBusy = true;
      render(store.getState());
      try {
        if (store.getState().monitorUnlocked) {
          await actions.lockDesktop();
        } else {
          await actions.unlockDesktop();
        }
      } finally {
        local.lockBusy = false;
        render(store.getState());
      }
    };

    // Fullscreen HUD & quick expand FAB sync
    viewport.classList.toggle(
      'is-unlocked',
      (unlocked && local.controlMode === 'direct') || local.controlMode === 'annotate'
    );
    viewportExpandBtn.style.display =
      !local.isFullscreen && (desktopP2pClient.isConnected() || desktopCompositor.isReady())
        ? 'inline-flex'
        : 'none';
    fsHud.style.display = local.isFullscreen && !local.fsHudCollapsed ? 'inline-flex' : 'none';
    fsHudRestoreBtn.style.display = local.isFullscreen && local.fsHudCollapsed ? 'inline-flex' : 'none';
    fsKeyDeck.style.display = local.isFullscreen && local.fsKeyboardOpen ? 'flex' : 'none';

    const screens = Array.isArray(state.monitorScreens) ? state.monitorScreens : [];
    const activeSid = state.monitorScreenId || '0';
    if (screens.length > 1) {
      screenGroup.style.display = 'inline-flex';
      clear(screenGroup);
      for (const mon of screens) {
        screenGroup.appendChild(
          el('button', {
            type: 'button',
            className: activeSid === mon.id ? 'seg-btn is-active' : 'seg-btn',
            text: mon.label || `屏 ${mon.id}`,
            onClick: () => {
              if (activeSid !== mon.id) {
                selectMonitorScreen(mon.id, mon.label);
              }
            },
          })
        );
      }
      const curMon = screens.find((m) => m.id === activeSid) || screens[0];
      fsScreenBtn.style.display = 'inline-flex';
      fsScreenBtn.textContent = curMon?.label || '切换屏';
    } else {
      screenGroup.style.display = 'none';
      fsScreenBtn.style.display = 'none';
    }

    clear(fsLockBtn);
    fsLockBtn.className = unlocked ? 'fs-hud-btn is-unlocked' : 'fs-hud-btn';
    fsLockBtn.disabled = local.lockBusy;
    fsLockBtn.appendChild(createIcon(unlocked ? 'unlock' : 'lock', 13));
    fsLockBtn.appendChild(
      el('span', { text: local.lockBusy ? '切换中' : unlocked ? '已解锁' : '解锁触控' })
    );
    fsLockBtn.onclick = lockBtn.onclick;

    const tapLabelMap = { click: '单击', dblclick: '双击', rclick: '右键' };
    fsTapBtn.style.display = unlocked ? 'inline-flex' : 'none';
    fsTapBtn.textContent = tapLabelMap[local.tapAction] || '单击';
    fsKeyboardBtn.className = local.fsKeyboardOpen ? 'fs-hud-btn is-active' : 'fs-hud-btn';
    fsZoomLabel.textContent = `${local.zoom.toFixed(1)}×`;

    if (unlocked) {
      leaseLabel.style.display = 'inline';
      leaseLabel.textContent = formatLeaseRemaining(state.monitorExpiresAt);
      syncLeaseTimer(true, state.monitorExpiresAt);
    } else {
      leaseLabel.style.display = 'none';
      syncLeaseTimer(false, null);
    }

    // Compact Quality/FPS Popover trigger label
    const activePreset =
      QUALITY_PRESETS.find((q) => q.maxWidth === state.monitorMaxWidth) || QUALITY_PRESETS[3];
    fsQualityBtn.textContent = activePreset.short;
    clear(streamTriggerBtn);
    streamTriggerBtn.appendChild(createIcon('sliders', 13));
    streamTriggerBtn.appendChild(el('span', { text: `${activePreset.short} · ${state.monitorFps}fps` }));
    streamTriggerBtn.appendChild(createIcon('chevronDown', 13));

    clear(qualityGroup);
    for (const q of QUALITY_PRESETS) {
      qualityGroup.appendChild(
        el('button', {
          type: 'button',
          className: state.monitorMaxWidth === q.maxWidth ? 'seg-btn is-active' : 'seg-btn',
          text: q.short,
          onClick: () => {
            store.setState({ monitorMaxWidth: q.maxWidth, monitorQuality: q.quality });
            actions.syncDesktopStream();
          },
        })
      );
    }

    clear(fpsGroup);
    for (const fps of FPS_OPTIONS) {
      fpsGroup.appendChild(
        el('button', {
          type: 'button',
          className: state.monitorFps === fps ? 'seg-btn is-active' : 'seg-btn',
          text: `${fps}fps`,
          onClick: () => {
            store.setState({ monitorFps: fps });
            actions.syncDesktopStream();
          },
        })
      );
    }

    // Canvas-first: hide control mode switches & keyboard/trackpad deck when LOCKED!
    modeGroup.style.display = unlocked ? 'inline-flex' : 'none';
    tapTypeGroup.style.display = unlocked && local.controlMode === 'direct' ? 'inline-flex' : 'none';
    controlsPanel.style.display = unlocked ? 'flex' : 'none';
    trackpadWrap.style.display = unlocked && local.controlMode === 'trackpad' ? 'flex' : 'none';
    cursorDot.style.display = unlocked && local.controlMode === 'trackpad' ? 'block' : 'none';

    if (unlocked) {
      clear(modeGroup);
      for (const mode of [
        { id: 'direct', label: '直触' },
        { id: 'trackpad', label: '触控板' },
        { id: 'annotate', label: '标注' },
      ]) {
        modeGroup.appendChild(
          el('button', {
            type: 'button',
            className: local.controlMode === mode.id ? 'seg-btn is-active' : 'seg-btn',
            text: mode.label,
            onClick: () => {
              local.controlMode = mode.id;
              render(store.getState());
            },
          })
        );
      }

      clear(tapTypeGroup);
      for (const act of [
        { id: 'click', label: '单击' },
        { id: 'dblclick', label: '双击' },
        { id: 'rclick', label: '右键' },
      ]) {
        tapTypeGroup.appendChild(
          el('button', {
            type: 'button',
            className: local.tapAction === act.id ? 'seg-btn is-active' : 'seg-btn',
            text: act.label,
            onClick: () => {
              local.tapAction = act.id;
              render(store.getState());
            },
          })
        );
      }
    }
  }

  return { root, render };
}

export function createPipWidget({ store, actions }) {
  let lastTs = 0;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let origRight = 16;
  let origBottom = 84;
  let resizingMode = ''; // 'tl' | 'br'
  let resizeStartX = 0;
  let resizeStartW = 240;
  let resizeStartRight = 16;
  let resizeStartBottom = 84;
  let resizeStartH = 170;

  const isDesktopInitial = typeof window !== 'undefined' && window.innerWidth >= 960;
  const presets = isDesktopInitial
    ? [
        { label: '小', width: 220 },
        { label: '中', width: 340 },
        { label: '大', width: 480 },
      ]
    : [
        { label: '小', width: 200 },
        { label: '中', width: 280 },
        { label: '大', width: 360 },
      ];

  let currentWidth = store.getState().pipWidth || (isDesktopInitial ? 280 : 220);

  const img = el('canvas', {
    className: 'pip-canvas',
    'aria-label': '桌面画中画预览',
    draggable: 'false',
    style: { display: 'none' },
  });
  const pipVideo = el('video', {
    className: 'pip-video',
    'aria-label': '桌面画中画 P2P 预览',
    autoplay: true,
    playsinline: true,
    muted: true,
    draggable: 'false',
    style: { display: 'none' },
  });
  pipVideo.addEventListener('loadedmetadata', () => syncPipCanvasDisplay());
  pipVideo.addEventListener('playing', () => syncPipCanvasDisplay());
  const pipTitleLabel = el('span', { text: '画中画', style: { whiteSpace: 'nowrap' } });
  const placeholder = el('span', { className: 'muted-sm', text: '正在拉取桌面画面…' });

  let pipLockBusy = false;
  const pipLockBtn = el('button', {
    type: 'button',
    className: 'pip-lock-btn',
    title: '直接在画中画解锁或锁定触控',
    text: '只读',
    onClick: async (ev) => {
      ev.stopPropagation();
      if (pipLockBusy) return;
      pipLockBusy = true;
      pipLockBtn.disabled = true;
      try {
        if (store.getState().monitorUnlocked) {
          await actions.lockDesktop();
        } else {
          await actions.unlockDesktop();
        }
      } finally {
        pipLockBusy = false;
        pipLockBtn.disabled = false;
      }
    },
  });

  const sizeBtn = el('button', {
    type: 'button',
    className: 'pip-size-btn',
    title: '一键切换浮窗大小（也可拖拽四角缩放）',
  });

  const pipScreenBtn = el('button', {
    type: 'button',
    className: 'pip-size-btn',
    title: '切换显示器',
    style: { display: 'none' },
    onClick: async (ev) => {
      ev.stopPropagation();
      const st = store.getState();
      const screens = st.monitorScreens || [];
      if (screens.length <= 1) return;
      const idx = screens.findIndex((s) => s.id === (st.monitorScreenId || '0'));
      const next = screens[(idx + 1) % screens.length];
      store.setState({ monitorScreenId: next.id });
      actions.syncDesktopStream();
      showToast(`浮窗已切换到${next.label}`, { duration: 1000 });
      try {
        const snap = await api.desktopSnapshot({ maxWidth: 1280, quality: 82, screenId: next.id });
        if (snap?.jpegBase64) actions.pushDesktopFrame?.(snap);
      } catch {
        // stream will deliver
      }
    },
  });

  let pipCaptureBusy = false;
  const pipVoiceBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact pip-voice-btn',
      style: { width: '24px', height: '24px' },
      title: '语音控桌面',
      'aria-label': '语音控桌面',
      onClick: (ev) => {
        ev.stopPropagation();
        deskdiveVoiceBus.toggle({ store, actions });
      },
    },
    createIcon('mic', 12)
  );
  deskdiveVoiceBus.subscribe(({ state: vState }) => {
    pipVoiceBtn.className =
      vState === 'listening'
        ? 'icon-btn is-compact pip-voice-btn is-recording'
        : vState === 'processing'
        ? 'icon-btn is-compact pip-voice-btn is-processing'
        : 'icon-btn is-compact pip-voice-btn';
    pipVoiceBtn.disabled = vState === 'processing';
  });

  const pipCaptureBtn = el(
    'button',
    {
      type: 'button',
      className: 'pip-capture-btn',
      title: '截屏问 AI',
      'aria-label': '截屏问 AI',
      onClick: async (ev) => {
        ev.stopPropagation();
        if (pipCaptureBusy) return;
        pipCaptureBusy = true;
        pipCaptureBtn.disabled = true;
        try {
          await actions.captureDesktopToChat?.();
        } finally {
          pipCaptureBusy = false;
          pipCaptureBtn.disabled = false;
        }
      },
    },
    createIcon('camera', 12),
    el('span', { text: '问 AI' })
  );

  const expandBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact',
      style: { width: '24px', height: '24px' },
      title: '放大监看',
      'aria-label': '放大监看',
      onClick: (ev) => {
        ev.stopPropagation();
        actions.switchTab('monitor');
      },
    },
    createIcon('expand', 13)
  );

  const closeBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact',
      style: { width: '24px', height: '24px' },
      title: '关闭画中画',
      'aria-label': '关闭画中画',
      onClick: (ev) => {
        ev.stopPropagation();
        store.setState({ pipOpen: false });
        actions.syncDesktopStream();
      },
    },
    createIcon('close', 13)
  );

  const bar = el(
    'div',
    { className: 'pip-bar' },
    el(
      'span',
      { className: 'row-gap', style: { gap: '5px', minWidth: '0', overflow: 'hidden' } },
      el('span', { className: 'status-dot is-pulse' }),
      pipTitleLabel
    ),
    el(
      'div',
      { className: 'row-gap', style: { gap: '3px', flexShrink: '0' } },
      pipScreenBtn,
      pipLockBtn,
      sizeBtn,
      pipVoiceBtn,
      pipCaptureBtn,
      expandBtn,
      closeBtn
    )
  );

  const tlHandle = el('div', {
    className: 'pip-resize-handle pip-resize-tl',
    title: '拖拽调整浮窗大小',
    'aria-label': '拖拽调整浮窗大小',
  });
  const brHandle = el('div', {
    className: 'pip-resize-handle pip-resize-br',
    title: '拖拽调整浮窗大小',
    'aria-label': '拖拽调整浮窗大小',
  });

  const stage = el(
    'div',
    {
      className: 'pip-stage',
    },
    pipVideo,
    img,
    placeholder
  );

  function getActivePipMedia() {
    if (desktopP2pClient.isConnected() && pipVideo.style.display !== 'none' && pipVideo.videoWidth > 0) {
      return pipVideo;
    }
    return img;
  }

  function spawnPipRipple(px, py) {
    const ripple = el('div', {
      className: 'tap-ripple',
      style: { left: `${px}px`, top: `${py}px` },
    });
    stage.appendChild(ripple);
    setTimeout(() => {
      if (ripple.parentNode) ripple.parentNode.removeChild(ripple);
    }, 360);
  }

  let pipDownX = 0;
  let pipDownY = 0;
  let pipDownButton = 0;
  let pipPressTimer = null;
  let pipLongPressed = false;
  let pipPointerActive = false;

  stage.addEventListener('contextmenu', (ev) => ev.preventDefault());
  stage.addEventListener('dragstart', (ev) => ev.preventDefault());

  stage.addEventListener('pointerdown', (ev) => {
    const isMouse = ev.pointerType === 'mouse';
    if (isMouse && ev.button !== 0 && ev.button !== 2) return;
    ev.preventDefault();
    ev.stopPropagation();
    pipPointerActive = true;
    pipDownX = ev.clientX;
    pipDownY = ev.clientY;
    pipDownButton = ev.button || 0;
    pipLongPressed = false;
    clearTimeout(pipPressTimer);

    const st = store.getState();
    if (!isMouse && st.monitorUnlocked) {
      const coords = computeNormalizedCoords(stage, getActivePipMedia(), ev.clientX, ev.clientY);
      if (coords) {
        pipPressTimer = setTimeout(() => {
          pipLongPressed = true;
          spawnPipRipple(coords.relPxX, coords.relPxY);
          triggerHaptic();
          actions.sendDesktopInput({ action: 'rclick', x: coords.x, y: coords.y });
        }, 480);
      }
    }
  });

  stage.addEventListener('pointermove', (ev) => {
    if (!pipPointerActive) return;
    if (Math.hypot(ev.clientX - pipDownX, ev.clientY - pipDownY) > 10) {
      clearTimeout(pipPressTimer);
    }
  });

  stage.addEventListener('pointerup', (ev) => {
    clearTimeout(pipPressTimer);
    if (!pipPointerActive) return;
    pipPointerActive = false;
    if (pipLongPressed) return;
    if (Math.hypot(ev.clientX - pipDownX, ev.clientY - pipDownY) > 10) return;

    const st = store.getState();
    if (!st.monitorUnlocked) {
      showToast('画中画当前只读，点击上方「解锁」即可直接操控屏幕', { duration: 1800 });
      return;
    }
    const coords = computeNormalizedCoords(stage, getActivePipMedia(), ev.clientX, ev.clientY);
    if (!coords) return;
    spawnPipRipple(coords.relPxX, coords.relPxY);
    triggerHaptic();
    const isMouse = ev.pointerType === 'mouse';
    const act = isMouse && (ev.button === 2 || pipDownButton === 2) ? 'rclick' : 'click';
    actions.sendDesktopInput({ action: act, x: coords.x, y: coords.y });
  });

  stage.addEventListener('pointercancel', () => {
    clearTimeout(pipPressTimer);
    pipPointerActive = false;
  });

  stage.addEventListener(
    'wheel',
    (ev) => {
      const st = store.getState();
      if (!st.monitorUnlocked) return;
      const coords = computeNormalizedCoords(stage, getActivePipMedia(), ev.clientX, ev.clientY);
      if (!coords) return;
      ev.preventDefault();
      actions.sendDesktopInput({ action: 'scroll', x: coords.x, y: coords.y, dy: ev.deltaY < 0 ? 3 : -3 });
    },
    { passive: false }
  );

  const widget = el(
    'div',
    { className: 'pip-widget', style: { display: 'none', width: `${currentWidth}px` } },
    tlHandle,
    bar,
    stage,
    brHandle
  );

  function syncSizeBtnLabel(w) {
    const label = w >= 410 ? '大' : w >= 290 ? '中' : '小';
    sizeBtn.textContent = label;
  }

  function applyPipWidth(nextW, { syncStream = true } = {}) {
    const maxW = Math.max(220, Math.min(720, window.innerWidth - 16));
    const clamped = Math.max(180, Math.min(maxW, Math.round(nextW)));
    const prevLarge = currentWidth >= 320;
    const nextLarge = clamped >= 320;
    currentWidth = clamped;
    widget.style.width = `${clamped}px`;
    syncSizeBtnLabel(clamped);

    // Keep widget cleanly inside viewport if right/bottom was set
    const rect = widget.getBoundingClientRect();
    if (rect.width > 0) {
      if (rect.left < 8) {
        widget.style.right = `${Math.max(8, window.innerWidth - clamped - 8)}px`;
      }
      if (rect.top < 8) {
        widget.style.bottom = `${Math.max(8, window.innerHeight - widget.offsetHeight - 8)}px`;
      }
    }

    try {
      localStorage.setItem('agy_pip_width', String(clamped));
    } catch {
      // ignore
    }
    store.setState({ pipWidth: clamped });
    if (syncStream && prevLarge !== nextLarge) {
      actions.syncDesktopStream();
    }
  }
  syncSizeBtnLabel(currentWidth);

  sizeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const maxAllowed = Math.max(220, window.innerWidth - 20);
    const usable = presets.map((p) => ({ ...p, width: Math.min(p.width, maxAllowed) }));
    const next = usable.find((p) => p.width > currentWidth + 16) || usable[0];
    applyPipWidth(next.width);
    triggerHaptic();
  });

  function beginResize(mode, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    resizingMode = mode;
    resizeStartX = ev.clientX;
    const rect = widget.getBoundingClientRect();
    resizeStartW = rect.width || currentWidth;
    resizeStartH = rect.height || 170;
    resizeStartRight = window.innerWidth - rect.right;
    resizeStartBottom = window.innerHeight - rect.bottom;
    ev.currentTarget.setPointerCapture(ev.pointerId);
  }

  function moveResize(ev) {
    if (!resizingMode) return;
    const dx = ev.clientX - resizeStartX;
    const maxW = Math.max(220, Math.min(720, window.innerWidth - 16));
    if (resizingMode === 'tl') {
      const targetW = Math.max(180, Math.min(maxW, resizeStartW - dx));
      applyPipWidth(targetW, { syncStream: false });
    } else if (resizingMode === 'br') {
      const targetW = Math.max(180, Math.min(maxW, resizeStartW + dx));
      const actualDx = targetW - resizeStartW;
      const nextRight = Math.max(8, resizeStartRight - actualDx);
      applyPipWidth(targetW, { syncStream: false });
      const newH = widget.offsetHeight || resizeStartH;
      const nextBottom = Math.max(8, resizeStartBottom - (newH - resizeStartH));
      widget.style.right = `${nextRight}px`;
      widget.style.bottom = `${nextBottom}px`;
    }
  }

  function endResize(ev) {
    if (!resizingMode) return;
    resizingMode = '';
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    actions.syncDesktopStream();
  }

  tlHandle.addEventListener('pointerdown', (ev) => beginResize('tl', ev));
  tlHandle.addEventListener('pointermove', moveResize);
  tlHandle.addEventListener('pointerup', endResize);
  tlHandle.addEventListener('pointercancel', endResize);

  brHandle.addEventListener('pointerdown', (ev) => beginResize('br', ev));
  brHandle.addEventListener('pointermove', moveResize);
  brHandle.addEventListener('pointerup', endResize);
  brHandle.addEventListener('pointercancel', endResize);

  bar.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('button')) return;
    dragging = true;
    startX = ev.clientX;
    startY = ev.clientY;
    const rect = widget.getBoundingClientRect();
    origRight = window.innerWidth - rect.right;
    origBottom = window.innerHeight - rect.bottom;
    bar.setPointerCapture(ev.pointerId);
  });

  bar.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    const nextRight = Math.max(8, Math.min(window.innerWidth - widget.offsetWidth - 8, origRight - dx));
    const nextBottom = Math.max(8, Math.min(window.innerHeight - widget.offsetHeight - 8, origBottom - dy));
    widget.style.right = `${nextRight}px`;
    widget.style.bottom = `${nextBottom}px`;
  });

  bar.addEventListener('pointerup', (ev) => {
    if (!dragging) return;
    dragging = false;
    try {
      bar.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
  });

  function syncPipCanvasDisplay() {
    if (desktopP2pClient.attachVideo(pipVideo) && pipVideo.videoWidth > 0) {
      pipVideo.style.display = 'block';
      img.style.display = 'none';
      placeholder.style.display = 'none';
      pipTitleLabel.textContent = '画中画 · P2P';
      return;
    }
    pipVideo.style.display = 'none';
    pipTitleLabel.textContent = '画中画';
    if (desktopCompositor.blitTo(img)) {
      img.style.display = 'block';
      placeholder.style.display = 'none';
    }
  }

  desktopCompositor.subscribe(() => {
    const st = store.getState();
    if (st.pipOpen && st.activeTab !== 'monitor') {
      syncPipCanvasDisplay();
    }
  });

  desktopP2pClient.subscribe(() => {
    const st = store.getState();
    if (st.pipOpen && st.activeTab !== 'monitor') {
      syncPipCanvasDisplay();
    }
  });

  actions.subscribeDesktopFrame?.((frame) => {
    if (frame && (frame.jpegBase64 || frame.vp8Base64)) {
      desktopCompositor.ingest(frame, actions);
    }
  });

  function render(state) {
    desktopP2pClient.ensureActive({ store, actions });
    const visible = Boolean(state.pipOpen && state.activeTab !== 'monitor');
    widget.style.display = visible ? 'block' : 'none';
    if (!visible) return;

    const unlocked = Boolean(state.monitorUnlocked);
    pipLockBtn.className = unlocked ? 'pip-lock-btn is-unlocked' : 'pip-lock-btn';
    pipLockBtn.textContent = unlocked ? '操控中' : '解锁';
    stage.classList.toggle('is-unlocked', unlocked);

    const screens = Array.isArray(state.monitorScreens) ? state.monitorScreens : [];
    if (screens.length > 1) {
      const activeSid = state.monitorScreenId || '0';
      const curMon = screens.find((m) => m.id === activeSid) || screens[0];
      pipScreenBtn.style.display = 'inline-flex';
      pipScreenBtn.textContent = curMon?.label || `屏${activeSid}`;
    } else {
      pipScreenBtn.style.display = 'none';
    }

    const latest = actions.getLatestDesktopFrame?.() || null;
    if (latest && (latest.jpegBase64 || latest.vp8Base64)) {
      desktopCompositor.ingest(latest, actions);
    }
    syncPipCanvasDisplay();
  }

  return { root: widget, render };
}
