import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import {
  LoginRateLimiter,
  buildClearSessionCookie,
  buildSessionCookie,
  getClientIp,
  isLoopbackAddress,
  isSameOriginRequest,
  parseCookies,
  signSession,
  verifyBridgeToken,
  verifyConstantTime,
  verifyPasswordAsync,
  verifySession,
} from './auth.mjs';
import { FleetStore } from './fleet-store.mjs';
import { RelayHub } from './hub.mjs';
import {
  SecurityStore,
  buildOtpAuthUrl,
  generateTotpSecret,
  verifyTotpStep,
} from './security-store.mjs';
import { createStaticHandler } from './static.mjs';

const DEFAULT_MAX_JSON_BYTES = 256 * 1024; // 256KB for standard API JSON payloads
const MAX_UPLOAD_JSON_BYTES = 32 * 1024 * 1024; // 32MB only for /api/files/upload
const APK_FILENAME = 'AGY-v1.0.0.apk';
const PENDING_TOTP_TTL_MS = 10 * 60 * 1000;
const DESKTOP_LEASE_TTL_SEC = 600;

const CLIENT_ERROR_STATUS_MAP = new Map([
  ['DESKTOP_LOCKED', 403],
  ['FORBIDDEN_HOTKEY', 403],
  ['SENSITIVE_FILE_BLOCKED', 403],
  ['PATH_TRAVERSAL_BLOCKED', 403],
  ['UNSAFE_FILE_TYPE', 403],
  ['NOT_FOUND', 404],
  ['PROJECT_NOT_FOUND', 404],
  ['INVALID_ARGUMENT', 400],
  ['INVALID_ACTION', 400],
  ['INVALID_FILENAME', 400],
  ['INVALID_BASE64', 400],
  ['INVALID_SCOPE', 400],
  ['INVALID_KEY', 400],
  ['UNSUPPORTED_KEY', 400],
  ['INVALID_URI', 400],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
  ['FILE_TOO_LARGE', 413],
  ['UPLOAD_QUOTA_EXCEEDED', 413],
  ['TOO_MANY_PENDING_RPC', 429],
  ['DESKTOP_UNSUPPORTED', 501],
  ['AGENTAPI_NOT_FOUND', 503],
  ['LS_NOT_CONFIGURED', 503],
  ['LS_UNREACHABLE', 503],
  ['AGENTAPI_ERROR', 502],
]);

function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new Error('Invalid URL encoding');
    err.status = 400;
    err.code = 'INVALID_URI';
    throw err;
  }
}

function hasJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  return ct.includes('application/json');
}

function hasNonEmptyBodyHeaders(req) {
  const len = Number(req.headers['content-length']);
  if (Number.isFinite(len) && len > 0) return true;
  if (req.headers['transfer-encoding']) return true;
  return false;
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      err.code = 'PAYLOAD_TOO_LARGE';
      req.resume();
      reject(err);
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > 0 && !hasJsonContentType(req)) {
        const err = new Error('Content-Type 必须为 application/json');
        err.status = 415;
        err.code = 'UNSUPPORTED_MEDIA_TYPE';
        fail(err);
        return;
      }
      if (total > maxBytes) {
        const err = new Error('Payload too large');
        err.status = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (chunks.length === 0) {
        settled = true;
        resolve({});
        return;
      }
      try {
        settled = true;
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        err.code = 'INVALID_JSON';
        fail(err);
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function extractBridgeToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers['x-bridge-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  return '';
}

function mapBridgeError(err) {
  if (err?.code === 'BRIDGE_OFFLINE') {
    return {
      status: 503,
      body: { ok: false, code: 'BRIDGE_OFFLINE', error: '本地电脑上的 Antigravity 桥接尚未连接或已离线' },
    };
  }
  if (err?.code === 'RPC_TIMEOUT') {
    return { status: 504, body: { ok: false, code: 'RPC_TIMEOUT', error: '本地桥接响应超时，请稍后重试' } };
  }
  if (err?.code && CLIENT_ERROR_STATUS_MAP.has(err.code)) {
    const status = CLIENT_ERROR_STATUS_MAP.get(err.code);
    return {
      status,
      body: { ok: false, code: err.code, error: err.message || err.code },
    };
  }
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
    return {
      status: err.status,
      body: { ok: false, code: err.code || 'BAD_REQUEST', error: err.message || 'Bad Request' },
    };
  }
  console.error('[agy-nexus] Internal error:', err);
  return {
    status: 500,
    body: { ok: false, code: 'INTERNAL_ERROR', error: '服务器内部错误，请稍后重试' },
  };
}

function normalizeAllowedOrigins(allowedOrigins) {
  if (Array.isArray(allowedOrigins)) {
    return allowedOrigins.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof allowedOrigins === 'string' && allowedOrigins.trim()) {
    return allowedOrigins.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function createApp({
  username,
  passwordHash,
  sessionSecret,
  bridgeToken,
  dataDir,
  publicDir,
  apkPath = '',
  allowedOrigins = [],
  secureCookie = true,
  rpcTimeoutMs = 45_000,
}) {
  const parsedOrigins = normalizeAllowedOrigins(allowedOrigins);
  const resolvedApkPath = (() => {
    if (apkPath) return path.resolve(apkPath);
    const distDir = path.resolve(dataDir, '..', 'dist');
    for (const candidateName of ['AGY-v1.3.0.apk', 'AGY-v1.2.0.apk', 'AGY-v1.1.0.apk', 'AGY-v1.0.0.apk']) {
      const candidate = path.join(distDir, candidateName);
      if (fs.existsSync(candidate)) return candidate;
    }
    return path.join(distDir, APK_FILENAME);
  })();
  const resolvedApkName = path.basename(resolvedApkPath);

  const fleetStore = new FleetStore(path.join(dataDir, 'fleets.json'));
  const securityStore = new SecurityStore(path.join(dataDir, 'security.json'), { sessionSecret });
  const rateLimiter = new LoginRateLimiter();
  const bridgeAuthLimiter = new LoginRateLimiter({
    maxAttempts: 10,
    windowMs: 10 * 60 * 1000,
    blockMs: 15 * 60 * 1000,
    globalMaxAttempts: 30,
    globalWindowMs: 15 * 60 * 1000,
    globalBlockMs: 15 * 60 * 1000,
  });
  const serveStatic = createStaticHandler(publicDir, { secureCookie });

  const hub = new RelayHub({
    rpcTimeoutMs,
    isSessionValid: (meta) => {
      if (!meta) return false;
      if (meta.epoch !== null && meta.epoch !== securityStore.getEpoch()) return false;
      if (meta.jti && securityStore.isJtiRevoked(meta.jti)) return false;
      return true;
    },
    onAudit: (evt) => {
      securityStore.recordAudit(evt);
    },
  });

  let pendingTotp = null; // { secret, expiresAt, jti }

  function sendJson(res, status, data, extraHeaders = {}) {
    const payload = Buffer.from(JSON.stringify(data), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      ...(secureCookie ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
      ...extraHeaders,
    };
    res.writeHead(status, headers);
    res.end(payload);
  }

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    if (!cookies.agy_session) return null;
    const parsed = verifySession(cookies.agy_session, sessionSecret);
    if (!parsed) return null;
    if ((parsed.epoch || 1) !== securityStore.getEpoch()) return null;
    if (parsed.jti && securityStore.isJtiRevoked(parsed.jti)) return null;
    return parsed;
  }

  function checkOrigin(req, { requireOrigin = false } = {}) {
    return isSameOriginRequest(req, {
      allowedOrigins: parsedOrigins,
      secureCookie,
      requireOrigin,
    });
  }

  function auditDesktopInput(action, body, ip) {
    const act = String(action || '').trim().toLowerCase();
    if (act === 'type') {
      securityStore.recordAudit({
        type: 'desktop.input.type',
        ip,
        detail: `len=${String(body?.text || '').length}`,
      });
    } else if (act === 'hotkey') {
      const summary = Array.isArray(body?.keys)
        ? body.keys.slice(0, 6).map((k) => String(k).slice(0, 16)).join('+')
        : '';
      securityStore.recordAudit({
        type: 'desktop.input.hotkey',
        ip,
        detail: summary,
      });
    }
  }

  async function handleApi(req, res, urlObj) {
    const { pathname } = urlObj;
    const method = req.method || 'GET';
    const ip = getClientIp(req);

    // CSRF protection: enforce same-origin, Sec-Fetch-Site, and JSON Content-Type on mutating requests
    if (method !== 'GET' && method !== 'HEAD') {
      if (!checkOrigin(req, { requireOrigin: false })) {
        securityStore.recordAudit({ type: 'security.csrf_blocked', ip, detail: `${method} ${pathname}` });
        return sendJson(res, 403, { ok: false, code: 'CSRF_BLOCKED', error: '禁止跨站请求' });
      }
      if (hasNonEmptyBodyHeaders(req) && !hasJsonContentType(req)) {
        return sendJson(res, 415, {
          ok: false,
          code: 'UNSUPPORTED_MEDIA_TYPE',
          error: 'Content-Type 必须为 application/json',
        });
      }
    }

    if (pathname === '/api/health' && method === 'GET') {
      const session = getSession(req);
      const isLocalDirect = isLoopbackAddress(ip);
      if (session || isLocalDirect) {
        return sendJson(res, 200, {
          ok: true,
          bridgeOnline: hub.isBridgeOnline(),
          ts: Date.now(),
        });
      }
      return sendJson(res, 200, {
        ok: true,
        ts: Date.now(),
      });
    }

    if (pathname === '/api/auth/me' && method === 'GET') {
      const session = getSession(req);
      if (!session) {
        return sendJson(res, 200, {
          authenticated: false,
          username: null,
        });
      }
      return sendJson(res, 200, {
        authenticated: true,
        username: session.username || null,
        totpEnabled: securityStore.isTotpEnabled(),
        bridge: hub.getBridgeInfo(),
        desktopLock: hub.getDesktopLockState(session.jti),
      });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const check = rateLimiter.check(ip);
      if (!check.allowed) {
        securityStore.recordAudit({ type: 'login.rate_limited', ip, detail: `retry ${check.retryAfterSec}s` });
        return sendJson(
          res,
          429,
          { ok: false, error: `登录尝试过多，请在 ${check.retryAfterSec} 秒后重试` },
          { 'Retry-After': String(check.retryAfterSec) }
        );
      }
      const body = await readJsonBody(req, 16 * 1024);
      const candidateUser = typeof body.username === 'string' ? body.username.trim() : '';
      const userOk = verifyConstantTime(candidateUser, username);
      const passOk = await verifyPasswordAsync(body.password, passwordHash);
      if (!userOk || !passOk) {
        rateLimiter.recordFailure(ip);
        securityStore.recordAudit({ type: 'login.failed', ip, detail: candidateUser.slice(0, 32) });
        return sendJson(res, 401, { ok: false, error: '账号或密码不正确' });
      }
      if (securityStore.isTotpEnabled()) {
        const totpCode = String(body.totpCode || '').trim();
        if (!totpCode) {
          return sendJson(res, 401, { ok: false, requireTotp: true, error: '请输入 6 位动态验证码' });
        }
        const totpCheck = verifyTotpStep(securityStore.getTotpSecret(), totpCode, {
          lastUsedStep: securityStore.getLastTotpStep(),
        });
        if (!totpCheck.valid) {
          rateLimiter.recordFailure(ip);
          securityStore.recordAudit({ type: 'login.totp_failed', ip, detail: username });
          return sendJson(res, 401, { ok: false, requireTotp: true, error: '6 位动态验证码不正确或已使用' });
        }
        securityStore.recordTotpStep(totpCheck.step);
      }
      rateLimiter.reset(ip);
      const token = signSession({ username, epoch: securityStore.getEpoch() }, sessionSecret);
      securityStore.recordAudit({ type: 'login.ok', ip, detail: username });
      return sendJson(
        res,
        200,
        { ok: true, username, totpEnabled: securityStore.isTotpEnabled(), bridge: hub.getBridgeInfo() },
        { 'Set-Cookie': buildSessionCookie(token, { secure: secureCookie }) }
      );
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const session = getSession(req);
      if (session) {
        if (session.jti) {
          securityStore.revokeJti(session.jti, session.exp);
          hub.disconnectClientsByJti(session.jti, 'Logged out');
        }
        securityStore.recordAudit({ type: 'logout', ip, detail: session.username || username });
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildClearSessionCookie({ secure: secureCookie }) }
      );
    }

    // All endpoints below require authenticated session
    const session = getSession(req);
    if (!session) {
      return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '请先登录 AGY Nexus' });
    }

    // Security management endpoints
    if (pathname === '/api/security/status' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        totpEnabled: securityStore.isTotpEnabled(),
        sessionEpoch: securityStore.getEpoch(),
        connectedClients: hub.clients.size,
        auditLog: securityStore.getAuditLog(30),
      });
    }

    if (pathname === '/api/security/audit' && method === 'GET') {
      const limit = Number(urlObj.searchParams.get('limit')) || 50;
      return sendJson(res, 200, { ok: true, auditLog: securityStore.getAuditLog(limit) });
    }

    if (pathname === '/api/security/revoke-all' && method === 'POST') {
      pendingTotp = null;
      const nextEpoch = securityStore.revokeAllSessions(ip, 'user-panic-revoke');
      hub.disconnectAllClients('All sessions revoked by user');
      return sendJson(
        res,
        200,
        { ok: true, sessionEpoch: nextEpoch },
        { 'Set-Cookie': buildClearSessionCookie({ secure: secureCookie }) }
      );
    }

    if (pathname === '/api/security/totp/setup' && method === 'POST') {
      if (securityStore.isTotpEnabled()) {
        return sendJson(res, 409, {
          ok: false,
          code: 'TOTP_ALREADY_ENABLED',
          error: '二次验证已开启，请先关闭后再重新绑定',
        });
      }
      const secret = generateTotpSecret();
      pendingTotp = {
        secret,
        expiresAt: Date.now() + PENDING_TOTP_TTL_MS,
        jti: session.jti,
      };
      const otpauthUrl = buildOtpAuthUrl({ issuer: 'AGY Nexus', account: username, secret });
      return sendJson(res, 200, { ok: true, secret, otpauthUrl });
    }

    if (pathname === '/api/security/totp/enable' && method === 'POST') {
      const check = rateLimiter.check(ip);
      if (!check.allowed) {
        return sendJson(
          res,
          429,
          { ok: false, error: `操作过于频繁，请在 ${check.retryAfterSec} 秒后重试` },
          { 'Retry-After': String(check.retryAfterSec) }
        );
      }
      if (securityStore.isTotpEnabled()) {
        return sendJson(res, 409, {
          ok: false,
          code: 'TOTP_ALREADY_ENABLED',
          error: '二次验证已开启',
        });
      }
      const body = await readJsonBody(req, 8 * 1024);
      if (!pendingTotp || Date.now() >= pendingTotp.expiresAt || pendingTotp.jti !== session.jti) {
        pendingTotp = null;
        return sendJson(res, 400, {
          ok: false,
          code: 'TOTP_SETUP_REQUIRED',
          error: '请先重新生成验证器密钥后再启用',
        });
      }
      const passOk = await verifyPasswordAsync(body.password, passwordHash);
      if (!passOk) {
        rateLimiter.recordFailure(ip);
        securityStore.recordAudit({ type: 'security.totp.enable_failed', ip, detail: 'bad password' });
        return sendJson(res, 401, { ok: false, error: '主密码不正确，无法开启二次验证' });
      }
      const code = String(body.code || '').trim();
      const totpCheck = verifyTotpStep(pendingTotp.secret, code);
      if (!totpCheck.valid) {
        rateLimiter.recordFailure(ip);
        securityStore.recordAudit({ type: 'security.totp.enable_failed', ip, detail: 'bad code' });
        return sendJson(res, 400, { ok: false, error: '验证码校验失败，请确认验证器时间同步后重试' });
      }

      const secretToEnable = pendingTotp.secret;
      pendingTotp = null;
      rateLimiter.reset(ip);
      securityStore.enableTotp(secretToEnable, ip, { usedStep: totpCheck.step });
      const nextEpoch = securityStore.revokeAllSessions(ip, 'totp-enabled');
      hub.disconnectAllClients('Security settings changed');
      const freshToken = signSession({ username, epoch: nextEpoch }, sessionSecret);
      return sendJson(
        res,
        200,
        { ok: true, totpEnabled: true, sessionEpoch: nextEpoch },
        { 'Set-Cookie': buildSessionCookie(freshToken, { secure: secureCookie }) }
      );
    }

    if (pathname === '/api/security/totp/disable' && method === 'POST') {
      const check = rateLimiter.check(ip);
      if (!check.allowed) {
        return sendJson(
          res,
          429,
          { ok: false, error: `操作过于频繁，请在 ${check.retryAfterSec} 秒后重试` },
          { 'Retry-After': String(check.retryAfterSec) }
        );
      }
      if (!securityStore.isTotpEnabled()) {
        return sendJson(res, 400, { ok: false, error: '二次验证尚未开启' });
      }
      const body = await readJsonBody(req, 8 * 1024);
      const passOk = await verifyPasswordAsync(body.password, passwordHash);
      if (!passOk) {
        rateLimiter.recordFailure(ip);
        securityStore.recordAudit({ type: 'security.totp.disable_failed', ip, detail: 'bad password' });
        return sendJson(res, 401, { ok: false, error: '主密码不正确，无法关闭二次验证' });
      }
      const code = String(body.code || '').trim();
      const totpCheck = verifyTotpStep(securityStore.getTotpSecret(), code, {
        lastUsedStep: securityStore.getLastTotpStep(),
      });
      if (!totpCheck.valid) {
        rateLimiter.recordFailure(ip);
        securityStore.recordAudit({ type: 'security.totp.disable_failed', ip, detail: 'bad code' });
        return sendJson(res, 401, { ok: false, error: '6 位动态验证码不正确或已使用，无法关闭二次验证' });
      }

      rateLimiter.reset(ip);
      securityStore.disableTotp(ip);
      const nextEpoch = securityStore.revokeAllSessions(ip, 'totp-disabled');
      hub.disconnectAllClients('Security settings changed');
      const freshToken = signSession({ username, epoch: nextEpoch }, sessionSecret);
      return sendJson(
        res,
        200,
        { ok: true, totpEnabled: false, sessionEpoch: nextEpoch },
        { 'Set-Cookie': buildSessionCookie(freshToken, { secure: secureCookie }) }
      );
    }

    // Authenticated Android APK info & download
    if (pathname === '/api/app/info' && method === 'GET') {
      let available = false;
      let sizeBytes = 0;
      try {
        const st = fs.statSync(resolvedApkPath);
        if (st.isFile()) {
          available = true;
          sizeBytes = st.size;
        }
      } catch {
        available = false;
      }
      return sendJson(res, 200, {
        ok: true,
        androidApkAvailable: available,
        filename: resolvedApkName,
        sizeBytes,
      });
    }

    if (pathname === '/api/app/android-apk' && method === 'GET') {
      let st;
      try {
        st = fs.statSync(resolvedApkPath);
      } catch {
        return sendJson(res, 404, { ok: false, code: 'APK_NOT_FOUND', error: 'Android 安装包尚未就绪' });
      }
      if (!st.isFile()) {
        return sendJson(res, 404, { ok: false, code: 'APK_NOT_FOUND', error: 'Android 安装包尚未就绪' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename="${resolvedApkName}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
        ...(secureCookie ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
      });
      const stream = fs.createReadStream(resolvedApkPath);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return;
    }

    // Desktop control lease lock endpoints
    if (pathname === '/api/desktop/lock-state' && method === 'GET') {
      const state = hub.getDesktopLockState(session.jti);
      return sendJson(res, 200, { ok: true, ...state });
    }

    if (pathname === '/api/desktop/unlock' && method === 'POST') {
      const lease = await hub.unlockDesktopAsync(session.jti, DESKTOP_LEASE_TTL_SEC);
      securityStore.recordAudit({ type: 'desktop.unlock', ip, detail: `ttl=${lease.ttlSec}s` });
      return sendJson(res, 200, { ok: true, ...lease });
    }

    if (pathname === '/api/desktop/lock' && method === 'POST') {
      hub.lockDesktop('user_lock');
      securityStore.recordAudit({ type: 'desktop.lock', ip, detail: 'locked' });
      return sendJson(res, 200, { ok: true, unlocked: false });
    }

    if (pathname === '/api/status' && method === 'GET') {
      const bridge = hub.getBridgeInfo();
      if (!bridge.online) {
        return sendJson(res, 200, { ok: true, bridge, system: null });
      }
      try {
        const system = await hub.callBridge('system.status', {}, { timeoutMs: 8000 });
        return sendJson(res, 200, { ok: true, bridge, system });
      } catch {
        return sendJson(res, 200, { ok: true, bridge, system: null, warning: '获取本地状态超时' });
      }
    }

    if (pathname === '/api/quota' && method === 'GET') {
      const force = urlObj.searchParams.get('force') === '1';
      const result = await hub.callBridge('system.quota', { force }, { timeoutMs: 25_000 });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/projects' && method === 'GET') {
      const result = await hub.callBridge('projects.list', {});
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/conversations' && method === 'GET') {
      const params = {
        projectId: urlObj.searchParams.get('projectId') || '',
        includeArchived: urlObj.searchParams.get('includeArchived') === '1',
        runningOnly: urlObj.searchParams.get('runningOnly') === '1',
        search: urlObj.searchParams.get('search') || '',
        pageSize: Math.min(100, Math.max(1, Number(urlObj.searchParams.get('pageSize')) || 50)),
      };
      const result = await hub.callBridge('conversations.list', params);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/conversations' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = await hub.callBridge('conversations.create', body, { timeoutMs: 30_000 });
      securityStore.recordAudit({ type: 'conversation.create', ip, detail: String(body.title || body.mode || 'new') });
      return sendJson(res, 201, { ok: true, ...result });
    }

    const convMsgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (convMsgMatch && method === 'POST') {
      const conversationId = safeDecodeURIComponent(convMsgMatch[1]);
      const body = await readJsonBody(req);
      const result = await hub.callBridge(
        'conversations.send',
        { ...body, conversationId },
        { timeoutMs: 35_000 }
      );
      return sendJson(res, 200, { ok: true, ...result });
    }

    const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (convMatch) {
      const conversationId = safeDecodeURIComponent(convMatch[1]);
      if (method === 'GET') {
        const sinceStepIndex = urlObj.searchParams.has('sinceStepIndex')
          ? Number(urlObj.searchParams.get('sinceStepIndex'))
          : null;
        const result = await hub.callBridge('conversations.get', { conversationId, sinceStepIndex });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const result = await hub.callBridge('conversations.update', {
          conversationId,
          annotations: body.annotations || body,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === 'DELETE') {
        const result = await hub.callBridge('conversations.delete', { conversationId });
        securityStore.recordAudit({ type: 'conversation.delete', ip, detail: conversationId.slice(0, 12) });
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    if (pathname === '/api/fleets' && method === 'GET') {
      const fleets = fleetStore.list();
      return sendJson(res, 200, { ok: true, fleets });
    }

    if (pathname === '/api/fleets' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.agents) || body.agents.length === 0) {
        return sendJson(res, 400, { ok: false, error: '请至少配置 1 个智能体成员' });
      }
      if (body.agents.length > 16) {
        return sendJson(res, 400, { ok: false, error: '单次军团最多并发发射 16 个智能体' });
      }
      const result = await hub.callBridge('fleet.launch', body, { timeoutMs: 90_000 });
      const saved = fleetStore.save(result.fleet);
      securityStore.recordAudit({ type: 'fleet.launch', ip, detail: `${saved.name} (${saved.agents?.length || 0} agents)` });
      hub.broadcastEvent('fleet.updated', { fleet: saved });
      return sendJson(res, 201, { ok: true, fleet: saved });
    }

    const fleetBroadcastMatch = pathname.match(/^\/api\/fleets\/([^/]+)\/broadcast$/);
    if (fleetBroadcastMatch && method === 'POST') {
      const fleetId = safeDecodeURIComponent(fleetBroadcastMatch[1]);
      const fleet = fleetStore.get(fleetId);
      if (!fleet) return sendJson(res, 404, { ok: false, error: '军团记录不存在' });
      const body = await readJsonBody(req);
      const targetIds = Array.isArray(body.conversationIds) && body.conversationIds.length > 0
        ? body.conversationIds
        : fleet.agents.map((a) => a.conversationId).filter(Boolean);
      const result = await hub.callBridge(
        'fleet.broadcast',
        { fleetId, conversationIds: targetIds, prompt: body.prompt, model: body.model },
        { timeoutMs: 60_000 }
      );
      return sendJson(res, 200, { ok: true, ...result });
    }

    const fleetSynthMatch = pathname.match(/^\/api\/fleets\/([^/]+)\/synthesize$/);
    if (fleetSynthMatch && method === 'POST') {
      const fleetId = safeDecodeURIComponent(fleetSynthMatch[1]);
      const fleet = fleetStore.get(fleetId);
      if (!fleet) return sendJson(res, 404, { ok: false, error: '军团记录不存在' });
      const body = await readJsonBody(req);
      const conversationIds = fleet.agents.map((a) => a.conversationId).filter(Boolean);
      const result = await hub.callBridge(
        'fleet.synthesize',
        {
          fleetId,
          name: fleet.name,
          goal: fleet.goal,
          projectId: fleet.projectId,
          model: body.model || fleet.defaultModel || '',
          conversationIds,
          agents: fleet.agents,
        },
        { timeoutMs: 45_000 }
      );
      if (result.conversation?.id) {
        const updated = fleetStore.setSynthesizer(fleetId, result.conversation.id);
        hub.broadcastEvent('fleet.updated', { fleet: updated });
      }
      return sendJson(res, 201, { ok: true, ...result });
    }

    const fleetDelMatch = pathname.match(/^\/api\/fleets\/([^/]+)$/);
    if (fleetDelMatch && method === 'DELETE') {
      const fleetId = safeDecodeURIComponent(fleetDelMatch[1]);
      const removed = fleetStore.remove(fleetId);
      return sendJson(res, removed ? 200 : 404, { ok: removed });
    }

    if (pathname === '/api/files' && method === 'GET') {
      const result = await hub.callBridge('files.list', {
        projectId: urlObj.searchParams.get('projectId') || '',
        conversationId: urlObj.searchParams.get('conversationId') || '',
        relPath: urlObj.searchParams.get('relPath') || '',
        scope: urlObj.searchParams.get('scope') || 'workspace',
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/files/read' && method === 'GET') {
      const result = await hub.callBridge('files.read', {
        projectId: urlObj.searchParams.get('projectId') || '',
        conversationId: urlObj.searchParams.get('conversationId') || '',
        relPath: urlObj.searchParams.get('relPath') || '',
        scope: urlObj.searchParams.get('scope') || 'workspace',
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/files/download' && method === 'GET') {
      const result = await hub.callBridge('files.read', {
        projectId: urlObj.searchParams.get('projectId') || '',
        conversationId: urlObj.searchParams.get('conversationId') || '',
        relPath: urlObj.searchParams.get('relPath') || '',
        scope: urlObj.searchParams.get('scope') || 'workspace',
        raw: true,
      });
      const buf =
        result.encoding === 'base64'
          ? Buffer.from(result.content || '', 'base64')
          : Buffer.from(result.content || '', 'utf8');
      const safeName = (result.name || 'download.bin').replace(/[\r\n"]/g, '_');
      res.writeHead(200, {
        'Content-Type': result.mime || 'application/octet-stream',
        'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(buf);
      return;
    }

    if (pathname === '/api/files/upload' && method === 'POST') {
      const body = await readJsonBody(req, MAX_UPLOAD_JSON_BYTES);
      const result = await hub.callBridge('files.upload', body, { timeoutMs: 45_000 });
      return sendJson(res, 201, { ok: true, ...result });
    }

    if (pathname === '/api/desktop/snapshot' && method === 'GET') {
      const screenId = urlObj.searchParams.get('screenId') || undefined;
      const result = await hub.callBridge('desktop.snapshot', {
        maxWidth: Number(urlObj.searchParams.get('maxWidth')) || 1280,
        quality: Number(urlObj.searchParams.get('quality')) || 65,
        ...(screenId ? { screenId } : {}),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/desktop/control' && method === 'POST') {
      if (!hub.isDesktopUnlockedFor(session.jti)) {
        return sendJson(res, 403, {
          ok: false,
          code: 'DESKTOP_LOCKED',
          error: '请先解锁触控后再操控桌面',
        });
      }
      const body = await readJsonBody(req, 64 * 1024);
      auditDesktopInput(body.action, body, ip);
      const result = await hub.callBridge('desktop.control', body, { timeoutMs: 10_000 });
      return sendJson(res, 200, { ok: true, ...result });
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      if (urlObj.pathname.startsWith('/api/')) {
        await handleApi(req, res, urlObj);
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const served = serveStatic(req, res, urlObj.pathname);
        if (served) return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      const mapped = mapBridgeError(err);
      if (!res.headersSent) {
        const extra = mapped.status === 413 || mapped.status === 415 ? { Connection: 'close' } : {};
        sendJson(res, mapped.status, mapped.body, extra);
      }
    }
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 65_000;
  server.keepAliveTimeout = 15_000;

  const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      const ip = getClientIp(req);

      if (urlObj.pathname === '/ws/bridge') {
        const check = bridgeAuthLimiter.check(ip);
        if (!check.allowed) {
          socket.write(
            `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${check.retryAfterSec}\r\nConnection: close\r\n\r\n`
          );
          socket.destroy();
          return;
        }
        const token = extractBridgeToken(req);
        if (!verifyBridgeToken(token, bridgeToken)) {
          bridgeAuthLimiter.recordFailure(ip);
          securityStore.recordAudit({ type: 'bridge.auth_failed', ip, detail: 'bad token' });
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        bridgeAuthLimiter.reset(ip);
        bridgeWss.handleUpgrade(req, socket, head, (ws) => {
          securityStore.recordAudit({ type: 'bridge.connected', ip, detail: 'tunnel up' });
          hub.attachBridge(ws);
        });
        return;
      }

      if (urlObj.pathname === '/ws/client') {
        if (!checkOrigin(req, { requireOrigin: true })) {
          securityStore.recordAudit({ type: 'security.ws_csrf_blocked', ip, detail: '/ws/client' });
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const session = getSession(req);
        if (!session) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        if (hub.clients.size >= hub.maxClients) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        clientWss.handleUpgrade(req, socket, head, (ws) => {
          hub.attachClient(ws, session, { ip });
        });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    } catch {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  return {
    server,
    hub,
    fleetStore,
    securityStore,
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      hub.closeAll();
      return new Promise((resolve) => {
        bridgeWss.close(() => {
          clientWss.close(() => {
            server.close(() => resolve());
          });
        });
      });
    },
  };
}
