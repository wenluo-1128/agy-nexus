import { clear, createIcon, el } from '../dom.mjs';

let activeCloser = null;

export function hasOpenOverlay() {
  return Boolean(activeCloser);
}

export function showToast(message, { type = 'info', duration = 2600, actionLabel = '', onClick = null } = {}) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const cls =
    type === 'error'
      ? 'toast is-error'
      : type === 'success'
      ? 'toast is-success'
      : 'toast';

  const leading =
    type === 'error'
      ? el('span', { className: 'toast-icon' }, createIcon('alertCircle', 15))
      : type === 'success'
      ? el('span', { className: 'toast-icon is-live' }, createIcon('check', 15))
      : el('span', { className: 'status-dot' });

  const children = [leading, el('span', { className: 'toast-text', text: message })];
  if (actionLabel) {
    children.push(el('span', { className: 'toast-action', text: actionLabel }));
  }

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-6px)';
    toast.style.transition = 'opacity 180ms, transform 180ms';
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 190);
  };

  const toast = el(
    typeof onClick === 'function' ? 'button' : 'div',
    typeof onClick === 'function'
      ? {
          type: 'button',
          className: `${cls} is-clickable`,
          onClick: () => {
            dismiss();
            onClick();
          },
        }
      : { className: cls },
    children
  );
  root.appendChild(toast);

  setTimeout(dismiss, duration);
}

export function closeOverlay() {
  if (activeCloser) {
    const fn = activeCloser;
    activeCloser = null;
    fn();
  }
}

export function openOverlay({ kind = 'modal', title = '', body, footer, onClose } = {}) {
  closeOverlay();
  const root = document.getElementById('overlay-root');
  if (!root) return () => {};

  const backdropCls =
    kind === 'drawer' ? 'backdrop is-drawer' : kind === 'modal' ? 'backdrop is-center' : 'backdrop';
  const panelCls =
    kind === 'drawer' ? 'drawer-panel' : kind === 'sheet' ? 'sheet-panel' : 'modal-panel';

  const closeBtn = el(
    'button',
    { type: 'button', className: 'icon-btn', 'aria-label': '关闭', onClick: () => close() },
    createIcon('close', 18)
  );

  const panelChildren = [
    el('div', { className: 'panel-head' }, el('h2', { className: 'panel-title', text: title }), closeBtn),
    el('div', { className: 'panel-body' }, body),
  ];

  if (footer) {
    panelChildren.push(el('div', { className: 'panel-foot' }, footer));
  }

  const panel = el('div', { className: panelCls, role: 'dialog', 'aria-modal': 'true' }, panelChildren);
  const backdrop = el(
    'div',
    {
      className: backdropCls,
      onClick: (ev) => {
        if (ev.target === backdrop) close();
      },
    },
    panel
  );

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKeyDown);

  function close() {
    document.removeEventListener('keydown', onKeyDown);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    if (activeCloser === close) activeCloser = null;
    if (typeof onClose === 'function') onClose();
  }

  activeCloser = close;
  clear(root);
  root.appendChild(backdrop);
  return close;
}

export function confirmAction({
  title = '请确认操作',
  message = '',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeOverlay();
      resolve(val);
    };

    const body = el('p', {
      className: 'md-p',
      style: { color: 'var(--ink-secondary)', margin: '0' },
      text: message,
    });

    const footer = [
      el('button', { type: 'button', className: 'btn btn-secondary', text: cancelLabel, onClick: () => finish(false) }),
      el('button', {
        type: 'button',
        className: danger ? 'btn btn-danger' : 'btn btn-primary',
        text: confirmLabel,
        onClick: () => finish(true),
      }),
    ];

    openOverlay({
      kind: 'modal',
      title,
      body,
      footer,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
    });
  });
}

export function promptText({
  title = '编辑内容',
  label = '',
  initialValue = '',
  placeholder = '',
  confirmLabel = '保存',
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const input = el('input', {
      type: 'text',
      className: 'input',
      value: initialValue,
      placeholder,
    });

    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeOverlay();
      resolve(val);
    };

    const form = el(
      'form',
      {
        className: 'col-gap',
        onSubmit: (ev) => {
          ev.preventDefault();
          finish(input.value.trim());
        },
      },
      label ? el('label', { className: 'field-label', text: label }) : null,
      input
    );

    const footer = [
      el('button', { type: 'button', className: 'btn btn-secondary', text: '取消', onClick: () => finish(null) }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        text: confirmLabel,
        onClick: () => finish(input.value.trim()),
      }),
    ];

    openOverlay({
      kind: 'modal',
      title,
      body: form,
      footer,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      },
    });

    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  });
}
