const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export function sanitizeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function splitTableRow(line) {
  let clean = line.trim();
  if (clean.startsWith('|')) clean = clean.slice(1);
  if (clean.endsWith('|')) clean = clean.slice(0, -1);
  return clean.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isBlockStarter(lines, idx) {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^([-*_])\1{2,}$/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^[-*+]\s+/.test(trimmed)) return true;
  if (/^\d+\.\s+/.test(trimmed)) return true;
  if (trimmed.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) {
    return true;
  }
  return false;
}

export function parseMarkdownBlocks(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: Math.min(4, headingMatch[1].length),
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    // Pipe Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph
    const paraLines = [line];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

// Supports nested inline code inside bold/italic (e.g. **run `a * b` now**) safely via non-greedy lookahead
const INLINE_PATTERN = /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*((?:(?!\*\*)[^\n])+)\*\*)|(~~([^~\n]+)~~)|(\*((?:`[^`\n]+`|[^*\n])+)\*)/g;

export function parseInlineTokens(input) {
  const str = String(input ?? '');
  if (!str) return [];
  const tokens = [];
  let lastIndex = 0;
  INLINE_PATTERN.lastIndex = 0;

  let match;
  while ((match = INLINE_PATTERN.exec(str)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: str.slice(lastIndex, match.index) });
    }
    if (match[1]) {
      tokens.push({ type: 'code', text: match[1].slice(1, -1) });
    } else if (match[2]) {
      const label = match[3];
      const safeHref = sanitizeUrl(match[4]);
      if (safeHref) {
        tokens.push({ type: 'link', label, href: safeHref });
      } else {
        tokens.push({ type: 'text', text: label });
      }
    } else if (match[5]) {
      tokens.push({ type: 'bold', text: match[6] });
    } else if (match[7]) {
      tokens.push({ type: 'strike', text: match[8] });
    } else if (match[9]) {
      tokens.push({ type: 'italic', text: match[10] });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < str.length) {
    tokens.push({ type: 'text', text: str.slice(lastIndex) });
  }
  return tokens;
}

function appendInline(parent, text, doc, depth = 0) {
  const lines = String(text ?? '').split('\n');
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) {
      parent.appendChild(doc.createElement('br'));
    }
    const tokens = parseInlineTokens(line);
    for (const tok of tokens) {
      if (tok.type === 'text') {
        parent.appendChild(doc.createTextNode(tok.text));
      } else if (tok.type === 'code') {
        const el = doc.createElement('code');
        el.className = 'md-inline-code';
        el.textContent = tok.text;
        parent.appendChild(el);
      } else if (tok.type === 'bold') {
        const el = doc.createElement('strong');
        if (depth < 2 && (tok.text.includes('`') || tok.text.includes('['))) {
          appendInline(el, tok.text, doc, depth + 1);
        } else {
          el.textContent = tok.text;
        }
        parent.appendChild(el);
      } else if (tok.type === 'italic') {
        const el = doc.createElement('em');
        if (depth < 2 && tok.text.includes('`')) {
          appendInline(el, tok.text, doc, depth + 1);
        } else {
          el.textContent = tok.text;
        }
        parent.appendChild(el);
      } else if (tok.type === 'strike') {
        const el = doc.createElement('del');
        el.textContent = tok.text;
        parent.appendChild(el);
      } else if (tok.type === 'link') {
        const a = doc.createElement('a');
        a.className = 'md-link';
        a.setAttribute('href', tok.href);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        if (depth < 2 && tok.label.includes('`')) {
          appendInline(a, tok.label, doc, depth + 1);
        } else {
          a.textContent = tok.label;
        }
        parent.appendChild(a);
      }
    }
  });
}

async function copyTextSafe(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  return false;
}

export function renderMarkdown(source, { doc = typeof document !== 'undefined' ? document : null, onCopy } = {}) {
  if (!doc) {
    throw new Error('Document instance is required for renderMarkdown');
  }
  const frag = doc.createDocumentFragment();
  const blocks = parseMarkdownBlocks(source);

  for (const block of blocks) {
    if (block.type === 'heading') {
      const tag = `h${Math.min(4, Math.max(1, block.level))}`;
      const h = doc.createElement(tag);
      h.className = `md-h md-h${block.level}`;
      appendInline(h, block.text, doc);
      frag.appendChild(h);
    } else if (block.type === 'paragraph') {
      const p = doc.createElement('p');
      p.className = 'md-p';
      appendInline(p, block.text, doc);
      frag.appendChild(p);
    } else if (block.type === 'blockquote') {
      const bq = doc.createElement('blockquote');
      bq.className = 'md-quote';
      appendInline(bq, block.text, doc);
      frag.appendChild(bq);
    } else if (block.type === 'hr') {
      const hr = doc.createElement('hr');
      hr.className = 'md-hr';
      frag.appendChild(hr);
    } else if (block.type === 'ul' || block.type === 'ol') {
      const list = doc.createElement(block.type);
      list.className = `md-list md-${block.type}`;
      for (const item of block.items) {
        const li = doc.createElement('li');
        appendInline(li, item, doc);
        list.appendChild(li);
      }
      frag.appendChild(list);
    } else if (block.type === 'table') {
      const wrap = doc.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = doc.createElement('table');
      table.className = 'md-table';
      const thead = doc.createElement('thead');
      const headRow = doc.createElement('tr');
      for (const header of block.headers) {
        const th = doc.createElement('th');
        appendInline(th, header, doc);
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = doc.createElement('tbody');
      for (const row of block.rows) {
        const tr = doc.createElement('tr');
        for (let c = 0; c < block.headers.length; c += 1) {
          const td = doc.createElement('td');
          appendInline(td, row[c] ?? '', doc);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      frag.appendChild(wrap);
    } else if (block.type === 'code') {
      const box = doc.createElement('div');
      box.className = 'md-code-block';

      const bar = doc.createElement('div');
      bar.className = 'md-code-bar';

      const langEl = doc.createElement('span');
      langEl.className = 'md-code-lang';
      langEl.textContent = block.lang || 'text';
      bar.appendChild(langEl);

      const copyBtn = doc.createElement('button');
      copyBtn.setAttribute('type', 'button');
      copyBtn.className = 'md-code-copy';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        const ok = onCopy ? await onCopy(block.code) : await copyTextSafe(block.code);
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1600);
      });
      bar.appendChild(copyBtn);

      const pre = doc.createElement('pre');
      pre.className = 'md-pre';
      const code = doc.createElement('code');
      code.textContent = block.code;
      pre.appendChild(code);

      box.appendChild(bar);
      box.appendChild(pre);
      frag.appendChild(box);
    }
  }

  return frag;
}
