import fs from 'node:fs';

const FALSE_STRINGS = new Set(['0', 'false', 'no', 'off']);
const TRUE_STRINGS = new Set(['1', 'true', 'yes', 'on']);

/** Parse a boolean-like environment variable with explicit false/true string handling. */
export function parseBoolEnv(value, defaultValue = true) {
  if (value === undefined || value === null) return Boolean(defaultValue);
  const norm = String(value).trim().toLowerCase();
  if (!norm) return Boolean(defaultValue);
  if (FALSE_STRINGS.has(norm)) return false;
  if (TRUE_STRINGS.has(norm)) return true;
  return Boolean(defaultValue);
}

/** Validate and parse TCP port environment variable in range 0..65535. */
export function parsePortEnv(value, defaultPort = 8790) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return defaultPort;
  }
  const num = Number(String(value).trim());
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid PORT environment variable: ${value}`);
  }
  return num;
}

/** Load key=value pairs from a .env file without overwriting pre-existing env variables. */
export function loadDotEnv(envPath, targetEnv = process.env) {
  if (!envPath || !fs.existsSync(envPath)) return false;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = normalized.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(targetEnv, key) && targetEnv[key] !== undefined && targetEnv[key] !== '') {
      continue;
    }
    let val = normalized.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    targetEnv[key] = val;
  }
  return true;
}
