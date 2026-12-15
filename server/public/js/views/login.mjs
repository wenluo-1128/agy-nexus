import { api } from '../api.mjs';
import { clear, createBrandMark, createIcon, el } from '../dom.mjs';

export function renderLoginView({ onLoggedIn } = {}) {
  let showTotp = false;
  let showPassword = false;
  let busy = false;

  const userInput = el('input', {
    type: 'text',
    className: 'input',
    name: 'username',
    autocomplete: 'username',
    placeholder: '输入账号',
    required: true,
  });

  const passInput = el('input', {
    type: 'password',
    className: 'input',
    name: 'password',
    autocomplete: 'current-password',
    placeholder: '输入访问密码',
    required: true,
  });

  const eyeBtn = el(
    'button',
    {
      type: 'button',
      className: 'input-eye-btn',
      'aria-label': '显示或隐藏密码',
      onClick: () => {
        showPassword = !showPassword;
        passInput.type = showPassword ? 'text' : 'password';
        clear(eyeBtn);
        eyeBtn.appendChild(createIcon(showPassword ? 'eyeOff' : 'eye', 16));
      },
    },
    createIcon('eye', 16)
  );

  const passWrap = el('div', { className: 'input-wrap' }, passInput, eyeBtn);

  const totpInput = el('input', {
    type: 'text',
    className: 'input totp-input',
    name: 'totpCode',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    maxlength: '6',
    placeholder: '000000',
  });

  const totpSlot = el(
    'div',
    { className: 'totp-slot is-collapsed' },
    el(
      'div',
      { className: 'field' },
      el('label', { className: 'field-label', text: '6 位动态验证码 (2FA)' }),
      totpInput
    )
  );

  const errorBox = el('div', { className: 'error-banner', style: { display: 'none' } });

  const submitBtn = el(
    'button',
    { type: 'submit', className: 'btn btn-primary', style: { width: '100%', minHeight: '42px', marginTop: '4px' } },
    el('span', { text: '进入' })
  );

  function setError(msg) {
    if (!msg) {
      errorBox.style.display = 'none';
      errorBox.textContent = '';
    } else {
      errorBox.style.display = 'block';
      errorBox.textContent = msg;
    }
  }

  const form = el(
    'form',
    {
      className: 'login-form',
      onSubmit: async (ev) => {
        ev.preventDefault();
        if (busy) return;
        const username = userInput.value.trim();
        const password = passInput.value;
        const totpCode = showTotp ? totpInput.value.replace(/\s+/g, '') : '';
        if (!username || !password) {
          setError('请填写账号和密码');
          return;
        }
        busy = true;
        submitBtn.disabled = true;
        setError('');
        try {
          const res = await api.login({ username, password, totpCode });
          if (typeof onLoggedIn === 'function') {
            onLoggedIn(res);
          }
        } catch (err) {
          if (err?.data?.requireTotp) {
            showTotp = true;
            totpSlot.className = 'totp-slot';
            setTimeout(() => totpInput.focus(), 60);
          }
          setError(err?.message || '登录失败，请检查凭据');
        } finally {
          busy = false;
          submitBtn.disabled = false;
        }
      },
    },
    el('div', { className: 'field' }, el('label', { className: 'field-label', text: '账号' }), userInput),
    el('div', { className: 'field' }, el('label', { className: 'field-label', text: '密码' }), passWrap),
    totpSlot,
    errorBox,
    submitBtn
  );

  const shell = el(
    'div',
    { className: 'login-shell' },
    el(
      'div',
      { className: 'login-head' },
      createBrandMark(40),
      el('h1', { className: 'login-title', text: 'AGY' }),
      el('p', { className: 'login-sub', text: '连接到你的桌面 Antigravity' })
    ),
    form
  );

  setTimeout(() => {
    if (!userInput.value) userInput.focus();
    else passInput.focus();
  }, 50);

  return el('div', { className: 'login-page' }, shell);
}
