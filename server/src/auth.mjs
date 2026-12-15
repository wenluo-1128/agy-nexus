import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const MAX_PASSWORD_BYTES = 256;
const DEFAULT_SESSION_TTL_MS = 24 * 3600 * 1000;
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(addr) {
  if (typeof addr !== 'string') return false;
  return LOOPBACK_ADDRS.has(addr.trim().toLowerCase());
}

export function getClientIp(req) {
  const remote = typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.trim() : '';
  if (isLoopbackAddress(remote)) {
    const rawRealIp = req?.headers?.['x-real-ip'];
    if (typeof rawRealIp === 'string') {
      const cleaned = rawRealIp.trim();
      if (cleaned && !cleaned.includes(',') && !/[\r\n\s]/.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return remote || 'unknown';
}

export function verifyConstantTime(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const hashA = crypto.createHash('sha256').update(bufA).digest();
  const hashB = crypto.createHash('sha256').update(bufB).digest();
  const equal = crypto.timingSafeEqual(hashA, hashB);
  return equal && bufA.length === bufB.length;
}

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new Error(`Password must not exceed ${MAX_PASSWORD_BYTES} bytes`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
    .toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

function parseScryptHash(storedHash) {
  if (typeof storedHash !== 'string') return null;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [, nStr, rStr, pStr, salt, expectedHex] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (
    !Number.isInteger(N) || N < 1024 || N > 1048576 ||
    !Number.isInteger(r) || r < 1 || r > 64 ||
    !Number.isInteger(p) || p < 1 || p > 16 ||
    !salt || !expectedHex || !/^[0-9a-fA-F]+$/.test(expectedHex)
  ) {
    return null;
  }
  const expected = Buffer.from(expectedHex, 'hex');
  if (expected.length === 0 || expected.length > 128) return null;
  return { N, r, p, salt, expected };
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || !password || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return false;
  }
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const actual = crypto.scryptSync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
    });
    return actual.length === parsed.expected.length && crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

export function verifyPasswordAsync(password, storedHash) {
  if (typeof password !== 'string' || !password || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return Promise.resolve(false);
  }
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return Promise.resolve(false);
  return new Promise((resolve) => {
    crypto.scrypt(
      password,
      parsed.salt,
      parsed.expected.length,
      { N: parsed.N, r: parsed.r, p: parsed.p },
      (err, actual) => {
        if (err || !actual) {
          resolve(false);
          return;
        }
        try {
          resolve(actual.length === parsed.expected.length && crypto.timingSafeEqual(actual, parsed.expected));
        } catch {
          resolve(false);
        }
      }
    );
  });
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

export function signSession(payload, secret, { nowMs = Date.now(), ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
  const body = {
    ...payload,
    jti: payload?.jti || crypto.randomUUID(),
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor((nowMs + ttlMs) / 1000),
  };
  const encoded = base64UrlEncode(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest();
  return `${encoded}.${base64UrlEncode(sig)}`;
}

export function verifySession(token, secret, { nowMs = Date.now() } = {}) {
  if (typeof token !== 'string' || typeof secret !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sigStr] = parts;
  if (!encoded || !sigStr) return null;
  try {
    const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest();
    const actualSig = base64UrlDecode(sigStr);
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      return null;
    }
    const parsed = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number') return null;
    if (Math.floor(nowMs / 1000) >= parsed.exp) return null;
    if (typeof parsed.jti !== 'string' || !parsed.jti) {
      parsed.jti = `legacy-${crypto.createHash('sha256').update(token).digest('hex').slice(0, 24)}`;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function verifyBridgeToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  return verifyConstantTime(provided, expected);
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function buildSessionCookie(token, { secure = true, maxAgeSec = 24 * 3600 } = {}) {
  const parts = [
    `agy_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie({ secure = true } = {}) {
  const parts = ['agy_session=', 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function normalizeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().toLowerCase() === 'null') return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

export function isSameOriginRequest(
  req,
  { allowedOrigins = [], secureCookie = false, requireOrigin = false } = {}
) {
  const headers = req?.headers || {};

  const secFetchSite = typeof headers['sec-fetch-site'] === 'string'
    ? headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return false;
  }

  const expectedOrigins = new Set();
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  for (const entry of list) {
    const norm = normalizeOrigin(entry);
    if (norm) expectedOrigins.add(norm);
  }
  if (expectedOrigins.size === 0) {
    const host = typeof headers.host === 'string' ? headers.host.trim() : '';
    if (!host || host.includes(',') || /[\s/\\@]/.test(host)) {
      return false;
    }
    const proto = secureCookie ? 'https:' : 'http:';
    const derived = normalizeOrigin(`${proto}//${host}`);
    if (!derived) return false;
    expectedOrigins.add(derived);
  }

  const originHeader = headers.origin;
  if (originHeader !== undefined) {
    const normOrigin = normalizeOrigin(String(originHeader));
    if (!normOrigin) return false;
    return expectedOrigins.has(normOrigin);
  }

  if (requireOrigin) {
    return false;
  }

  const refererHeader = headers.referer;
  if (refererHeader !== undefined && String(refererHeader).trim() !== '') {
    const normReferer = normalizeOrigin(String(refererHeader));
    if (!normReferer) return false;
    return expectedOrigins.has(normReferer);
  }

  return true;
}

export class LoginRateLimiter {
  constructor({
    maxAttempts = 6,
    windowMs = 10 * 60 * 1000,
    blockMs = 15 * 60 * 1000,
    globalMaxAttempts = 15,
    globalWindowMs = 15 * 60 * 1000,
    globalBlockMs = 15 * 60 * 1000,
    maxEntries = 5000,
    nowFn = () => Date.now(),
  } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
    this.globalMaxAttempts = globalMaxAttempts;
    this.globalWindowMs = globalWindowMs;
    this.globalBlockMs = globalBlockMs;
    this.maxEntries = Math.max(1, Number(maxEntries) || 5000);
    this.nowFn = nowFn;
    this.entries = new Map();
    this.globalEntry = { failures: [], blockedUntil: 0 };
  }

  _pruneGlobal(now) {
    if (this.globalEntry.blockedUntil > now) return this.globalEntry;
    this.globalEntry.blockedUntil = 0;
    this.globalEntry.failures = this.globalEntry.failures.filter((t) => now - t < this.globalWindowMs);
    return this.globalEntry;
  }

  _prune(ip, now) {
    const entry = this.entries.get(ip);
    if (!entry) return null;
    if (entry.blockedUntil > now) return entry;
    entry.blockedUntil = 0;
    entry.failures = entry.failures.filter((t) => now - t < this.windowMs);
    if (entry.failures.length === 0) {
      this.entries.delete(ip);
      return null;
    }
    return entry;
  }

  _evictIfNeeded(now) {
    if (this.entries.size < this.maxEntries) return;
    for (const key of Array.from(this.entries.keys())) {
      this._prune(key, now);
      if (this.entries.size < this.maxEntries) return;
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  check(ip) {
    const now = this.nowFn();
    const globalState = this._pruneGlobal(now);
    if (globalState.blockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.ceil((globalState.blockedUntil - now) / 1000),
        scope: 'global',
      };
    }
    const entry = this._prune(ip, now);
    if (entry && entry.blockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000),
        scope: 'ip',
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip) {
    const now = this.nowFn();
    const globalState = this._pruneGlobal(now);
    globalState.failures.push(now);
    if (globalState.failures.length >= this.globalMaxAttempts) {
      globalState.blockedUntil = now + this.globalBlockMs;
    }

    const existing = this._prune(ip, now);
    if (!existing) {
      this._evictIfNeeded(now);
    }
    const entry = existing || { failures: [], blockedUntil: 0 };
    entry.failures.push(now);
    if (entry.failures.length >= this.maxAttempts) {
      entry.blockedUntil = now + this.blockMs;
    }
    // Refresh insertion order for LRU eviction
    this.entries.delete(ip);
    this.entries.set(ip, entry);
  }

  reset(ip) {
    this.entries.delete(ip);
    this.globalEntry = { failures: [], blockedUntil: 0 };
  }
}
