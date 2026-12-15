import { api, fileToBase64 } from '../api.mjs';
import { openOverlay, showToast } from '../components/modal.mjs';
import { clear, copyToClipboard, createIcon, el } from '../dom.mjs';
import { renderMarkdown } from '../markdown.mjs';
import { formatBytes, formatRelativeTime } from '../state.mjs';

// Strict raster image preview whitelist (blocks SVG and non-raster data URLs)
export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-icon',
]);

export function openFilesDrawer({ store, scope = 'artifacts', conversationId = '', projectId = '' }) {
  const st = store.getState();
  const projects = st.projects || [];
  let activeScope = scope === 'artifacts' && (conversationId || st.activeConversationId) ? 'artifacts' : 'workspace';
  let activeConvId = conversationId || st.activeConversationId || '';
  let activeProjectId =
    projectId || st.activeConversation?.conversation?.projectId || st.filterProjectId || projects[0]?.id || '';
  let relPath = '';
  let entries = [];
  let loading = false;
  let previewFile = null;

  const body = el('div', { className: 'col-gap' });
  const scopeRow = el('div', { className: 'row-between' });
  const projectBar = el('div', { className: 'row-gap' });
  const crumbBar = el('div', { className: 'pill-strip' });
  const contentHost = el('div', { className: 'col-gap' });

  const uploadInput = el('input', { type: 'file', className: 'hidden-file-input', multiple: true });
  uploadInput.addEventListener('change', async () => {
    const files = Array.from(uploadInput.files || []);
    uploadInput.value = '';
    if (files.length === 0) return;
    for (const file of files) {
      try {
        showToast(`正在上传 ${file.name}…`);
        const contentBase64 = await fileToBase64(file);
        await api.uploadFile({ projectId: activeProjectId, filename: file.name, contentBase64 });
        showToast(`已上传 ${file.name}`, { type: 'success' });
      } catch (err) {
        showToast(err?.message || `上传 ${file.name} 失败`, { type: 'error' });
      }
    }
    if (activeScope === 'workspace') {
      loadEntries();
    }
  });

  body.appendChild(uploadInput);
  body.appendChild(scopeRow);
  body.appendChild(projectBar);
  body.appendChild(crumbBar);
  body.appendChild(contentHost);

  async function loadEntries() {
    loading = true;
    previewFile = null;
    render();
    try {
      const res = await api.listFiles({
        scope: activeScope,
        conversationId: activeScope === 'artifacts' ? activeConvId : '',
        projectId: activeProjectId,
        relPath,
      });
      entries = Array.isArray(res.entries) ? res.entries : [];
      relPath = res.relPath || relPath;
    } catch (err) {
      entries = [];
      showToast(err?.message || '读取目录失败', { type: 'error' });
    } finally {
      loading = false;
      render();
    }
  }

  async function openPreview(entry) {
    loading = true;
    render();
    try {
      const res = await api.readFile({
        scope: activeScope,
        conversationId: activeScope === 'artifacts' ? activeConvId : '',
        projectId: activeProjectId,
        relPath: entry.relPath,
      });
      previewFile = { ...res, relPath: entry.relPath };
    } catch (err) {
      showToast(err?.message || '读取文件内容失败', { type: 'error' });
    } finally {
      loading = false;
      render();
    }
  }

  function render() {
    clear(scopeRow);
    const seg = el(
      'div',
      { className: 'seg-group' },
      el('button', {
        type: 'button',
        className: activeScope === 'artifacts' ? 'seg-btn is-active' : 'seg-btn',
        text: '会话产物',
        disabled: !activeConvId,
        onClick: () => {
          activeScope = 'artifacts';
          relPath = '';
          loadEntries();
        },
      }),
      el('button', {
        type: 'button',
        className: activeScope === 'workspace' ? 'seg-btn is-active' : 'seg-btn',
        text: '工作区文件',
        onClick: () => {
          activeScope = 'workspace';
          relPath = '';
          loadEntries();
        },
      })
    );

    const uploadBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        onClick: () => uploadInput.click(),
      },
      createIcon('upload', 14),
      el('span', { text: '上传' })
    );

    scopeRow.appendChild(seg);
    scopeRow.appendChild(uploadBtn);

    clear(projectBar);
    if (activeScope === 'workspace' && projects.length > 0) {
      const sel = el('select', { className: 'select' });
      for (const p of projects) {
        const opt = el('option', { value: p.id, text: `项目：${p.name || p.id}` });
        if (p.id === activeProjectId) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => {
        activeProjectId = sel.value;
        relPath = '';
        loadEntries();
      });
      projectBar.appendChild(sel);
    }

    clear(crumbBar);
    crumbBar.appendChild(
      el('button', {
        type: 'button',
        className: !relPath && !previewFile ? 'filter-pill is-active' : 'filter-pill',
        text: activeScope === 'artifacts' ? '产物根目录' : '工作区根目录',
        onClick: () => {
          relPath = '';
          loadEntries();
        },
      })
    );

    const parts = relPath ? relPath.split('/').filter(Boolean) : [];
    let acc = '';
    parts.forEach((segName, idx) => {
      acc = acc ? `${acc}/${segName}` : segName;
      const target = acc;
      crumbBar.appendChild(
        el('button', {
          type: 'button',
          className: idx === parts.length - 1 && !previewFile ? 'filter-pill is-active' : 'filter-pill',
          text: segName,
          onClick: () => {
            relPath = target;
            loadEntries();
          },
        })
      );
    });

    clear(contentHost);
    if (loading) {
      contentHost.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('span', { className: 'status-dot is-pulse' }),
          el('p', { className: 'empty-desc', text: '正在加载…' })
        )
      );
      return;
    }

    if (previewFile) {
      const dlUrl = api.downloadFileUrl({
        scope: activeScope,
        conversationId: activeScope === 'artifacts' ? activeConvId : '',
        projectId: activeProjectId,
        relPath: previewFile.relPath,
      });

      const bar = el(
        'div',
        { className: 'row-between' },
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            onClick: () => {
              previewFile = null;
              render();
            },
          },
          createIcon('back', 15),
          el('span', { text: '返回列表' })
        ),
        el(
          'div',
          { className: 'row-gap' },
          el('span', { className: 'muted-sm', text: formatBytes(previewFile.size || 0) }),
          el(
            'a',
            {
              className: 'btn btn-primary btn-sm',
              href: dlUrl,
              download: previewFile.name || 'download',
            },
            createIcon('download', 14),
            el('span', { text: '下载' })
          )
        )
      );

      contentHost.appendChild(bar);
      contentHost.appendChild(el('strong', { style: { fontSize: '14px' }, text: previewFile.name || previewFile.relPath }));

      const previewBox = el('div', { className: 'file-preview-box' });
      const mime = String(previewFile.mime || '').toLowerCase().split(';')[0].trim();
      const nameLower = String(previewFile.name || '').toLowerCase();

      if (previewFile.encoding === 'base64' && SAFE_RASTER_IMAGE_MIMES.has(mime)) {
        previewBox.appendChild(
          el('img', {
            className: 'file-preview-img',
            src: `data:${mime};base64,${previewFile.content || ''}`,
            alt: previewFile.name || '图片预览',
          })
        );
      } else if (previewFile.encoding !== 'base64' && (nameLower.endsWith('.md') || mime.includes('markdown'))) {
        const mdEl = el('div', { className: 'md-body' });
        mdEl.appendChild(renderMarkdown(previewFile.content || '', { onCopy: copyToClipboard }));
        previewBox.appendChild(mdEl);
      } else if (previewFile.encoding !== 'base64') {
        const pre = el('pre', { className: 'md-pre', style: { padding: '0' } });
        pre.appendChild(el('code', { text: previewFile.content || '' }));
        previewBox.appendChild(pre);
      } else {
        previewBox.appendChild(
          el('p', { className: 'muted-sm', text: '该文件格式不支持在线预览，请点击右上角「下载」查看。' })
        );
      }

      if (previewFile.truncated) {
        contentHost.appendChild(el('span', { className: 'mini-tag is-warn', text: '内容较长已截断预览，下载可获取完整文件' }));
      }
      contentHost.appendChild(previewBox);
      return;
    }

    if (entries.length === 0) {
      contentHost.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('div', { className: 'empty-icon' }, createIcon('folder', 20)),
          el('p', { className: 'empty-title', text: '当前目录为空' }),
          el('p', {
            className: 'empty-desc',
            text: activeScope === 'artifacts' ? '该会话暂未生成产物文件。' : '你可以点右上角直接上传文件到此处。',
          })
        )
      );
      return;
    }

    const listCard = el('div', { className: 'list-card' });
    const sorted = [...entries].sort(
      (a, b) => Number(Boolean(b.isDir)) - Number(Boolean(a.isDir)) || String(a.name).localeCompare(String(b.name))
    );

    for (const entry of sorted) {
      const meta = entry.isDir
        ? '文件夹'
        : `${formatBytes(entry.size || 0)}${entry.mtime ? ` · ${formatRelativeTime(entry.mtime)}` : ''}`;

      listCard.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'list-item',
            onClick: () => {
              if (entry.isDir) {
                relPath = entry.relPath;
                loadEntries();
              } else {
                openPreview(entry);
              }
            },
          },
          el(
            'div',
            { className: 'list-item-left' },
            createIcon(entry.isDir ? 'folder' : 'file', 16),
            el(
              'div',
              { className: 'col-gap', style: { gap: '2px', minWidth: '0' } },
              el('span', { className: 'list-item-name', text: entry.name }),
              el('span', { className: 'list-item-meta', text: meta })
            )
          ),
          createIcon('chevronRight', 15)
        )
      );
    }

    contentHost.appendChild(listCard);
  }

  openOverlay({ kind: 'drawer', title: '文件与产物', body });
  loadEntries();
}
