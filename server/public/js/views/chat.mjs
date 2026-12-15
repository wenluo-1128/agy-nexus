import { api, fileToBase64 } from '../api.mjs';
import { confirmAction, openOverlay, promptText, showToast } from '../components/modal.mjs';
import { clear, copyToClipboard, createBrandMark, createIcon, el, triggerHaptic } from '../dom.mjs';
import { renderMarkdown } from '../markdown.mjs';
import {
  countRunningConversations,
  dedupePendingMessages,
  filterConversations,
  findFleetForConversation,
  formatModelChipLabel,
  formatRelativeTime,
  getGreetingByHour,
  groupModelsByFamily,
  groupTimelineItems,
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

    // Filter pills
    clear(pillStrip);
    const runningCount = countRunningConversations(state.conversations);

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

    const visible = filterConversations(state.conversations, {
      projectId: state.filterProjectId,
      runningOnly: state.runningOnly,
      search: state.searchQuery,
      includeArchived: state.includeArchived,
    });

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
  if (item.kind === 'pending') {
    return `p|${item.pending.localId}|${item.pending.status}|${item.pending.errorMsg || ''}`;
  }
  if (item.kind === 'running') {
    return 'running';
  }
  const s = item.step;
  const tSig = (s.toolCalls || []).map((t) => `${t.name || ''}:${t.exitCode ?? ''}:${t.status || ''}`).join(',');
  return `a|${s.stepIndex}|${(s.content || '').length}|${(s.thinkingZh || '').length}|${(s.thinking || '').length}|${tSig}|${s.model || ''}`;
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
    showOriginalThinking: new Set(),
    openTools: new Set(),
    openExecGroups: new Set(),
    attachments: [],
    sending: false,
    listening: false,
    lastConvId: null,
    renderedNodes: new Map(), // key -> { node, sig }
    pendingByConv: new Map(), // cid -> Array<{ localId, prompt, attachments, status, errorMsg }>
    welcomeMounted: false,
    welcomeProjectId: '',
    welcomeMode: 'normal', // 'normal' | 'teamwork'
    welcomeAttachments: [],
    welcomeSending: false,
  };

  // --- Embedded Desktop Welcome Instant Dispatch Composer ---
  const welcomeAttachRow = el('div', { className: 'composer-attachments', style: { display: 'none' } });
  const welcomeFileInput = el('input', { type: 'file', className: 'hidden-file-input', multiple: true });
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

  welcomeFileInput.addEventListener('change', async () => {
    const files = Array.from(welcomeFileInput.files || []);
    welcomeFileInput.value = '';
    if (files.length === 0) return;
    const st = store.getState();
    const projectId = uiState.welcomeProjectId || st.filterProjectId || st.projects?.[0]?.id || '';
    for (const file of files) {
      try {
        showToast(`正在上传 ${file.name}…`);
        const contentBase64 = await fileToBase64(file);
        const previewUrl = buildLocalImagePreviewUrl(file, contentBase64);
        const uploaded = await api.uploadFile({ projectId, filename: file.name, contentBase64 });
        uiState.welcomeAttachments.push({
          name: uploaded.filename || file.name,
          path: uploaded.savedPath || uploaded.relPath || file.name,
          relPath: uploaded.relPath || '',
          projectId,
          isImage: Boolean(previewUrl),
          previewUrl,
        });
        renderWelcomeAttachments();
        showToast(`已附加 ${file.name}`, { type: 'success' });
      } catch (err) {
        showToast(err?.message || `上传 ${file.name} 失败`, { type: 'error' });
      }
    }
  });

  async function dispatchWelcomeConversation() {
    if (uiState.welcomeSending) return;
    const text = welcomeInput.value.trim();
    if (!text && uiState.welcomeAttachments.length === 0) return;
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
  const welcomeStage = el(
    'div',
    { className: 'welcome-stage' },
    el('div', { className: 'welcome-head' }, createBrandMark(34), welcomeGreetingEl),
    el(
      'div',
      { className: 'composer-card' },
      welcomeFileInput,
      welcomeAttachRow,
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
          welcomeModeBtn
        ),
        el('div', { className: 'composer-right' }, welcomeModelBtn, welcomeSendBtn)
      )
    ),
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

  const SpeechCtor =
    typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  let recognition = null;

  const hasNativeVoice =
    typeof window !== 'undefined' &&
    Boolean(window.AgyNative && typeof window.AgyNative.startVoiceInput === 'function');

  const micBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn is-compact',
      title: '中文语音输入',
      'aria-label': '语音输入',
      style: hasNativeVoice || SpeechCtor ? {} : { display: 'none' },
      onClick: () => toggleVoiceInput(),
    },
    createIcon('mic', 16)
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

  function syncSendReadyState() {
    const ready = Boolean(composerInput.value.trim() || uiState.attachments.length > 0);
    sendBtn.className = ready ? 'send-circle-btn is-ready' : 'send-circle-btn';
    sendBtn.disabled = uiState.sending;
  }

  composerInput.addEventListener('input', () => {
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
    if (files.length === 0) return;

    const st = store.getState();
    const conv = st.activeConversation?.conversation;
    const projectId = conv?.projectId || st.filterProjectId || st.projects?.[0]?.id || '';

    for (const file of files) {
      try {
        showToast(`正在上传 ${file.name}…`);
        const contentBase64 = await fileToBase64(file);
        const previewUrl = buildLocalImagePreviewUrl(file, contentBase64);
        const uploaded = await api.uploadFile({
          projectId,
          filename: file.name,
          contentBase64,
        });
        uiState.attachments.push({
          name: uploaded.filename || file.name,
          path: uploaded.savedPath || uploaded.relPath || file.name,
          relPath: uploaded.relPath || '',
          projectId,
          isImage: Boolean(previewUrl),
          previewUrl,
        });
        renderAttachments();
        showToast(`已附加 ${file.name}`, { type: 'success' });
      } catch (err) {
        showToast(err?.message || `上传 ${file.name} 失败`, { type: 'error' });
      }
    }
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

  function appendVoiceTranscript(transcript) {
    const clean = String(transcript || '').trim();
    if (!clean) return;
    const st = store.getState();
    const cid = st.activeConversationId;
    if (cid) {
      composerInput.value = composerInput.value ? `${composerInput.value} ${clean}` : clean;
      autoResizeTextarea(composerInput, 26);
      saveDraft(cid, composerInput.value);
      syncSendReadyState();
      composerInput.focus();
    } else {
      welcomeInput.value = welcomeInput.value ? `${welcomeInput.value} ${clean}` : clean;
      autoResizeTextarea(welcomeInput, 44);
      saveDraft('__new__', welcomeInput.value);
      syncWelcomeSendState();
      welcomeInput.focus();
    }
    triggerHaptic();
  }

  // --- Studio-Crafted Voice Recording Sheet (Warm Ceramic / Leica Charcoal) ---
  const VOICE_BAR_WEIGHTS = [0.32, 0.54, 0.78, 0.94, 1.0, 0.94, 0.78, 0.54, 0.32];
  const voiceUi = {
    open: false,
    mode: 'none', // 'native' | 'web' | 'none'
    status: 'idle', // 'listening' | 'recognizing'
    partialText: '',
    startedAt: 0,
    timerId: null,
    simWaveId: null,
    finalizeTimerId: null,
    backdropEl: null,
    statusDotEl: null,
    statusLabelEl: null,
    timerLabelEl: null,
    transcriptEl: null,
    doneBtnEl: null,
    barEls: [],
  };

  function formatVoiceElapsed(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }

  function applyVoiceWaveLevel(level) {
    if (!voiceUi.open || voiceUi.barEls.length === 0) return;
    const clamped = Math.max(0.08, Math.min(1, Number(level) || 0.08));
    voiceUi.barEls.forEach((bar, idx) => {
      const weight = VOICE_BAR_WEIGHTS[idx] || 0.5;
      const jitter = 0.86 + Math.random() * 0.28;
      const scale = Math.max(0.16, Math.min(1, clamped * weight * jitter));
      bar.style.transform = `scaleY(${scale.toFixed(3)})`;
    });
  }

  function setVoiceSheetState(nextState) {
    voiceUi.status = nextState;
    if (!voiceUi.open) return;
    if (nextState === 'recognizing') {
      if (voiceUi.statusLabelEl) voiceUi.statusLabelEl.textContent = '正在整理文字…';
      if (voiceUi.statusDotEl) voiceUi.statusDotEl.className = 'voice-rec-dot is-busy';
      if (voiceUi.doneBtnEl) voiceUi.doneBtnEl.disabled = true;
      applyVoiceWaveLevel(0.16);
    } else {
      if (voiceUi.statusLabelEl) voiceUi.statusLabelEl.textContent = '正在聆听';
      if (voiceUi.statusDotEl) voiceUi.statusDotEl.className = 'voice-rec-dot';
      if (voiceUi.doneBtnEl) voiceUi.doneBtnEl.disabled = false;
    }
  }

  function setVoicePartialText(text) {
    const clean = String(text || '').trim();
    voiceUi.partialText = clean;
    if (!voiceUi.open || !voiceUi.transcriptEl) return;
    if (clean) {
      voiceUi.transcriptEl.textContent = clean;
      voiceUi.transcriptEl.className = 'voice-transcript-box has-text';
    } else {
      voiceUi.transcriptEl.textContent = '请直接说出你的指令…';
      voiceUi.transcriptEl.className = 'voice-transcript-box';
    }
  }

  function closeVoiceSheet() {
    voiceUi.open = false;
    voiceUi.mode = 'none';
    voiceUi.status = 'idle';
    voiceUi.partialText = '';
    uiState.listening = false;
    micBtn.className = 'icon-btn is-compact';
    if (voiceUi.timerId) {
      clearInterval(voiceUi.timerId);
      voiceUi.timerId = null;
    }
    if (voiceUi.simWaveId) {
      clearInterval(voiceUi.simWaveId);
      voiceUi.simWaveId = null;
    }
    if (voiceUi.finalizeTimerId) {
      clearTimeout(voiceUi.finalizeTimerId);
      voiceUi.finalizeTimerId = null;
    }
    if (voiceUi.backdropEl && voiceUi.backdropEl.parentNode) {
      voiceUi.backdropEl.parentNode.removeChild(voiceUi.backdropEl);
    }
    voiceUi.backdropEl = null;
    voiceUi.barEls = [];
  }

  function cancelVoiceSession() {
    const mode = voiceUi.mode;
    closeVoiceSheet();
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

  function finishVoiceSession() {
    if (!voiceUi.open || voiceUi.status === 'recognizing') return;
    setVoiceSheetState('recognizing');
    const mode = voiceUi.mode;
    if (mode === 'native') {
      try {
        window.AgyNative?.stopVoiceInput?.();
      } catch {
        // ignore
      }
      // Safety net: if a device speech service stalls after stopListening, commit partial text cleanly
      voiceUi.finalizeTimerId = setTimeout(() => {
        if (!voiceUi.open) return;
        const fallback = voiceUi.partialText;
        closeVoiceSheet();
        if (fallback) appendVoiceTranscript(fallback);
      }, 4500);
    } else if (mode === 'web' && recognition) {
      try {
        recognition.stop();
      } catch {
        const fallback = voiceUi.partialText;
        closeVoiceSheet();
        if (fallback) appendVoiceTranscript(fallback);
      }
    }
  }

  function openVoiceSheet(mode) {
    closeVoiceSheet();
    voiceUi.open = true;
    voiceUi.mode = mode;
    voiceUi.status = 'listening';
    voiceUi.partialText = '';
    voiceUi.startedAt = Date.now();
    uiState.listening = true;
    micBtn.className = 'icon-btn is-compact is-active';

    const statusDotEl = el('span', { className: 'voice-rec-dot' });
    const statusLabelEl = el('span', { className: 'voice-status-label', text: '正在聆听' });
    const timerLabelEl = el('span', { className: 'voice-timer', text: '00:00' });
    const transcriptEl = el('div', { className: 'voice-transcript-box', text: '请直接说出你的指令…' });

    const barEls = VOICE_BAR_WEIGHTS.map((w, idx) =>
      el('span', {
        className: idx === 4 ? 'voice-bar is-center' : 'voice-bar',
        style: { transform: `scaleY(${(0.2 + w * 0.14).toFixed(2)})` },
      })
    );
    const waveEl = el('div', { className: 'voice-wave', 'aria-hidden': 'true' }, barEls);

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost voice-cancel-btn',
      text: '取消',
      onClick: () => cancelVoiceSession(),
    });
    const doneBtn = el(
      'button',
      {
        type: 'button',
        className: 'voice-done-btn',
        onClick: () => finishVoiceSession(),
      },
      createIcon('check', 15),
      el('span', { text: '说完了' })
    );

    const sheet = el(
      'div',
      {
        className: 'voice-sheet',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '语音输入',
        onClick: (ev) => ev.stopPropagation(),
      },
      el(
        'div',
        { className: 'voice-sheet-head' },
        el('div', { className: 'voice-status-group' }, statusDotEl, statusLabelEl),
        timerLabelEl
      ),
      transcriptEl,
      waveEl,
      el('div', { className: 'voice-sheet-actions' }, cancelBtn, doneBtn)
    );

    const backdrop = el(
      'div',
      {
        className: 'voice-sheet-backdrop',
        onClick: () => cancelVoiceSession(),
      },
      sheet
    );

    voiceUi.backdropEl = backdrop;
    voiceUi.statusDotEl = statusDotEl;
    voiceUi.statusLabelEl = statusLabelEl;
    voiceUi.timerLabelEl = timerLabelEl;
    voiceUi.transcriptEl = transcriptEl;
    voiceUi.doneBtnEl = doneBtn;
    voiceUi.barEls = barEls;

    document.body.appendChild(backdrop);

    voiceUi.timerId = setInterval(() => {
      if (voiceUi.timerLabelEl) {
        voiceUi.timerLabelEl.textContent = formatVoiceElapsed(Date.now() - voiceUi.startedAt);
      }
    }, 500);

    // Gentle breathing wave for Web Speech API (which doesn't provide raw mic RMS)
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
      const s = String(stateName || '');
      if (s === 'idle') {
        closeVoiceSheet();
      } else if (s === 'listening' || s === 'recognizing') {
        if (!voiceUi.open && s === 'listening') openVoiceSheet('native');
        setVoiceSheetState(s);
      }
    };
    window.__agyVoiceRms = (level) => {
      if (voiceUi.open && voiceUi.status === 'listening') {
        applyVoiceWaveLevel(level);
      }
    };
    window.__agyVoicePartial = (text) => {
      if (voiceUi.open) {
        setVoicePartialText(text);
      }
    };
    window.__agyVoiceResult = (transcript) => {
      const clean = String(transcript || '').trim() || voiceUi.partialText;
      closeVoiceSheet();
      if (clean) appendVoiceTranscript(clean);
    };
    window.__agyVoiceError = (msg) => {
      closeVoiceSheet();
      if (msg) showToast(String(msg), { type: 'error', duration: 2800 });
    };
  }

  function toggleVoiceInput() {
    if (voiceUi.open) {
      finishVoiceSession();
      return;
    }

    // 1. Prefer Native Android Headless SpeechRecognizer + AGY Studio Voice Sheet
    if (typeof window !== 'undefined' && window.AgyNative && typeof window.AgyNative.startVoiceInput === 'function') {
      const supportsInline =
        typeof window.AgyNative.hasInlineVoice === 'function' && Boolean(window.AgyNative.hasInlineVoice());
      if (supportsInline) {
        openVoiceSheet('native');
      } else {
        uiState.listening = true;
        micBtn.className = 'icon-btn is-compact is-active';
      }
      try {
        window.AgyNative.startVoiceInput();
      } catch {
        closeVoiceSheet();
        showToast('无法调起手机系统语音输入，可直接使用键盘语音听写', { type: 'error', duration: 3000 });
      }
      return;
    }

    // 2. Web browser Web Speech API fallback with the same custom Voice Sheet
    if (!SpeechCtor) {
      showToast('当前环境不支持网页语音识别，请使用 AGY Android 客户端或系统键盘听写', { type: 'error', duration: 3200 });
      return;
    }
    try {
      recognition = new SpeechCtor();
      recognition.lang = 'zh-CN';
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      let latestFinal = '';
      recognition.onstart = () => {
        openVoiceSheet('web');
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
        closeVoiceSheet();
        const msgMap = {
          'not-allowed': '请允许麦克风权限后再使用语音输入',
          'service-not-allowed': '系统禁止了浏览器语音服务，请使用手机键盘语音听写',
          network: '当前网络无法连接浏览器内置语音服务，建议使用 AGY v1.2 客户端或系统键盘听写',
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
        closeVoiceSheet();
        if (wasOpen && textToCommit) {
          appendVoiceTranscript(textToCommit);
        }
      };
      recognition.start();
    } catch {
      closeVoiceSheet();
      showToast('无法启动麦克风语音输入，请使用系统键盘语音听写', { type: 'error', duration: 2800 });
    }
  }

  async function dispatchOptimisticMessage(cid, pendingEntry) {
    const st = store.getState();
    pendingEntry.status = 'sending';
    pendingEntry.errorMsg = '';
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
      pendingEntry.status = 'error';
      pendingEntry.errorMsg = err?.message || '发送失败';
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

  const composerWrap = el(
    'div',
    { className: 'composer-wrap' },
    el(
      'div',
      { className: 'composer-card' },
      fileInput,
      attachRow,
      composerInput,
      el(
        'div',
        { className: 'composer-bar' },
        el('div', { className: 'composer-tools' }, attachBtn, micBtn),
        el('div', { className: 'composer-right' }, modelChipBtn, sendBtn)
      )
    )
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
        el('span', { text: 'Antigravity 正在思考与执行中…' })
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

    // Thinking disclosure on 1.5px Execution Spine — ONLY show 中/En toggle when expanded!
    const hasZh = Boolean(step.thinkingZh && String(step.thinkingZh).trim());
    const hasRaw = Boolean(step.thinking && String(step.thinking).trim());
    if (hasZh || hasRaw) {
      const thinkKey = `t-${idx}`;
      const isOpen = uiState.openThinking.has(thinkKey);
      const showRaw = uiState.showOriginalThinking.has(thinkKey) || !hasZh;
      const bodyText = showRaw ? step.thinking || step.thinkingZh : step.thinkingZh;

      const bodyEl = el('div', {
        className: 'spine-thinking-body',
        style: isOpen ? {} : { display: 'none' },
        text: bodyText,
      });

      const chevWrap = el('span', { className: 'row-gap' }, createIcon(isOpen ? 'chevronDown' : 'chevronRight', 13));
      const headLabel = el('span', {
        className: 'spine-label',
        text: isOpen && hasZh ? (showRaw ? '思考过程 · 英文原文' : '思考过程 · 中文译文') : '思考过程',
      });

      const langBtn =
        hasZh && hasRaw
          ? el('button', {
              type: 'button',
              className: 'spine-lang-btn',
              style: isOpen ? {} : { display: 'none' },
              text: showRaw ? '中' : 'En',
              title: showRaw ? '切换中文译文' : '查看英文原文',
              onClick: () => {
                if (uiState.showOriginalThinking.has(thinkKey)) {
                  uiState.showOriginalThinking.delete(thinkKey);
                  langBtn.textContent = 'En';
                  headLabel.textContent = '思考过程 · 中文译文';
                  bodyEl.textContent = step.thinkingZh;
                } else {
                  uiState.showOriginalThinking.add(thinkKey);
                  langBtn.textContent = '中';
                  headLabel.textContent = '思考过程 · 英文原文';
                  bodyEl.textContent = step.thinking;
                }
              },
            })
          : null;

      const toggleBtn = el(
        'button',
        {
          type: 'button',
          className: 'spine-toggle-btn',
          onClick: () => {
            const nowOpen = !uiState.openThinking.has(thinkKey);
            if (nowOpen) uiState.openThinking.add(thinkKey);
            else uiState.openThinking.delete(thinkKey);
            bodyEl.style.display = nowOpen ? 'block' : 'none';
            if (langBtn) langBtn.style.display = nowOpen ? 'inline-flex' : 'none';
            const curRaw = uiState.showOriginalThinking.has(thinkKey) || !hasZh;
            headLabel.textContent = nowOpen && hasZh ? (curRaw ? '思考过程 · 英文原文' : '思考过程 · 中文译文') : '思考过程';
            clear(chevWrap);
            chevWrap.appendChild(createIcon(nowOpen ? 'chevronDown' : 'chevronRight', 13));
          },
        },
        chevWrap,
        headLabel
      );

      blocks.push(
        el('div', { className: 'spine-block' }, el('div', { className: 'spine-head' }, toggleBtn, langBtn), bodyEl)
      );
    }

    // Inline tool calls on Execution Spine
    if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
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

      // Single crisp 52px canvas header on desktop welcome stage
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
              className: 'icon-btn is-compact',
              title: '工作区文件',
              'aria-label': '工作区文件',
              onClick: () => actions.openFilesDrawer({ scope: 'workspace', projectId: uiState.welcomeProjectId }),
            },
            createIcon('folder', 17)
          )
        )
      );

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
    const running = isRunningState(conv.runState);

    const switchedConv = uiState.lastConvId !== conv.id;
    if (switchedConv) {
      uiState.lastConvId = conv.id;
      uiState.renderedNodes.clear();
      clear(timelineInner);
      // Restore per-conversation draft
      composerInput.value = loadDraft(conv.id);
      autoResizeTextarea(composerInput, 26);
      syncSendReadyState();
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

    // Single Crisp Chat Header (Zero Double-Header!)
    clear(headerEl);
    const subParts = [
      el('span', { className: running ? 'status-dot is-pulse' : 'status-dot is-live' }),
      el('span', { text: running ? '运行中' : '就绪' }),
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

    // Parent Subagent Breadcrumb
    clear(subbarHost);
    if (conv.parentConversationId) {
      const parentConv = (state.conversations || []).find((c) => c.id === conv.parentConversationId);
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

    // Fleet War Room Switcher Bar
    renderWarRoomBar(state, conv);

    // Deduplicate optimistic pending messages against arrived transcript steps
    const rawPending = uiState.pendingByConv.get(conv.id) || [];
    const remainingPending = dedupePendingMessages(steps, rawPending);
    if (remainingPending.length !== rawPending.length) {
      uiState.pendingByConv.set(conv.id, remainingPending);
    }

    // Check near-bottom BEFORE incremental DOM updates
    const nearBottom =
      switchedConv ||
      timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 120;

    // Empty / loading placeholder
    if (steps.length === 0 && remainingPending.length === 0) {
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

    // Incremental DOM Reconciliation by stable key (preserves text selection, code copy, scroll!)
    const desiredItems = [
      ...groupTimelineItems(steps),
      ...remainingPending.map((pending) => ({ kind: 'pending', key: `pending-${pending.localId}`, pending })),
    ];
    if (running) {
      desiredItems.push({ kind: 'running', key: '__running__' });
    }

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
      const sig = computeTimelineItemSig(item);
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

    if ((anyChanged || switchedConv) && nearBottom) {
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
