#!/usr/bin/env node
import crypto from 'node:crypto';
import { hashPassword } from '../src/auth.mjs';

const password = process.argv[2];
if (!password || password.length < 10) {
  console.error('Usage: node scripts/setup-secrets.mjs "<strong-password-at-least-10-chars>"');
  process.exit(1);
}

const passwordHash = hashPassword(password);
const sessionSecret = crypto.randomBytes(32).toString('hex');
const bridgeToken = crypto.randomBytes(32).toString('hex');

console.log('# Paste these generated values into server/.env (mode 0600):');
console.log(`AGY_PASSWORD_HASH=${passwordHash}`);
console.log(`AGY_SESSION_SECRET=${sessionSecret}`);
console.log(`AGY_BRIDGE_TOKEN=${bridgeToken}`);
console.log('\n# Paste AGY_BRIDGE_TOKEN into your local bridge-config.json as "bridgeToken".');
