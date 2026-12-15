import test from 'node:test';
import assert from 'node:assert/strict';

const loadAuth = async () => import('../src/auth.mjs');

test('hashPassword and verifyPassword support salted scrypt verification', async () => {
  const { hashPassword, verifyPassword } = await loadAuth();
  const hash = hashPassword('MyStrongPass!2026');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('MyStrongPass!2026', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);
  assert.equal(verifyPassword('', hash), false);
  assert.equal(verifyPassword('MyStrongPass!2026', 'invalid-format'), false);
});

test('signSession and verifySession reject tampered and expired tokens', async () => {
  const { signSession, verifySession } = await loadAuth();
  const secret = 'test-hmac-secret-0123456789abcdef';
  const now = 1_700_000_000_000;
  const token = signSession({ username: 'admin' }, secret, { nowMs: now, ttlMs: 60_000 });

  const valid = verifySession(token, secret, { nowMs: now + 30_000 });
  assert.equal(valid?.username, 'admin');

  const expired = verifySession(token, secret, { nowMs: now + 61_000 });
  assert.equal(expired, null);

  const tampered = token.slice(0, -4) + 'AAAA';
  assert.equal(verifySession(tampered, secret, { nowMs: now + 1000 }), null);
  assert.equal(verifySession(token, 'other-secret', { nowMs: now + 1000 }), null);
});

test('LoginRateLimiter blocks brute force after threshold and resets after window', async () => {
  const { LoginRateLimiter } = await loadAuth();
  let clock = 10_000;
  const limiter = new LoginRateLimiter({ maxAttempts: 3, windowMs: 60_000, blockMs: 120_000, nowFn: () => clock });

  assert.equal(limiter.check('1.2.3.4').allowed, true);
  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.check('1.2.3.4').allowed, true);
  limiter.recordFailure('1.2.3.4');

  const blocked = limiter.check('1.2.3.4');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec > 0);

  // Different IP is unaffected
  assert.equal(limiter.check('5.6.7.8').allowed, true);

  // Advance past blockMs
  clock += 121_000;
  assert.equal(limiter.check('1.2.3.4').allowed, true);
});

test('verifyBridgeToken uses constant-time comparison and rejects empty/mismatch', async () => {
  const { verifyBridgeToken } = await loadAuth();
  assert.equal(verifyBridgeToken('tok-abc-123', 'tok-abc-123'), true);
  assert.equal(verifyBridgeToken('tok-abc-124', 'tok-abc-123'), false);
  assert.equal(verifyBridgeToken('', 'tok-abc-123'), false);
  assert.equal(verifyBridgeToken('tok-abc-123', ''), false);
});

test('verifyPasswordAsync and verifyConstantTime cap length and validate asynchronously', async () => {
  const { hashPassword, verifyPasswordAsync, verifyPassword, verifyConstantTime } = await loadAuth();
  const hash = hashPassword('AsyncPass#2026');
  assert.equal(await verifyPasswordAsync('AsyncPass#2026', hash), true);
  assert.equal(await verifyPasswordAsync('WrongPass', hash), false);
  const longPass = 'a'.repeat(257);
  assert.equal(await verifyPasswordAsync(longPass, hash), false);
  assert.equal(verifyPassword(longPass, hash), false);

  assert.equal(verifyConstantTime('admin', 'admin'), true);
  assert.equal(verifyConstantTime('admin', 'admin2'), false);
  assert.equal(verifyConstantTime('admin', 'ADMIN'), false);
  assert.equal(verifyConstantTime('', ''), true);
  assert.equal(verifyConstantTime('admin', null), false);
});

test('getClientIp only trusts X-Real-IP from loopback and never trusts X-Forwarded-For', async () => {
  const { getClientIp } = await loadAuth();

  // Direct non-loopback connection: ignore X-Real-IP and X-Forwarded-For
  assert.equal(
    getClientIp({
      headers: { 'x-forwarded-for': '9.9.9.9, 8.8.8.8', 'x-real-ip': '7.7.7.7' },
      socket: { remoteAddress: '203.0.113.10' },
    }),
    '203.0.113.10'
  );

  // Loopback proxy: trust X-Real-IP, still ignore X-Forwarded-For
  assert.equal(
    getClientIp({
      headers: { 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '198.51.100.42' },
      socket: { remoteAddress: '127.0.0.1' },
    }),
    '198.51.100.42'
  );
  assert.equal(
    getClientIp({
      headers: { 'x-real-ip': '198.51.100.43' },
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    }),
    '198.51.100.43'
  );
  assert.equal(
    getClientIp({
      headers: { 'x-forwarded-for': '9.9.9.9' },
      socket: { remoteAddress: '::1' },
    }),
    '::1'
  );
});

test('LoginRateLimiter enforces global single-account threshold and caps entries map size', async () => {
  const { LoginRateLimiter } = await loadAuth();
  let clock = 100_000;
  const limiter = new LoginRateLimiter({
    maxAttempts: 6,
    windowMs: 10 * 60_000,
    blockMs: 15 * 60_000,
    globalMaxAttempts: 15,
    globalWindowMs: 15 * 60_000,
    globalBlockMs: 15 * 60_000,
    maxEntries: 5,
    nowFn: () => clock,
  });

  // Distributed brute force across 15 distinct IPs triggers global lockout
  for (let i = 1; i <= 15; i += 1) {
    limiter.recordFailure(`10.0.0.${i}`);
    clock += 100;
  }
  assert.ok(limiter.entries.size <= 5, `entries map should be capped at 5, got ${limiter.entries.size}`);

  // Even a brand new IP is blocked globally
  const globalBlocked = limiter.check('10.0.99.1');
  assert.equal(globalBlocked.allowed, false);
  assert.ok(globalBlocked.retryAfterSec > 0);

  // After globalBlockMs elapses, allowed again
  clock += 15 * 60_000 + 1000;
  assert.equal(limiter.check('10.0.99.1').allowed, true);
});

test('signSession embeds unique jti and defaults to 24h TTL', async () => {
  const { signSession, verifySession } = await loadAuth();
  const secret = 'test-hmac-secret-0123456789abcdef';
  const now = 1_700_000_000_000;
  const t1 = signSession({ username: 'admin' }, secret, { nowMs: now });
  const t2 = signSession({ username: 'admin' }, secret, { nowMs: now });
  const p1 = verifySession(t1, secret, { nowMs: now + 1000 });
  const p2 = verifySession(t2, secret, { nowMs: now + 1000 });
  assert.ok(typeof p1.jti === 'string' && p1.jti.length >= 16);
  assert.notEqual(p1.jti, p2.jti);
  assert.equal(p1.exp - p1.iat, 24 * 3600);
});

test('isSameOriginRequest enforces full origin, Sec-Fetch-Site, Referer, requireOrigin, and ignores X-Forwarded-Host', async () => {
  const { isSameOriginRequest } = await loadAuth();

  // Rejects X-Forwarded-Host spoofing
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: 'agy.example.com',
          'x-forwarded-host': 'evil.example',
          origin: 'https://evil.example',
        },
      },
      { secureCookie: true }
    ),
    false
  );

  // Enforces protocol match (http origin rejected when secureCookie=true)
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: 'agy.example.com',
          origin: 'http://agy.example.com',
        },
      },
      { secureCookie: true }
    ),
    false
  );

  // Exact match passes
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: 'agy.example.com',
          origin: 'https://agy.example.com',
          'sec-fetch-site': 'same-origin',
        },
      },
      { secureCookie: true }
    ),
    true
  );

  // Cross-site Sec-Fetch-Site rejected even without Origin
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: 'agy.example.com',
          'sec-fetch-site': 'cross-site',
        },
      },
      { secureCookie: true }
    ),
    false
  );

  // Referer mismatch rejected when Origin absent
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: 'agy.example.com',
          referer: 'https://evil.example/phish',
        },
      },
      { secureCookie: true }
    ),
    false
  );

  // requireOrigin rejects missing Origin
  assert.equal(
    isSameOriginRequest(
      { headers: { host: 'agy.example.com' } },
      { secureCookie: true, requireOrigin: true }
    ),
    false
  );

  // allowedOrigins override works
  assert.equal(
    isSameOriginRequest(
      {
        headers: {
          host: '127.0.0.1:8790',
          origin: 'https://agy.example.com',
        },
      },
      { allowedOrigins: ['https://agy.example.com'], secureCookie: true, requireOrigin: true }
    ),
    true
  );
});

test('verifySession derives a deterministic non-empty jti for legacy tokens without jti', async () => {
  const { verifySession } = await loadAuth();
  const crypto = await import('node:crypto');
  const secret = 'legacy-secret-xyz';
  const payload = { u: 'admin', epoch: 1, iat: 1700000000, exp: 2000000000 };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const token = `${encoded}.${sig}`;

  const verified1 = verifySession(token, secret, { nowMs: 1750000000_000 });
  const verified2 = verifySession(token, secret, { nowMs: 1750000000_000 });
  assert.ok(verified1 && typeof verified1.jti === 'string' && verified1.jti.startsWith('legacy-'));
  assert.equal(verified1.jti, verified2.jti);
});
