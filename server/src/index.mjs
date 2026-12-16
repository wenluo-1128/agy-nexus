import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { loadDotEnv, parseBoolEnv, parsePortEnv } from './env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(process.env.AGY_ENV_FILE || path.resolve(__dirname, '../.env'));

function requireEnv(name, { minLength = 1 } = {}) {
  const val = process.env[name];
  if (!val || !val.trim()) {
    console.error(`[agy-nexus] Missing required environment variable: ${name}`);
    process.exit(1);
  }
  const trimmed = val.trim();
  if (trimmed.length < minLength) {
    console.error(`[agy-nexus] Environment variable ${name} must be at least ${minLength} characters`);
    process.exit(1);
  }
  return trimmed;
}

const port = parsePortEnv(process.env.PORT, 8790);
const host = process.env.HOST || '127.0.0.1';
const username = requireEnv('AGY_USERNAME');
const passwordHash = requireEnv('AGY_PASSWORD_HASH');
const sessionSecret = requireEnv('AGY_SESSION_SECRET', { minLength: 32 });
const bridgeToken = requireEnv('AGY_BRIDGE_TOKEN', { minLength: 32 });
const dataDir = process.env.AGY_DATA_DIR || path.resolve(__dirname, '../data');
const publicDir = process.env.AGY_PUBLIC_DIR || path.resolve(__dirname, '../public');
const apkPath = process.env.AGY_APK_PATH || '';
const allowedOrigins = process.env.AGY_PUBLIC_ORIGINS || '';
const secureCookie = parseBoolEnv(process.env.AGY_SECURE_COOKIE, true);
const voiceAi = {
  apiKey: process.env.AGY_VOICE_AI_API_KEY || '',
  baseUrl: process.env.AGY_VOICE_AI_BASE_URL || '',
  model: process.env.AGY_VOICE_AI_MODEL || '',
  enabled: parseBoolEnv(process.env.AGY_VOICE_AI_ENABLED, true),
};

const app = createApp({
  username,
  passwordHash,
  sessionSecret,
  bridgeToken,
  dataDir,
  publicDir,
  apkPath,
  allowedOrigins,
  secureCookie,
  voiceAi,
});

await app.listen(port, host);
console.log(`[agy-nexus] Listening on http://${host}:${port} (dataDir=${dataDir})`);

const shutdown = async () => {
  console.log('[agy-nexus] Shutting down...');
  await app.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
