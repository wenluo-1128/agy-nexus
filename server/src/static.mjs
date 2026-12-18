import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.webmanifest']);
const MIN_GZIP_BYTES = 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function isPathInsideRoot(rootReal, targetReal) {
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget === normRoot || normTarget.startsWith(prefix);
}

export function createStaticHandler(publicDir, { secureCookie = true } = {}) {
  const resolvedRoot = path.resolve(publicDir);

  function getRootReal() {
    try {
      return fs.realpathSync(resolvedRoot);
    } catch {
      return resolvedRoot;
    }
  }

  return function serveStatic(req, res, pathname) {
    let relPath = pathname === '/' ? '/index.html' : pathname;
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return true;
    }

    if (
      relPath.includes('\\') ||
      relPath.includes('\0') ||
      relPath.split('/').includes('..')
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }

    const normalized = path.posix.normalize(relPath).replace(/^\/+/, '');
    if (normalized.startsWith('..') || normalized.includes('\0') || normalized.includes('\\')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }

    const rootReal = getRootReal();
    let candidate = path.resolve(rootReal, normalized);
    if (!isPathInsideRoot(rootReal, candidate)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }

    let realTarget = '';
    try {
      realTarget = fs.realpathSync(candidate);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        if (!path.extname(normalized)) {
          candidate = path.join(rootReal, 'index.html');
          try {
            realTarget = fs.realpathSync(candidate);
          } catch {
            return false;
          }
        } else {
          return false;
        }
      } else {
        return false;
      }
    }

    if (!isPathInsideRoot(rootReal, realTarget)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }

    let stat;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      return false;
    }

    if (stat.isDirectory()) {
      if (!path.extname(normalized)) {
        try {
          realTarget = fs.realpathSync(path.join(rootReal, 'index.html'));
          if (!isPathInsideRoot(rootReal, realTarget)) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
            return true;
          }
          stat = fs.statSync(realTarget);
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }

    if (!stat.isFile()) return false;

    const ext = path.extname(realTarget).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl =
      ext === '.html' || normalized === 'sw.js' || normalized === 'manifest.webmanifest'
        ? 'no-cache, no-store, must-revalidate'
        : 'no-cache, must-revalidate';

    let data;
    try {
      data = fs.readFileSync(realTarget);
    } catch {
      return false;
    }

    const acceptsGzip =
      typeof req.headers?.['accept-encoding'] === 'string' &&
      /\bgzip\b/i.test(req.headers['accept-encoding']);
    let responseBody = data;
    const compressHeaders = {};
    if (acceptsGzip && COMPRESSIBLE_EXTS.has(ext) && data.length >= MIN_GZIP_BYTES) {
      responseBody = zlib.gzipSync(data);
      compressHeaders['Content-Encoding'] = 'gzip';
      compressHeaders['Vary'] = 'Accept-Encoding';
    }

    const headers = {
      'Content-Type': mime,
      'Content-Length': responseBody.length,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)',
      ...compressHeaders,
    };
    if (secureCookie) {
      headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    }
    if (ext === '.html') {
      const connectSrc = secureCookie ? "'self' wss:" : "'self' wss: ws:";
      headers['Content-Security-Policy'] =
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src ${connectSrc}; font-src 'self' data:; object-src 'none'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
    } else if (ext === '.svg') {
      headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    }

    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : responseBody);
    return true;
  };
}
