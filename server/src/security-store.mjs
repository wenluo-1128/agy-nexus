import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ENC_PREFIX = 'enc:v1:';
const ENC_AAD = Buffer.from('agy-nexus-totp-v1', 'utf8');
const MAX_REVOKED_JTIS = 2000;

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const cleaned = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function deriveTotpEncryptionKey(sessionSecret) {
  if (typeof sessionSecret !== 'string' || !sessionSecret) return null;
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(sessionSecret, 'utf8'),
    Buffer.from('agy-nexus-totp', 'utf8'),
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

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUrl({ issuer = 'AGY Nexus', account = 'admin', secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function computeTotp(secret, nowMs = Date.now(), stepSec = 30) {
  const key = base32Decode(secret);
  if (key.length === 0) throw new Error('Invalid Base32 TOTP secret');
  const counter = Math.floor(nowMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 1_000_000).padStart(6, '0');
}

export function verifyTotpStep(
  secret,
  code,
  { nowMs = Date.now(), windowSteps = 1, lastUsedStep = null } = {}
) {
  const cleanCode = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode) || !secret) {
    return { valid: false, step: null };
  }
  const targetBuf = Buffer.from(cleanCode, 'utf8');
  const currentStep = Math.floor(nowMs / 1000 / 30);
  let matchedStep = null;

  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const cand = computeTotp(secret, step * 30_000);
    const candBuf = Buffer.from(cand, 'utf8');
    if (candBuf.length === targetBuf.length && crypto.timingSafeEqual(candBuf, targetBuf)) {
      matchedStep = step;
    }
  }

  if (matchedStep === null) {
    return { valid: false, step: null };
  }
  if (typeof lastUsedStep === 'number' && Number.isFinite(lastUsedStep) && matchedStep <= lastUsedStep) {
    return { valid: false, step: null };
  }
  return { valid: true, step: matchedStep };
}

export function verifyTotp(secret, code, { nowMs = Date.now(), windowSteps = 1, lastUsedStep = null } = {}) {
  return verifyTotpStep(secret, code, { nowMs, windowSteps, lastUsedStep }).valid;
}

export class SecurityStore {
  constructor(filePath, { sessionSecret = '', encryptionKey = null } = {}) {
    this.filePath = filePath;
    if (Buffer.isBuffer(encryptionKey) && encryptionKey.length === 32) {
      this._encKey = Buffer.from(encryptionKey);
    } else if (sessionSecret) {
      this._encKey = deriveTotpEncryptionKey(sessionSecret);
    } else {
      this._encKey = null;
    }

    this._totpSecretPlain = '';
    this.state = {
      sessionEpoch: 1,
      totpEnabled: false,
      totpSecret: '',
      totpSecretEnc: '',
      lastTotpStep: null,
      revokedJtis: {},
      auditLog: [],
    };
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;

      let plainSecret = '';
      let encSecret = typeof parsed.totpSecretEnc === 'string' ? parsed.totpSecretEnc : '';
      const rawLegacy = typeof parsed.totpSecret === 'string' ? parsed.totpSecret.trim() : '';
      let needsMigrationPersist = false;

      if (encSecret.startsWith(ENC_PREFIX)) {
        plainSecret = this._encKey ? decryptSecret(encSecret, this._encKey) : '';
      } else if (rawLegacy.startsWith(ENC_PREFIX)) {
        encSecret = rawLegacy;
        plainSecret = this._encKey ? decryptSecret(encSecret, this._encKey) : '';
      } else if (rawLegacy) {
        plainSecret = rawLegacy;
        if (this._encKey) {
          encSecret = encryptSecret(plainSecret, this._encKey);
          needsMigrationPersist = true;
        }
      }

      const rawRevoked = parsed.revokedJtis && typeof parsed.revokedJtis === 'object' ? parsed.revokedJtis : {};
      const revokedJtis = {};
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [k, v] of Object.entries(rawRevoked)) {
        const exp = Number(v);
        if (k && Number.isFinite(exp) && exp > nowSec) {
          revokedJtis[k] = exp;
        }
      }

      const lastStep =
        typeof parsed.lastTotpStep === 'number' && Number.isFinite(parsed.lastTotpStep)
          ? parsed.lastTotpStep
          : null;

      this._totpSecretPlain = plainSecret;
      this.state = {
        sessionEpoch: Math.max(1, Number(parsed.sessionEpoch) || 1),
        totpEnabled: Boolean(parsed.totpEnabled && (plainSecret || encSecret)),
        totpSecret: this._encKey ? '' : plainSecret,
        totpSecretEnc: this._encKey ? encSecret : '',
        lastTotpStep: lastStep,
        revokedJtis,
        auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog.slice(0, 200) : [],
      };

      if (needsMigrationPersist) {
        this._persist();
      }
    } catch {
      // keep defaults on corrupted state
    }
  }

  _persist() {
    this._pruneRevokedJtis();
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const toWrite = {
      sessionEpoch: this.state.sessionEpoch,
      totpEnabled: this.state.totpEnabled,
      ...(this._encKey
        ? { totpSecretEnc: this.state.totpSecretEnc }
        : { totpSecret: this.state.totpSecret }),
      lastTotpStep: this.state.lastTotpStep,
      revokedJtis: this.state.revokedJtis,
      auditLog: this.state.auditLog,
    };
    fs.writeFileSync(tmpPath, JSON.stringify(toWrite, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // windows ignores POSIX chmod
    }
  }

  _pruneRevokedJtis(nowSec = Math.floor(Date.now() / 1000)) {
    const entries = Object.entries(this.state.revokedJtis || {});
    const live = [];
    for (const [jti, exp] of entries) {
      if (Number.isFinite(exp) && exp > nowSec) {
        live.push([jti, exp]);
      }
    }
    if (live.length > MAX_REVOKED_JTIS) {
      live.sort((a, b) => b[1] - a[1]);
      live.length = MAX_REVOKED_JTIS;
    }
    this.state.revokedJtis = Object.fromEntries(live);
  }

  getEpoch() {
    return this.state.sessionEpoch;
  }

  isTotpEnabled() {
    return Boolean(this.state.totpEnabled && this._totpSecretPlain);
  }

  getTotpSecret() {
    return this._totpSecretPlain;
  }

  getLastTotpStep() {
    return this.state.lastTotpStep;
  }

  recordTotpStep(step) {
    if (typeof step !== 'number' || !Number.isFinite(step)) return;
    if (this.state.lastTotpStep === null || step > this.state.lastTotpStep) {
      this.state.lastTotpStep = step;
      this._persist();
    }
  }

  enableTotp(secret, ip = '', { usedStep = null } = {}) {
    const cleaned = String(secret || '').trim();
    this._totpSecretPlain = cleaned;
    this.state.totpEnabled = Boolean(cleaned);
    if (this._encKey) {
      this.state.totpSecret = '';
      this.state.totpSecretEnc = cleaned ? encryptSecret(cleaned, this._encKey) : '';
    } else {
      this.state.totpSecret = cleaned;
      this.state.totpSecretEnc = '';
    }
    this.state.lastTotpStep =
      typeof usedStep === 'number' && Number.isFinite(usedStep) ? usedStep : null;
    this._pushAudit({ type: 'security.totp.enabled', ip, detail: '2FA enabled' });
    this._persist();
  }

  disableTotp(ip = '') {
    this._totpSecretPlain = '';
    this.state.totpEnabled = false;
    this.state.totpSecret = '';
    this.state.totpSecretEnc = '';
    this.state.lastTotpStep = null;
    this._pushAudit({ type: 'security.totp.disabled', ip, detail: '2FA disabled' });
    this._persist();
  }

  revokeJti(jti, expSec) {
    if (typeof jti !== 'string' || !jti.trim()) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = Number(expSec);
    if (!Number.isFinite(exp) || exp <= nowSec) {
      this._pruneRevokedJtis(nowSec);
      return;
    }
    this.state.revokedJtis[jti.trim()] = exp;
    this._persist();
  }

  isJtiRevoked(jti) {
    if (typeof jti !== 'string' || !jti) return false;
    const exp = this.state.revokedJtis[jti];
    if (typeof exp !== 'number') return false;
    return exp > Math.floor(Date.now() / 1000);
  }

  revokeAllSessions(ip = '', reason = 'manual') {
    this.state.sessionEpoch += 1;
    this._pushAudit({ type: 'security.revoke_all', ip, detail: `${reason} -> epoch ${this.state.sessionEpoch}` });
    this._persist();
    return this.state.sessionEpoch;
  }

  recordAudit({ type, ip = '', detail = '' }) {
    this._pushAudit({ type, ip, detail });
    this._persist();
  }

  _pushAudit({ type, ip = '', detail = '' }) {
    this.state.auditLog.unshift({
      ts: new Date().toISOString(),
      type: String(type || 'event'),
      ip: String(ip || ''),
      detail: String(detail || '').slice(0, 200),
    });
    if (this.state.auditLog.length > 200) {
      this.state.auditLog = this.state.auditLog.slice(0, 200);
    }
  }

  getAuditLog(limit = 50) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.state.auditLog.slice(0, n).map((item) => ({ ...item }));
  }
}
