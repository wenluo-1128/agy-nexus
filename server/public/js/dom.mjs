const SVG_NS = 'http://www.w3.org/2000/svg';

// Geometric Lucide-inspired 24x24 icons, rendered strictly via createElementNS (zero AI slop icons)
const ICON_SHAPES = {
  chat: [
    ['path', { d: 'M20 11.5c0 4.14-3.58 7.5-8 7.5-1.26 0-2.45-.27-3.52-.75L4 19.5l1.28-3.68A7.17 7.17 0 0 1 4 11.5C4 7.36 7.58 4 12 4s8 3.36 8 7.5z' }],
  ],
  fleet: [
    ['circle', { cx: '12', cy: '5', r: '2.4' }],
    ['circle', { cx: '5.5', cy: '18', r: '2.4' }],
    ['circle', { cx: '18.5', cy: '18', r: '2.4' }],
    ['path', { d: 'M12 7.4v4.6' }],
    ['path', { d: 'M12 12l-5 4.2' }],
    ['path', { d: 'M12 12l5 4.2' }],
  ],
  monitor: [
    ['rect', { x: '2.5', y: '3.5', width: '19', height: '13.5', rx: '2.4' }],
    ['path', { d: 'M8 20.5h8' }],
    ['path', { d: 'M12 17v3.5' }],
  ],
  folder: [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }],
  ],
  file: [
    ['path', { d: 'M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2.5 14 8 19.5 8' }],
  ],
  pip: [
    ['rect', { x: '2.5', y: '4', width: '19', height: '16', rx: '2.4' }],
    ['rect', { x: '11.5', y: '11', width: '7', height: '5.5', rx: '1.1' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '3.8' }],
    ['path', { d: 'M12 2.5v2' }],
    ['path', { d: 'M12 19.5v2' }],
    ['path', { d: 'M5.28 5.28l1.42 1.42' }],
    ['path', { d: 'M17.3 17.3l1.42 1.42' }],
    ['path', { d: 'M2.5 12h2' }],
    ['path', { d: 'M19.5 12h2' }],
    ['path', { d: 'M6.7 17.3l-1.42 1.42' }],
    ['path', { d: 'M18.72 5.28l-1.42 1.42' }],
  ],
  moon: [
    ['path', { d: 'M20.5 13.1A8.5 8.5 0 1 1 10.9 3.5a6.8 6.8 0 0 0 9.6 9.6z' }],
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }],
  ],
  shield: [
    ['path', { d: 'M12 21.5s7.5-3.8 7.5-9.5V5.4L12 2.5 4.5 5.4V12c0 5.7 7.5 9.5 7.5 9.5z' }],
  ],
  lock: [
    ['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ],
  unlock: [
    ['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.6-1.7' }],
  ],
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }],
  ],
  send: [
    ['path', { d: 'M12 19V5' }],
    ['polyline', { points: '5.5 11.5 12 5 18.5 11.5' }],
  ],
  mic: [
    ['rect', { x: '9', y: '2.5', width: '6', height: '11.5', rx: '3' }],
    ['path', { d: 'M5.5 10.5a6.5 6.5 0 0 0 13 0' }],
    ['path', { d: 'M12 17v4' }],
  ],
  back: [
    ['polyline', { points: '15 18 9 12 15 6' }],
  ],
  cornerUpLeft: [
    ['polyline', { points: '9 14 4 9 9 4' }],
    ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }],
  ],
  close: [
    ['path', { d: 'M18 6L6 18' }],
    ['path', { d: 'M6 6l12 12' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '6.8' }],
    ['path', { d: 'M20.5 20.5l-4.2-4.2' }],
  ],
  more: [
    ['circle', { cx: '12', cy: '5.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '18.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
  ],
  pin: [
    ['path', { d: 'M12 16.5V21' }],
    ['path', { d: 'M9 3.5h6' }],
    ['path', { d: 'M10 3.5l-.6 5.2L7 11.5v2h10v-2l-2.4-2.8L14 3.5' }],
  ],
  star: [
    ['polygon', { points: '12 2.5 14.9 8.4 21.4 9.3 16.7 13.9 17.8 20.4 12 17.3 6.2 20.4 7.3 13.9 2.6 9.3 9.1 8.4 12 2.5' }],
  ],
  refresh: [
    ['polyline', { points: '22 4 22 10 16 10' }],
    ['path', { d: 'M19.8 14.8a8.5 8.5 0 1 1-2-8.9L22 10' }],
  ],
  download: [
    ['path', { d: 'M20.5 15v3.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V15' }],
    ['polyline', { points: '7.5 10.5 12 15 16.5 10.5' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3.5' }],
  ],
  upload: [
    ['path', { d: 'M20.5 15v3.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V15' }],
    ['polyline', { points: '16.5 8 12 3.5 7.5 8' }],
    ['line', { x1: '12', y1: '3.5', x2: '12', y2: '15' }],
  ],
  layers: [
    ['polygon', { points: '12 3 2.5 8 12 13 21.5 8 12 3' }],
    ['polyline', { points: '2.5 12.5 12 17.5 21.5 12.5' }],
    ['polyline', { points: '2.5 17 12 22 21.5 17' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['line', { x1: '12', y1: '16', x2: '12', y2: '12' }],
    ['circle', { cx: '12', cy: '8.2', r: '0.9', fill: 'currentColor', stroke: 'none' }],
  ],
  alertCircle: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['line', { x1: '12', y1: '8', x2: '12', y2: '12.5' }],
    ['circle', { cx: '12', cy: '16', r: '0.95', fill: 'currentColor', stroke: 'none' }],
  ],
  camera: [
    ['path', { d: 'M20.5 18.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2.8l1.6-2.4h4.2L15.7 7h2.8a2 2 0 0 1 2 2v9.5z' }],
    ['circle', { cx: '12', cy: '13.2', r: '3.4' }],
  ],
  eye: [
    ['path', { d: 'M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z' }],
    ['circle', { cx: '12', cy: '12', r: '2.8' }],
  ],
  eyeOff: [
    ['path', { d: 'M17.94 17.94A10.1 10.1 0 0 1 12 19.5C5.6 19.5 2 12 2 12a18.2 18.2 0 0 1 4.2-5.1' }],
    ['path', { d: 'M9.9 4.7A9.4 9.4 0 0 1 12 4.5c6.4 0 10 7.5 10 7.5a18.3 18.3 0 0 1-2.2 3.1' }],
    ['line', { x1: '3', y1: '3', x2: '21', y2: '21' }],
  ],
  arrowDown: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['polyline', { points: '6 13 12 19 18 13' }],
  ],
  sliders: [
    ['line', { x1: '4', y1: '7', x2: '20', y2: '7' }],
    ['line', { x1: '4', y1: '17', x2: '20', y2: '17' }],
    ['circle', { cx: '9', cy: '7', r: '2.2', fill: 'var(--bg-surface)' }],
    ['circle', { cx: '15', cy: '17', r: '2.2', fill: 'var(--bg-surface)' }],
  ],
  smartphone: [
    ['rect', { x: '6', y: '2.5', width: '12', height: '19', rx: '2.4' }],
    ['line', { x1: '11', y1: '18', x2: '13', y2: '18' }],
  ],
  megaphone: [
    ['path', { d: 'M3.5 11v2a1 1 0 0 0 1 1h2l5 4V6l-5 4h-2a1 1 0 0 0-1 1z' }],
    ['path', { d: 'M15.5 8.5a5 5 0 0 1 0 7' }],
    ['path', { d: 'M18.5 6a8.5 8.5 0 0 1 0 12' }],
  ],
  chevronDown: [
    ['polyline', { points: '6 9 12 15 18 9' }],
  ],
  chevronUp: [
    ['polyline', { points: '18 15 12 9 6 15' }],
  ],
  chevronRight: [
    ['polyline', { points: '9 18 15 12 9 6' }],
  ],
  trash: [
    ['polyline', { points: '3.5 6 5.5 6 20.5 6' }],
    ['path', { d: 'M8.5 6V4a1.8 1.8 0 0 1 1.8-1.8h3.4A1.8 1.8 0 0 1 15.5 4v2' }],
    ['path', { d: 'M18.5 6l-.9 13.5a2 2 0 0 1-2 1.9H8.4a2 2 0 0 1-2-1.9L5.5 6' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
    ['path', { d: 'M5.5 15H4.5a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2H13a2 2 0 0 1 2 2v1' }],
  ],
  terminal: [
    ['polyline', { points: '4.5 16.5 10 11.5 4.5 6.5' }],
    ['line', { x1: '12', y1: '18.5', x2: '19.5', y2: '18.5' }],
  ],
  cpu: [
    ['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' }],
    ['path', { d: 'M9 2.5v3.5M15 2.5v3.5M9 18v3.5M15 18v3.5M2.5 9h3.5M2.5 15h3.5M18 9h3.5M18 15h3.5' }],
  ],
  power: [
    ['path', { d: 'M18 6.8a8.6 8.6 0 1 1-12 0' }],
    ['line', { x1: '12', y1: '2.5', x2: '12', y2: '12' }],
  ],
  expand: [
    ['polyline', { points: '15 3.5 20.5 3.5 20.5 9' }],
    ['polyline', { points: '9 20.5 3.5 20.5 3.5 15' }],
    ['line', { x1: '20.5', y1: '3.5', x2: '14', y2: '10' }],
    ['line', { x1: '3.5', y1: '20.5', x2: '10', y2: '14' }],
  ],
  minimize: [
    ['polyline', { points: '4 14 10 14 10 20' }],
    ['polyline', { points: '20 10 14 10 14 4' }],
    ['line', { x1: '14', y1: '10', x2: '20.5', y2: '3.5' }],
    ['line', { x1: '3.5', y1: '20.5', x2: '10', y2: '14' }],
  ],
  keyboard: [
    ['rect', { x: '2.5', y: '5', width: '19', height: '14', rx: '2.2' }],
    ['line', { x: '6.5', y1: '9.5', x2: '7.5', y2: '9.5' }],
    ['line', { x1: '10.5', y1: '9.5', x2: '11.5', y2: '9.5' }],
    ['line', { x1: '14.5', y1: '9.5', x2: '17.5', y2: '9.5' }],
    ['line', { x1: '7.5', y1: '14.5', x2: '16.5', y2: '14.5' }],
  ],
  rotate: [
    ['rect', { x: '6', y: '3', width: '12', height: '18', rx: '2' }],
    ['path', { d: 'M20.5 8.5a9 9 0 0 1-2.5 9.5' }],
    ['polyline', { points: '20.5 12 20.5 8.5 17 8.5' }],
  ],
  minus: [
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  check: [
    ['polyline', { points: '20 6.5 9.5 17 4.5 12' }],
  ],
  stop: [
    ['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2.4', fill: 'currentColor', stroke: 'none' }],
  ],
  refine: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' }],
  ],
  bell: [
    ['path', { d: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9' }],
    ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
  ],
};

// Geometric AGY seal mark: Ink/Ivory rounded tile + geometric A + Terracotta dot
export function createBrandMark(size = 24, className = 'brand-svg') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 512 512');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', '512');
  bg.setAttribute('height', '512');
  bg.setAttribute('rx', '118');
  bg.setAttribute('fill', 'var(--btn-primary-bg)');
  svg.appendChild(bg);

  const letter = document.createElementNS(SVG_NS, 'path');
  letter.setAttribute(
    'd',
    'M256 116 L364 382 L316 382 L292 318 L220 318 L196 382 L148 382 Z M256 196 L234 274 L278 274 Z'
  );
  letter.setAttribute('fill', 'var(--btn-primary-ink)');
  svg.appendChild(letter);

  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('cx', '366');
  dot.setAttribute('cy', '146');
  dot.setAttribute('r', '28');
  dot.setAttribute('fill', 'var(--accent)');
  svg.appendChild(dot);

  return svg;
}

export function createIcon(name, size = 18, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const strokeWidth = size <= 14 ? '2.05' : size <= 17 ? '1.8' : '1.65';
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);

  const shapes = ICON_SHAPES[name] || ICON_SHAPES.info;
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

export function clear(node) {
  while (node && node.firstChild) {
    node.removeChild(node.firstChild);
  }
  return node;
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === 'className' || key === 'class') {
        node.className = String(val);
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== null && sv !== undefined) node.style[sk] = String(sv);
        }
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(parent, items) {
  for (const item of items) {
    if (item === null || item === undefined || item === false) continue;
    if (Array.isArray(item)) {
      appendChildren(parent, item);
    } else if (typeof item === 'string' || typeof item === 'number') {
      parent.appendChild(document.createTextNode(String(item)));
    } else {
      parent.appendChild(item);
    }
  }
}

export async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(String(text));
      return true;
    }
  } catch {
    // fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = String(text);
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function triggerHaptic() {
  try {
    if (typeof window !== 'undefined' && window.AgyNative && typeof window.AgyNative.haptic === 'function') {
      window.AgyNative.haptic();
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(12);
    }
  } catch {
    // ignore
  }
}
