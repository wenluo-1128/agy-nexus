import { api, fileToBase64 } from '../api.mjs';
import { confirmAction, openOverlay, promptText, showToast } from '../components/modal.mjs';
import { clear, copyToClipboard, createBrandMark, createIcon, el, triggerHaptic } from '../dom.mjs';
import { renderMarkdown } from '../markdown.mjs';
import {
  countRunningConversations,
  dedupePendingMessages,
  extractClipboardFiles,
  filterConversations,
  findFleetForConversation,
  formatModelChipLabel,
  formatRelativeTime,
  getGreetingByHour,
  groupModelsByFamily,
  groupTimelineItems,
  isCancellingState,
  isLikelyChinese,
  isRasterImageName,
  isRunningState,
  parseUserMessageAttachments,
} from '../state.mjs';

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

function guessSafeRasterMime(file) {
  const rawType = String(file?.type || '').toLowerCase().trim();
  if (SAFE_RASTER_IMAGE_MIMES.has(rawType)) {
    return rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  }
  const name = String(file?.name || '').toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.bmp')) return 'image/bmp';
  return '';
}

function encodeFloatChunksToWavBase64(chunks, inputSampleRate, targetRate = 16000) {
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
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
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

function buildLocalImagePreviewUrl(file, contentBase64) {
  const mime = guessSafeRasterMime(file);
  if (!mime || !contentBase64) return '';
  return `data:${mime};base64,${contentBase64}`;
}

function resolveAttachmentPreviewSrc(att, fallbackProjectId = '') {
  if (!att) return '';
  if (att.previewUrl && String(att.previewUrl).startsWith('data:image/')) {
    return att.previewUrl;
  }
  const isImg = Boolean(att.isImage || isRasterImageName(att.name) || isRasterImageName(att.relPath));
  if (!isImg) return '';
  const relPath = att.relPath || '';
  if (!relPath) return '';
  const pid = att.projectId || fallbackProjectId || '';
  return api.downloadFileUrl({ scope: 'workspace', projectId: pid, relPath });
}

function openImageLightbox({ src, title }) {
  if (!src) return;
  const img = el('img', {
    className: 'lightbox-img',
    src,
    alt: title || '图片预览',
    draggable: 'false',
  });
  const bodyChildren = [el('div', { className: 'lightbox-stage' }, img)];
  if (String(src).startsWith('/api/files/download')) {
    bodyChildren.push(
      el(
        'div',
        { className: 'lightbox-actions' },
        el(
          'a',
          {
            className: 'btn btn-secondary btn-sm',
            href: src,
            download: title || 'image',
          },
          createIcon('download', 14),
          el('span', { text: '下载原图' })
        )
      )
    );
  }
  openOverlay({
    kind: 'modal',
    title: title || '图片预览',
    body: el('div', { className: 'lightbox-wrap' }, bodyChildren),
  });
}

function renderAttachmentStrip(container, list, { onRemove, fallbackProjectId = '' }) {
  clear(container);
  if (!Array.isArray(list) || list.length === 0) {
    container.style.display = 'none';
    return;
  }
  container.style.display = 'flex';
  list.forEach((att, idx) => {
    const previewSrc = resolveAttachmentPreviewSrc(att, fallbackProjectId);
    if (previewSrc) {
      const thumbImg = el('img', {
        className: 'attach-thumb-img',
        src: previewSrc,
        alt: att.name || '已上传图片',
        draggable: 'false',
      });
      const card = el(
        'div',
        {
          className: 'attach-thumb-card',
          title: `点击预览 ${att.name || '图片'}`,
          onClick: () => openImageLightbox({ src: previewSrc, title: att.name || '图片预览' }),
        },
        thumbImg,
        el(
          'button',
          {
            type: 'button',
            className: 'attach-thumb-remove',
            'aria-label': '移除图片',
            onClick: (ev) => {
              ev.stopPropagation();
              onRemove(idx);
            },
          },
          createIcon('close', 11)
        )
      );
      container.appendChild(card);
    } else {
      container.appendChild(
        el(
          'span',
          { className: 'attach-chip', title: att.name || '' },
          createIcon('file', 12),
          el('span', { className: 'attach-chip-name', text: att.name || '附件' }),
          el(
            'button',
            {
              type: 'button',
              'aria-label': '移除附件',
              onClick: () => onRemove(idx),
            },
            createIcon('close', 12)
          )
        )
      );
    }
  });
}

function renderMessageAttachments(attachments, fallbackProjectId = '') {
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const grid = el('div', { className: 'msg-attach-grid' });
  for (const att of attachments) {
    const previewSrc = resolveAttachmentPreviewSrc(att, fallbackProjectId);
    if (previewSrc) {
      const imgEl = el('img', {
        className: 'msg-img-thumb',
        src: previewSrc,
        alt: att.name || '图片附件',
        loading: 'lazy',
        draggable: 'false',
      });
      const btn = el(
        'button',
        {
          type: 'button',
          className: 'msg-img-btn',
          title: `点击查看大图 · ${att.name || '图片'}`,
          onClick: () => openImageLightbox({ src: previewSrc, title: att.name || '图片预览' }),
        },
        imgEl
      );
      imgEl.addEventListener('error', () => {
        if (btn.parentNode) {
          btn.parentNode.replaceChild(
            el('span', { className: 'msg-file-chip', title: att.name || '' }, createIcon('file', 12), el('span', { text: att.name || '图片' })),
            btn
          );
        }
      });
      grid.appendChild(btn);
    } else {
      grid.appendChild(
        el(
          'span',
          { className: 'msg-file-chip', title: att.name || '' },
          createIcon('file', 12),
          el('span', { text: att.name || '文件' })
        )
      );
    }
  }
  return grid;
}

function serializeWireAttachments(list) {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.map((a) => ({ name: a.name, path: a.path }));
}

const QUICK_STARTERS = [
  '梳理当前项目结构并告诉我关键入口',
  '帮我排查最近报错并给出最小修复方案',
  '列出下一步最值得优化的 3 个体验点',
];

const VOICE_DIRECT_MODE_KEY = 'agy_voice_direct_mode';
const VOICE_DIRECT_ORDER = ['off', 'chat', 'deskdive'];
const VOICE_DIRECT_META = {
  off: { label: '听写', title: '听写模式：识别后回到手机输入框，方便编辑再发送（点击切换）' },
  chat: { label: '直传会话', title: '直传会话：识别后免确认直接发给当前电脑反重力会话执行（点击切换）' },
  deskdive: { label: '直控桌面', title: '直控桌面：识别后免确认直接调用 DeskDive 操控电脑（点击切换）' },
};

function loadVoiceDirectMode() {
  try {
    const val = localStorage.getItem(VOICE_DIRECT_MODE_KEY);
    return VOICE_DIRECT_ORDER.includes(val) ? val : 'off';
  } catch {
    return 'off';
  }
}

function saveVoiceDirectMode(mode) {
  try {
    localStorage.setItem(VOICE_DIRECT_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

function formatVoiceEngineLabel(engine) {
  const e = String(engine || '').toLowerCase();
  if (e === 'antigravity-ls') return '反重力语音识别';
  if (e === 'cloud-whisper') return '云端 Whisper';
  if (e.includes('whisper')) return '本地 Whisper';
  return '语音识别';
}

function shortenVoicePreview(text, maxLen = 18) {
  const s = String(text || '').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function draftKey(cid) {
  return `agy_draft:${cid || '__new__'}`;
}

function loadDraft(cid) {
  try {
    return localStorage.getItem(draftKey(cid)) || '';
  } catch {
    return '';
  }
}

function saveDraft(cid, value) {
  try {
    const clean = String(value || '');
    if (clean) localStorage.setItem(draftKey(cid), clean);
    else localStorage.removeItem(draftKey(cid));
  } catch {
    // ignore quota / storage restrictions
  }
}

function openModelPickerModal({ store, onSelect }) {
  const st = store.getState();
  let closeModal = () => {};
  const list = el('div', { className: 'col-gap model-picker-list' });
  const buckets = groupModelsByFamily(st.models);
  const currentId = st.composerModel || '';

  // Pre-expand whichever multi-effort family contains the currently selected model
  let expandedFamilyKey = '';
  for (const b of buckets) {
    for (const fam of b.families) {
      if (fam.variants.length > 1 && fam.variants.some((v) => v.id === currentId)) {
        expandedFamilyKey = fam.key;
        break;
      }
    }
    if (expandedFamilyKey) break;
  }

  const pickModel = (id) => {
    store.setState({ composerModel: id });
    triggerHaptic();
    if (typeof onSelect === 'function') onSelect(id);
    closeModal();
  };

  const renderList = () => {
    clear(list);

    // Default model option
    const isDefault = currentId === '';
    list.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: isDefault ? 'model-family-row is-active' : 'model-family-row',
          onClick: () => pickModel(''),
        },
        el(
          'span',
          { className: 'model-family-main' },
          createIcon(isDefault ? 'check' : 'cpu', 15),
          el('span', { className: 'model-family-name', text: '默认模型（跟随桌面端）' })
        )
      )
    );

    for (const bucket of buckets) {
      list.appendChild(el('div', { className: 'model-group-heading', text: bucket.label }));
      for (const fam of bucket.families) {
        const activeVariant = fam.variants.find((v) => v.id === currentId) || null;
        const isMulti = fam.variants.length > 1;

        if (!isMulti) {
          const solo = fam.variants[0];
          const isAct = solo.id === currentId;
          list.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: isAct ? 'model-family-row is-active' : 'model-family-row',
                onClick: () => pickModel(solo.id),
              },
              el(
                'span',
                { className: 'model-family-main' },
                createIcon(isAct ? 'check' : 'cpu', 15),
                el('span', { className: 'model-family-name', text: fam.baseName })
              )
            )
          );
          continue;
        }

        const isExpanded = expandedFamilyKey === fam.key;
        const row = el('div', {
          className: [
            'model-family-row',
            activeVariant ? 'is-active' : '',
            isExpanded ? 'is-expanded' : '',
          ]
            .filter(Boolean)
            .join(' '),
        });

        const triggerBtn = el(
          'button',
          {
            type: 'button',
            className: 'model-family-trigger',
            onClick: () => {
              expandedFamilyKey = isExpanded ? '' : fam.key;
              renderList();
            },
          },
          createIcon(activeVariant ? 'check' : 'cpu', 15),
          el('span', { className: 'model-family-name', text: fam.baseName })
        );
        row.appendChild(triggerBtn);

        if (isExpanded) {
          const seg = el('div', { className: 'effort-seg-bar', role: 'group', 'aria-label': '选择思考强度' });
          for (const v of fam.variants) {
            const vAct = v.id === currentId;
            seg.appendChild(
              el('button', {
                type: 'button',
                className: vAct ? 'effort-pill is-active' : 'effort-pill',
                title: v.label,
                text: v.effortLabel || v.effortKey || '标准',
                onClick: (ev) => {
                  ev.stopPropagation();
                  pickModel(v.id);
                },
              })
            );
          }
          row.appendChild(seg);
        } else {
          row.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: activeVariant ? 'model-effort-hint is-active' : 'model-effort-hint',
                onClick: () => {
                  expandedFamilyKey = fam.key;
                  renderList();
                },
              },
              el('span', { text: activeVariant ? `强度 · ${activeVariant.effortLabel}` : '选强度' }),
              createIcon('chevronRight', 13)
            )
          );
        }

        list.appendChild(row);
      }
    }
  };

  renderList();
  closeModal = openOverlay({ kind: 'modal', title: '选择模型与思考强度', body: list });
}

function openProjectPickerModal({ store, currentProjectId, onSelect }) {
  const st = store.getState();
  const projects = st.projects || [];
  let closeModal = () => {};
  const list = el('div', { className: 'col-gap' });

  if (projects.length === 0) {
    list.appendChild(el('div', { className: 'muted-sm', style: { padding: '8px 4px' }, text: '当前使用默认工作区' }));
  } else {
    for (const p of projects) {
      const active = p.id === currentProjectId;
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: active ? 'menu-item is-active' : 'menu-item',
            onClick: () => {
              onSelect(p.id);
              closeModal();
            },
          },
          createIcon(active ? 'check' : 'folder', 15),
          el('span', { text: p.name || p.id })
        )
      );
    }
  }

  closeModal = openOverlay({ kind: 'modal', title: '选择目标项目', body: list });
}

function openConversationMenu(conv, { actions }) {
  let closeMenu = () => {};

  const runAction = async (fn, okText) => {
    closeMenu();
    try {
      await fn();
      if (okText) showToast(okText, { type: 'success' });
      await actions.refreshConversations();
    } catch (err) {
      showToast(err?.message || '操作失败', { type: 'error' });
    }
  };

  const menu = el(
    'div',
    { className: 'menu-list' },
    el(
      'button',
      {
        type: 'button',
        className: 'menu-item',
        onClick: () =>
          runAction(
            () => api.updateConversation(conv.id, { pinned: !conv.pinned }),
            conv.pinned ? '已取消置顶' : '已置顶会话'
          ),
      },
      createIcon('pin', 16),
      el('span', { text: conv.pinned ? '取消置顶' : '置顶会话' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'menu-item',
        onClick: () =>
          runAction(
            () => api.updateConversation(conv.id, { starred: !conv.starred }),
            conv.starred ? '已取消星标' : '已加入星标'
          ),
      },
      createIcon('star', 16),
      el('span', { text: conv.starred ? '取消星标' : '标记星标' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'menu-item',
        onClick: async () => {
          closeMenu();
          const nextTitle = await promptText({
            title: '重命名会话',
            initialValue: conv.title || '',
            placeholder: '输入新的会话标题',
          });
          if (!nextTitle) return;
          try {
            await api.updateConversation(conv.id, { title: nextTitle });
            showToast('标题已更新', { type: 'success' });
            await actions.refreshConversations();
          } catch (err) {
            showToast(err?.message || '重命名失败', { type: 'error' });
          }
        },
      },
      createIcon('file', 16),
      el('span', { text: '重命名' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'menu-item',
        onClick: () =>
          runAction(
            () => api.updateConversation(conv.id, { archived: !conv.archived }),
            conv.archived ? '已取消归档' : '已归档会话'
          ),
      },
      createIcon('folder', 16),
      el('span', { text: conv.archived ? '取消归档' : '归档隐藏' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'menu-item is-danger',
        onClick: async () => {
          closeMenu();
          const ok = await confirmAction({
            title: '删除会话',
            message: `确定永久删除「${conv.title || conv.id}」吗？该操作不可恢复。`,
            confirmLabel: '确认删除',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.deleteConversation(conv.id);
            showToast('会话已删除', { type: 'success' });
            await actions.onConversationDeleted(conv.id);
          } catch (err) {
            showToast(err?.message || '删除失败', { type: 'error' });
          }
        },
      },
      createIcon('trash', 16),
      el('span', { text: '删除会话' })
    )
  );

  closeMenu = openOverlay({ kind: 'modal', title: conv.title || '会话操作', body: menu });
}

export function createConversationListPanel({
  store,
  actions,
  showHeaderNewBtn = false,
  showMobileQuickDispatch = false,
}) {
  const root = el('div', { className: 'conv-list-panel' });

  const searchInput = el('input', {
    type: 'search',
    className: 'input',
    placeholder: '搜索会话…',
    onInput: () => {
      store.setState({ searchQuery: searchInput.value });
    },
  });

  const pillStrip = el('div', { className: 'pill-strip' });
  const listHost = el('div', { className: 'conv-scroll' });

  const searchRowChildren = [
    el(
      'div',
      { className: 'search-box' },
      el('span', { className: 'search-box-icon' }, createIcon('search', 14)),
      searchInput
    ),
  ];

  // Mobile quick-dispatch sticky bar (1-second instant dispatch right from list!)
  let quickInput = null;
  let quickSendBtn = null;
  let quickAttachBar = null;
  let quickAttachments = [];
  let quickSending = false;

  if (showHeaderNewBtn) {
    searchRowChildren.push(
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn is-compact',
          title: '新对话',
          'aria-label': '新对话',
          onClick: () => {
            if (quickInput) quickInput.focus();
          },
        },
        createIcon('plus', 17)
      )
    );
  }

  root.appendChild(
    el(
      'div',
      { className: 'conv-controls' },
      el('div', { className: 'conv-search-row' }, searchRowChildren),
      el('div', { className: 'pill-strip-wrap' }, pillStrip)
    )
  );
  root.appendChild(listHost);

  if (showMobileQuickDispatch) {
    quickAttachBar = el('div', { className: 'composer-attachments', style: { display: 'none', marginBottom: '6px' } });
    quickInput = el('input', {
      type: 'text',
      className: 'quick-dispatch-input',
      placeholder: '发一条指令立即开始新任务…',
    });
    quickInput.value = loadDraft('__new__');

    quickSendBtn = el(
      'button',
      {
        type: 'button',
        className: 'send-circle-btn',
        'aria-label': '立即派发',
      },
      createIcon('send', 15)
    );

    const syncQuickState = () => {
      const ready = Boolean(quickInput.value.trim() || quickAttachments.length > 0);
      quickSendBtn.className = ready ? 'send-circle-btn is-ready' : 'send-circle-btn';
    };

    const renderQuickAttachments = () => {
      const st = store.getState();
      const pid = st.filterProjectId || st.projects?.[0]?.id || '';
      renderAttachmentStrip(quickAttachBar, quickAttachments, {
        fallbackProjectId: pid,
        onRemove: (idx) => {
          quickAttachments.splice(idx, 1);
          renderQuickAttachments();
        },
      });
      syncQuickState();
    };

    const dispatchQuick = async () => {
      if (quickSending) return;
      const text = quickInput.value.trim();
      if (!text && quickAttachments.length === 0) return;
      const st = store.getState();
      const projectId = st.filterProjectId || st.projects?.[0]?.id || '';
      const attachments = [...quickAttachments];
      const prompt = text || `请查看我上传的附件：${attachments.map((a) => a.name).join('、')}`;

      quickSending = true;
      quickSendBtn.disabled = true;
      try {
        const res = await api.createConversation({
          projectId,
          model: st.composerModel || undefined,
          mode: 'normal',
          prompt,
          attachments: serializeWireAttachments(attachments),
        });
        triggerHaptic();
        quickInput.value = '';
        saveDraft('__new__', '');
        quickAttachments = [];
        renderQuickAttachments();
        await actions.refreshConversations();
        if (res.conversation?.id) {
          actions.selectConversation(res.conversation.id);
        }
      } catch (err) {
        showToast(err?.message || '创建会话失败', { type: 'error' });
      } finally {
        quickSending = false;
        quickSendBtn.disabled = false;
        syncQuickState();
      }
    };

    quickInput.addEventListener('input', () => {
      saveDraft('__new__', quickInput.value);
      syncQuickState();
    });
    quickInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        dispatchQuick();
      }
    });
    quickSendBtn.addEventListener('click', dispatchQuick);
    syncQuickState();

    root.appendChild(
      el(
        'div',
        { className: 'mobile-quick-dispatch' },
        quickAttachBar,
        el('div', { className: 'quick-dispatch-pill' }, quickInput, quickSendBtn)
      )
    );

    root._consumeQueuedAttachments = (items) => {
      if (!Array.isArray(items) || items.length === 0) return;
      quickAttachments.push(...items);
      renderQuickAttachments();
      setTimeout(() => quickInput.focus(), 60);
    };
  }

  let lastPillSig = '';
  let lastListSig = '';

  function render(state) {
    if (searchInput.value !== (state.searchQuery || '')) {
      searchInput.value = state.searchQuery || '';
    }

    // Consume queued attachments on mobile list when no conversation is active
    if (
      showMobileQuickDispatch &&
      window.innerWidth < 960 &&
      !state.activeConversationId &&
      root._consumeQueuedAttachments &&
      typeof actions.drainQueuedAttachments === 'function'
    ) {
      const items = actions.drainQueuedAttachments();
      if (items.length > 0) root._consumeQueuedAttachments(items);
    }

    const runningCount = countRunningConversations(state.conversations);
    const projectsSig = (state.projects || []).map((p) => `${p.id}:${p.name || ''}`).join('|');
    const pillSig = `${state.filterProjectId || ''}|${state.runningOnly ? 1 : 0}|${state.includeArchived ? 1 : 0}|${runningCount}|${projectsSig}`;

    if (pillSig !== lastPillSig) {
      lastPillSig = pillSig;
      clear(pillStrip);

      pillStrip.appendChild(
        el('button', {
          type: 'button',
          className: !state.filterProjectId && !state.runningOnly ? 'filter-pill is-active' : 'filter-pill',
          text: '全部',
          onClick: () => store.setState({ filterProjectId: '', runningOnly: false }),
        })
      );

      pillStrip.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: state.runningOnly ? 'filter-pill is-active' : 'filter-pill',
            onClick: () => store.setState((prev) => ({ runningOnly: !prev.runningOnly })),
          },
          el('span', { className: runningCount > 0 ? 'status-dot is-pulse' : 'status-dot' }),
          el('span', { text: `运行中${runningCount > 0 ? ` ${runningCount}` : ''}` })
        )
      );

      for (const proj of state.projects || []) {
        pillStrip.appendChild(
          el('button', {
            type: 'button',
            className: state.filterProjectId === proj.id ? 'filter-pill is-active' : 'filter-pill',
            text: proj.name || proj.id,
            onClick: () =>
              store.setState((prev) => ({
                filterProjectId: prev.filterProjectId === proj.id ? '' : proj.id,
              })),
          })
        );
      }

      pillStrip.appendChild(
        el('button', {
          type: 'button',
          className: state.includeArchived ? 'filter-pill is-active' : 'filter-pill',
          text: '含归档',
          onClick: () => {
            const next = !state.includeArchived;
            store.setState({ includeArchived: next });
            actions.refreshConversations({ includeArchived: next });
          },
        })
      );
    }

    const visible = filterConversations(state.conversations, {
      projectId: state.filterProjectId,
      runningOnly: state.runningOnly,
      search: state.searchQuery,
      includeArchived: state.includeArchived,
    });

    const fleetsSig = (state.fleets || [])
      .map((f) => `${f.id}:${f.synthesizerConversationId || ''}:${(f.agents || []).map((a) => a.conversationId || '').join(',')}`)
      .join(';');
    const timeBucket = Math.floor(Date.now() / 30000);
    const rowsSig = visible
      .map(
        (c) =>
          `${c.id}:${c.runState || ''}:${c.pinned ? 1 : 0}:${c.starred ? 1 : 0}:${c.title || ''}:${c.summary || ''}:${c.updateTime || c.createTime || ''}:${c.childCount || 0}:${c.role || ''}:${c.projectName || ''}`
      )
      .join('|');
    const listSig = `${state.activeConversationId || ''}|${state.bridge?.online ? 1 : 0}|${fleetsSig}|${timeBucket}|${rowsSig}`;
    if (listSig === lastListSig) {
      return;
    }
    lastListSig = listSig;

    clear(listHost);

    if (visible.length === 0) {
      listHost.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('div', { className: 'empty-icon' }, createIcon('chat', 20)),
          el('p', {
            className: 'empty-title',
            text: state.bridge?.online ? '暂无匹配会话' : '等待桌面端上线',
          }),
          el('p', {
            className: 'empty-desc',
            text: state.bridge?.online
              ? '输入一条任务即可直接发给桌面端 Antigravity。'
              : '确认电脑上的本地桥接服务启动后会自动同步。',
          })
        )
      );
      return;
    }

    for (const conv of visible) {
      const running = isRunningState(conv.runState);
      const isActive = state.activeConversationId === conv.id;
      const fleet = findFleetForConversation(state.fleets, conv);

      // Line 1: running dot + title + pin/star + relative time
      const topLeading = [];
      if (running) topLeading.push(el('span', { className: 'status-dot is-pulse', title: '运行中' }));

      const stateIcons = [];
      if (conv.pinned) stateIcons.push(createIcon('pin', 11));
      if (conv.starred) stateIcons.push(createIcon('star', 11));

      // Line 3: quiet micro-text separated by '·' (zero grey pill clutter!)
      const microChildren = [];
      const pushSep = () => {
        if (microChildren.length > 0) microChildren.push(el('span', { text: '·' }));
      };

      if (fleet) {
        const agentMatch = (fleet.agents || []).find((a) => a.conversationId === conv.id);
        const fleetRole =
          fleet.synthesizerConversationId === conv.id
            ? '军团汇总'
            : agentMatch?.role
            ? `军团 · ${agentMatch.role}`
            : '军团';
        microChildren.push(el('span', { className: 'conv-row-micro-accent', text: fleetRole }));
      } else if (conv.role) {
        microChildren.push(el('span', { className: 'conv-row-micro-accent', text: conv.role }));
      }

      if (conv.projectName) {
        pushSep();
        microChildren.push(el('span', { text: conv.projectName }));
      }

      if (conv.childCount > 0) {
        pushSep();
        microChildren.push(el('span', { text: `子代理 ${conv.childCount}` }));
      }

      const row = el(
        'div',
        {
          className: isActive ? 'conv-row is-active' : 'conv-row',
          role: 'button',
          tabindex: '0',
          onClick: () => actions.selectConversation(conv.id),
          onKeydown: (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              actions.selectConversation(conv.id);
            }
          },
        },
        el(
          'div',
          { className: 'conv-row-body' },
          el(
            'div',
            { className: 'conv-row-top' },
            topLeading,
            el('span', { className: 'conv-row-title', text: conv.title || '未命名会话' }),
            stateIcons.length > 0 ? el('span', { className: 'conv-row-icons' }, stateIcons) : null,
            el('span', { className: 'conv-row-time', text: formatRelativeTime(conv.updateTime || conv.createTime) })
          ),
          conv.summary ? el('div', { className: 'conv-row-summary', text: conv.summary }) : null,
          microChildren.length > 0 ? el('div', { className: 'conv-row-micro' }, microChildren) : null
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'conv-row-menu-btn',
            'aria-label': '会话操作',
            onClick: (ev) => {
              ev.stopPropagation();
              openConversationMenu(conv, { actions });
            },
          },
          createIcon('more', 15)
        )
      );

      listHost.appendChild(row);
    }
  }

  return { root, render };
}

function formatToolPayload(tool) {
  const parts = [];
  if (tool.args !== undefined) {
    parts.push(typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args, null, 2));
  }
  if (tool.command) {
    parts.push(`$ ${tool.command}`);
  }
  if (tool.output !== undefined && tool.output !== '') {
    parts.push(typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output, null, 2));
  }
  if (tool.result !== undefined && tool.result !== '') {
    parts.push(typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result, null, 2));
  }
  return parts.join('\n\n') || '无详细输出';
}

function computeTimelineItemSig(item) {
  if (item.kind === 'load-older') {
    return `older|${item.loading ? 1 : 0}|${item.totalSteps || 0}|${item.shownCount || 0}`;
  }
  if (item.kind === 'checkpoint') {
    return `ckpt|${item.step?.stepIndex ?? item.key}`;
  }
  if (item.kind === 'user') {
    return `u|${item.step.stepIndex}|${item.step.content || ''}`;
  }
  if (item.kind === 'system') {
    return `s|${item.step.stepIndex}|${item.step.content || ''}`;
  }
  if (item.kind === 'exec-group') {
    const sub = item.steps
      .map((s) => `${s.stepIndex}:${(s.content || '').length}:${s.exitCode ?? ''}:${(s.toolCalls || []).length}`)
      .join(',');
    return `eg|${item.count}|${item.hasError ? 1 : 0}|${item.hasRunning ? 1 : 0}|${sub}`;
  }
  if (item.kind === 'process-fold') {
    const esig = (item.entries || [])
      .map((e) => {
        const s = e.step || {};
        return `${e.key}:${(s.content || '').length}:${(s.thinkingZh || '').length}:${(s.thinking || '').length}:${s.thinkingTranslating ? 1 : 0}:${s.thinkingTranslateError ? 1 : 0}:${e.hasError ? 1 : 0}`;
      })
      .join(',');
    return `pf|${item.thinkingCount}|${item.toolCount}|${item.noteCount}|${item.hasError ? 1 : 0}|${item.foldTranslateSig || ''}|${esig}`;
  }
  if (item.kind === 'pending') {
    return `p|${item.pending.localId}|${item.pending.status}|${item.pending.errorMsg || ''}`;
  }
  if (item.kind === 'running') {
    return item.cancelling ? 'running|cancelling' : 'running|active';
  }
  const s = item.step;
  const tSig = (s.toolCalls || []).map((t) => `${t.name || ''}:${t.exitCode ?? ''}:${t.status || ''}`).join(',');
  const cStr = String(s.content || '');
  const zhStr = String(s.thinkingZh || '');
  return `a|${s.stepIndex}|${item.hideProcessDetails ? 1 : 0}|${cStr.length}:${cStr.slice(-24)}|${zhStr.length}:${zhStr.slice(-16)}|${(s.thinking || '').length}|${s.thinkingTranslating ? 1 : 0}|${s.thinkingTranslateError || ''}|${item.isLastThinking ? 1 : 0}|${item.translateRequested ? 1 : 0}|${item.retryingTranslate ? 1 : 0}|${item.translateTimedOut ? 1 : 0}|${tSig}|${s.model || ''}`;
}

export function createChatView({ store, actions }) {
  const root = el('div', { className: 'chat-view' });

  // Mobile conversation list view with sticky quick-send pill
  const mobileListWrap = el('div', { className: 'mobile-conv-list-wrap' });
  const mobileListPanel = createConversationListPanel({
    store,
    actions,
    showHeaderNewBtn: true,
    showMobileQuickDispatch: true,
  });
  mobileListWrap.appendChild(mobileListPanel.root);

  // Detail / Welcome canvas
  const detailWrap = el('div', { className: 'chat-detail-wrap' });
  const headerEl = el('div', { className: 'chat-header' });
  const subbarHost = el('div');
  const warroomHost = el('div');
  const timelineEl = el('div', { className: 'chat-timeline' });
  const timelineInner = el('div', { className: 'chat-timeline-inner' });
  timelineEl.appendChild(timelineInner);

  // Floating scroll-to-bottom pill
  const scrollBottomBtn = el(
    'button',
    {
      type: 'button',
      className: 'scroll-bottom-btn',
      style: { display: 'none' },
      onClick: () => {
        timelineEl.scrollTo({ top: timelineEl.scrollHeight, behavior: 'smooth' });
      },
    },
    createIcon('arrowDown', 13),
    el('span', { text: '回到最新' })
  );

  function updateScrollBtn() {
    const dist = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight;
    scrollBottomBtn.style.display = dist > 160 && store.getState().activeConversationId ? 'inline-flex' : 'none';
  }

  timelineEl.addEventListener('scroll', updateScrollBtn, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => updateScrollBtn());
    ro.observe(timelineEl);
  }

  // Mobile swipe-right-from-left-edge back gesture
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeTracking = false;

  detailWrap.addEventListener(
    'touchstart',
    (ev) => {
      if (window.innerWidth >= 960 || !store.getState().activeConversationId) return;
      const t = ev.touches?.[0];
      if (!t || t.clientX > 28) return;
      swipeTracking = true;
      swipeStartX = t.clientX;
      swipeStartY = t.clientY;
    },
    { passive: true }
  );

  detailWrap.addEventListener(
    'touchend',
    (ev) => {
      if (!swipeTracking) return;
      swipeTracking = false;
      const t = ev.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - swipeStartX;
      const dy = Math.abs(t.clientY - swipeStartY);
      if (dx > 68 && dx > dy * 1.5) {
        actions.clearActiveConversation();
      }
    },
    { passive: true }
  );

  // Persistent UI state
  const uiState = {
    openThinking: new Set(),
    closedThinking: new Set(),
    showOriginalThinking: new Set(),
    retryingThinkingKeys: new Set(),
    requestedTranslateKeys: new Set(), // `${cid}:${idx}` -> lazy expand requested
    thinkingFirstSeenAt: new Map(), // `${cid}:${idx}` -> timestamp when translation requested
    openTools: new Set(),
    openExecGroups: new Set(),
    openProcessFolds: new Set(),
    attachments: [],
    sending: false,
    listening: false,
    lastConvId: null,
    renderedNodes: new Map(), // key -> { node, sig }
    pendingByConv: new Map(), // cid -> Array<{ localId, prompt, attachments, status, errorMsg }>
    optimisticRunningConvIds: new Set(),
    optimisticRunTimers: new Map(),
    stoppingConvIds: new Set(),
    preserveScrollBottomDist: null,
    lastHeaderSig: '',
    lastSubbarSig: '',
    lastWarroomSig: '',
    lastTimelineSig: '',
    renderVersion: 0,
    welcomeMounted: false,
    welcomeProjectId: '',
    welcomeMode: 'normal', // 'normal' | 'teamwork'
    welcomeAttachments: [],
    welcomeSending: false,
  };

  async function requestLazyThinkingTranslation(cid, step, { force = false } = {}) {
    if (!cid || !step) return;
    const idx = step.stepIndex;
    if (typeof idx !== 'number') return;
    const hasRaw = Boolean(step.thinking && String(step.thinking).trim());
    const hasZh = Boolean(step.thinkingZh && String(step.thinkingZh).trim());
    if (!hasRaw || (!force && (hasZh || isLikelyChinese(step.thinking)))) return;

    const reqKey = `${cid}:${idx}`;
    const thinkKey = `t-${idx}`;
    if (!force && (step.thinkingTranslating === true || uiState.requestedTranslateKeys.has(reqKey))) {
      return;
    }

    uiState.requestedTranslateKeys.add(reqKey);
    uiState.retryingThinkingKeys.add(thinkKey);
    if (force) {
      uiState.thinkingFirstSeenAt.set(reqKey, Date.now());
    } else if (!uiState.thinkingFirstSeenAt.has(reqKey)) {
      uiState.thinkingFirstSeenAt.set(reqKey, Date.now());
    }
    uiState.renderVersion += 1;
    render(store.getState());

    setTimeout(() => {
      if (store.getState().activeConversationId === cid) {
        uiState.renderVersion += 1;
        render(store.getState());
      }
    }, 12_500);

    try {
      const res = await api.translateThinking(cid, { stepIndexes: [idx], force });
      if (Array.isArray(res?.translations) && res.translations.length > 0) {
        actions.applyThinkingTranslations?.(cid, res.translations);
      } else if (res && res.queued === 0) {
        await actions.reloadActiveConversation(true);
      }
    } catch (err) {
      if (force) {
        showToast(err?.message || '重试翻译失败', { type: 'error' });
      }
    } finally {
      uiState.retryingThinkingKeys.delete(thinkKey);
      uiState.renderVersion += 1;
      render(store.getState());
    }
  }

  function refreshVoiceConfigQuietly() {
    api
      .getVoiceConfig()
      .then((cfg) => {
        if (cfg && typeof cfg === 'object') {
          store.setState({
            voiceConfig: {
              configured: Boolean(cfg.configured),
              enabled: cfg.enabled !== false,
            },
          });
        }
      })
      .catch(() => {});
  }
  refreshVoiceConfigQuietly();

  const SpeechCtor =
    typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  let recognition = null;
  const hasNativeVoice =
    typeof window !== 'undefined' &&
    Boolean(window.AgyNative && typeof window.AgyNative.startVoiceInput === 'function');
  const hasMicCapture = Boolean(
    typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
  );
  const voiceSupported = Boolean(hasNativeVoice || hasMicCapture || SpeechCtor);

  const voiceDirectPillEls = [];
  let voiceDirectMode = loadVoiceDirectMode();

  function syncVoiceDirectPills() {
    const meta = VOICE_DIRECT_META[voiceDirectMode] || VOICE_DIRECT_META.off;
    for (const pill of voiceDirectPillEls) {
      pill.textContent = meta.label;
      pill.title = meta.title;
      pill.className =
        voiceDirectMode === 'off'
          ? 'voice-direct-pill'
          : voiceDirectMode === 'deskdive'
          ? 'voice-direct-pill is-deskdive'
          : 'voice-direct-pill is-chat';
      pill.setAttribute('aria-label', `语音模式：${meta.label}，点击切换`);
    }
  }

  function createVoiceDirectPill() {
    const btn = el('button', {
      type: 'button',
      className: 'voice-direct-pill',
      style: voiceSupported ? {} : { display: 'none' },
      onClick: () => {
        const idx = VOICE_DIRECT_ORDER.indexOf(voiceDirectMode);
        voiceDirectMode = VOICE_DIRECT_ORDER[(idx + 1) % VOICE_DIRECT_ORDER.length];
        saveVoiceDirectMode(voiceDirectMode);
        syncVoiceDirectPills();
        triggerHaptic();
        const tips = {
          off: '已切回「听写」模式：识别后回到输入框',
          chat: '已开启「直传会话」：说完自动发给电脑反重力执行',
          deskdive: '已开启「直控桌面」：说完自动直传 DeskDive 操控电脑',
        };
        showToast(tips[voiceDirectMode], { duration: 2000 });
      },
    });
    voiceDirectPillEls.push(btn);
    syncVoiceDirectPills();
    return btn;
  }

  const welcomeVoiceDirectPill = createVoiceDirectPill();
  const chatVoiceDirectPill = createVoiceDirectPill();

  function createPolishBar() {
    const iconWrap = el('span', { className: 'row-gap', style: { gap: '4px' } }, createIcon('refine', 13));
    const textEl = el('span', { text: '' });
    const undoBtn = el('button', {
      type: 'button',
      className: 'voice-polish-btn',
      text: '撤销还原',
      style: { display: 'none' },
    });
    const closeBtn = el(
      'button',
      {
        type: 'button',
        className: 'voice-polish-close',
        'aria-label': '关闭提示',
      },
      createIcon('close', 11)
    );
    const barEl = el(
      'div',
      { className: 'voice-polish-bar', style: { display: 'none' } },
      el('div', { className: 'voice-polish-left' }, iconWrap, textEl),
      el('div', { className: 'voice-polish-actions' }, undoBtn, closeBtn)
    );
    return { barEl, textEl, undoBtn, closeBtn };
  }

  function createVoiceControl(targetKey) {
    const micIconEl = createIcon('mic', 16);
    const barEls = [0.5, 0.9, 0.6].map((h) =>
      el('span', {
        className: 'voice-wave-bar',
        style: { transform: `scaleY(${h.toFixed(2)})` },
      })
    );
    const waveBarsEl = el(
      'span',
      { className: 'voice-wave-bars', style: { display: 'none' }, 'aria-hidden': 'true' },
      barEls
    );

    const voiceBtn = el(
      'button',
      {
        type: 'button',
        className: 'voice-circle-btn',
        title: '中文语音输入',
        'aria-label': '语音输入',
        onClick: () => toggleVoiceInput(targetKey),
      },
      micIconEl,
      waveBarsEl
    );

    const cancelBtn = el(
      'button',
      {
        type: 'button',
        className: 'voice-cancel-dot',
        style: { display: 'none' },
        title: '取消语音输入',
        'aria-label': '取消语音输入',
        onClick: (ev) => {
          ev.stopPropagation();
          cancelVoiceSession();
        },
      },
      createIcon('close', 10)
    );

    const wrapEl = el(
      'div',
      { className: 'voice-control-wrap', style: voiceSupported ? {} : { display: 'none' } },
      cancelBtn,
      voiceBtn
    );

    return { wrapEl, voiceBtn, micIconEl, waveBarsEl, barEls, cancelBtn };
  }

  // --- Embedded Desktop Welcome Instant Dispatch Composer ---
  const welcomeAttachRow = el('div', { className: 'composer-attachments', style: { display: 'none' } });
  const welcomeFileInput = el('input', { type: 'file', className: 'hidden-file-input', multiple: true });
  const welcomePolishBar = createPolishBar();
  const welcomeVoiceControl = createVoiceControl('welcome');
  const welcomeInput = el('textarea', {
    className: 'composer-input',
    rows: '2',
    placeholder: '告诉 Antigravity 你想完成什么…',
  });
  welcomeInput.value = loadDraft('__new__');

  const welcomeProjectLabel = el('span', { text: '默认工作区' });
  const welcomeProjectBtn = el(
    'button',
    {
      type: 'button',
      className: 'model-chip',
      onClick: () => {
        openProjectPickerModal({
          store,
          currentProjectId: uiState.welcomeProjectId,
          onSelect: (pid) => {
            uiState.welcomeProjectId = pid;
            syncWelcomeMeta(store.getState());
          },
        });
      },
    },
    createIcon('folder', 13),
    welcomeProjectLabel
  );

  const welcomeModeBtn = el(
    'button',
    {
      type: 'button',
      className: 'model-chip',
      onClick: () => {
        uiState.welcomeMode = uiState.welcomeMode === 'normal' ? 'teamwork' : 'normal';
        syncWelcomeMeta(store.getState());
      },
    },
    createIcon('layers', 13),
    el('span', { text: '单人对话' })
  );

  const welcomeModelLabel = el('span', { text: '默认模型' });
  const welcomeModelBtn = el(
    'button',
    {
      type: 'button',
      className: 'model-chip',
      onClick: () => openModelPickerModal({ store }),
    },
    welcomeModelLabel,
    createIcon('chevronDown', 12)
  );

  const welcomeSendBtn = el(
    'button',
    {
      type: 'button',
      className: 'send-circle-btn',
      'aria-label': '立即开始',
    },
    createIcon('send', 16)
  );

  function autoResizeTextarea(ta, minH = 26) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, Math.max(minH, ta.scrollHeight))}px`;
  }

  function syncWelcomeSendState() {
    const ready = Boolean(welcomeInput.value.trim() || uiState.welcomeAttachments.length > 0);
    welcomeSendBtn.className = ready ? 'send-circle-btn is-ready' : 'send-circle-btn';
    welcomeSendBtn.disabled = uiState.welcomeSending;
  }

  function renderWelcomeAttachments() {
    const st = store.getState();
    const pid = uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || '';
    renderAttachmentStrip(welcomeAttachRow, uiState.welcomeAttachments, {
      fallbackProjectId: pid,
      onRemove: (idx) => {
        uiState.welcomeAttachments.splice(idx, 1);
        renderWelcomeAttachments();
      },
    });
    syncWelcomeSendState();
  }

  async function uploadFilesIntoTarget(files, targetKey) {
    if (!Array.isArray(files) || files.length === 0) return;
    const st = store.getState();
    const isWelcome = targetKey === 'welcome';
    const conv = st.activeConversation?.conversation;
    const projectId = isWelcome
      ? uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || ''
      : conv?.projectId || st.filterProjectId || st.projects?.[0]?.id || '';
    const targetList = isWelcome ? uiState.welcomeAttachments : uiState.attachments;
    const refreshStrip = isWelcome ? renderWelcomeAttachments : renderAttachments;

    for (const file of files) {
      try {
        showToast(`正在上传 ${file.name}…`);
        const contentBase64 = await fileToBase64(file);
        const previewUrl = buildLocalImagePreviewUrl(file, contentBase64);
        const uploaded = await api.uploadFile({ projectId, filename: file.name, contentBase64 });
        targetList.push({
          name: uploaded.filename || file.name,
          path: uploaded.savedPath || uploaded.relPath || file.name,
          relPath: uploaded.relPath || '',
          projectId,
          isImage: Boolean(previewUrl),
          previewUrl,
        });
        refreshStrip();
        showToast(`已附加 ${uploaded.filename || file.name}`, { type: 'success' });
      } catch (err) {
        showToast(err?.message || `上传 ${file.name} 失败`, { type: 'error' });
      }
    }
  }

  function wireClipboardAndDrop({ inputEl, cardEl, targetKey }) {
    inputEl.addEventListener('paste', (ev) => {
      const files = extractClipboardFiles(ev.clipboardData);
      if (files.length === 0) return;
      ev.preventDefault();
      uploadFilesIntoTarget(files, targetKey);
    });
    if (!cardEl) return;
    cardEl.addEventListener('dragover', (ev) => {
      const types = Array.from(ev.dataTransfer?.types || []);
      if (!types.includes('Files')) return;
      ev.preventDefault();
      cardEl.classList.add('is-drop-active');
    });
    cardEl.addEventListener('dragleave', (ev) => {
      if (!cardEl.contains(ev.relatedTarget)) {
        cardEl.classList.remove('is-drop-active');
      }
    });
    cardEl.addEventListener('drop', (ev) => {
      cardEl.classList.remove('is-drop-active');
      const files = Array.from(ev.dataTransfer?.files || []);
      if (files.length === 0) return;
      ev.preventDefault();
      uploadFilesIntoTarget(files, targetKey);
    });
  }

  welcomeFileInput.addEventListener('change', async () => {
    const files = Array.from(welcomeFileInput.files || []);
    welcomeFileInput.value = '';
    await uploadFilesIntoTarget(files, 'welcome');
  });

  async function dispatchWelcomeConversation() {
    if (uiState.welcomeSending) return;
    const text = welcomeInput.value.trim();
    if (!text && uiState.welcomeAttachments.length === 0) return;
    cancelActivePolish('welcome');
    const st = store.getState();
    const projectId = uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || '';
    const attachments = [...uiState.welcomeAttachments];
    const prompt = text || `请查看我上传的附件：${attachments.map((a) => a.name).join('、')}`;

    uiState.welcomeSending = true;
    syncWelcomeSendState();
    try {
      const res = await api.createConversation({
        projectId,
        model: st.composerModel || undefined,
        mode: uiState.welcomeMode,
        prompt,
        attachments: serializeWireAttachments(attachments),
      });
      triggerHaptic();
      welcomeInput.value = '';
      saveDraft('__new__', '');
      autoResizeTextarea(welcomeInput, 44);
      uiState.welcomeAttachments = [];
      renderWelcomeAttachments();
      await actions.refreshConversations();
      if (res.conversation?.id) {
        actions.selectConversation(res.conversation.id);
      }
    } catch (err) {
      showToast(err?.message || '创建会话失败', { type: 'error' });
    } finally {
      uiState.welcomeSending = false;
      syncWelcomeSendState();
    }
  }

  welcomeInput.addEventListener('input', () => {
    cancelActivePolish('welcome');
    autoResizeTextarea(welcomeInput, 44);
    saveDraft('__new__', welcomeInput.value);
    syncWelcomeSendState();
  });

  welcomeInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      dispatchWelcomeConversation();
    }
  });

  welcomeSendBtn.addEventListener('click', dispatchWelcomeConversation);

  const welcomeGreetingEl = el('h1', { className: 'welcome-greeting', text: getGreetingByHour() });
  const welcomeComposerCard = el(
    'div',
    { className: 'composer-card' },
    welcomeFileInput,
    welcomeAttachRow,
    welcomePolishBar.barEl,
    welcomeInput,
    el(
      'div',
      { className: 'composer-bar' },
      el(
        'div',
        { className: 'composer-tools' },
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn is-compact',
            title: '上传图片或文件',
            'aria-label': '上传附件',
            onClick: () => welcomeFileInput.click(),
          },
          createIcon('plus', 16)
        ),
        welcomeProjectBtn,
        welcomeModeBtn,
        welcomeVoiceDirectPill
      ),
      el('div', { className: 'composer-right' }, welcomeModelBtn, welcomeVoiceControl.wrapEl, welcomeSendBtn)
    )
  );
  wireClipboardAndDrop({ inputEl: welcomeInput, cardEl: welcomeComposerCard, targetKey: 'welcome' });

  const welcomeStage = el(
    'div',
    { className: 'welcome-stage' },
    el('div', { className: 'welcome-head' }, createBrandMark(34), welcomeGreetingEl),
    welcomeComposerCard,
    el(
      'div',
      { className: 'welcome-starters' },
      QUICK_STARTERS.map((starterText) =>
        el(
          'button',
          {
            type: 'button',
            className: 'starter-line-btn',
            onClick: () => {
              welcomeInput.value = starterText;
              saveDraft('__new__', starterText);
              autoResizeTextarea(welcomeInput, 44);
              syncWelcomeSendState();
              welcomeInput.focus();
            },
          },
          el('span', { text: starterText }),
          el('span', { className: 'starter-line-arrow' }, createIcon('chevronRight', 14))
        )
      )
    )
  );

  function syncWelcomeMeta(state) {
    welcomeGreetingEl.textContent = getGreetingByHour();
    const projects = state.projects || [];
    if (!uiState.welcomeProjectId && projects.length > 0) {
      uiState.welcomeProjectId = state.filterProjectId || projects[0].id;
    }
    const curProj = projects.find((p) => p.id === uiState.welcomeProjectId);
    welcomeProjectLabel.textContent = curProj ? curProj.name || curProj.id : '默认工作区';

    const activeModelObj = (state.models || []).find((m) => m.id === state.composerModel);
    welcomeModelLabel.textContent = formatModelChipLabel(activeModelObj, state.composerModel);

    clear(welcomeModeBtn);
    welcomeModeBtn.className = uiState.welcomeMode === 'teamwork' ? 'model-chip is-selected' : 'model-chip';
    welcomeModeBtn.appendChild(createIcon(uiState.welcomeMode === 'teamwork' ? 'fleet' : 'chat', 13));
    welcomeModeBtn.appendChild(
      el('span', { text: uiState.welcomeMode === 'teamwork' ? '自动多线程协作' : '单人对话' })
    );
    syncWelcomeSendState();
  }

  // --- Active Chat Composer ---
  const attachRow = el('div', { className: 'composer-attachments', style: { display: 'none' } });
  const fileInput = el('input', { type: 'file', className: 'hidden-file-input', multiple: true });
  const chatPolishBar = createPolishBar();
  const chatVoiceControl = createVoiceControl('chat');
  const composerInput = el('textarea', {
    className: 'composer-input',
    rows: '1',
    placeholder: '发一条指令继续推进…',
  });

  const modelChipLabel = el('span', { text: '默认模型' });
  const modelChipBtn = el(
    'button',
    {
      type: 'button',
      className: 'model-chip',
      onClick: () => openModelPickerModal({ store }),
    },
    modelChipLabel,
    createIcon('chevronDown', 12)
  );

  const attachBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact',
      title: '上传图片或文件到工作区',
      'aria-label': '上传附件',
      onClick: () => fileInput.click(),
    },
    createIcon('plus', 16)
  );

  const stopBtn = el(
    'button',
    {
      type: 'button',
      className: 'send-circle-btn is-stop',
      'aria-label': '停止生成',
      title: '停止当前生成',
      style: { display: 'none' },
      onClick: () => {
        const cid = store.getState().activeConversationId;
        if (cid) stopCurrentConversation(cid);
      },
    },
    createIcon('stop', 15)
  );

  const sendBtn = el(
    'button',
    {
      type: 'button',
      className: 'send-circle-btn',
      'aria-label': '发送消息',
      onClick: () => sendCurrentMessage(),
    },
    createIcon('send', 16)
  );

  function getActiveRunningFlags(state = store.getState()) {
    const cid = state.activeConversationId;
    if (!cid) return { isActiveRunning: false, isCancelling: false };
    const conv =
      state.activeConversation?.conversation ||
      (state.conversations || []).find((c) => c.id === cid) ||
      null;
    const isCancelling = isCancellingState(conv?.runState) || uiState.stoppingConvIds.has(cid);
    const isActiveRunning =
      isRunningState(conv?.runState) ||
      isCancellingState(conv?.runState) ||
      uiState.optimisticRunningConvIds.has(cid);
    return { isActiveRunning, isCancelling };
  }

  function syncSendReadyState() {
    const hasInput = Boolean(composerInput.value.trim() || uiState.attachments.length > 0);
    const { isActiveRunning, isCancelling } = getActiveRunningFlags();

    sendBtn.className = hasInput ? 'send-circle-btn is-ready' : 'send-circle-btn';
    sendBtn.disabled = uiState.sending;

    if (isActiveRunning) {
      sendBtn.style.display = hasInput ? 'inline-flex' : 'none';
      stopBtn.style.display = 'inline-flex';
      stopBtn.disabled = isCancelling;
      stopBtn.className = isCancelling ? 'send-circle-btn is-stop is-stopping' : 'send-circle-btn is-stop';
      stopBtn.title = isCancelling ? '正在停止生成…' : '停止当前生成';
    } else {
      sendBtn.style.display = 'inline-flex';
      stopBtn.style.display = 'none';
    }
  }

  composerInput.addEventListener('input', () => {
    cancelActivePolish('chat');
    autoResizeTextarea(composerInput, 26);
    const cid = store.getState().activeConversationId;
    if (cid) saveDraft(cid, composerInput.value);
    syncSendReadyState();
  });

  composerInput.addEventListener('keydown', (ev) => {
    const isMobile = window.innerWidth < 960;
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      if (!isMobile || ev.metaKey || ev.ctrlKey) {
        ev.preventDefault();
        sendCurrentMessage();
      }
    }
  });

  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    await uploadFilesIntoTarget(files, 'chat');
  });

  function renderAttachments() {
    const st = store.getState();
    const conv = st.activeConversation?.conversation;
    const pid = conv?.projectId || st.filterProjectId || st.projects?.[0]?.id || '';
    renderAttachmentStrip(attachRow, uiState.attachments, {
      fallbackProjectId: pid,
      onRemove: (idx) => {
        uiState.attachments.splice(idx, 1);
        renderAttachments();
      },
    });
    syncSendReadyState();
  }

  // --- Compact Circular Voice Input (Figure 3 Red 3-Bar Wave + Whisper STT) ---
  const VOICE_BAR_WEIGHTS = [0.68, 1.0, 0.74];
  let voiceSessionSeq = 0;
  const voiceUi = {
    open: false,
    sessionId: 0,
    mode: 'none', // 'native' | 'web-pcm' | 'web' | 'none'
    status: 'idle', // 'listening' | 'recognizing'
    targetKey: 'chat', // 'chat' | 'welcome'
    convId: null,
    baseValue: '',
    joinPrefix: '',
    suffix: '',
    lastWrittenValue: '',
    lastSegmentText: '',
    partialText: '',
    startedAt: 0,
    simWaveId: null,
    finalizeTimerId: null,
  };

  let browserRec = null; // { stream, audioCtx, analyser, source, processor, chunks, sampleRate, rafId }
  let activePolish = null; // { targetKey, convId, expectedValue, segStart, segEnd, rawText, polishedText, cancelled, inFlight }

  function getTargetRefs(targetKey) {
    if (targetKey === 'welcome') {
      return {
        input: welcomeInput,
        minH: 44,
        draftId: '__new__',
        syncSend: syncWelcomeSendState,
        ctrl: welcomeVoiceControl,
        polish: welcomePolishBar,
      };
    }
    return {
      input: composerInput,
      minH: 26,
      draftId: store.getState().activeConversationId,
      syncSend: syncSendReadyState,
      ctrl: chatVoiceControl,
      polish: chatPolishBar,
    };
  }

  function hidePolishBar(targetKey) {
    const refs = getTargetRefs(targetKey);
    refs.polish.barEl.style.display = 'none';
    refs.polish.undoBtn.style.display = 'none';
    refs.polish.undoBtn.onclick = null;
  }

  function cancelActivePolish(targetKey) {
    if (!activePolish) return;
    if (targetKey && activePolish.targetKey !== targetKey) return;
    activePolish.cancelled = true;
    hidePolishBar(activePolish.targetKey);
    activePolish = null;
  }

  welcomePolishBar.closeBtn.addEventListener('click', () => cancelActivePolish('welcome'));
  chatPolishBar.closeBtn.addEventListener('click', () => cancelActivePolish('chat'));

  function formatVoiceElapsed(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }

  function applyVoiceWaveLevel(level) {
    if (!voiceUi.open) return;
    const ctrl = getTargetRefs(voiceUi.targetKey).ctrl;
    const clamped = Math.max(0.14, Math.min(1, Number(level) || 0.14));
    ctrl.barEls.forEach((bar, idx) => {
      const weight = VOICE_BAR_WEIGHTS[idx] || 0.72;
      const jitter = 0.88 + Math.random() * 0.24;
      const scale = Math.max(0.24, Math.min(1, clamped * weight * jitter));
      bar.style.transform = `scaleY(${scale.toFixed(3)})`;
    });
  }

  function initVoiceInsertionAnchor(targetKey) {
    const refs = getTargetRefs(targetKey);
    const val = refs.input.value || '';
    const start = typeof refs.input.selectionStart === 'number' ? refs.input.selectionStart : val.length;
    const end = typeof refs.input.selectionEnd === 'number' ? refs.input.selectionEnd : val.length;
    const prefix = val.slice(0, start);
    const suffix = val.slice(end);
    const joinPrefix = prefix && /[a-zA-Z0-9]$/.test(prefix) ? `${prefix} ` : prefix;
    voiceUi.targetKey = targetKey;
    voiceUi.convId = targetKey === 'chat' ? store.getState().activeConversationId : null;
    voiceUi.baseValue = val;
    voiceUi.joinPrefix = joinPrefix;
    voiceUi.suffix = suffix;
    voiceUi.lastWrittenValue = val;
    voiceUi.lastSegmentText = '';
    voiceUi.partialText = '';
  }

  function writeVoiceSegment(segmentText) {
    const refs = getTargetRefs(voiceUi.targetKey);
    const clean = String(segmentText || '');
    const nextVal = `${voiceUi.joinPrefix}${clean}${voiceUi.suffix}`;
    refs.input.value = nextVal;
    voiceUi.lastWrittenValue = nextVal;
    voiceUi.lastSegmentText = clean;
    const caret = voiceUi.joinPrefix.length + clean.length;
    try {
      refs.input.setSelectionRange(caret, caret);
    } catch {
      // ignore if unfocused
    }
    autoResizeTextarea(refs.input, refs.minH);
    const did = voiceUi.targetKey === 'welcome' ? '__new__' : voiceUi.convId;
    if (did) saveDraft(did, nextVal);
    refs.syncSend();
  }

  function rollbackVoiceSegment() {
    const refs = getTargetRefs(voiceUi.targetKey);
    if (!voiceUi.lastSegmentText && refs.input.value === voiceUi.baseValue) return;
    if (refs.input.value === voiceUi.lastWrittenValue) {
      refs.input.value = voiceUi.baseValue;
    } else if (voiceUi.lastSegmentText) {
      const start = voiceUi.joinPrefix.length;
      const segLen = voiceUi.lastSegmentText.length;
      if (refs.input.value.slice(start, start + segLen) === voiceUi.lastSegmentText) {
        refs.input.value = refs.input.value.slice(0, start) + refs.input.value.slice(start + segLen);
      }
    }
    autoResizeTextarea(refs.input, refs.minH);
    const did = voiceUi.targetKey === 'welcome' ? '__new__' : voiceUi.convId;
    if (did) saveDraft(did, refs.input.value);
    refs.syncSend();
  }

  function setVoiceInlineState(nextState) {
    voiceUi.status = nextState;
    if (!voiceUi.open) return;
    const ctrl = getTargetRefs(voiceUi.targetKey).ctrl;
    if (nextState === 'recognizing') {
      ctrl.voiceBtn.className = 'voice-circle-btn is-processing';
      ctrl.voiceBtn.disabled = true;
      ctrl.voiceBtn.title = '正在识别语音…';
      ctrl.cancelBtn.style.display = 'none';
      applyVoiceWaveLevel(0.24);
    } else {
      ctrl.voiceBtn.className = 'voice-circle-btn is-recording';
      ctrl.voiceBtn.disabled = false;
      ctrl.voiceBtn.title = '点击完成语音输入';
      ctrl.cancelBtn.style.display = 'inline-flex';
    }
  }

  function setVoicePartialText(text) {
    const clean = String(text || '').trim();
    voiceUi.partialText = clean;
    if (clean) {
      writeVoiceSegment(clean);
    }
  }

  function teardownBrowserRecorder() {
    const rec = browserRec;
    browserRec = null;
    if (!rec) return null;
    if (rec.rafId) {
      try {
        cancelAnimationFrame(rec.rafId);
      } catch {
        // ignore
      }
    }
    try {
      rec.processor?.disconnect();
    } catch {
      // ignore
    }
    try {
      rec.analyser?.disconnect();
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

  function closeInlineVoiceUi() {
    voiceUi.open = false;
    voiceUi.mode = 'none';
    voiceUi.status = 'idle';
    uiState.listening = false;
    teardownBrowserRecorder();
    for (const key of ['chat', 'welcome']) {
      const ctrl = getTargetRefs(key).ctrl;
      ctrl.voiceBtn.className = 'voice-circle-btn';
      ctrl.voiceBtn.disabled = false;
      ctrl.voiceBtn.title = '中文语音输入';
      ctrl.micIconEl.style.display = 'inline-flex';
      ctrl.waveBarsEl.style.display = 'none';
      ctrl.cancelBtn.style.display = 'none';
      ctrl.barEls.forEach((b, i) => {
        const base = [0.5, 0.9, 0.6][i] || 0.6;
        b.style.transform = `scaleY(${base.toFixed(2)})`;
      });
    }
    if (voiceUi.simWaveId) {
      clearInterval(voiceUi.simWaveId);
      voiceUi.simWaveId = null;
    }
    if (voiceUi.finalizeTimerId) {
      clearTimeout(voiceUi.finalizeTimerId);
      voiceUi.finalizeTimerId = null;
    }
  }

  async function maybePolishCommittedVoice(targetKey, segStart, rawText) {
    const clean = String(rawText || '').trim();
    if (clean.length < 4) return;
    const vc = store.getState().voiceConfig;
    if (vc && (vc.configured === false || vc.enabled === false)) {
      return;
    }
    const refs = getTargetRefs(targetKey);
    const convId = targetKey === 'chat' ? store.getState().activeConversationId : null;
    cancelActivePolish(targetKey);

    const session = {
      targetKey,
      convId,
      expectedValue: refs.input.value,
      segStart,
      segEnd: segStart + clean.length,
      rawText: clean,
      polishedText: '',
      cancelled: false,
      inFlight: true,
    };
    activePolish = session;

    refs.polish.textEl.textContent = 'AI 正在润色语音内容…';
    refs.polish.undoBtn.style.display = 'none';
    refs.polish.barEl.style.display = 'flex';

    try {
      const res = await api.polishVoice({ text: clean });
      session.inFlight = false;
      if (session.cancelled || activePolish !== session) return;
      if (refs.input.value !== session.expectedValue) {
        cancelActivePolish(targetKey);
        return;
      }
      if (targetKey === 'chat' && store.getState().activeConversationId !== session.convId) {
        cancelActivePolish(targetKey);
        return;
      }
      if (!res || res.configured === false) {
        const curVc = store.getState().voiceConfig || {};
        store.setState({ voiceConfig: { ...curVc, configured: false } });
        hidePolishBar(targetKey);
        activePolish = null;
        return;
      }
      const polishedText = String(res.text || '').trim();
      if (res.polished && polishedText && polishedText !== session.rawText) {
        const before = refs.input.value.slice(0, session.segStart);
        const after = refs.input.value.slice(session.segEnd);
        const nextValue = `${before}${polishedText}${after}`;
        refs.input.value = nextValue;
        autoResizeTextarea(refs.input, refs.minH);
        const did = targetKey === 'welcome' ? '__new__' : session.convId;
        if (did) saveDraft(did, nextValue);
        refs.syncSend();

        session.polishedText = polishedText;
        session.expectedValue = nextValue;
        session.segEnd = session.segStart + polishedText.length;

        refs.polish.textEl.textContent = 'AI 已润色整理';
        refs.polish.undoBtn.style.display = 'inline-flex';
        refs.polish.undoBtn.onclick = () => {
          if (refs.input.value === session.expectedValue) {
            const b = refs.input.value.slice(0, session.segStart);
            const a = refs.input.value.slice(session.segEnd);
            refs.input.value = `${b}${session.rawText}${a}`;
          } else if (session.polishedText && refs.input.value.includes(session.polishedText)) {
            refs.input.value = refs.input.value.replace(session.polishedText, session.rawText);
          }
          autoResizeTextarea(refs.input, refs.minH);
          if (did) saveDraft(did, refs.input.value);
          refs.syncSend();
          hidePolishBar(targetKey);
          activePolish = null;
        };
      } else {
        hidePolishBar(targetKey);
        activePolish = null;
      }
    } catch {
      session.inFlight = false;
      if (activePolish === session) {
        hidePolishBar(targetKey);
        activePolish = null;
      }
    }
  }

  function commitVoiceFinalText(rawText) {
    const clean = String(rawText || '').trim() || voiceUi.partialText;
    const targetKey = voiceUi.targetKey;
    const segStart = voiceUi.joinPrefix.length;
    if (clean) {
      writeVoiceSegment(clean);
      const refs = getTargetRefs(targetKey);
      closeInlineVoiceUi();
      triggerHaptic();
      refs.input.focus();
      maybePolishCommittedVoice(targetKey, segStart, clean);
    } else {
      rollbackVoiceSegment();
      closeInlineVoiceUi();
    }
    voiceUi.partialText = '';
    voiceUi.lastSegmentText = '';
  }

  function cancelVoiceSession() {
    const mode = voiceUi.mode;
    voiceUi.sessionId = ++voiceSessionSeq;
    rollbackVoiceSegment();
    voiceUi.partialText = '';
    voiceUi.lastSegmentText = '';
    closeInlineVoiceUi();
    if (mode === 'native') {
      try {
        window.AgyNative?.cancelVoiceInput?.();
      } catch {
        // ignore
      }
    } else if (mode === 'web' && recognition) {
      try {
        recognition.abort();
      } catch {
        // ignore
      }
    }
  }

  async function dispatchDirectVoiceChat(targetKey, text) {
    const st = store.getState();
    const clean = String(text || '').trim();
    if (!clean) return;
    if (targetKey === 'chat' && st.activeConversationId) {
      const cid = st.activeConversationId;
      const list = uiState.pendingByConv.get(cid) || [];
      const entry = {
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        prompt: clean,
        attachments: [],
        model: st.composerModel || '',
        status: 'sending',
        errorMsg: '',
      };
      list.push(entry);
      uiState.pendingByConv.set(cid, list);
      triggerHaptic();
      await dispatchOptimisticMessage(cid, entry);
      return;
    }
    const projectId = uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || '';
    try {
      const res = await api.createConversation({
        projectId,
        model: st.composerModel || undefined,
        mode: uiState.welcomeMode,
        prompt: clean,
      });
      triggerHaptic();
      await actions.refreshConversations();
      if (res.conversation?.id) {
        actions.selectConversation(res.conversation.id);
      }
    } catch (err) {
      showToast(err?.message || '直传创建会话失败', { type: 'error' });
    }
  }

  async function transcribeAndCommitAudio(audioBase64, mimeType, durationMs, sid) {
    if (!audioBase64) {
      rollbackVoiceSegment();
      closeInlineVoiceUi();
      showToast('未采集到有效语音，请靠近麦克风重试', { duration: 2400 });
      return;
    }
    const targetKey = voiceUi.targetKey;
    const modeNow = voiceDirectMode;
    try {
      if (modeNow === 'deskdive') {
        const st = store.getState();
        const conv = st.activeConversation?.conversation;
        const projectId =
          targetKey === 'welcome'
            ? uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || ''
            : conv?.projectId || st.filterProjectId || st.projects?.[0]?.id || '';
        const res = await api.deskdiveVoiceCommand({
          audioBase64,
          mimeType: mimeType || 'audio/wav',
          durationMs: Number(durationMs) || 0,
          conversationId: targetKey === 'chat' ? st.activeConversationId || '' : '',
          projectId,
          model: st.composerModel || undefined,
        });
        if (!voiceUi.open || voiceUi.sessionId !== sid) return;
        const text = String(res?.text || '').trim();
        closeInlineVoiceUi();
        if (!text || res?.dispatched === false) {
          showToast('没有听清刚才的内容，请再试一次', { duration: 2200 });
          return;
        }
        triggerHaptic();
        const eng = formatVoiceEngineLabel(res?.engine);
        showToast(`${eng}：「${shortenVoicePreview(text)}」→ 已直传 DeskDive 执行`, {
          type: 'success',
          duration: 3000,
        });
        if (res?.conversationId) {
          actions.refreshConversations?.();
        }
        return;
      }

      const res = await api.transcribeVoice({
        audioBase64,
        mimeType: mimeType || 'audio/wav',
        language: 'zh',
        durationMs: Number(durationMs) || 0,
      });
      if (!voiceUi.open || voiceUi.sessionId !== sid) return;
      const text = String(res?.text || '').trim();
      if (!text) {
        rollbackVoiceSegment();
        closeInlineVoiceUi();
        showToast('没有听清刚才的内容，请再试一次', { duration: 2200 });
        return;
      }
      const eng = formatVoiceEngineLabel(res?.engine);
      if (modeNow === 'chat') {
        rollbackVoiceSegment();
        closeInlineVoiceUi();
        voiceUi.partialText = '';
        voiceUi.lastSegmentText = '';
        showToast(`${eng}：「${shortenVoicePreview(text)}」→ 已直传发送`, {
          type: 'success',
          duration: 2800,
        });
        await dispatchDirectVoiceChat(targetKey, text);
        return;
      }
      commitVoiceFinalText(text);
      showToast(`${eng}已填入输入框`, { duration: 1600 });
    } catch (err) {
      if (!voiceUi.open || voiceUi.sessionId !== sid) return;
      rollbackVoiceSegment();
      closeInlineVoiceUi();
      showToast(err?.message || '语音识别失败，请检查电脑 Bridge 连接', { type: 'error', duration: 3000 });
    }
  }

  function finishVoiceSession() {
    if (!voiceUi.open || voiceUi.status === 'recognizing') return;
    setVoiceInlineState('recognizing');
    const mode = voiceUi.mode;
    const sid = voiceUi.sessionId;
    const durationMs = Math.max(0, Date.now() - voiceUi.startedAt);
    if (mode === 'native') {
      try {
        window.AgyNative?.stopVoiceInput?.();
      } catch {
        // ignore
      }
      voiceUi.finalizeTimerId = setTimeout(() => {
        if (!voiceUi.open || voiceUi.sessionId !== sid) return;
        closeInlineVoiceUi();
        showToast('语音处理超时，请重试', { type: 'error', duration: 2400 });
      }, 15_000);
    } else if (mode === 'web-pcm') {
      const rec = teardownBrowserRecorder();
      const wavB64 = rec ? encodeFloatChunksToWavBase64(rec.chunks, rec.sampleRate, 16000) : '';
      transcribeAndCommitAudio(wavB64, 'audio/wav', durationMs, sid);
    } else if (mode === 'web' && recognition) {
      try {
        recognition.stop();
      } catch {
        commitVoiceFinalText(voiceUi.partialText);
      }
    }
  }

  function openInlineVoice(mode, targetKey = voiceUi.targetKey) {
    closeInlineVoiceUi();
    initVoiceInsertionAnchor(targetKey);
    cancelActivePolish(targetKey);
    voiceUi.open = true;
    voiceUi.sessionId = ++voiceSessionSeq;
    voiceUi.mode = mode;
    voiceUi.status = 'listening';
    voiceUi.startedAt = Date.now();
    uiState.listening = true;

    const ctrl = getTargetRefs(targetKey).ctrl;
    ctrl.micIconEl.style.display = 'none';
    ctrl.waveBarsEl.style.display = 'inline-flex';
    ctrl.voiceBtn.className = 'voice-circle-btn is-recording';
    ctrl.voiceBtn.disabled = false;
    ctrl.voiceBtn.title = '点击完成语音输入';
    ctrl.cancelBtn.style.display = 'inline-flex';

    // Gentle fallback breathing wave only for legacy SpeechRecognition without raw audio RMS
    if (mode === 'web') {
      voiceUi.simWaveId = setInterval(() => {
        if (voiceUi.open && voiceUi.status === 'listening') {
          applyVoiceWaveLevel(0.28 + Math.random() * 0.48);
        }
      }, 150);
    }
  }

  if (typeof window !== 'undefined') {
    window.__agyCancelVoiceIfOpen = () => {
      if (!voiceUi.open) return false;
      cancelVoiceSession();
      return true;
    };
    window.__agyVoiceState = (stateName) => {
      const ov = window.__agyActiveVoiceOverride;
      if (ov && typeof ov.onState === 'function') {
        ov.onState(stateName);
        return;
      }
      const s = String(stateName || '');
      if (s === 'idle') {
        closeInlineVoiceUi();
      } else if (s === 'listening' || s === 'recognizing') {
        if (!voiceUi.open && s === 'listening') {
          const fallbackTarget = store.getState().activeConversationId ? 'chat' : 'welcome';
          openInlineVoice('native', voiceUi.targetKey || fallbackTarget);
        }
        setVoiceInlineState(s);
      }
    };
    window.__agyVoiceRms = (level) => {
      const ov = window.__agyActiveVoiceOverride;
      if (ov && typeof ov.onRms === 'function') {
        ov.onRms(level);
        return;
      }
      if (voiceUi.open && voiceUi.status === 'listening') {
        applyVoiceWaveLevel(level);
      }
    };
    window.__agyVoiceAudioReady = async (mimeType = 'audio/wav', durationMs = 0) => {
      const ov = window.__agyActiveVoiceOverride;
      if (ov && typeof ov.onAudioReady === 'function') {
        await ov.onAudioReady(mimeType, durationMs);
        return;
      }
      if (voiceUi.finalizeTimerId) {
        clearTimeout(voiceUi.finalizeTimerId);
        voiceUi.finalizeTimerId = null;
      }
      if (!voiceUi.open) return;
      const sid = voiceUi.sessionId;
      setVoiceInlineState('recognizing');
      let audioB64 = '';
      try {
        audioB64 = String(window.AgyNative?.consumeLastVoiceAudioBase64?.() || '');
      } catch {
        audioB64 = '';
      }
      await transcribeAndCommitAudio(audioB64, mimeType, durationMs, sid);
    };
    window.__agyVoicePartial = (text) => {
      if (voiceUi.open || uiState.listening) {
        setVoicePartialText(text);
      }
    };
    window.__agyVoiceResult = (transcript) => {
      commitVoiceFinalText(transcript);
    };
    window.__agyVoiceError = (msg) => {
      const ov = window.__agyActiveVoiceOverride;
      if (ov && typeof ov.onError === 'function') {
        ov.onError(msg);
        return;
      }
      rollbackVoiceSegment();
      voiceUi.partialText = '';
      voiceUi.lastSegmentText = '';
      closeInlineVoiceUi();
      if (msg) showToast(String(msg), { type: 'error', duration: 2800 });
    };
  }

  async function startBrowserPcmVoice(targetKey) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('AudioContext unsupported');
    }
    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.45;
    const processor = audioCtx.createScriptProcessor(2048, 1, 1);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    const chunks = [];
    processor.onaudioprocess = (ev) => {
      if (!browserRec || !voiceUi.open || voiceUi.status !== 'listening') return;
      const ch = ev.inputBuffer.getChannelData(0);
      if (ch && ch.length) chunks.push(new Float32Array(ch));
    };

    source.connect(analyser);
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);

    openInlineVoice('web-pcm', targetKey);
    const timeData = new Uint8Array(analyser.fftSize);
    browserRec = {
      stream,
      audioCtx,
      analyser,
      source,
      processor,
      chunks,
      sampleRate: audioCtx.sampleRate || 48000,
      rafId: null,
    };

    const tickWave = () => {
      if (!browserRec || !voiceUi.open || voiceUi.status !== 'listening') return;
      analyser.getByteTimeDomainData(timeData);
      let sumSq = 0;
      for (let i = 0; i < timeData.length; i += 1) {
        const centered = (timeData[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / timeData.length);
      const level = Math.min(1, Math.max(0.14, Math.pow(rms * 4.4, 0.72)));
      applyVoiceWaveLevel(level);
      browserRec.rafId = requestAnimationFrame(tickWave);
    };
    browserRec.rafId = requestAnimationFrame(tickWave);
  }

  function startLegacyWebSpeechVoice(targetKey) {
    try {
      recognition = new SpeechCtor();
      recognition.lang = 'zh-CN';
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      let latestFinal = '';
      recognition.onstart = () => {
        openInlineVoice('web', targetKey);
      };
      recognition.onresult = (ev) => {
        let interim = '';
        let finalSeg = '';
        for (let i = 0; i < (ev.results?.length || 0); i += 1) {
          const r = ev.results[i];
          const txt = r?.[0]?.transcript || '';
          if (r.isFinal) finalSeg += txt;
          else interim += txt;
        }
        const combined = (finalSeg || interim).trim();
        if (finalSeg.trim()) latestFinal = finalSeg.trim();
        if (combined) setVoicePartialText(combined);
      };
      recognition.onerror = (ev) => {
        const code = String(ev?.error || '');
        rollbackVoiceSegment();
        voiceUi.partialText = '';
        voiceUi.lastSegmentText = '';
        closeInlineVoiceUi();
        const msgMap = {
          'not-allowed': '请允许麦克风权限后再使用语音输入',
          'service-not-allowed': '系统禁止了浏览器语音服务，请使用手机键盘语音听写',
          network: '当前网络无法连接浏览器内置语音服务，建议使用 AGY Android 客户端或本地语音识别',
          'no-speech': '没有听到声音，请靠近麦克风重试',
          'audio-capture': '未检测到可用麦克风设备',
        };
        if (code !== 'aborted') {
          showToast(msgMap[code] || `语音识别失败（${code || '未知错误'}），可使用系统键盘语音听写`, {
            type: 'error',
            duration: 3200,
          });
        }
      };
      recognition.onend = () => {
        const textToCommit = latestFinal || voiceUi.partialText;
        const wasOpen = voiceUi.open;
        if (wasOpen) {
          commitVoiceFinalText(textToCommit);
        } else {
          closeInlineVoiceUi();
        }
      };
      recognition.start();
    } catch {
      closeInlineVoiceUi();
      showToast('无法启动麦克风语音输入，请使用系统键盘语音听写', { type: 'error', duration: 2800 });
    }
  }

  function toggleVoiceInput(targetKey = 'chat') {
    if (voiceUi.open) {
      finishVoiceSession();
      return;
    }

    // 1. Prefer Native Android AudioRecord + 25fps Real RMS + Bridge Whisper STT
    if (typeof window !== 'undefined' && window.AgyNative && typeof window.AgyNative.startVoiceInput === 'function') {
      openInlineVoice('native', targetKey);
      try {
        window.AgyNative.startVoiceInput();
      } catch {
        closeInlineVoiceUi();
        showToast('无法调起手机麦克风录音，请检查录音权限', { type: 'error', duration: 3000 });
      }
      return;
    }

    // 2. Desktop/Mobile Web: Prefer getUserMedia + AnalyserNode live RMS + 16kHz WAV -> /api/voice/transcribe
    if (hasMicCapture) {
      startBrowserPcmVoice(targetKey).catch((err) => {
        closeInlineVoiceUi();
        const name = String(err?.name || '');
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          showToast('请允许浏览器使用麦克风权限', { type: 'error', duration: 3000 });
        } else if (SpeechCtor) {
          startLegacyWebSpeechVoice(targetKey);
        } else {
          showToast('未检测到可用麦克风，请检查系统音频输入设置', { type: 'error', duration: 3000 });
        }
      });
      return;
    }

    // 3. Legacy Web Speech API fallback
    if (SpeechCtor) {
      startLegacyWebSpeechVoice(targetKey);
      return;
    }

    showToast('当前环境不支持麦克风录音，请使用 AGY Android 客户端或桌面浏览器', { type: 'error', duration: 3200 });
  }

  function clearOptimisticRunning(cid) {
    uiState.optimisticRunningConvIds.delete(cid);
    const t = uiState.optimisticRunTimers.get(cid);
    if (t) {
      clearTimeout(t);
      uiState.optimisticRunTimers.delete(cid);
    }
  }

  function markOptimisticRunning(cid) {
    clearOptimisticRunning(cid);
    uiState.optimisticRunningConvIds.add(cid);
    const timer = setTimeout(() => {
      uiState.optimisticRunTimers.delete(cid);
      if (uiState.optimisticRunningConvIds.delete(cid)) {
        syncSendReadyState();
        render(store.getState());
      }
    }, 8000);
    uiState.optimisticRunTimers.set(cid, timer);
  }

  async function stopCurrentConversation(cid) {
    if (!cid || uiState.stoppingConvIds.has(cid)) return;
    uiState.stoppingConvIds.add(cid);
    clearOptimisticRunning(cid);
    syncSendReadyState();
    render(store.getState());
    triggerHaptic();
    try {
      const res = await api.stopConversation(cid);
      const msg =
        res?.message ||
        (res?.method === 'bridge' || res?.method === 'desktop'
          ? '已向桌面端发送停止指令'
          : '已发送停止指令');
      showToast(msg, { type: 'success', duration: 2400 });
      await Promise.allSettled([
        actions.reloadActiveConversation(true),
        actions.refreshConversations(),
      ]);
    } catch (err) {
      uiState.stoppingConvIds.delete(cid);
      showToast(err?.message || '停止生成失败', { type: 'error' });
    } finally {
      syncSendReadyState();
      render(store.getState());
    }
  }

  async function dispatchOptimisticMessage(cid, pendingEntry) {
    const st = store.getState();
    pendingEntry.status = 'sending';
    pendingEntry.errorMsg = '';
    markOptimisticRunning(cid);
    syncSendReadyState();
    render(store.getState());
    requestAnimationFrame(() => {
      timelineEl.scrollTo({ top: timelineEl.scrollHeight, behavior: 'smooth' });
    });

    try {
      await api.sendMessage(cid, {
        prompt: pendingEntry.prompt,
        model: pendingEntry.model || st.composerModel || undefined,
        attachments: serializeWireAttachments(pendingEntry.attachments),
      });
      actions.reloadActiveConversation(true);
    } catch (err) {
      clearOptimisticRunning(cid);
      pendingEntry.status = 'error';
      pendingEntry.errorMsg = err?.message || '发送失败';
      syncSendReadyState();
      render(store.getState());
      showToast(pendingEntry.errorMsg, { type: 'error' });
    }
  }

  async function sendCurrentMessage() {
    if (uiState.sending) return;
    const st = store.getState();
    const cid = st.activeConversationId;
    if (!cid) return;
    const prompt = composerInput.value.trim();
    if (!prompt && uiState.attachments.length === 0) return;

    cancelActivePolish('chat');
    const attachments = [...uiState.attachments];
    const effectivePrompt = prompt || `请查看我上传的附件：${attachments.map((a) => a.name).join('、')}`;

    // Optimistic append & instant clear
    const list = uiState.pendingByConv.get(cid) || [];
    const entry = {
      localId: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      prompt: effectivePrompt,
      attachments,
      model: st.composerModel || '',
      status: 'sending',
      errorMsg: '',
    };
    list.push(entry);
    uiState.pendingByConv.set(cid, list);

    composerInput.value = '';
    saveDraft(cid, '');
    autoResizeTextarea(composerInput, 26);
    uiState.attachments = [];
    renderAttachments();
    triggerHaptic();

    uiState.sending = true;
    syncSendReadyState();
    try {
      await dispatchOptimisticMessage(cid, entry);
    } finally {
      uiState.sending = false;
      syncSendReadyState();
    }
  }

  const chatComposerCard = el(
    'div',
    { className: 'composer-card' },
    fileInput,
    attachRow,
    chatPolishBar.barEl,
    composerInput,
    el(
      'div',
      { className: 'composer-bar' },
      el('div', { className: 'composer-tools' }, attachBtn, chatVoiceDirectPill),
      el('div', { className: 'composer-right' }, modelChipBtn, chatVoiceControl.wrapEl, stopBtn, sendBtn)
    )
  );
  wireClipboardAndDrop({ inputEl: composerInput, cardEl: chatComposerCard, targetKey: 'chat' });

  const composerWrap = el(
    'div',
    { className: 'composer-wrap' },
    chatComposerCard
  );

  const timelineStage = el('div', { className: 'chat-timeline-stage' }, timelineEl, scrollBottomBtn);

  detailWrap.appendChild(headerEl);
  detailWrap.appendChild(subbarHost);
  detailWrap.appendChild(warroomHost);
  detailWrap.appendChild(timelineStage);
  detailWrap.appendChild(composerWrap);

  root.appendChild(mobileListWrap);
  root.appendChild(detailWrap);

  function openSubagentsModal(subagents) {
    let close = () => {};
    const list = el('div', { className: 'list-card' });
    for (const sub of subagents) {
      const running = isRunningState(sub.runState);
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'list-item',
            onClick: () => {
              close();
              actions.selectConversation(sub.id);
            },
          },
          el(
            'div',
            { className: 'list-item-left' },
            el('span', { className: running ? 'status-dot is-pulse' : 'status-dot is-live' }),
            el(
              'div',
              { className: 'col-gap', style: { gap: '2px', minWidth: '0' } },
              el('span', { className: 'list-item-name', text: sub.title || sub.role || sub.id }),
              el('span', {
                className: 'list-item-meta',
                text: `${sub.role ? `${sub.role} · ` : ''}${running ? '运行中' : '已完成'}${sub.stepCount ? ` · ${sub.stepCount} 步` : ''}`,
              })
            )
          ),
          createIcon('chevronRight', 15)
        )
      );
    }
    close = openOverlay({ kind: 'modal', title: `关联子代理 (${subagents.length})`, body: list });
  }

  function renderTimelineItemNode(item, cid) {
    const stNow = store.getState();
    const convProjectId =
      stNow.activeConversation?.conversation?.projectId ||
      stNow.filterProjectId ||
      stNow.projects?.[0]?.id ||
      '';

    if (item.kind === 'load-older') {
      return el(
        'div',
        { className: 'load-older-wrap' },
        el(
          'button',
          {
            type: 'button',
            className: 'load-older-btn',
            disabled: Boolean(item.loading),
            onClick: async () => {
              uiState.preserveScrollBottomDist = timelineEl.scrollHeight - timelineEl.scrollTop;
              const ok = await actions.loadOlderMessages?.(cid);
              if (!ok) uiState.preserveScrollBottomDist = null;
            },
          },
          createIcon('chevronUp', 13),
          el('span', { text: item.loading ? '正在加载更早消息…' : '加载更早消息' })
        )
      );
    }

    if (item.kind === 'checkpoint') {
      return el(
        'div',
        { className: 'timeline-checkpoint', role: 'separator' },
        el('span', { text: '已自动压缩较早上下文' })
      );
    }

    if (item.kind === 'user') {
      const parsed = parseUserMessageAttachments(item.step.content || '');
      const attGrid = renderMessageAttachments(parsed.attachments, convProjectId);
      const children = [];
      if (parsed.text) {
        children.push(el('div', { className: 'msg-user-bubble', text: parsed.text }));
      }
      if (attGrid) {
        children.push(attGrid);
      }
      if (children.length === 0) {
        children.push(el('div', { className: 'msg-user-bubble', text: item.step.content || '' }));
      }
      return el('div', { className: 'msg-user-wrap' }, children);
    }

    if (item.kind === 'pending') {
      const p = item.pending;
      const isErr = p.status === 'error';
      const attGrid = renderMessageAttachments(p.attachments, convProjectId);
      return el(
        'div',
        { className: 'msg-user-wrap' },
        el('div', { className: isErr ? 'msg-user-bubble' : 'msg-user-bubble is-sending', text: p.prompt }),
        attGrid,
        el(
          'div',
          { className: isErr ? 'msg-pending-meta is-error' : 'msg-pending-meta' },
          el('span', { text: isErr ? p.errorMsg || '发送失败' : '发送中…' }),
          isErr
            ? el('button', {
                type: 'button',
                className: 'msg-retry-btn',
                text: '重试',
                onClick: () => dispatchOptimisticMessage(cid, p),
              })
            : null,
          isErr
            ? el('button', {
                type: 'button',
                className: 'msg-retry-btn',
                style: { color: 'var(--ink-muted)' },
                text: '移除',
                onClick: () => {
                  const arr = (uiState.pendingByConv.get(cid) || []).filter((x) => x.localId !== p.localId);
                  uiState.pendingByConv.set(cid, arr);
                  render(store.getState());
                },
              })
            : null
        )
      );
    }

    if (item.kind === 'running') {
      return el(
        'div',
        { className: 'running-banner' },
        el('span', { className: 'status-dot is-pulse' }),
        el('span', { text: item.cancelling ? '正在停止生成…' : 'Antigravity 正在思考与执行中…' }),
        el(
          'button',
          {
            type: 'button',
            className: 'running-stop-btn',
            disabled: Boolean(item.cancelling),
            onClick: () => stopCurrentConversation(cid),
          },
          createIcon('stop', 10),
          el('span', { text: item.cancelling ? '停止中' : '停止' })
        )
      );
    }

    if (item.kind === 'system') {
      const step = item.step;
      const sKey = `sys-${step.stepIndex ?? 0}`;
      const isOpen = uiState.openTools.has(sKey);
      const text = String(step.content || '').trim();
      const preview = text.replace(/\s+/g, ' ').slice(0, 64);

      const outputEl = el('pre', {
        className: 'exec-step-output',
        style: isOpen ? {} : { display: 'none' },
        text,
      });
      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isOpen ? 'chevronDown' : 'chevronRight', 13));

      const toggleBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const nowOpen = !uiState.openTools.has(sKey);
            if (nowOpen) uiState.openTools.add(sKey);
            else uiState.openTools.delete(sKey);
            outputEl.style.display = nowOpen ? 'block' : 'none';
            clear(chevWrap);
            chevWrap.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        createIcon('info', 13),
        el('span', { className: 'spine-label', text: `系统提示 · ${preview}` })
      );

      return el('div', { className: 'msg-assistant' }, el('div', { className: 'spine-block' }, toggleBtn, outputEl));
    }

    // Grouped consecutive GENERIC / tool-only execution steps on whisper-thin 1.5px Execution Spine
    if (item.kind === 'exec-group') {
      const gKey = item.key;
      const isGroupOpen = uiState.openExecGroups.has(gKey);
      const statusSuffix = item.hasRunning ? '执行中' : item.hasError ? '含异常' : '全部完成';
      const summaryLabel = `已执行 ${item.count} 步操作 · ${statusSuffix}`;
      const dotCls = item.hasRunning
        ? 'status-dot is-pulse'
        : item.hasError
        ? 'status-dot is-danger'
        : 'status-dot is-live';

      const stepsListEl = el('div', {
        className: 'exec-steps-list',
        style: isGroupOpen ? {} : { display: 'none' },
      });

      item.steps.forEach((step) => {
        const sIdx = step.stepIndex ?? 0;
        const tools = Array.isArray(step.toolCalls) && step.toolCalls.length > 0 ? step.toolCalls : null;
        if (tools) {
          tools.forEach((tc, tIdx) => {
            const tKey = `t-${sIdx}-${tIdx}`;
            const open = uiState.openTools.has(tKey);
            const exitCode = tc.exitCode ?? step.exitCode;
            const tDot =
              exitCode === 0
                ? 'status-dot is-live'
                : typeof exitCode === 'number' && exitCode !== 0
                ? 'status-dot is-danger'
                : tc.status === 'running'
                ? 'status-dot is-pulse'
                : 'status-dot';
            const outEl = el('pre', {
              className: 'exec-step-output',
              style: open ? {} : { display: 'none' },
              text: formatToolPayload(tc),
            });
            const rowBtn = el(
              'button',
              {
                type: 'button',
                className: 'exec-step-head',
                onClick: () => {
                  const now = !uiState.openTools.has(tKey);
                  if (now) uiState.openTools.add(tKey);
                  else uiState.openTools.delete(tKey);
                  outEl.style.display = now ? 'block' : 'none';
                },
              },
              el(
                'span',
                { className: 'exec-step-left' },
                el('span', { className: tDot }),
                createIcon('terminal', 12),
                el('span', { className: 'exec-step-name', text: tc.summary || tc.name || tc.tool || '工具调用' })
              ),
              el('span', { className: 'muted-sm', text: typeof exitCode === 'number' ? `exit ${exitCode}` : '详情' })
            );
            stepsListEl.appendChild(el('div', { className: 'exec-step-item' }, rowBtn, outEl));
          });
        } else {
          const text = String(step.content || '').trim();
          const tKey = `g-${sIdx}`;
          const open = uiState.openTools.has(tKey);
          const exitCode = step.exitCode;
          const tDot =
            exitCode === 0
              ? 'status-dot is-live'
              : typeof exitCode === 'number' && exitCode !== 0
              ? 'status-dot is-danger'
              : 'status-dot';
          const outEl = el('pre', {
            className: 'exec-step-output',
            style: open ? {} : { display: 'none' },
            text,
          });
          const preview = text.replace(/\s+/g, ' ').slice(0, 62);
          const rowBtn = el(
            'button',
            {
              type: 'button',
              className: 'exec-step-head',
              onClick: () => {
                const now = !uiState.openTools.has(tKey);
                if (now) uiState.openTools.add(tKey);
                else uiState.openTools.delete(tKey);
                outEl.style.display = now ? 'block' : 'none';
              },
            },
            el(
              'span',
              { className: 'exec-step-left' },
              el('span', { className: tDot }),
              createIcon('terminal', 12),
              el('span', { className: 'exec-step-name', text: preview || '执行输出' })
            ),
            el('span', { className: 'muted-sm', text: typeof exitCode === 'number' ? `exit ${exitCode}` : '展开' })
          );
          stepsListEl.appendChild(el('div', { className: 'exec-step-item' }, rowBtn, outEl));
        }
      });

      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isGroupOpen ? 'chevronDown' : 'chevronRight', 13));
      const groupBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const nowOpen = !uiState.openExecGroups.has(gKey);
            if (nowOpen) uiState.openExecGroups.add(gKey);
            else uiState.openExecGroups.delete(gKey);
            stepsListEl.style.display = nowOpen ? 'flex' : 'none';
            clear(chevWrap);
            chevWrap.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        el('span', { className: dotCls }),
        el('span', { className: 'spine-label', text: summaryLabel })
      );

      return el('div', { className: 'msg-assistant' }, el('div', { className: 'spine-block' }, groupBtn, stepsListEl));
    }

    // 3-Level Nested Process Fold for Loaded Older Messages
    if (item.kind === 'process-fold') {
      const fKey = item.key;
      const isFoldOpen = uiState.openProcessFolds.has(fKey);
      const summaryParts = [];
      if (item.thinkingCount > 0) summaryParts.push(`${item.thinkingCount} 段思考`);
      if (item.toolCount > 0) summaryParts.push(`${item.toolCount} 次工具操作`);
      if (item.noteCount > 0) summaryParts.push(`${item.noteCount} 条过程记录`);
      const foldLabel = `过程缩放 · ${summaryParts.join(' · ') || '过程详情'}`;
      const dotCls = item.hasError ? 'status-dot is-danger' : 'status-dot is-live';

      const entriesListEl = el('div', {
        className: 'exec-steps-list',
        style: isFoldOpen ? {} : { display: 'none' },
      });

      const makeToolDot = (code, status) => {
        if (code === 0) return 'status-dot is-live';
        if (typeof code === 'number' && code !== 0) return 'status-dot is-danger';
        if (status === 'running') return 'status-dot is-pulse';
        return 'status-dot';
      };

      const appendExpandableRow = ({ eKey, iconName, dotClass, titleText, metaText, buildBody, onToggle }) => {
        const isEntryOpen = uiState.openTools.has(eKey);
        const bodyContainer = buildBody(isEntryOpen);
        const chev = el('span', { className: 'row-gap' }, createIcon(isEntryOpen ? 'chevronDown' : 'chevronRight', 11));
        const rowBtn = el(
          'button',
          {
            type: 'button',
            className: 'exec-step-head',
            onClick: () => {
              const nowOpen = !uiState.openTools.has(eKey);
              if (nowOpen) uiState.openTools.add(eKey);
              else uiState.openTools.delete(eKey);
              bodyContainer.style.display = nowOpen ? 'flex' : 'none';
              clear(chev);
              chev.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 11));
              if (typeof onToggle === 'function') {
                onToggle(nowOpen);
              }
            },
          },
          el(
            'span',
            { className: 'exec-step-left' },
            chev,
            dotClass ? el('span', { className: dotClass }) : null,
            createIcon(iconName, 12),
            el('span', { className: 'exec-step-name', text: titleText })
          ),
          el('span', { className: 'muted-sm', text: metaText })
        );
        entriesListEl.appendChild(el('div', { className: 'exec-step-item' }, rowBtn, bodyContainer));
      };

      for (const entry of item.entries || []) {
        const s = entry.step || {};
        if (entry.kind === 'thinking') {
          const sIdx = s.stepIndex ?? 0;
          const hasZh = Boolean(s.thinkingZh && String(s.thinkingZh).trim());
          const hasRaw = Boolean(s.thinking && String(s.thinking).trim());
          const rawIsChinese = !hasZh && hasRaw && isLikelyChinese(s.thinking);
          const reqKey = `${cid}:${sIdx}`;
          const retryingRow = uiState.retryingThinkingKeys.has(`t-${sIdx}`);
          const translateRequested = Boolean(
            uiState.requestedTranslateKeys.has(reqKey) || s.thinkingTranslating === true || retryingRow
          );
          const seenAt = uiState.thinkingFirstSeenAt.get(reqKey);
          const timedOutRow = Boolean(translateRequested && seenAt && Date.now() - seenAt >= 15_000);
          const translateFailedRow = Boolean(
            !hasZh && !rawIsChinese && !retryingRow && !translateRequested && s.thinkingTranslateError
          ) || Boolean(!hasZh && !rawIsChinese && !retryingRow && timedOutRow);
          const previewRaw = (hasZh ? s.thinkingZh : s.thinking || '').replace(/\s+/g, ' ').trim();
          const short = previewRaw.slice(0, 36);
          const titleText =
            hasZh || rawIsChinese
              ? short
                ? `思考过程 · ${short}${previewRaw.length > 36 ? '…' : ''}`
                : '思考过程'
              : '思考过程';
          const metaText = hasZh
            ? '中文译文'
            : rawIsChinese
            ? '思考'
            : translateRequested
            ? '翻译中…'
            : translateFailedRow
            ? '译文暂缺'
            : '展开翻译';

          appendExpandableRow({
            eKey: entry.key,
            iconName: 'info',
            dotClass: '',
            titleText,
            metaText,
            onToggle: (nowOpen) => {
              if (nowOpen && !hasZh && !rawIsChinese && hasRaw) {
                requestLazyThinkingTranslation(cid, s, { force: Boolean(s.thinkingTranslateError) });
              }
            },
            buildBody: (openNow) => {
              let showRaw = uiState.showOriginalThinking.has(entry.key);
              const bodyDiv = el('div', {
                className:
                  hasZh || rawIsChinese || (showRaw && hasRaw)
                    ? 'spine-thinking-body'
                    : 'spine-thinking-placeholder',
                text: hasZh
                  ? showRaw && hasRaw
                    ? s.thinking
                    : s.thinkingZh
                  : rawIsChinese
                  ? s.thinking
                  : showRaw && hasRaw
                  ? s.thinking
                  : translateFailedRow
                  ? '思考过程译文暂缺，可点击「重试翻译」或「看原文」。'
                  : translateRequested
                  ? '正在将英文思考过程按需翻译为简体中文…'
                  : '展开后将按需翻译为简体中文…',
              });
              const box = el(
                'div',
                {
                  className: 'process-fold-subbox',
                  style: openNow ? {} : { display: 'none' },
                },
                bodyDiv
              );
              const actionNodes = [];
              if (hasZh && hasRaw) {
                const langSwitch = el('button', {
                  type: 'button',
                  className: 'spine-lang-btn',
                  text: showRaw ? '中文' : '原文',
                  onClick: (ev) => {
                    ev.stopPropagation();
                    if (uiState.showOriginalThinking.has(entry.key)) {
                      uiState.showOriginalThinking.delete(entry.key);
                      showRaw = false;
                    } else {
                      uiState.showOriginalThinking.add(entry.key);
                      showRaw = true;
                    }
                    langSwitch.textContent = showRaw ? '中文' : '原文';
                    bodyDiv.textContent = showRaw ? s.thinking : s.thinkingZh || s.thinking || '';
                  },
                });
                actionNodes.push(langSwitch);
              } else if (!hasZh && !rawIsChinese && hasRaw) {
                const rawBtn = el('button', {
                  type: 'button',
                  className: 'spine-lang-btn',
                  text: showRaw ? '译文态' : '看原文',
                  onClick: (ev) => {
                    ev.stopPropagation();
                    if (uiState.showOriginalThinking.has(entry.key)) {
                      uiState.showOriginalThinking.delete(entry.key);
                      showRaw = false;
                    } else {
                      uiState.showOriginalThinking.add(entry.key);
                      showRaw = true;
                    }
                    rawBtn.textContent = showRaw ? '译文态' : '看原文';
                    bodyDiv.className = showRaw ? 'spine-thinking-body' : 'spine-thinking-placeholder';
                    bodyDiv.textContent = showRaw
                      ? s.thinking
                      : translateFailedRow
                      ? '思考过程译文暂缺，可点击「重试翻译」或「看原文」。'
                      : translateRequested
                      ? '正在将英文思考过程按需翻译为简体中文…'
                      : '展开后将按需翻译为简体中文…';
                  },
                });
                actionNodes.push(rawBtn);
                if (translateFailedRow || retryingRow) {
                  actionNodes.push(
                    el('button', {
                      type: 'button',
                      className: 'spine-retry-btn',
                      disabled: retryingRow,
                      text: retryingRow ? '翻译中…' : '重试翻译',
                      onClick: (ev) => {
                        ev.stopPropagation();
                        requestLazyThinkingTranslation(cid, s, { force: true });
                      },
                    })
                  );
                }
              }
              if (actionNodes.length > 0) {
                box.appendChild(el('div', { className: 'process-fold-actions' }, ...actionNodes));
              }
              return box;
            },
          });
        } else if (entry.kind === 'exec-group') {
          const ops = Array.isArray(entry.ops) ? entry.ops : [];
          const onlyTools = ops.length > 0 && ops.every((op) => op.kind === 'tool');
          const toolNames = Array.from(
            new Set(
              ops
                .map((op) => (op.tool ? op.tool.name || op.tool.tool || '' : ''))
                .filter(Boolean)
            )
          ).slice(0, 3);
          const label = onlyTools
            ? `调用了 ${entry.count || ops.length} 个工具${toolNames.length ? ` · ${toolNames.join(', ')}` : ''}`
            : `已执行 ${entry.count || ops.length} 步操作`;
          appendExpandableRow({
            eKey: entry.key,
            iconName: 'terminal',
            dotClass: entry.hasError ? 'status-dot is-danger' : 'status-dot is-live',
            titleText: label,
            metaText: entry.hasError ? '含异常' : '全部完成',
            buildBody: (openNow) => {
              const box = el('div', {
                className: 'process-fold-subbox',
                style: openNow ? {} : { display: 'none' },
              });
              for (const op of ops) {
                const st = op.step || {};
                if (op.kind === 'tool') {
                  const tc = op.tool || {};
                  const code = tc.exitCode ?? st.exitCode;
                  const tName = tc.summary || tc.name || tc.tool || '工具调用';
                  box.appendChild(
                    el(
                      'div',
                      { className: 'exec-step-item' },
                      el(
                        'div',
                        { className: 'exec-step-head' },
                        el(
                          'span',
                          { className: 'exec-step-left' },
                          el('span', { className: makeToolDot(code, tc.status) }),
                          el('span', { className: 'exec-step-name', text: tName })
                        ),
                        el('span', { className: 'muted-sm', text: typeof code === 'number' ? `exit ${code}` : '完成' })
                      ),
                      el('pre', { className: 'exec-step-output', text: formatToolPayload(tc) })
                    )
                  );
                } else {
                  const rawText = String(st.content || '').trim();
                  box.appendChild(
                    el(
                      'div',
                      { className: 'exec-step-item' },
                      el(
                        'div',
                        { className: 'exec-step-head' },
                        el(
                          'span',
                          { className: 'exec-step-left' },
                          el('span', { className: makeToolDot(st.exitCode, st.status) }),
                          el('span', {
                            className: 'exec-step-name',
                            text: rawText.replace(/\s+/g, ' ').slice(0, 48) || '执行输出',
                          })
                        ),
                        el('span', {
                          className: 'muted-sm',
                          text: typeof st.exitCode === 'number' ? `exit ${st.exitCode}` : '完成',
                        })
                      ),
                      el('pre', { className: 'exec-step-output', text: rawText || '无详细输出' })
                    )
                  );
                }
              }
              return box;
            },
          });
        } else if (entry.kind === 'tool') {
          const tc = entry.tool || {};
          const exitCode = tc.exitCode ?? s.exitCode;
          const label = tc.summary || tc.name || tc.tool || '工具调用';
          appendExpandableRow({
            eKey: entry.key,
            iconName: 'terminal',
            dotClass: makeToolDot(exitCode, tc.status),
            titleText: label,
            metaText: typeof exitCode === 'number' ? `exit ${exitCode}` : '展开内容',
            buildBody: (openNow) =>
              el(
                'div',
                { className: 'process-fold-subbox', style: openNow ? {} : { display: 'none' } },
                el('pre', { className: 'exec-step-output', text: formatToolPayload(tc) })
              ),
          });
        } else if (entry.kind === 'exec') {
          const rawText = String(s.content || '').trim();
          const preview = rawText.replace(/\s+/g, ' ').slice(0, 48);
          appendExpandableRow({
            eKey: entry.key,
            iconName: 'terminal',
            dotClass: makeToolDot(s.exitCode, s.status),
            titleText: preview || '执行输出',
            metaText: typeof s.exitCode === 'number' ? `exit ${s.exitCode}` : '展开内容',
            buildBody: (openNow) =>
              el(
                'div',
                { className: 'process-fold-subbox', style: openNow ? {} : { display: 'none' } },
                el('pre', { className: 'exec-step-output', text: rawText || '无详细输出' })
              ),
          });
        } else {
          const rawText = String(s.content || '').trim();
          const preview = rawText.replace(/\s+/g, ' ').slice(0, 48);
          const prefix = entry.kind === 'system' ? '系统 · ' : '过程 · ';
          appendExpandableRow({
            eKey: entry.key,
            iconName: entry.kind === 'system' ? 'info' : 'chat',
            dotClass: '',
            titleText: `${prefix}${preview}${rawText.length > 48 ? '…' : ''}`,
            metaText: '详情',
            buildBody: (openNow) =>
              el(
                'div',
                { className: 'process-fold-subbox', style: openNow ? {} : { display: 'none' } },
                el('pre', { className: 'exec-step-output', text: rawText })
              ),
          });
        }
      }

      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isFoldOpen ? 'chevronDown' : 'chevronRight', 13));
      const foldBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const nowOpen = !uiState.openProcessFolds.has(fKey);
            if (nowOpen) uiState.openProcessFolds.add(fKey);
            else uiState.openProcessFolds.delete(fKey);
            entriesListEl.style.display = nowOpen ? 'flex' : 'none';
            clear(chevWrap);
            chevWrap.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        el('span', { className: dotCls }),
        el('span', { className: 'spine-label', text: foldLabel })
      );

      return el('div', { className: 'msg-assistant' }, el('div', { className: 'spine-block process-fold' }, foldBtn, entriesListEl));
    }

    // Assistant prose + optional thinking + optional inline toolCalls
    const step = item.step;
    const idx = step.stepIndex ?? 0;
    const blocks = [];

    const metaParts = [];
    if (step.model) metaParts.push(step.model);
    if (step.createdAt) metaParts.push(formatRelativeTime(step.createdAt));
    if (metaParts.length > 0) {
      blocks.push(el('div', { className: 'msg-meta-row', text: metaParts.join(' · ') }));
    }

    // Thinking disclosure on 1.5px Execution Spine — auto-open latest, Chinese-first with translation state
    const hasZh = Boolean(step.thinkingZh && String(step.thinkingZh).trim());
    const hasRaw = Boolean(step.thinking && String(step.thinking).trim());
    if (!item.hideProcessDetails && (hasZh || hasRaw)) {
      const thinkKey = `t-${idx}`;
      const rawIsChinese = !hasZh && hasRaw && isLikelyChinese(step.thinking);
      const isOpen = uiState.openThinking.has(thinkKey);
      const showRaw = uiState.showOriginalThinking.has(thinkKey);
      const retrying = Boolean(item.retryingTranslate);
      const translateRequested = Boolean(
        item.translateRequested || uiState.requestedTranslateKeys.has(`${cid}:${idx}`) || step.thinkingTranslating === true || retrying
      );
      const translateFailed = Boolean(
        !hasZh &&
          !rawIsChinese &&
          !retrying &&
          !translateRequested &&
          Boolean(step.thinkingTranslateError)
      ) || Boolean(!hasZh && !rawIsChinese && !retrying && translateRequested && item.translateTimedOut);

      const getHeadTitle = (openNow, rawNow) => {
        if (hasZh) {
          if (openNow) return rawNow ? '思考过程 · 英文原文' : '思考过程 · 中文译文';
          const preview = String(step.thinkingZh).replace(/\s+/g, ' ').trim();
          const short = preview.slice(0, 28);
          return short ? `思考过程 · ${short}${preview.length > 28 ? '…' : ''}` : '思考过程';
        }
        if (rawIsChinese) {
          if (openNow) return '思考过程';
          const preview = String(step.thinking).replace(/\s+/g, ' ').trim();
          const short = preview.slice(0, 28);
          return short ? `思考过程 · ${short}${preview.length > 28 ? '…' : ''}` : '思考过程';
        }
        if (translateFailed) return '思考过程 · 译文暂缺';
        if (translateRequested) return '思考过程 · 正在翻译为中文…';
        return '思考过程 · 点击展开翻译';
      };

      const bodyEl = el('div', { style: isOpen ? {} : { display: 'none' } });
      const syncBodyContent = (rawNow) => {
        if (hasZh) {
          bodyEl.className = 'spine-thinking-body';
          bodyEl.textContent = rawNow ? (step.thinking || step.thinkingZh) : step.thinkingZh;
        } else if (rawIsChinese) {
          bodyEl.className = 'spine-thinking-body';
          bodyEl.textContent = step.thinking;
        } else if (rawNow) {
          bodyEl.className = 'spine-thinking-body';
          bodyEl.textContent = step.thinking;
        } else if (translateFailed) {
          bodyEl.className = 'spine-thinking-placeholder';
          bodyEl.textContent = '思考过程译文暂缺，可点击「重试翻译」或「看原文」。';
        } else if (translateRequested) {
          bodyEl.className = 'spine-thinking-placeholder';
          bodyEl.textContent = '正在将英文思考过程按需翻译为简体中文…';
        } else {
          bodyEl.className = 'spine-thinking-placeholder';
          bodyEl.textContent = '展开后将按需翻译为简体中文…';
        }
      };
      syncBodyContent(showRaw);

      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isOpen ? 'chevronDown' : 'chevronRight', 13));
      const headLabel = el('span', {
        className: 'spine-label',
        text: getHeadTitle(isOpen, showRaw),
      });

      const headActions = el('div', { className: 'spine-head-actions' });

      let langBtn = null;
      if (hasZh && hasRaw) {
        langBtn = el('button', {
          type: 'button',
          className: 'spine-lang-btn',
          style: isOpen ? {} : { display: 'none' },
          text: showRaw ? '中文' : '原文',
          title: showRaw ? '切换中文译文' : '查看英文原文',
          onClick: () => {
            if (uiState.showOriginalThinking.has(thinkKey)) {
              uiState.showOriginalThinking.delete(thinkKey);
              langBtn.textContent = '原文';
              headLabel.textContent = getHeadTitle(true, false);
              syncBodyContent(false);
            } else {
              uiState.showOriginalThinking.add(thinkKey);
              langBtn.textContent = '中文';
              headLabel.textContent = getHeadTitle(true, true);
              syncBodyContent(true);
            }
          },
        });
        headActions.appendChild(langBtn);
      } else if (!hasZh && !rawIsChinese && hasRaw) {
        langBtn = el('button', {
          type: 'button',
          className: 'spine-lang-btn',
          style: isOpen ? {} : { display: 'none' },
          text: showRaw ? '译文态' : '看原文',
          title: showRaw ? '切回中文翻译提示' : '查看英文原文',
          onClick: () => {
            if (uiState.showOriginalThinking.has(thinkKey)) {
              uiState.showOriginalThinking.delete(thinkKey);
              langBtn.textContent = '看原文';
              syncBodyContent(false);
            } else {
              uiState.showOriginalThinking.add(thinkKey);
              langBtn.textContent = '译文态';
              syncBodyContent(true);
            }
          },
        });
        headActions.appendChild(langBtn);

        if (translateFailed || retrying) {
          const retryBtn = el('button', {
            type: 'button',
            className: 'spine-retry-btn',
            disabled: retrying,
            text: retrying ? '翻译中…' : '重试翻译',
            onClick: async (ev) => {
              ev.stopPropagation();
              await requestLazyThinkingTranslation(cid, step, { force: true });
            },
          });
          headActions.appendChild(retryBtn);
        }
      }

      const toggleBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const nowOpen = !uiState.openThinking.has(thinkKey);
            if (nowOpen) {
              uiState.openThinking.add(thinkKey);
              uiState.closedThinking.delete(thinkKey);
              if (!hasZh && !rawIsChinese && hasRaw) {
                requestLazyThinkingTranslation(cid, step);
              }
            } else {
              uiState.openThinking.delete(thinkKey);
              uiState.closedThinking.add(thinkKey);
            }
            bodyEl.style.display = nowOpen ? 'block' : 'none';
            if (langBtn) langBtn.style.display = nowOpen ? 'inline-flex' : 'none';
            const curRaw = uiState.showOriginalThinking.has(thinkKey);
            headLabel.textContent = getHeadTitle(nowOpen, curRaw);
            clear(chevWrap);
            chevWrap.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        headLabel
      );

      blocks.push(
        el(
          'div',
          { className: 'spine-block' },
          el('div', { className: 'spine-head' }, toggleBtn, headActions.childNodes.length > 0 ? headActions : null),
          bodyEl
        )
      );
    }

    // Inline tool calls on Execution Spine
    if (!item.hideProcessDetails && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
      const inlineKey = `inline-tools-${idx}`;
      const isOpen = uiState.openExecGroups.has(inlineKey);
      const listEl = el('div', { className: 'exec-steps-list', style: isOpen ? {} : { display: 'none' } });

      step.toolCalls.forEach((tc, tIdx) => {
        const tKey = `it-${idx}-${tIdx}`;
        const tOpen = uiState.openTools.has(tKey);
        const exitCode = tc.exitCode ?? step.exitCode;
        const dotCls =
          exitCode === 0
            ? 'status-dot is-live'
            : typeof exitCode === 'number' && exitCode !== 0
            ? 'status-dot is-danger'
            : tc.status === 'running'
            ? 'status-dot is-pulse'
            : 'status-dot';
        const outEl = el('pre', {
          className: 'exec-step-output',
          style: tOpen ? {} : { display: 'none' },
          text: formatToolPayload(tc),
        });
        const rowBtn = el(
          'button',
          {
            type: 'button',
            className: 'exec-step-head',
            onClick: () => {
              const now = !uiState.openTools.has(tKey);
              if (now) uiState.openTools.add(tKey);
              else uiState.openTools.delete(tKey);
              outEl.style.display = now ? 'block' : 'none';
            },
          },
          el(
            'span',
            { className: 'exec-step-left' },
            el('span', { className: dotCls }),
            createIcon('terminal', 12),
            el('span', { className: 'exec-step-name', text: tc.summary || tc.name || tc.tool || '工具调用' })
          ),
          el('span', { className: 'muted-sm', text: typeof exitCode === 'number' ? `exit ${exitCode}` : '详情' })
        );
        listEl.appendChild(el('div', { className: 'exec-step-item' }, rowBtn, outEl));
      });

      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isOpen ? 'chevronDown' : 'chevronRight', 13));
      const toggleBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const now = !uiState.openExecGroups.has(inlineKey);
            if (now) uiState.openExecGroups.add(inlineKey);
            else uiState.openExecGroups.delete(inlineKey);
            listEl.style.display = now ? 'flex' : 'none';
            clear(chevWrap);
            chevWrap.appendChild(createIcon(now ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        createIcon('terminal', 12),
        el('span', { className: 'spine-label', text: `调用了 ${step.toolCalls.length} 个工具` })
      );
      blocks.push(el('div', { className: 'spine-block' }, toggleBtn, listEl));
    }

    // Markdown prose + subtle Copy reply action
    if (step.content && String(step.content).trim()) {
      const mdWrap = el('div', { className: 'md-body' });
      mdWrap.appendChild(renderMarkdown(step.content, { onCopy: copyToClipboard }));
      blocks.push(mdWrap);

      const copyLabel = el('span', { text: '复制' });
      const copyReplyBtn = el(
        'button',
        {
          type: 'button',
          className: 'msg-copy-btn',
          onClick: async () => {
            const ok = await copyToClipboard(step.content);
            copyLabel.textContent = ok ? '已复制' : '复制失败';
            setTimeout(() => {
              copyLabel.textContent = '复制';
            }, 1500);
          },
        },
        createIcon('copy', 12),
        copyLabel
      );
      blocks.push(el('div', { className: 'msg-actions-row' }, copyReplyBtn));
    }

    return el('div', { className: 'msg-assistant' }, blocks);
  }

  function renderWarRoomBar(state, conv) {
    clear(warroomHost);
    const fleet = findFleetForConversation(state.fleets, conv);
    if (!fleet || !Array.isArray(fleet.agents) || fleet.agents.length === 0) return;

    const convMap = new Map((state.conversations || []).map((c) => [c.id, c]));
    const strip = el('div', { className: 'warroom-bar', 'aria-label': '军团成员快速切换' });

    for (const ag of fleet.agents) {
      if (!ag.conversationId) continue;
      const liveConv = convMap.get(ag.conversationId);
      const isCur = ag.conversationId === conv.id;
      const isRun = liveConv ? isRunningState(liveConv.runState) : isRunningState(ag.status);
      const isErr = ag.status === 'error' || Boolean(ag.error);
      const dotCls = isRun ? 'status-dot is-pulse' : isErr ? 'status-dot is-danger' : 'status-dot is-live';

      strip.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: isCur ? 'warroom-chip is-active' : 'warroom-chip',
            onClick: () => {
              if (!isCur) actions.selectConversation(ag.conversationId);
            },
          },
          el('span', { className: dotCls }),
          el('span', { text: ag.role || ag.title || '成员' })
        )
      );
    }

    // Synthesizer quick hop / trigger button
    const hasSynth = Boolean(fleet.synthesizerConversationId);
    const isSynthActive = hasSynth && fleet.synthesizerConversationId === conv.id;
    const synthChip = el(
      'button',
      {
        type: 'button',
        className: isSynthActive ? 'warroom-chip is-active' : 'warroom-chip is-synth',
        onClick: async () => {
          if (hasSynth) {
            if (!isSynthActive) actions.selectConversation(fleet.synthesizerConversationId);
            return;
          }
          synthChip.disabled = true;
          try {
            const res = await api.synthesizeFleet(fleet.id, { model: state.composerModel || undefined });
            triggerHaptic();
            showToast('汇总指挥官已启动', { type: 'success' });
            await Promise.all([actions.refreshFleets(), actions.refreshConversations()]);
            if (res.conversation?.id) actions.selectConversation(res.conversation.id);
          } catch (err) {
            showToast(err?.message || '启动汇总失败', { type: 'error' });
          } finally {
            synthChip.disabled = false;
          }
        },
      },
      createIcon('layers', 12),
      el('span', { text: hasSynth ? '汇总报告' : '一键汇总' })
    );
    strip.appendChild(synthChip);

    warroomHost.appendChild(strip);
  }

  function focusInstantComposer() {
    if (window.innerWidth >= 960) {
      setTimeout(() => welcomeInput.focus(), 50);
    }
  }

  function render(state) {
    mobileListPanel.render(state);

    const hasActive = Boolean(state.activeConversationId);
    const isDesktop = window.innerWidth >= 960;

    if (!isDesktop) {
      mobileListWrap.style.display = hasActive ? 'none' : 'flex';
      detailWrap.style.display = hasActive ? 'flex' : 'none';
    } else {
      mobileListWrap.style.display = 'none';
      detailWrap.style.display = 'flex';
    }

    // Update model chip label
    const activeModelObj = (state.models || []).find((m) => m.id === state.composerModel);
    modelChipLabel.textContent = formatModelChipLabel(activeModelObj, state.composerModel);

    // Desktop Empty State — Embedded Live Instant Dispatch Composer
    if (!hasActive) {
      uiState.lastConvId = null;
      uiState.renderedNodes.clear();
      uiState.lastSubbarSig = '';
      uiState.lastWarroomSig = '';
      uiState.lastTimelineSig = '';
      clear(subbarHost);
      clear(warroomHost);
      composerWrap.style.display = 'none';
      scrollBottomBtn.style.display = 'none';

      // Consume queued attachments (e.g. from Monitor Capture-to-Chat) on Desktop welcome stage
      if (isDesktop && typeof actions.drainQueuedAttachments === 'function') {
        const items = actions.drainQueuedAttachments();
        if (items.length > 0) {
          uiState.welcomeAttachments.push(...items);
          renderWelcomeAttachments();
          setTimeout(() => welcomeInput.focus(), 60);
        }
      }

      // Single crisp 52px canvas header on desktop welcome stage (memoized)
      const welcomeHeaderSig = `welcome|${state.pipOpen ? 1 : 0}|${uiState.welcomeProjectId || ''}`;
      if (welcomeHeaderSig !== uiState.lastHeaderSig) {
        uiState.lastHeaderSig = welcomeHeaderSig;
        clear(headerEl);
        headerEl.appendChild(
          el(
            'div',
            { className: 'chat-header-left' },
            el('span', { className: 'muted-sm', text: '新任务' })
          )
        );
        headerEl.appendChild(
          el(
            'div',
            { className: 'chat-header-actions' },
            el(
              'button',
              {
                type: 'button',
                className: state.pipOpen ? 'icon-btn is-compact is-active' : 'icon-btn is-compact',
                title: '桌面画中画',
                'aria-label': '桌面画中画',
                onClick: () => actions.togglePip?.(),
              },
              createIcon('pip', 16)
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn is-compact',
                title: '工作区文件',
                'aria-label': '工作区文件',
                onClick: () => actions.openFilesDrawer({ scope: 'workspace', projectId: uiState.welcomeProjectId }),
              },
              createIcon('folder', 17)
            )
          )
        );
      }

      syncWelcomeMeta(state);
      if (!uiState.welcomeMounted || timelineInner.firstChild !== welcomeStage) {
        clear(timelineInner);
        timelineInner.appendChild(welcomeStage);
        uiState.welcomeMounted = true;
      }
      return;
    }

    // Entering active conversation
    uiState.welcomeMounted = false;
    composerWrap.style.display = 'block';

    const detail = state.activeConversation;
    const convSummary = (state.conversations || []).find((c) => c.id === state.activeConversationId);
    const conv = detail?.conversation || convSummary || { id: state.activeConversationId, title: '加载中…' };
    const steps = detail?.steps || [];
    const subagents = detail?.subagents || [];
    const artifacts = detail?.artifacts || [];

    if (isRunningState(conv.runState) || isCancellingState(conv.runState)) {
      clearOptimisticRunning(conv.id);
    } else {
      uiState.stoppingConvIds.delete(conv.id);
    }

    const isCancelling = isCancellingState(conv.runState) || uiState.stoppingConvIds.has(conv.id);
    const running =
      isRunningState(conv.runState) ||
      isCancellingState(conv.runState) ||
      uiState.optimisticRunningConvIds.has(conv.id);

    const switchedConv = uiState.lastConvId !== conv.id;
    if (switchedConv) {
      uiState.lastConvId = conv.id;
      uiState.renderedNodes.clear();
      uiState.openThinking.clear();
      uiState.closedThinking.clear();
      uiState.showOriginalThinking.clear();
      uiState.retryingThinkingKeys.clear();
      uiState.openProcessFolds.clear();
      uiState.lastHeaderSig = '';
      uiState.lastSubbarSig = '';
      uiState.lastWarroomSig = '';
      uiState.lastTimelineSig = '';
      uiState.preserveScrollBottomDist = null;
      clear(timelineInner);
      // Restore per-conversation draft
      composerInput.value = loadDraft(conv.id);
      autoResizeTextarea(composerInput, 26);
    }

    // Consume queued attachments (e.g. from Monitor Capture-to-Chat)
    if (typeof actions.drainQueuedAttachments === 'function') {
      const items = actions.drainQueuedAttachments();
      if (items.length > 0) {
        uiState.attachments.push(...items);
        renderAttachments();
        setTimeout(() => composerInput.focus(), 60);
      }
    }

    syncSendReadyState();

    // Single Crisp Chat Header (Memoized)
    const headerSig = [
      conv.id,
      conv.title || '',
      conv.projectName || '',
      running ? 1 : 0,
      isCancelling ? 1 : 0,
      subagents.length,
      artifacts.length,
      state.pipOpen ? 1 : 0,
    ].join('|');

    if (headerSig !== uiState.lastHeaderSig) {
      uiState.lastHeaderSig = headerSig;
      clear(headerEl);
      const subParts = [
        el('span', { className: running ? 'status-dot is-pulse' : 'status-dot is-live' }),
        el('span', { text: isCancelling ? '停止中' : running ? '运行中' : '就绪' }),
      ];
      if (conv.projectName) {
        subParts.push(el('span', { text: `· ${conv.projectName}` }));
      }

      const leftGroup = el(
        'div',
        { className: 'chat-header-left' },
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn is-compact mobile-only',
            'aria-label': '返回会话列表',
            onClick: () => actions.clearActiveConversation(),
          },
          createIcon('back', 20)
        ),
        el(
          'div',
          { className: 'chat-header-title-wrap' },
          el('div', { className: 'chat-header-title', text: conv.title || '未命名会话' }),
          el('div', { className: 'chat-header-sub' }, subParts)
        )
      );

      const rightGroup = el('div', { className: 'chat-header-actions' });
      if (subagents.length > 0) {
        rightGroup.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              onClick: () => openSubagentsModal(subagents),
            },
            createIcon('fleet', 13),
            el('span', { text: `子代理 ${subagents.length}` })
          )
        );
      }

      rightGroup.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            onClick: () => actions.openFilesDrawer({ scope: 'artifacts', conversationId: conv.id, projectId: conv.projectId }),
          },
          createIcon('file', 13),
          el('span', { text: artifacts.length > 0 ? `产物 ${artifacts.length}` : '产物' })
        )
      );

      rightGroup.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: state.pipOpen ? 'icon-btn is-compact is-active' : 'icon-btn is-compact',
            title: '桌面画中画',
            'aria-label': '桌面画中画',
            onClick: () => actions.togglePip?.(),
          },
          createIcon('pip', 16)
        )
      );

      rightGroup.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn is-compact',
            title: '工作区文件',
            'aria-label': '工作区文件',
            onClick: () => actions.openFilesDrawer({ scope: 'workspace', conversationId: conv.id, projectId: conv.projectId }),
          },
          createIcon('folder', 17)
        )
      );

      headerEl.appendChild(leftGroup);
      headerEl.appendChild(rightGroup);
    }

    // Parent Subagent Breadcrumb (Memoized)
    const parentConv = conv.parentConversationId
      ? (state.conversations || []).find((c) => c.id === conv.parentConversationId)
      : null;
    const subbarSig = `${conv.parentConversationId || ''}|${parentConv?.title || ''}`;
    if (subbarSig !== uiState.lastSubbarSig) {
      uiState.lastSubbarSig = subbarSig;
      clear(subbarHost);
      if (conv.parentConversationId) {
        const parentText = parentConv?.title ? `返回主会话 · ${parentConv.title}` : '返回主会话';
        subbarHost.appendChild(
          el(
            'div',
            { className: 'chat-subbar' },
            el(
              'button',
              {
                type: 'button',
                className: 'subbar-back-btn',
                onClick: () => actions.selectConversation(conv.parentConversationId),
              },
              createIcon('cornerUpLeft', 13),
              el('span', { text: parentText })
            )
          )
        );
      }
    }

    // Fleet War Room Switcher Bar (Memoized)
    const warFleet = findFleetForConversation(state.fleets, conv);
    const warConvMap = warFleet ? new Map((state.conversations || []).map((c) => [c.id, c])) : null;
    const warroomSig = warFleet
      ? `${conv.id}|${warFleet.id}|${warFleet.synthesizerConversationId || ''}|${state.composerModel || ''}|${(warFleet.agents || [])
          .map((a) => {
            const lc = a.conversationId ? warConvMap.get(a.conversationId) : null;
            return `${a.conversationId || ''}:${lc?.runState || a.status || ''}:${a.error || ''}`;
          })
          .join(',')}`
      : 'none';
    if (warroomSig !== uiState.lastWarroomSig) {
      uiState.lastWarroomSig = warroomSig;
      renderWarRoomBar(state, conv);
    }

    // Deduplicate optimistic pending messages against arrived transcript steps
    const rawPending = uiState.pendingByConv.get(conv.id) || [];
    const remainingPending = dedupePendingMessages(steps, rawPending);
    if (remainingPending.length !== rawPending.length) {
      uiState.pendingByConv.set(conv.id, remainingPending);
    }

    // Empty / loading placeholder
    if (steps.length === 0 && remainingPending.length === 0) {
      uiState.lastTimelineSig = '';
      const placeholderKey = state.loadingConversation ? '__loading__' : '__empty__';
      if (!uiState.renderedNodes.has(placeholderKey) || uiState.renderedNodes.size !== 1) {
        uiState.renderedNodes.clear();
        clear(timelineInner);
        const node = state.loadingConversation
          ? el(
              'div',
              { className: 'empty-state' },
              el('span', { className: 'status-dot is-pulse' }),
              el('p', { className: 'empty-desc', text: '正在同步桌面端对话记录…' })
            )
          : el(
              'div',
              { className: 'empty-state' },
              el('div', { className: 'empty-icon' }, createIcon('chat', 20)),
              el('p', { className: 'empty-title', text: '还没有对话内容' }),
              el('p', { className: 'empty-desc', text: '在下方输入指令即可开始协作。' })
            );
        timelineInner.appendChild(node);
        uiState.renderedNodes.set(placeholderKey, { node, sig: placeholderKey });
      }
      return;
    }

    // Build desired timeline items (load-older + grouped steps + pending + running)
    const desiredItems = [];
    if (detail?.hasMore) {
      desiredItems.push({
        kind: 'load-older',
        key: '__load_older__',
        loading: Boolean(state.loadingOlderConversation),
        totalSteps: detail.totalSteps || 0,
        shownCount: steps.length,
      });
    }
    desiredItems.push(
      ...groupTimelineItems(steps, {
        foldBeforeStepIndex: detail?.foldBeforeStepIndex ?? null,
      })
    );
    for (const pending of remainingPending) {
      desiredItems.push({ kind: 'pending', key: `pending-${pending.localId}`, pending });
    }
    if (running) {
      desiredItems.push({ kind: 'running', key: '__running__', cancelling: isCancelling });
    }

    // Identify last assistant step with thinking for forced-visible auto-expand (lazy translate only when open)
    let lastThinkingItem = null;
    const nowMs = Date.now();
    for (const it of desiredItems) {
      if (it.kind === 'process-fold') {
        const parts = [];
        for (const e of it.entries || []) {
          if (e.kind !== 'thinking') continue;
          const s = e.step || {};
          const idx = s.stepIndex ?? 0;
          const seenKey = `${conv.id}:${idx}`;
          if (s.thinkingZh || s.thinkingTranslateError) {
            uiState.requestedTranslateKeys.delete(seenKey);
          }
          const req = uiState.requestedTranslateKeys.has(seenKey);
          const ret = uiState.retryingThinkingKeys.has(`t-${idx}`);
          const seenAt = uiState.thinkingFirstSeenAt.get(seenKey);
          const tout = Boolean(req && seenAt && nowMs - seenAt >= 12_000);
          parts.push(`${idx}:${req ? 1 : 0}:${ret ? 1 : 0}:${tout ? 1 : 0}`);
        }
        it.foldTranslateSig = parts.join(';');
        continue;
      }
      if (it.kind !== 'assistant' || it.hideProcessDetails) continue;
      const stp = it.step;
      const hasThink = Boolean(
        (stp.thinkingZh && String(stp.thinkingZh).trim()) ||
          (stp.thinking && String(stp.thinking).trim())
      );
      if (hasThink) {
        lastThinkingItem = it;
        const idx = stp.stepIndex ?? 0;
        const tKey = `t-${idx}`;
        const seenKey = `${conv.id}:${idx}`;
        if (stp.thinkingZh || stp.thinkingTranslateError) {
          uiState.requestedTranslateKeys.delete(seenKey);
        }
        it.retryingTranslate = uiState.retryingThinkingKeys.has(tKey);
        it.translateRequested = Boolean(
          uiState.requestedTranslateKeys.has(seenKey) || stp.thinkingTranslating === true || it.retryingTranslate
        );
        if (!stp.thinkingZh && stp.thinking && !isLikelyChinese(stp.thinking) && uiState.requestedTranslateKeys.has(seenKey)) {
          const seenAt = uiState.thinkingFirstSeenAt.get(seenKey) || nowMs;
          it.translateTimedOut = nowMs - seenAt >= 12_000;
        }
      }
    }
    if (lastThinkingItem) {
      lastThinkingItem.isLastThinking = true;
      const lastStep = lastThinkingItem.step;
      const lastIdx = lastStep.stepIndex ?? 0;
      const lastThinkKey = `t-${lastIdx}`;
      if (!uiState.closedThinking.has(lastThinkKey)) {
        uiState.openThinking.add(lastThinkKey);
        const lastReqKey = `${conv.id}:${lastIdx}`;
        if (
          !lastStep.thinkingZh &&
          lastStep.thinking &&
          !isLikelyChinese(lastStep.thinking) &&
          !lastStep.thinkingTranslating &&
          !lastStep.thinkingTranslateError &&
          !uiState.requestedTranslateKeys.has(lastReqKey)
        ) {
          queueMicrotask(() => requestLazyThinkingTranslation(conv.id, lastStep));
        }
      }
    }

    // Dirty-slice Memoization: skip entire timeline reconciliation if signature unchanged
    const itemSigs = desiredItems.map((it) => computeTimelineItemSig(it));
    const timelineSig = `${conv.id}|${uiState.renderVersion}|${itemSigs.join('\n')}`;
    if (!switchedConv && timelineSig === uiState.lastTimelineSig) {
      return;
    }
    uiState.lastTimelineSig = timelineSig;

    // Check near-bottom BEFORE incremental DOM updates
    const nearBottom =
      switchedConv ||
      timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 120;

    const desiredKeySet = new Set(desiredItems.map((it) => it.key));

    // Remove obsolete nodes (e.g. loading placeholder or resolved pending messages)
    for (const [k, rec] of uiState.renderedNodes.entries()) {
      if (!desiredKeySet.has(k)) {
        if (rec.node.parentNode === timelineInner) {
          timelineInner.removeChild(rec.node);
        }
        uiState.renderedNodes.delete(k);
      }
    }

    let anyChanged = false;
    for (let i = 0; i < desiredItems.length; i += 1) {
      const item = desiredItems[i];
      const sig = itemSigs[i];
      const existing = uiState.renderedNodes.get(item.key);
      const refNode = timelineInner.childNodes[i] || null;

      if (existing && existing.sig === sig) {
        if (existing.node !== refNode) {
          timelineInner.insertBefore(existing.node, refNode);
        }
        continue;
      }

      const nextNode = renderTimelineItemNode(item, conv.id);
      if (existing && existing.node.parentNode === timelineInner) {
        timelineInner.replaceChild(nextNode, existing.node);
      } else {
        timelineInner.insertBefore(nextNode, refNode);
      }
      uiState.renderedNodes.set(item.key, { node: nextNode, sig });
      anyChanged = true;
    }

    if (uiState.preserveScrollBottomDist !== null) {
      const savedDist = uiState.preserveScrollBottomDist;
      uiState.preserveScrollBottomDist = null;
      timelineEl.scrollTop = Math.max(0, timelineEl.scrollHeight - savedDist);
      updateScrollBtn();
    } else if ((anyChanged || switchedConv) && nearBottom) {
      requestAnimationFrame(() => {
        timelineEl.scrollTop = timelineEl.scrollHeight;
        updateScrollBtn();
      });
    } else {
      updateScrollBtn();
    }
  }

  return { root, render, focusInstantComposer };
}
