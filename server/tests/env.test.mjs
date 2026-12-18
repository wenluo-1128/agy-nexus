import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../src/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, '..');
const loadEnvMod = async () => import('../src/env.mjs');

test('parseBoolEnv parses true/false/0/1/off/no variants and falls back to default', async () => {
  const { parseBoolEnv } = await loadEnvMod();
  assert.equal(parseBoolEnv(undefined, true), true);
  assert.equal(parseBoolEnv('', true), true);
  assert.equal(parseBoolEnv('true', false), true);
  assert.equal(parseBoolEnv('1', false), true);
  assert.equal(parseBoolEnv('yes', false), true);
  assert.equal(parseBoolEnv('0', true), false);
  assert.equal(parseBoolEnv('false', true), false);
  assert.equal(parseBoolEnv('FALSE', true), false);
  assert.equal(parseBoolEnv('no', true), false);
  assert.equal(parseBoolEnv('off', true), false);
});

test('parsePortEnv validates TCP port range and falls back safely', async () => {
  const { parsePortEnv } = await loadEnvMod();
  assert.equal(parsePortEnv(undefined, 8790), 8790);
  assert.equal(parsePortEnv('9000', 8790), 9000);
  assert.throws(() => parsePortEnv('not-a-port', 8790), /PORT/i);
  assert.throws(() => parsePortEnv('70000', 8790), /PORT/i);
  assert.throws(() => parsePortEnv('-1', 8790), /PORT/i);
});

test('loadDotEnv loads .env entries without overwriting existing environment variables', async () => {
  const { loadDotEnv } = await loadEnvMod();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-env-'));
  try {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(
      envFile,
      [
        '# comment line',
        'AGY_USERNAME=admin',
        'AGY_PASSWORD_HASH="scrypt$16384$8$1$salt$hash"',
        "AGY_PUBLIC_ORIGINS='https://agy.example.com'",
        'AGY_SECURE_COOKIE=false',
        '',
      ].join('\n'),
      'utf8'
    );

    const target = { AGY_USERNAME: 'preset-admin' };
    const loaded = loadDotEnv(envFile, target);
    assert.equal(loaded, true);
    assert.equal(target.AGY_USERNAME, 'preset-admin');
    assert.equal(target.AGY_PASSWORD_HASH, 'scrypt$16384$8$1$salt$hash');
    assert.equal(target.AGY_PUBLIC_ORIGINS, 'https://agy.example.com');
    assert.equal(target.AGY_SECURE_COOKIE, 'false');

    assert.equal(loadDotEnv(path.join(dir, 'missing.env'), target), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server/src/index.mjs honors AGY_SECURE_COOKIE=false and loads optional AGY_ENV_FILE cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idx-env-'));
  const portProbe = net.createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const freePort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));

  const envFile = path.join(tmp, '.env');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    envFile,
    [
      'HOST=127.0.0.1',
      `PORT=${freePort}`,
      'AGY_USERNAME=envadmin',
      `AGY_PASSWORD_HASH=${hashPassword('Strong#Pass2026')}`,
      'AGY_SESSION_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef',
      'AGY_BRIDGE_TOKEN=fedcba9876543210fedcba9876543210fedcba9876543210',
      `AGY_DATA_DIR=${dataDir}`,
      'AGY_SECURE_COOKIE=false',
    ].join('\n'),
    'utf8'
  );

  const cleanEnv = { ...process.env, AGY_ENV_FILE: envFile };
  for (const k of [
    'HOST',
    'PORT',
    'AGY_USERNAME',
    'AGY_PASSWORD_HASH',
    'AGY_SESSION_SECRET',
    'AGY_BRIDGE_TOKEN',
    'AGY_DATA_DIR',
    'AGY_SECURE_COOKIE',
    'AGY_PUBLIC_ORIGINS',
  ]) {
    delete cleanEnv[k];
  }

  const child = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'index.mjs')], {
    cwd: SERVER_DIR,
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      let errBuf = '';
      const timer = setTimeout(() => reject(new Error(`Server start timeout: ${errBuf}`)), 5000);
      child.stderr.on('data', (d) => {
        errBuf += String(d);
      });
      child.stdout.on('data', (d) => {
        if (String(d).includes('Listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${errBuf}`));
      });
    });

    const baseUrl = `http://127.0.0.1:${freePort}`;
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.headers.get('strict-transport-security'), null);
    assert.ok((home.headers.get('content-security-policy') || '').includes("connect-src 'self' wss: ws:;"));

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'envadmin', password: 'Strong#Pass2026' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.equal(setCookie.includes('; Secure'), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
