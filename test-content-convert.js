'use strict';
/** 内容转换通道单测：node test-content-convert.js */
const assert = require('node:assert');
const c = require('./content-convert');

// 扩展名分类
assert.strictEqual(c.isConvertible('md'), true);
assert.strictEqual(c.isConvertible('MARKDOWN'), true);
assert.strictEqual(c.isConvertible('txt'), false);
assert.strictEqual(c.kindOf('md'), 'markdown');
assert.strictEqual(c.kindOf('markdown'), 'markdown');
assert.strictEqual(c.kindOf('pdf'), null);

// URL 编解码（含中文、空格、盘符）
const winPath = 'C:\\Users\\lujiajing\\文档 with space\\笔记.md';
const url = c.buildViewUrl('markdown', winPath);
assert.ok(url.startsWith('mb-view://markdown/'), 'URL 前缀应为 mb-view://markdown/');
assert.ok(!/[\u4e00-\u9fa5]/.test(url), 'URL 不应含未编码的中文');
const parsed = c.parseViewUrl(url);
assert.strictEqual(parsed.kind, 'markdown');
assert.strictEqual(parsed.filePath, winPath);

// 非法 URL
assert.strictEqual(c.parseViewUrl('https://example.com'), null);
assert.strictEqual(c.parseViewUrl('mb-view://markdown/'), null);
assert.strictEqual(c.parseViewUrl('mb-view://markdown/%ZZ'), null);
assert.strictEqual(c.parseViewUrl(null), null);

// 资源白名单与 MIME
assert.strictEqual(c.isAssetAllowed('png'), true);
assert.strictEqual(c.isAssetAllowed('jpg'), true);
assert.strictEqual(c.isAssetAllowed('svg'), true);
assert.strictEqual(c.isAssetAllowed('docx'), false);
assert.strictEqual(c.isAssetAllowed('pdf'), false);
assert.strictEqual(c.mimeOf('png'), 'image/png');
assert.strictEqual(c.mimeOf('SVG'), 'image/svg+xml');
assert.strictEqual(c.mimeOf('unknown'), 'application/octet-stream');

// 标题推断
assert.strictEqual(c.guessTitle('# 我的标题\n\n正文', 'fallback.md'), '我的标题');
assert.strictEqual(c.guessTitle('## 二级不是 H1\n', 'fallback.md'), 'fallback.md');
assert.strictEqual(c.guessTitle('# **粗体** 标题\n', 'f.md'), '粗体 标题');
assert.strictEqual(c.guessTitle('无标题\n', 'f.md'), 'f.md');

// 渲染文档：核心内容 + 安全约束
const md = '# 标题\n\n- 列表项\n\n```js\nconst x = 1;\n```\n\n![图](pic.png)\n\n<script>alert(1)</script>';
const html = c.renderDocument('markdown', md, { filename: 'note.md', filePath: 'C:/dir/note.md' });
assert.ok(html.includes('<h1>标题</h1>'), '应渲染 H1');
assert.ok(html.includes('<li>列表项</li>'), '应渲染列表');
assert.ok(html.includes('const x = 1;'), '应渲染代码块');
assert.ok(html.includes('mb-view://markdown/') && html.includes('pic.png'), '相对图片应改写为 mb-view URL');
assert.ok(html.includes('<title>标题</title>'), '标题应写入 title');
assert.ok(html.includes("script-src 'none'"), 'CSP 必须禁用脚本');
assert.ok(html.includes('color-scheme:light dark'), '应支持深浅色主题');

// 相对 URL 重写：相对图片改写，外链/data 保持原样
const htmlWithImgs = c.renderDocument('markdown',
  '![a](a.png)\n\n![b](https://x.com/b.png)\n\n![c](data:image/png;base64,AAA)',
  { filename: 'n.md', filePath: 'C:/docs/n.md' });
const srcs = [...htmlWithImgs.matchAll(/<img[^>]*src="([^"]*)"/g)].map((m) => m[1]);
assert.ok(srcs[0].startsWith('mb-view://markdown/') && srcs[0].endsWith('a.png'), '相对图片应改写');
assert.strictEqual(srcs[1], 'https://x.com/b.png', 'http 外链不应改写');
assert.ok(srcs[2].startsWith('data:image/png'), 'data URL 不应改写');
// marked 会保留原始 <script>，但 CSP 禁用执行；这里只校验文档里没有我们的注释残留
assert.ok(!html.includes('undefined'), '不应出现 undefined');

// 未注册的 kind 抛错（epub 已在 doc-convert 中注册，改用一个确实不存在的 kind）
assert.throws(() => c.renderDocument('not-a-real-kind', 'x', {}), /未注册的转换种类/);

// 可扩展注册表：新增一个 kind 后立即可用
c.registerConverter('demo', (src) => ({ bodyHtml: '<p>' + src + '</p>', title: 'demo' }));
assert.ok(c.renderDocument('demo', 'hi', {}).includes('<p>hi</p>'));

console.log('[content-convert] ✅ 所有转换通道断言通过');
