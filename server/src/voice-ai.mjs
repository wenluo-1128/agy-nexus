import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENC_PREFIX = 'enc:v1:';
const ENC_AAD = Buffer.from('agy-nexus-voice-ai-v1', 'utf8');
const DEFAULT_VOICE_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_VOICE_MODEL = 'gpt-4o-mini';
const MAX_VOICE_TEXT_LENGTH = 8000;
const VOICE_POLISH_TIMEOUT_MS = 12_000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  '169.254.169.254',
  '100.100.100.200',
]);

const VOICE_POLISH_SYSTEM_PROMPT = [
  '你是一个专业的中文语音指令整理助手。',
  '用户通过语音识别口述对开发/编程助手的操作指令，原文可能包含口头禅（如“嗯、啊、就是、然后、我想一下、那个”）和同音错别字（如“按住端→安卓端”、“布署→部署”、“接口调通→接口联调”等）。',
  '请严格遵守以下规则：',
  '1. 去除无意义口头禅、重复卡顿和冗余语气词；',
  '2. 修正明显的语音识别同音错字，保持技术术语准确；',
  '3. 保持原意、条理清晰、精炼准确，严禁自行编造额外需求或改变用户意图；',
  '4. 只输出润色后的最终指令文本，不要添加解释、前缀或引号。',
].join('\n');

function createValidationError(message, code = 'INVALID_VOICE_BASE_URL') {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

function isBlockedIpv4Parts(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (includes 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 (127.0.0.1 handled before this check)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  return isBlockedIpv4Parts(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]));
}

function isBlockedIpv6(host) {
  const inner = host.slice(1, -1).toLowerCase();
  if (!inner || inner === '::' || inner === '0:0:0:0:0:0:0:0') return true;

  if (inner.startsWith('::ffff:')) {
    const tail = inner.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) {
      return isBlockedIpv4(tail);
    }
    const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexPair) {
      const hi = parseInt(hexPair[1], 16);
      const lo = parseInt(hexPair[2], 16);
      return isBlockedIpv4Parts((hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
    }
    return true;
  }

  const firstSeg = inner.split(':')[0] || '0';
  const firstVal = parseInt(firstSeg, 16);
  if (Number.isNaN(firstVal)) return true;
  if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254)
  if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** Validate Voice AI baseUrl against SSRF, unsafe schemes, and non-loopback plain HTTP. */
export function validateVoiceBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw createValidationError('语音 AI 接口地址不能为空');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 1024) {
    throw createValidationError('语音 AI 接口地址过长');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createValidationError('语音 AI 接口地址格式无效');
  }

  if (parsed.username || parsed.password) {
    throw createValidationError('语音 AI 接口地址不允许包含用户名或密码');
  }
  if (parsed.hash) {
    throw createValidationError('语音 AI 接口地址不允许包含片段标识');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw createValidationError('语音 AI 接口仅支持 HTTPS 或本地回环 HTTP 协议');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw createValidationError('语音 AI 接口地址缺少主机名');
  }

  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw createValidationError('非本地回环地址必须使用 HTTPS');
  }

  if (!isLoopback) {
    if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
      throw createValidationError('不允许使用内网或元数据主机地址');
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && isBlockedIpv4(host)) {
      throw createValidationError('不允许使用内网或保留 IPv4 地址');
    }
    if (host.startsWith('[') && host.endsWith(']') && isBlockedIpv6(host)) {
      throw createValidationError('不允许使用内网或保留 IPv6 地址');
    }
  }

  return parsed.search ? parsed.href : parsed.href.replace(/\/+$/, '');
}

/** Derive 32-byte AES-256-GCM key for Voice AI secrets via HKDF-SHA256. */
export function deriveVoiceAiEncryptionKey(sessionSecret) {
  if (typeof sessionSecret !== 'string' || !sessionSecret) return null;
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(sessionSecret, 'utf8'),
    Buffer.from('agy-nexus-voice-ai', 'utf8'),
    Buffer.from('v1', 'utf8'),
    32
  );
  return Buffer.from(derived);
}

function encryptSecret(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(ENC_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptSecret(encoded, key) {
  if (typeof encoded !== 'string' || !encoded.startsWith(ENC_PREFIX) || !key) return '';
  const body = encoded.slice(ENC_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'base64');
    const tag = Buffer.from(parts[1], 'base64');
    const ciphertext = Buffer.from(parts[2], 'base64');
    if (iv.length !== 12 || tag.length !== 16) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ENC_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function maskApiKey(key) {
  const clean = typeof key === 'string' ? key.trim() : '';
  if (!clean) return '';
  if (clean.length <= 8) return '••••';
  const tail = clean.slice(-4);
  if (clean.startsWith('sk-') && clean.length >= 10) {
    return `sk-••••${tail}`;
  }
  return `••••${tail}`;
}

function normalizeEnvDefaults(envDefaults = {}) {
  let safeBaseUrl = DEFAULT_VOICE_BASE_URL;
  if (typeof envDefaults.baseUrl === 'string' && envDefaults.baseUrl.trim()) {
    try {
      safeBaseUrl = validateVoiceBaseUrl(envDefaults.baseUrl);
    } catch {
      safeBaseUrl = DEFAULT_VOICE_BASE_URL;
    }
  }
  const model = typeof envDefaults.model === 'string' && envDefaults.model.trim()
    ? envDefaults.model.trim().slice(0, 128)
    : DEFAULT_VOICE_MODEL;
  const apiKey = typeof envDefaults.apiKey === 'string' ? envDefaults.apiKey.trim() : '';
  const enabled = envDefaults.enabled === undefined ? true : Boolean(envDefaults.enabled);
  return { apiKey, baseUrl: safeBaseUrl, model, enabled };
}

/** Persistent store for Voice AI polish settings with encrypted API key at rest. */
export class VoiceAiStore {
  constructor(filePath, { sessionSecret = '', encryptionKey = null, envDefaults = {} } = {}) {
    this.filePath = filePath;
    if (Buffer.isBuffer(encryptionKey) && encryptionKey.length === 32) {
      this._encKey = Buffer.from(encryptionKey);
    } else if (sessionSecret) {
      this._encKey = deriveVoiceAiEncryptionKey(sessionSecret);
    } else {
      this._encKey = null;
    }
    this.envDefaults = normalizeEnvDefaults(envDefaults);
    this._storeApiKeyPlain = '';
    this.state = {
      baseUrl: '',
      model: '',
      apiKeyEnc: '',
      enabled: null,
      autoPolish: true,
    };
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;

      let baseUrl = '';
      if (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()) {
        try {
          baseUrl = validateVoiceBaseUrl(parsed.baseUrl);
        } catch {
          baseUrl = '';
        }
      }
      const model = typeof parsed.model === 'string' ? parsed.model.trim().slice(0, 128) : '';
      const encKeyStr = typeof parsed.apiKeyEnc === 'string' ? parsed.apiKeyEnc : '';
      const plainKey = encKeyStr.startsWith(ENC_PREFIX) && this._encKey
        ? decryptSecret(encKeyStr, this._encKey)
        : '';

      this._storeApiKeyPlain = plainKey;
      this.state = {
        baseUrl,
        model,
        apiKeyEnc: plainKey ? encKeyStr : '',
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : null,
        autoPolish: typeof parsed.autoPolish === 'boolean' ? parsed.autoPolish : true,
      };
    } catch {
      // keep defaults on corrupted state
    }
  }

  _persist() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const toWrite = {
      baseUrl: this.state.baseUrl,
      model: this.state.model,
      apiKeyEnc: this.state.apiKeyEnc,
      enabled: this.state.enabled,
      autoPolish: this.state.autoPolish,
    };
    fs.writeFileSync(tmpPath, JSON.stringify(toWrite, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // windows ignores POSIX chmod
    }
  }

  getEffectiveConfig() {
    const storeKey = this._storeApiKeyPlain;
    const envKey = this.envDefaults.apiKey;
    const effectiveKey = storeKey || envKey || '';
    const source = storeKey ? 'store' : (envKey ? 'env' : 'none');
    const enabled = this.state.enabled !== null ? this.state.enabled : this.envDefaults.enabled;
    const autoPolish = typeof this.state.autoPolish === 'boolean' ? this.state.autoPolish : true;
    const baseUrl = this.state.baseUrl || this.envDefaults.baseUrl;
    const model = this.state.model || this.envDefaults.model;
    return {
      configured: Boolean(effectiveKey),
      source,
      enabled,
      autoPolish,
      baseUrl,
      model,
      apiKey: effectiveKey,
    };
  }

  getPublicConfig() {
    const effective = this.getEffectiveConfig();
    return {
      configured: effective.configured,
      source: effective.source,
      enabled: effective.enabled,
      autoPolish: effective.autoPolish,
      baseUrl: effective.baseUrl,
      model: effective.model,
      apiKeyMasked: maskApiKey(effective.apiKey),
    };
  }

  saveConfig({ baseUrl, model, apiKey, clearApiKey, enabled, autoPolish } = {}) {
    let nextBaseUrl = this.state.baseUrl;
    if (baseUrl !== undefined) {
      const raw = typeof baseUrl === 'string' ? baseUrl.trim() : String(baseUrl ?? '').trim();
      nextBaseUrl = raw ? validateVoiceBaseUrl(raw) : '';
    }

    let nextModel = this.state.model;
    if (model !== undefined) {
      const cleanModel = typeof model === 'string' ? model.trim() : String(model ?? '').trim();
      if (/[\r\n\0]/.test(cleanModel)) {
        throw createValidationError('模型名称包含非法字符', 'INVALID_ARGUMENT');
      }
      nextModel = cleanModel.slice(0, 128);
    }

    let nextPlainKey = this._storeApiKeyPlain;
    let nextEncKey = this.state.apiKeyEnc;
    if (clearApiKey === true) {
      nextPlainKey = '';
      nextEncKey = '';
    } else if (typeof apiKey === 'string' && apiKey.trim() !== '') {
      const cleanKey = apiKey.trim();
      if (/[\r\n\0]/.test(cleanKey)) {
        throw createValidationError('API Key 包含非法字符', 'INVALID_ARGUMENT');
      }
      nextPlainKey = cleanKey;
      nextEncKey = this._encKey ? encryptSecret(cleanKey, this._encKey) : '';
    }

    const nextEnabled = enabled !== undefined ? Boolean(enabled) : this.state.enabled;
    const nextAutoPolish = autoPolish !== undefined ? Boolean(autoPolish) : this.state.autoPolish;

    this._storeApiKeyPlain = nextPlainKey;
    this.state = {
      baseUrl: nextBaseUrl,
      model: nextModel,
      apiKeyEnc: nextEncKey,
      enabled: nextEnabled,
      autoPolish: nextAutoPolish,
    };
    this._persist();
    return this.getPublicConfig();
  }
}

/** Polish dictated Chinese voice command text via OpenAI-compatible chat/completions with graceful fallback. */
export async function polishVoiceText(text, config = {}, { fetchFn = fetch } = {}) {
  const cleanText = typeof text === 'string' ? text.slice(0, MAX_VOICE_TEXT_LENGTH).trim() : '';
  const hasKey = Boolean(config?.apiKey);

  if (!cleanText) {
    return {
      ok: true,
      configured: hasKey,
      polished: false,
      text: '',
    };
  }

  if (!config?.enabled) {
    return {
      ok: true,
      configured: hasKey,
      polished: false,
      text: cleanText,
      reason: 'DISABLED',
    };
  }

  if (!hasKey) {
    return {
      ok: true,
      configured: false,
      polished: false,
      text: cleanText,
      reason: 'API_KEY_NOT_CONFIGURED',
    };
  }

  let safeBaseUrl;
  try {
    safeBaseUrl = validateVoiceBaseUrl(config.baseUrl || DEFAULT_VOICE_BASE_URL);
  } catch (err) {
    return {
      ok: true,
      configured: true,
      polished: false,
      text: cleanText,
      error: err?.message || '无效的语音 AI 接口地址',
    };
  }

  const endpoint = safeBaseUrl.endsWith('/chat/completions')
    ? safeBaseUrl
    : `${safeBaseUrl}/chat/completions`;
  const model = (typeof config.model === 'string' && config.model.trim()) || DEFAULT_VOICE_MODEL;

  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(VOICE_POLISH_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: VOICE_POLISH_SYSTEM_PROMPT },
          { role: 'user', content: cleanText },
        ],
      }),
    });

    if (!res || !res.ok) {
      return {
        ok: true,
        configured: true,
        polished: false,
        text: cleanText,
        error: `AI 服务返回异常 (${res ? res.status : 'NO_RESPONSE'})`,
      };
    }

    const payload = await res.json();
    const rawContent = payload?.choices?.[0]?.message?.content;
    const polishedText = typeof rawContent === 'string' ? rawContent.trim() : '';
    if (!polishedText) {
      return {
        ok: true,
        configured: true,
        polished: false,
        text: cleanText,
        error: 'AI 返回润色内容为空',
      };
    }

    return {
      ok: true,
      configured: true,
      polished: true,
      text: polishedText,
      originalText: cleanText,
      model,
    };
  } catch (err) {
    const msg = err?.name === 'TimeoutError'
      ? '语音润色请求超时'
      : '语音润色请求失败';
    return {
      ok: true,
      configured: true,
      polished: false,
      text: cleanText,
      error: msg,
    };
  }
}

const MAX_STT_AUDIO_BYTES = 10 * 1024 * 1024;
const VOICE_STT_TIMEOUT_MS = 25_000;
const STT_MIME_EXT = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
};

/** Optional OpenAI-compatible cloud Whisper transcription fallback when local bridge is unavailable. */
export async function transcribeWithCloudStt(
  { audioBase64 = '', mimeType = 'audio/wav', language = 'zh', durationMs = 0 } = {},
  config,
  { fetchFn = globalThis.fetch } = {}
) {
  const cleanB64 = String(audioBase64 || '')
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/\s+/g, '');
  if (!cleanB64) {
    return { ok: false, reason: 'EMPTY_AUDIO', error: '音频内容为空' };
  }

  const audioBuf = Buffer.from(cleanB64, 'base64');
  if (!audioBuf.length) {
    return { ok: false, reason: 'INVALID_AUDIO', error: '音频编码无效' };
  }
  if (audioBuf.length > MAX_STT_AUDIO_BYTES) {
    return { ok: false, reason: 'AUDIO_TOO_LARGE', error: '单次录音大小超过 10MB 限制' };
  }

  const hasKey = Boolean(config && typeof config.apiKey === 'string' && config.apiKey.trim());
  if (!hasKey) {
    return { ok: false, reason: 'API_KEY_NOT_CONFIGURED' };
  }

  let safeBaseUrl;
  try {
    safeBaseUrl = validateVoiceBaseUrl(config.baseUrl || DEFAULT_VOICE_BASE_URL);
  } catch (err) {
    return { ok: false, reason: 'INVALID_VOICE_BASE_URL', error: err?.message || '无效的语音 AI 接口地址' };
  }

  const rootUrl = safeBaseUrl.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  const endpoint = `${rootUrl}/audio/transcriptions`;
  const cleanMime = String(mimeType || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav';
  const ext = STT_MIME_EXT[cleanMime] || 'wav';
  const langCode = String(language || 'zh').trim().split('-')[0] || 'zh';
  const model = (typeof config.sttModel === 'string' && config.sttModel.trim()) || 'whisper-1';

  const form = new FormData();
  form.append('file', new Blob([audioBuf], { type: cleanMime }), `voice.${ext}`);
  form.append('model', model);
  form.append('language', langCode);

  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(VOICE_STT_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: form,
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        reason: 'CLOUD_STT_ERROR',
        error: `云端语音识别异常 (${res ? res.status : 'NO_RESPONSE'})`,
      };
    }
    const payload = await res.json();
    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    return {
      ok: true,
      text,
      engine: 'cloud-whisper',
      durationMs: Number(durationMs) || 0,
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'CLOUD_STT_FAILED',
      error: err?.name === 'TimeoutError' ? '云端语音识别超时' : '云端语音识别请求失败',
    };
  }
}
