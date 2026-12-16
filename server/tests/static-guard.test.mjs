import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const publicDir = path.join(serverRoot, 'public');
const publicJsDir = path.join(publicDir, 'js');
const srcDir = path.join(serverRoot, 'src');

function walkFiles(dir, exts = ['.js', '.mjs']) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.includes(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('all JS/MJS files under server/public/js, sw.js, and server/src pass node --check', () => {
  const files = [
    ...walkFiles(publicJsDir),
    ...walkFiles(srcDir),
    path.join(publicDir, 'sw.js'),
  ];
  assert.ok(files.length >= 10, `Expected at least 10 JS/MJS files, found ${files.length}`);

  for (const filePath of files) {
    assert.ok(fs.existsSync(filePath), `Missing expected file: ${filePath}`);
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
  }
});

test('frontend JS/HTML strictly contains ZERO unsafe DOM/XSS primitives', () => {
  const forbiddenPatterns = [
    { name: 'innerHTML', re: /\binnerHTML\b/ },
    { name: 'outerHTML', re: /\bouterHTML\b/ },
    { name: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/ },
    { name: 'document.write', re: /\bdocument\.write\b/ },
    { name: 'eval(', re: /\beval\s*\(/ },
    { name: 'new Function', re: /\bnew\s+Function\b/ },
    { name: 'javascript: URL', re: /javascript:/i },
  ];

  const targets = [
    ...walkFiles(publicJsDir),
    path.join(publicDir, 'sw.js'),
    path.join(publicDir, 'index.html'),
  ];

  for (const filePath of targets) {
    const content = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(serverRoot, filePath);
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.re.test(content),
        false,
        `Forbidden pattern "${rule.name}" detected in ${rel}`
      );
    }
  }

  // Verify index.html has no inline event handlers or inline executable scripts (CSP script-src 'self')
  const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'index.html must not contain inline event handlers');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, 'index.html must not contain inline scripts');
});

test('PWA manifest, service worker, index.html, and PNG/SVG icons exist and are valid', () => {
  const indexPath = path.join(publicDir, 'index.html');
  const manifestPath = path.join(publicDir, 'manifest.webmanifest');
  const swPath = path.join(publicDir, 'sw.js');
  const svgPath = path.join(publicDir, 'icons', 'icon.svg');
  const png192Path = path.join(publicDir, 'icons', 'icon-192.png');
  const png512Path = path.join(publicDir, 'icons', 'icon-512.png');

  for (const p of [indexPath, manifestPath, swPath, svgPath, png192Path, png512Path]) {
    assert.ok(fs.existsSync(p), `Missing required PWA asset: ${p}`);
  }

  const indexHtml = fs.readFileSync(indexPath, 'utf8');
  assert.ok(indexHtml.includes('viewport-fit=cover'));
  assert.ok(indexHtml.includes('/manifest.webmanifest'));
  assert.ok(indexHtml.includes('/js/app.mjs'));

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.name, 'AGY Nexus');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

  const swCode = fs.readFileSync(swPath, 'utf8');
  assert.ok(swCode.includes('agy-nexus-shell-v9'), 'sw.js must use cache version agy-nexus-shell-v9');
  assert.ok(swCode.includes("'/api/'"), 'sw.js must bypass /api/ routes');
  assert.ok(swCode.includes("'/ws/'"), 'sw.js must bypass /ws/ routes');
  assert.ok(swCode.includes('SHELL_ASSET_SET.has(url.pathname)'), 'sw.js must strictly whitelist SHELL_ASSETS');
  assert.ok(swCode.includes('no-store'), 'sw.js must never cache Cache-Control: no-store responses');

  const png192 = fs.readFileSync(png192Path);
  const png512 = fs.readFileSync(png512Path);
  assert.ok(png192.subarray(0, 8).equals(PNG_MAGIC), 'icon-192.png must be a valid PNG');
  assert.ok(png512.subarray(0, 8).equals(PNG_MAGIC), 'icon-512.png must be a valid PNG');
  assert.equal(png192.readUInt32BE(16), 192);
  assert.equal(png192.readUInt32BE(20), 192);
  assert.equal(png512.readUInt32BE(16), 512);
  assert.equal(png512.readUInt32BE(20), 512);

  // Verify every asset precached by sw.js exists on disk (zero broken 404 shell paths)
  const shellMatches = Array.from(swCode.matchAll(/'(\/[^']+)'/g)).map((m) => m[1]);
  const shellPaths = shellMatches.filter((p) => p !== '/' && !p.startsWith('/api/') && !p.startsWith('/ws/'));
  assert.ok(shellPaths.length >= 12, 'Expected sw.js SHELL_ASSETS to list app shell files');
  for (const rel of shellPaths) {
    const abs = path.join(publicDir, rel.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(abs), `Asset listed in sw.js is missing on disk: ${rel}`);
  }
});

test('frontend visual craft, security hygiene, and native bridge contracts hold across public assets', () => {
  const jsFiles = walkFiles(publicJsDir);
  for (const filePath of jsFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(serverRoot, filePath);
    assert.equal(
      /createIcon\s*\(\s*['"]spark['"]/.test(content),
      false,
      `Cheap 4-point spark icon must not be used in ${rel}`
    );
  }

  const domCode = fs.readFileSync(path.join(publicJsDir, 'dom.mjs'), 'utf8');
  assert.ok(domCode.includes('export function createBrandMark'), 'dom.mjs must export createBrandMark');
  assert.ok(domCode.includes('stop:'), 'dom.mjs must define geometric stop icon');
  assert.ok(domCode.includes('refine:'), 'dom.mjs must define geometric refine icon');
  assert.ok(domCode.includes('bell:'), 'dom.mjs must define geometric bell icon');
  assert.equal(/['"]spark['"]/.test(domCode), false, 'dom.mjs must never define spark icon');

  const apiCode = fs.readFileSync(path.join(publicJsDir, 'api.mjs'), 'utf8');
  assert.ok(apiCode.includes('stopConversation'), 'api.mjs must expose stopConversation');
  assert.ok(apiCode.includes('translateThinking'), 'api.mjs must expose translateThinking');
  assert.ok(apiCode.includes('getVoiceConfig'), 'api.mjs must expose getVoiceConfig');
  assert.ok(apiCode.includes('saveVoiceConfig'), 'api.mjs must expose saveVoiceConfig');
  assert.ok(apiCode.includes('polishVoice'), 'api.mjs must expose polishVoice');
  assert.ok(apiCode.includes('transcribeVoice'), 'api.mjs must expose transcribeVoice');
  assert.ok(apiCode.includes('getPendingNotifications'), 'api.mjs must expose getPendingNotifications');
  assert.ok(apiCode.includes('ensureConnected'), 'NexusSocket must expose ensureConnected');

  const loginCode = fs.readFileSync(path.join(publicJsDir, 'views', 'login.mjs'), 'utf8');
  assert.equal(loginCode.includes("value: 'admin'"), false, 'login.mjs must not prefill username');
  assert.equal(/id:\s*'login-user'[\s\S]{0,160}value:/.test(loginCode), false, 'login.mjs must not hardcode prefilled username value');

  const monitorCode = fs.readFileSync(path.join(publicJsDir, 'views', 'monitor.mjs'), 'utf8');
  assert.ok(monitorCode.includes("draggable: 'false'"), 'monitor.mjs must disable HTML5 image dragging');
  assert.ok(monitorCode.includes('enterFullscreen'), 'monitor.mjs must support monitor fullscreen');
  assert.ok(monitorCode.includes('AgyNative?.setFullscreen') || monitorCode.includes('AgyNative.setFullscreen'), 'monitor.mjs must integrate native fullscreen bridge');
  assert.ok(monitorCode.includes('__agyExitMonitorFullscreenIfOpen'), 'monitor.mjs must expose back-key exit hook');
  assert.ok(monitorCode.includes('imgEl.getBoundingClientRect'), 'monitor.mjs must map clicks against zoomed image rect');
  assert.ok(monitorCode.includes('pip-resize-handle'), 'monitor.mjs must provide corner resize handles for PiP');
  assert.ok(monitorCode.includes('monitorScreenId'), 'monitor.mjs must support multi-monitor screen switching');
  assert.ok(monitorCode.includes('pip-capture-btn'), 'monitor.mjs must provide PiP capture-to-AI button');
  assert.ok(monitorCode.includes('subscribeDesktopFrame'), 'monitor.mjs must subscribe to decoupled desktop frame bus');
  assert.equal(monitorCode.includes('desktopFrame'), false, 'monitor.mjs must not read/write global desktopFrame store state');

  const chatCode = fs.readFileSync(path.join(publicJsDir, 'views', 'chat.mjs'), 'utf8');
  assert.ok(chatCode.includes('window.__agyVoiceResult'), 'chat.mjs must expose native voice result hook');
  assert.ok(chatCode.includes('window.__agyVoiceRms'), 'chat.mjs must expose live voice waveform RMS hook');
  assert.ok(chatCode.includes('window.__agyVoiceAudioReady'), 'chat.mjs must expose native voice audio handoff hook');
  assert.ok(chatCode.includes('AgyNative.startVoiceInput'), 'chat.mjs must invoke native Android voice bridge');
  assert.ok(chatCode.includes('openImageLightbox'), 'chat.mjs must provide image preview lightbox');
  assert.ok(chatCode.includes('chat-timeline-stage'), 'chat.mjs must anchor scroll pill inside chat-timeline-stage');
  assert.ok(chatCode.includes('groupModelsByFamily'), 'chat.mjs must group models with inline effort selector');
  assert.ok(chatCode.includes('voice-circle-btn'), 'chat.mjs must render compact Figure-3 circular voice-circle-btn');
  assert.equal(chatCode.includes('voice-sheet-backdrop'), false, 'chat.mjs must not render full-screen voice backdrop');
  assert.ok(chatCode.includes('stopCurrentConversation'), 'chat.mjs must support stopping active generation');
  assert.ok(chatCode.includes('loadOlderMessages'), 'chat.mjs must support paginated older message loading');
  assert.ok(chatCode.includes('translateThinking'), 'chat.mjs must support retrying thinking translation');
  assert.ok(chatCode.includes('polishVoice'), 'chat.mjs must integrate AI voice polish');
  assert.equal(chatCode.includes("'image/svg+xml'"), false, 'chat.mjs must never preview SVG via raster img');

  const filesCode = fs.readFileSync(path.join(publicJsDir, 'views', 'files.mjs'), 'utf8');
  assert.ok(filesCode.includes('SAFE_RASTER_IMAGE_MIMES'), 'files.mjs must enforce strict raster image MIME whitelist');
  assert.equal(filesCode.includes('image/svg+xml'), false, 'files.mjs must never whitelist image/svg+xml');

  const settingsCode = fs.readFileSync(path.join(publicJsDir, 'views', 'settings.mjs'), 'utf8');
  assert.ok(settingsCode.includes('getVoiceConfig'), 'settings.mjs must load voice AI polish config');
  assert.ok(settingsCode.includes('saveVoiceConfig'), 'settings.mjs must save voice AI polish config');

  const appCode = fs.readFileSync(path.join(publicJsDir, 'app.mjs'), 'utf8');
  assert.ok(appCode.includes("event === 'desktop.locked'"), 'app.mjs must handle desktop.locked event');
  assert.ok(appCode.includes('window.__agyHandleBack'), 'app.mjs must expose Android back bridge');
  assert.ok(appCode.includes('__agyExitMonitorFullscreenIfOpen'), 'app.mjs must exit monitor fullscreen on Android back');
  assert.ok(appCode.includes('AgyNative?.setTheme'), 'app.mjs must sync theme to AgyNative bridge');
  assert.ok(appCode.includes('conversations: []'), 'forceSignedOut must wipe conversations');
  assert.ok(appCode.includes('fleets: []'), 'forceSignedOut must wipe fleets');
  assert.ok(appCode.includes('subscribeDesktopFrame'), 'app.mjs must expose subscribeDesktopFrame');
  assert.ok(appCode.includes('convDetailCache'), 'app.mjs must maintain SWR LRU conversation cache');
  assert.ok(appCode.includes('window.__agyOnAppResume'), 'app.mjs must expose __agyOnAppResume');
  assert.ok(appCode.includes('window.__agyOnAppPause'), 'app.mjs must expose __agyOnAppPause');
  assert.ok(appCode.includes('window.__agyOpenConversation'), 'app.mjs must expose __agyOpenConversation');
  assert.ok(appCode.includes('notifyTaskCompleted'), 'app.mjs must bridge task.completed to AgyNative');
  assert.ok(appCode.includes('consumePendingConversationId'), 'app.mjs must consume pending notification conversationId');
  assert.ok(appCode.includes('setAuthState'), 'app.mjs must sync auth state to AgyNative');
  assert.equal(appCode.includes('desktopFrame:'), false, 'app.mjs must not store desktopFrame in global reactive store');

  const componentsCss = fs.readFileSync(path.join(publicDir, 'css', 'components.css'), 'utf8');
  assert.ok(componentsCss.includes('.conv-row.is-active::before'), 'Active conversation row must render terracotta bookmark bar');
  assert.ok(componentsCss.includes('content-visibility: auto'), 'components.css must enable content-visibility: auto for list & timeline');
  assert.ok(componentsCss.includes('.voice-circle-btn.is-recording'), 'components.css must style Figure-3 red recording voice-circle-btn');
  assert.ok(componentsCss.includes('.voice-polish-bar'), 'components.css must style voice-polish-bar');
  assert.ok(componentsCss.includes('.pip-capture-btn'), 'components.css must style pip-capture-btn');
  assert.ok(componentsCss.includes('.send-circle-btn.is-stop'), 'components.css must style stop button');
  assert.equal(componentsCss.includes('rgba(191, 54, 62'), false, 'components.css must use semantic danger tokens');
  assert.equal(componentsCss.includes('rgba(37, 122, 82'), false, 'components.css must use semantic live tokens');
  assert.equal(componentsCss.includes('rgba(242, 92, 105'), false, 'components.css must not hardcode danger rgba');
});
