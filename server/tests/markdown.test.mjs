import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseInlineTokens,
  parseMarkdownBlocks,
  renderMarkdown,
  sanitizeUrl,
} from '../public/js/markdown.mjs';

function createMockDocument() {
  class MockNode {
    constructor(nodeType, tagName = null, text = '') {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : null;
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.className = '';
      this._text = text;
    }

    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }

    set textContent(val) {
      this.children = [];
      this._text = String(val ?? '');
      if (this.nodeType === 1 && this._text) {
        this.children.push(new MockNode(3, null, this._text));
      }
    }

    setAttribute(name, value) {
      this.attributes.set(String(name), String(value));
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    appendChild(child) {
      if (child && child.nodeType === 11) {
        for (const grand of child.children) {
          this.children.push(grand);
        }
        return child;
      }
      this.children.push(child);
      return child;
    }

    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    }
  }

  return {
    createElement(tag) {
      return new MockNode(1, tag);
    },
    createTextNode(str) {
      return new MockNode(3, null, String(str));
    },
    createDocumentFragment() {
      return new MockNode(11, '#fragment');
    },
  };
}

function collectByTag(node, tag, acc = []) {
  if (!node) return acc;
  if (node.tagName === tag.toUpperCase()) acc.push(node);
  for (const child of node.children || []) {
    collectByTag(child, tag, acc);
  }
  return acc;
}

test('sanitizeUrl allows only http and https URLs and rejects unsafe schemes', () => {
  assert.equal(sanitizeUrl('https://agy.example.com/docs?a=1'), 'https://agy.example.com/docs?a=1');
  assert.equal(sanitizeUrl('http://localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(sanitizeUrl('  https://example.com  '), 'https://example.com/');

  assert.equal(sanitizeUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeUrl('JAVASCRIPT:alert(1)'), null);
  assert.equal(sanitizeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeUrl('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeUrl(''), null);
  assert.equal(sanitizeUrl(null), null);
});

test('parseMarkdownBlocks parses headings, fenced code, lists, blockquotes, and tables', () => {
  const md = [
    '# 主标题',
    '## 二级标题',
    '',
    '普通段落包含 **加粗**、`行内代码` 与 [安全链接](https://example.com)。',
    '',
    '> 引用提示内容',
    '',
    '- 列表项 1',
    '- 列表项 2',
    '',
    '1. 有序项 A',
    '2. 有序项 B',
    '',
    '| 模型 | 状态 |',
    '| --- | --- |',
    '| Gemini 4 | 可用 |',
    '| Claude 5.5 | 满载 |',
    '',
    '```js',
    'const x = 1 < 2 ? "<script>" : "ok";',
    '```',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[0].text, '主标题');

  assert.equal(blocks[1].type, 'heading');
  assert.equal(blocks[1].level, 2);

  const types = blocks.map((b) => b.type);
  assert.deepEqual(types, ['heading', 'heading', 'paragraph', 'blockquote', 'ul', 'ol', 'table', 'code']);

  const table = blocks.find((b) => b.type === 'table');
  assert.deepEqual(table.headers, ['模型', '状态']);
  assert.deepEqual(table.rows, [
    ['Gemini 4', '可用'],
    ['Claude 5.5', '满载'],
  ]);

  const code = blocks.find((b) => b.type === 'code');
  assert.equal(code.lang, 'js');
  assert.equal(code.code, 'const x = 1 < 2 ? "<script>" : "ok";');
});

test('parseInlineTokens tokenizes code, bold, italic, strike, and links safely', () => {
  const tokens = parseInlineTokens('查看 `code_1` 和 **重点** 与 *斜体* 以及 [文档](https://example.com/a) 和 [坏链](javascript:alert(1))');
  const codeTok = tokens.find((t) => t.type === 'code');
  const boldTok = tokens.find((t) => t.type === 'bold');
  const italicTok = tokens.find((t) => t.type === 'italic');
  const linkToks = tokens.filter((t) => t.type === 'link');

  assert.equal(codeTok?.text, 'code_1');
  assert.equal(boldTok?.text, '重点');
  assert.equal(italicTok?.text, '斜体');
  assert.equal(linkToks.length, 1);
  assert.equal(linkToks[0].href, 'https://example.com/a');
  assert.equal(linkToks[0].label, '文档');
  assert.ok(tokens.some((t) => t.type === 'text' && t.text.includes('坏链')));
});

test('renderMarkdown builds pure DOM nodes without executing raw HTML or unsafe links', () => {
  const doc = createMockDocument();
  const payload = [
    '<script>window.pwned = true;</script><img src=x onerror=alert(1)>',
    '',
    '点击 [恶意链接](javascript:alert(1)) 或 [正常链接](https://agy.example.com)',
    '',
    '```bash',
    'echo "<script>safe</script>"',
    '```',
  ].join('\n');

  const frag = renderMarkdown(payload, { doc });
  assert.equal(collectByTag(frag, 'script').length, 0);
  assert.equal(collectByTag(frag, 'img').length, 0);

  const anchors = collectByTag(frag, 'a');
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].getAttribute('href'), 'https://agy.example.com/');
  assert.equal(anchors[0].getAttribute('target'), '_blank');
  assert.equal(anchors[0].getAttribute('rel'), 'noopener noreferrer');

  const allText = frag.textContent;
  assert.ok(allText.includes('<script>window.pwned = true;</script>'));
  assert.ok(allText.includes('恶意链接'));

  const codeBlocks = collectByTag(frag, 'code');
  assert.equal(codeBlocks.length, 1);
  assert.equal(codeBlocks[0].textContent, 'echo "<script>safe</script>"');
});

test('renderMarkdown supports bold+inline-code including asterisks inside backticks', () => {
  const doc = createMockDocument();
  const md = '请先执行 **运行 `npm test` 验证** 与 **公式 `a * b` 校验**，详见 [`README.md`](https://example.com/readme)。';
  const frag = renderMarkdown(md, { doc });

  const strongs = collectByTag(frag, 'strong');
  assert.equal(strongs.length, 2);

  const firstCodes = collectByTag(strongs[0], 'code');
  assert.equal(firstCodes.length, 1);
  assert.equal(firstCodes[0].className, 'md-inline-code');
  assert.equal(firstCodes[0].textContent, 'npm test');

  const secondCodes = collectByTag(strongs[1], 'code');
  assert.equal(secondCodes.length, 1);
  assert.equal(secondCodes[0].textContent, 'a * b');

  const anchors = collectByTag(frag, 'a');
  assert.equal(anchors.length, 1);
  const linkCodes = collectByTag(anchors[0], 'code');
  assert.equal(linkCodes.length, 1);
  assert.equal(linkCodes[0].textContent, 'README.md');
});
