import { api } from '../api.mjs';
import { closeOverlay, confirmAction, openOverlay, showToast } from '../components/modal.mjs';
import { clear, copyToClipboard, createIcon, el } from '../dom.mjs';
import { formatBytes, formatRelativeTime, normalizeServerDomainInput } from '../state.mjs';

const AUDIT_LABELS = {
  'login.ok': '登录成功',
  'login.failed': '密码错误',
  'login.totp_failed': '动态码错误',
  'login.rate_limited': '触发限流保护',
  logout: '退出登录',
  'security.totp.enabled': '开启 2FA 二次验证',
  'security.totp.disabled': '关闭 2FA 二次验证',
  'security.revoke_all': '紧急全端下线',
  'security.csrf_blocked': '拦截跨站请求',
  'desktop.unlocked': '解锁远程触控',
  'desktop.locked': '锁定远程触控',
  'bridge.connected': '本地桥接已连接',
  'bridge.auth_failed': '桥接令牌校验失败',
  'conversation.create': '发起新会话',
  'conversation.delete': '删除会话',
  'fleet.launch': '发射多智能体军团',
  'deskdive.annotate': 'DeskDive 屏幕标注',
  'deskdive.act': 'DeskDive 桌面动作',
  'deskdive.stop': 'DeskDive 紧急停止',
  'deskdive.voice_command': 'DeskDive 语音直控',
};

function formatQuotaLabel(q) {
  const grpRaw = String(q.group || '');
  const lblRaw = String(q.label || '');
  const grp = /gemini/i.test(grpRaw)
    ? 'Gemini'
    : /claude|gpt/i.test(grpRaw)
    ? 'Claude / GPT'
    : grpRaw;
  const lbl = /five\s*hour|5h/i.test(lblRaw)
    ? '5小时剩余'
    : /weekly|week/i.test(lblRaw)
    ? '每周剩余'
    : lblRaw;
  if (grp && lbl) return `${grp} · ${lbl}`;
  return lbl || grp || '模型额度';
}

export function openSettingsDrawer({ store, actions }) {
  let secData = null;
  let appInfoData = null;
  let voiceData = null;
  let voiceDraft = {
    enabled: true,
    baseUrl: '',
    model: '',
    apiKey: '',
  };
  let voiceBusy = false;
  let totpDraft = null; // { secret, otpauthUrl }
  let loadingSec = true;
  let securityExpanded = false;
  let refreshingQuota = false;

  const nativeBridge = typeof window !== 'undefined' ? window.AgyNative : null;
  const hasNativeServerConfig = Boolean(
    nativeBridge &&
      typeof nativeBridge.getServerUrl === 'function' &&
      typeof nativeBridge.setServerUrl === 'function'
  );
  let serverUrlDraft = '';
  let defaultServerUrl = '';
  if (hasNativeServerConfig) {
    try {
      serverUrlDraft = String(nativeBridge.getServerUrl() || '');
      defaultServerUrl =
        typeof nativeBridge.getDefaultServerUrl === 'function'
          ? String(nativeBridge.getDefaultServerUrl() || '')
          : '';
    } catch {
      // ignore bridge read failures
    }
  }

  const body = el('div', { className: 'col-gap' });

  async function loadDrawerData() {
    loadingSec = true;
    render();
    const [secRes, infoRes, voiceRes] = await Promise.allSettled([
      api.securityStatus(),
      api.appInfo(),
      api.getVoiceConfig(),
    ]);
    if (secRes.status === 'fulfilled') {
      secData = secRes.value;
    } else {
      showToast(secRes.reason?.message || '获取安全状态失败', { type: 'error' });
    }
    if (infoRes.status === 'fulfilled') {
      appInfoData = infoRes.value;
    }
    if (voiceRes.status === 'fulfilled' && voiceRes.value) {
      voiceData = voiceRes.value;
      voiceDraft.enabled = voiceData.enabled !== false;
      voiceDraft.baseUrl = String(voiceData.baseUrl || '');
      voiceDraft.model = String(voiceData.model || '');
      voiceDraft.apiKey = '';
      store.setState({
        voiceConfig: {
          configured: Boolean(voiceData.configured),
          enabled: voiceData.enabled !== false,
        },
      });
    }
    loadingSec = false;
    render();
  }

  async function reloadSecurity() {
    loadingSec = true;
    render();
    try {
      secData = await api.securityStatus();
    } catch (err) {
      showToast(err?.message || '获取安全状态失败', { type: 'error' });
    } finally {
      loadingSec = false;
      render();
    }
  }

  function render() {
    const st = store.getState();
    clear(body);

    // 1. Connection & Live Host
    const online = Boolean(st.bridge?.online);
    body.appendChild(el('div', { className: 'settings-group-label', text: '连接与桌面主机' }));
    body.appendChild(
      el(
        'section',
        { className: 'card col-gap' },
        el(
          'div',
          { className: 'row-between' },
          el('strong', { style: { fontSize: '14px' }, text: st.bridge?.hostname || '桌面主机' }),
          el(
            'span',
            { className: online ? 'mini-tag is-live' : 'mini-tag is-danger' },
            el('span', { className: online ? 'status-dot is-live' : 'status-dot is-danger' }),
            el('span', { text: online ? '已连接' : '离线' })
          )
        ),
        el('div', {
          className: 'muted-sm',
          text: `Antigravity 服务：${st.bridge?.lsConnected ? '运行正常' : '未就绪'} · 在线终端：${secData?.connectedClients ?? st.bridge?.connectedClients ?? 1}`,
        })
      )
    );

    if (hasNativeServerConfig) {
      const serverInput = el('input', {
        type: 'url',
        className: 'input',
        placeholder: 'https://agy.yourdomain.com',
        value: serverUrlDraft,
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
        onInput: (e) => {
          serverUrlDraft = e.target.value;
        },
      });
      const showReset =
        Boolean(defaultServerUrl) &&
        serverUrlDraft.trim().replace(/\/+$/, '') !== defaultServerUrl.trim().replace(/\/+$/, '');

      body.appendChild(
        el(
          'section',
          { className: 'card col-gap', style: { gap: '8px' } },
          el(
            'div',
            { className: 'row-between' },
            el('strong', { style: { fontSize: '13.5px' }, text: '服务器域名' }),
            el('span', { className: 'muted-sm', text: '仅限 HTTPS' })
          ),
          serverInput,
          el('div', {
            className: 'muted-sm',
            text: '填写你自部署的中继服务器域名（如 agy.yourdomain.com），保存后将锁定至该单域沙箱并重新加载。',
          }),
          el(
            'div',
            { className: 'row-gap', style: { justifyContent: 'flex-end', flexWrap: 'wrap' } },
            showReset
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-ghost btn-sm',
                  text: '恢复默认',
                  onClick: () => {
                    try {
                      if (typeof nativeBridge.resetServerUrl === 'function') {
                        nativeBridge.resetServerUrl();
                        showToast('正在恢复默认服务器…');
                      }
                    } catch {
                      showToast('恢复默认失败', { type: 'error' });
                    }
                  },
                })
              : null,
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              text: '保存并切换',
              onClick: () => {
                const check = normalizeServerDomainInput(serverInput.value);
                if (!check.ok) {
                  showToast(check.error || '请输入合法的 HTTPS 域名', { type: 'error' });
                  return;
                }
                try {
                  const accepted = nativeBridge.setServerUrl(check.url);
                  if (accepted === false) {
                    showToast('安卓端校验未通过，请检查域名格式', { type: 'error' });
                    return;
                  }
                  showToast(`正在切换到 ${check.host}…`);
                } catch {
                  showToast('切换服务器失败', { type: 'error' });
                }
              },
            })
          )
        )
      );
    }

    // 2. Live Quota Gauges
    const quotaItems = st.quotas || [];
    const quotaList = el('div', { className: 'col-gap' });
    if (quotaItems.length === 0) {
      quotaList.appendChild(el('div', { className: 'muted-sm', text: '暂未获取到额度信息，可点击刷新。' }));
    } else {
      for (const q of quotaItems) {
        const pct = Math.max(0, Math.min(100, Number(q.remainingPercent ?? 0)));
        const fillCls =
          pct <= 15
            ? 'quota-meter-fill is-danger'
            : pct <= 35
            ? 'quota-meter-fill is-warn'
            : 'quota-meter-fill';
        quotaList.appendChild(
          el(
            'div',
            { className: 'col-gap', style: { gap: '5px' } },
            el(
              'div',
              { className: 'row-between', style: { fontSize: '13px' } },
              el('span', { text: formatQuotaLabel(q) }),
              el('strong', { style: { fontVariantNumeric: 'tabular-nums' }, text: `${Math.round(pct)}%` })
            ),
            el('div', { className: 'quota-meter' }, el('div', { className: fillCls, style: { width: `${pct}%` } })),
            q.resetAt ? el('span', { className: 'muted-sm', text: `重置时间：${q.resetAt}` }) : null
          )
        );
      }
    }

    body.appendChild(
      el(
        'div',
        { className: 'row-between', style: { marginTop: '2px' } },
        el('div', { className: 'settings-group-label', text: '模型额度' }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            disabled: refreshingQuota,
            onClick: async () => {
              refreshingQuota = true;
              render();
              await actions.refreshQuota(true);
              refreshingQuota = false;
              render();
            },
          },
          createIcon('refresh', 13),
          el('span', { text: refreshingQuota ? '刷新中…' : '刷新' })
        )
      )
    );
    body.appendChild(el('section', { className: 'card col-gap' }, quotaList));

    // 3. Appearance Theme
    body.appendChild(el('div', { className: 'settings-group-label', text: '外观与显示' }));
    body.appendChild(
      el(
        'section',
        { className: 'card row-between' },
        el(
          'div',
          {},
          el('strong', { style: { fontSize: '14px' }, text: '界面主题' }),
          el('div', { className: 'muted-sm', text: st.theme === 'dark' ? '徕卡炭黑' : '暖瓷纸墨' })
        ),
        el(
          'div',
          { className: 'seg-group' },
          el('button', {
            type: 'button',
            className: st.theme === 'light' ? 'seg-btn is-active' : 'seg-btn',
            text: '亮色',
            onClick: () => {
              actions.setTheme('light');
              render();
            },
          }),
          el('button', {
            type: 'button',
            className: st.theme === 'dark' ? 'seg-btn is-active' : 'seg-btn',
            text: '暗黑',
            onClick: () => {
              actions.setTheme('dark');
              render();
            },
          })
        )
      )
    );

    // 4. AI Voice Polish Configuration
    const voiceConfigured = Boolean(voiceData?.configured);
    const baseUrlInput = el('input', {
      type: 'url',
      className: 'input',
      value: voiceDraft.baseUrl,
      placeholder: 'https://api.openai.com/v1',
      onInput: () => {
        voiceDraft.baseUrl = baseUrlInput.value;
      },
    });
    const voiceModelInput = el('input', {
      type: 'text',
      className: 'input',
      value: voiceDraft.model,
      placeholder: 'gpt-4o-mini',
      onInput: () => {
        voiceDraft.model = voiceModelInput.value;
      },
    });
    const voiceKeyInput = el('input', {
      type: 'password',
      className: 'input',
      autocomplete: 'off',
      value: voiceDraft.apiKey,
      placeholder: voiceConfigured ? '已安全加密保存（留空则保持不变）' : '填入 OpenAI 兼容 API Key 后启用',
      onInput: () => {
        voiceDraft.apiKey = voiceKeyInput.value;
      },
    });

    body.appendChild(el('div', { className: 'settings-group-label', text: '语音识别与润色' }));
    body.appendChild(
      el(
        'section',
        { className: 'card col-gap' },
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'row-gap', style: { gap: '6px' } },
            createIcon('refine', 15),
            el('strong', { style: { fontSize: '14px' }, text: '语音 AI 润色优化' })
          ),
          el('span', {
            className: voiceConfigured ? 'mini-tag is-live' : 'mini-tag is-warn',
            text: voiceConfigured ? '已就绪' : '未配置 API Key',
          })
        ),
        el('div', {
          className: 'muted-sm',
          text: '语音转文字默认调用本电脑反重力内置语音识别（免配置、不写入电脑输入框；离线自动兜底本地 Whisper）。下方 API Key 仅用于可选的 AI 文本润色增强。',
        }),
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'col-gap', style: { gap: '2px' } },
            el('span', { style: { fontSize: '13.5px', fontWeight: '540' }, text: '自动润色语音' }),
            el('span', { className: 'muted-sm', text: '语音识别结束后自动去口癖并修正标点' })
          ),
          el(
            'div',
            { className: 'seg-group' },
            el('button', {
              type: 'button',
              className: voiceDraft.enabled ? 'seg-btn is-active' : 'seg-btn',
              text: '开启',
              onClick: () => {
                voiceDraft.enabled = true;
                render();
              },
            }),
            el('button', {
              type: 'button',
              className: !voiceDraft.enabled ? 'seg-btn is-active' : 'seg-btn',
              text: '关闭',
              onClick: () => {
                voiceDraft.enabled = false;
                render();
              },
            })
          )
        ),
        el('div', { className: 'field' }, el('span', { className: 'field-label', text: 'Base URL' }), baseUrlInput),
        el('div', { className: 'field' }, el('span', { className: 'field-label', text: 'Model' }), voiceModelInput),
        el('div', { className: 'field' }, el('span', { className: 'field-label', text: 'API Key' }), voiceKeyInput),
        el(
          'div',
          { className: 'row-gap', style: { justifyContent: 'flex-end', flexWrap: 'wrap' } },
          voiceConfigured
            ? el('button', {
                type: 'button',
                className: 'btn btn-danger-soft btn-sm',
                disabled: voiceBusy,
                text: '清除 Key',
                onClick: async () => {
                  voiceBusy = true;
                  render();
                  try {
                    const res = await api.saveVoiceConfig({
                      enabled: voiceDraft.enabled,
                      baseUrl: voiceDraft.baseUrl.trim(),
                      model: voiceDraft.model.trim(),
                      clearApiKey: true,
                      clearKey: true,
                      apiKey: '',
                    });
                    voiceData = res?.config || res || { ...voiceData, configured: false };
                    voiceDraft.apiKey = '';
                    store.setState({
                      voiceConfig: {
                        configured: Boolean(voiceData?.configured),
                        enabled: Boolean(voiceDraft.enabled),
                      },
                    });
                    showToast('已清除 API Key', { type: 'success' });
                  } catch (err) {
                    showToast(err?.message || '清除失败', { type: 'error' });
                  } finally {
                    voiceBusy = false;
                    render();
                  }
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            disabled: voiceBusy,
            text: voiceBusy ? '保存中…' : '保存设置',
            onClick: async () => {
              voiceBusy = true;
              render();
              try {
                const payload = {
                  enabled: Boolean(voiceDraft.enabled),
                  baseUrl: voiceDraft.baseUrl.trim(),
                  model: voiceDraft.model.trim(),
                };
                const nextKey = voiceDraft.apiKey.trim();
                if (nextKey) payload.apiKey = nextKey;
                const res = await api.saveVoiceConfig(payload);
                voiceData = res?.config || res || voiceData;
                voiceDraft.apiKey = '';
                store.setState({
                  voiceConfig: {
                    configured: Boolean(voiceData?.configured),
                    enabled: Boolean(voiceDraft.enabled),
                  },
                });
                showToast('语音润色设置已保存', { type: 'success' });
              } catch (err) {
                showToast(err?.message || '保存设置失败', { type: 'error' });
              } finally {
                voiceBusy = false;
                render();
              }
            },
          })
        )
      )
    );

    // 5. Mobile App & PWA Install
    body.appendChild(el('div', { className: 'settings-group-label', text: '移动客户端' }));
    const installChildren = [];

    if (appInfoData?.androidApkAvailable) {
      const apkName = appInfoData.filename || 'AGY.apk';
      const apkSize = appInfoData.sizeBytes ? formatBytes(appInfoData.sizeBytes) : '';
      installChildren.push(
        el(
          'div',
          { className: 'apk-download-row' },
          el(
            'div',
            { className: 'row-gap', style: { minWidth: '0' } },
            createIcon('smartphone', 18),
            el(
              'div',
              { className: 'col-gap', style: { gap: '1px', minWidth: '0' } },
              el('strong', { style: { fontSize: '13.5px' }, text: 'Android 原生 App' }),
              el('span', {
                className: 'muted-sm',
                text: apkSize ? `${apkName} · ${apkSize}` : apkName,
              })
            )
          ),
          el(
            'a',
            {
              className: 'btn btn-primary btn-sm',
              href: '/api/app/android-apk',
              download: apkName,
            },
            createIcon('download', 14),
            el('span', { text: '下载 Android 原生 App' })
          )
        )
      );
    }

    installChildren.push(
      el(
        'div',
        { className: 'col-gap', style: { gap: '6px' } },
        el('strong', { style: { fontSize: '13.5px' }, text: 'iOS / 桌面浏览器 (PWA)' }),
        el('div', {
          className: 'muted-sm',
          text: 'Safari 点击底部分享 →「添加到主屏幕」，即可全屏沉浸运行。',
        }),
        st.deferredInstallPrompt
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                style: { alignSelf: 'flex-start' },
                onClick: () => actions.promptPwaInstall(),
              },
              createIcon('download', 14),
              el('span', { text: '添加到主屏幕' })
            )
          : null
      )
    );

    body.appendChild(el('section', { className: 'card col-gap' }, installChildren));

    // 5. Collapsible Account & Security Sub-section
    const totpEnabled = Boolean(secData?.totpEnabled);
    body.appendChild(el('div', { className: 'settings-group-label', text: '安全与审计' }));
    body.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'settings-disclosure-btn',
          onClick: () => {
            securityExpanded = !securityExpanded;
            render();
          },
        },
        el(
          'div',
          { className: 'row-gap' },
          createIcon('shield', 16),
          el(
            'div',
            { className: 'col-gap', style: { gap: '1px' } },
            el('strong', { style: { fontSize: '14px' }, text: '账号与安全' }),
            el('span', {
              className: 'muted-sm',
              text: loadingSec
                ? '正在加载…'
                : `2FA ${totpEnabled ? '已开启' : '未开启'} · 审计日志 · 紧急全端下线`,
            })
          )
        ),
        createIcon(securityExpanded ? 'chevronUp' : 'chevronDown', 16)
      )
    );

    if (securityExpanded) {
      const secStack = el('div', { className: 'col-gap' });

      // 5a. 2FA Card (Hardened: Enable & Disable both require password + 6-digit TOTP code)
      const totpCardBody = el('div', { className: 'col-gap' });
      if (loadingSec) {
        totpCardBody.appendChild(el('span', { className: 'muted-sm', text: '正在加载安全配置…' }));
      } else if (totpEnabled) {
        const pwInput = el('input', {
          type: 'password',
          className: 'input',
          autocomplete: 'current-password',
          placeholder: '输入当前主密码',
        });
        const codeInput = el('input', {
          type: 'text',
          className: 'input totp-input',
          inputmode: 'numeric',
          autocomplete: 'one-time-code',
          maxlength: '6',
          placeholder: '输入当前 6 位动态码',
        });
        totpCardBody.appendChild(
          el('div', { className: 'muted-sm', text: '关闭 2FA 需要同时验证当前主密码与 6 位动态验证码。' }),
          pwInput,
          codeInput,
          el('button', {
            type: 'button',
            className: 'btn btn-danger-soft btn-sm',
            style: { alignSelf: 'flex-start' },
            text: '关闭 2FA 二次验证',
            onClick: async () => {
              const password = pwInput.value;
              const code = codeInput.value.replace(/\s+/g, '');
              if (!password) {
                showToast('请先输入当前主密码', { type: 'error' });
                pwInput.focus();
                return;
              }
              if (!/^\d{6}$/.test(code)) {
                showToast('请输入当前 6 位动态验证码', { type: 'error' });
                codeInput.focus();
                return;
              }
              try {
                await api.totpDisable({ password, code });
                showToast('已关闭二次验证', { type: 'success' });
                totpDraft = null;
                await reloadSecurity();
              } catch (err) {
                showToast(err?.message || '关闭失败', { type: 'error' });
              }
            },
          })
        );
      } else if (totpDraft) {
        const pwInput = el('input', {
          type: 'password',
          className: 'input',
          autocomplete: 'current-password',
          placeholder: '输入当前主密码确认绑定',
        });
        const codeInput = el('input', {
          type: 'text',
          className: 'input totp-input',
          inputmode: 'numeric',
          autocomplete: 'one-time-code',
          maxlength: '6',
          placeholder: '输入验证器 6 位数字',
        });

        totpCardBody.appendChild(
          el('div', { className: 'muted-sm', text: '1. 复制下方密钥添加到验证器（Google / Microsoft Authenticator / 1Password）：' }),
          el(
            'div',
            { className: 'row-between mono-box' },
            el('span', { text: totpDraft.secret }),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                onClick: async () => {
                  const ok = await copyToClipboard(totpDraft.secret);
                  showToast(ok ? '已复制密钥' : '复制失败', { type: ok ? 'success' : 'error' });
                },
              },
              createIcon('copy', 13),
              el('span', { text: '复制' })
            )
          ),
          el(
            'div',
            { className: 'row-between mono-box', style: { fontSize: '11px' } },
            el('span', { text: totpDraft.otpauthUrl }),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                onClick: async () => {
                  const ok = await copyToClipboard(totpDraft.otpauthUrl);
                  showToast(ok ? '已复制 otpauth 链接' : '复制失败', { type: ok ? 'success' : 'error' });
                },
              },
              createIcon('copy', 13),
              el('span', { text: '复制' })
            )
          ),
          el('div', { className: 'muted-sm', text: '2. 输入当前主密码与验证器显示的 6 位验证码完成开启：' }),
          pwInput,
          codeInput,
          el(
            'div',
            { className: 'row-gap', style: { justifyContent: 'flex-end' } },
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              text: '取消',
              onClick: () => {
                totpDraft = null;
                render();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              text: '验证并开启 2FA',
              onClick: async () => {
                const password = pwInput.value;
                const code = codeInput.value.replace(/\s+/g, '');
                if (!password) {
                  showToast('请输入当前主密码', { type: 'error' });
                  pwInput.focus();
                  return;
                }
                if (!/^\d{6}$/.test(code)) {
                  showToast('请输入 6 位数字验证码', { type: 'error' });
                  codeInput.focus();
                  return;
                }
                try {
                  await api.totpEnable({ code, password });
                  totpDraft = null;
                  showToast('二次验证已成功开启', { type: 'success' });
                  await reloadSecurity();
                } catch (err) {
                  showToast(err?.message || '验证失败', { type: 'error' });
                }
              },
            })
          )
        );
      } else {
        totpCardBody.appendChild(
          el('div', { className: 'muted-sm', text: '开启后登录需同时校验主密码与 6 位动态口令。' }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              style: { alignSelf: 'flex-start' },
              onClick: async () => {
                try {
                  const res = await api.totpSetup();
                  totpDraft = { secret: res.secret, otpauthUrl: res.otpauthUrl };
                  render();
                } catch (err) {
                  showToast(err?.message || '生成密钥失败', { type: 'error' });
                }
              },
            },
            createIcon('shield', 14),
            el('span', { text: '配置 2FA 动态口令' })
          )
        );
      }

      secStack.appendChild(
        el(
          'section',
          { className: 'card col-gap' },
          el(
            'div',
            { className: 'row-between' },
            el('strong', { style: { fontSize: '13.5px' }, text: '二次验证 (2FA TOTP)' }),
            el('span', {
              className: totpEnabled ? 'mini-tag is-live' : 'mini-tag is-warn',
              text: totpEnabled ? '已开启' : '未开启',
            })
          ),
          totpCardBody
        )
      );

      // 5b. Audit Log
      const auditLogs = secData?.auditLog || [];
      const auditList = el('div', { className: 'list-card' });
      if (auditLogs.length === 0) {
        auditList.appendChild(el('div', { className: 'list-item muted-sm', text: '暂无审计记录' }));
      } else {
        for (const item of auditLogs.slice(0, 15)) {
          const label = AUDIT_LABELS[item.type] || item.type;
          auditList.appendChild(
            el(
              'div',
              { className: 'list-item' },
              el(
                'div',
                { className: 'col-gap', style: { gap: '2px', minWidth: '0' } },
                el('span', { className: 'list-item-name', text: label }),
                el('span', {
                  className: 'list-item-meta',
                  text: `${item.ip || '本机'}${item.detail ? ` · ${item.detail}` : ''}`,
                })
              ),
              el('span', { className: 'list-item-meta', text: formatRelativeTime(item.ts) })
            )
          );
        }
      }
      secStack.appendChild(
        el(
          'section',
          { className: 'col-gap' },
          el('div', { className: 'settings-group-label', text: '最近安全审计' }),
          auditList
        )
      );

      // 5c. Panic Revoke
      secStack.appendChild(
        el(
          'section',
          { className: 'card is-danger-zone col-gap' },
          el('strong', { style: { fontSize: '13.5px', color: 'var(--danger)' }, text: '紧急全端下线' }),
          el('div', { className: 'muted-sm', text: '立即作废所有设备登录凭据并断开实时通道。' }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-danger btn-sm',
              style: { alignSelf: 'flex-start' },
              onClick: async () => {
                const ok = await confirmAction({
                  title: '确认紧急全端下线？',
                  message: '此操作会立即作废所有手机与浏览器上的登录凭据，并切断全部实时通道。需要重新输入密码登录。',
                  confirmLabel: '立即全端下线',
                  danger: true,
                });
                if (!ok) return;
                try {
                  await api.revokeAllSessions();
                  showToast('已强制吊销全部会话', { type: 'success' });
                  actions.forceSignedOut();
                } catch (err) {
                  showToast(err?.message || '吊销失败', { type: 'error' });
                }
              },
            },
            createIcon('power', 14),
            el('span', { text: '紧急全端下线' })
          )
        )
      );

      body.appendChild(secStack);
    }

    // 6. Sign out
    body.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary',
          style: { width: '100%', marginTop: '4px' },
          onClick: async () => {
            closeOverlay();
            await actions.logout();
          },
        },
        el('span', { text: '退出当前登录' })
      )
    );
  }

  openOverlay({ kind: 'drawer', title: '工作台设置', body });
  loadDrawerData();
}
