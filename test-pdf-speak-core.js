'use strict';

/**
 * pdf-speak-core.js 单元测试（真源直测；vendor 阅读器里跑的是内联副本，
 * 同步性由 tools/inline-pdf-speak.js --check 保证，见 lint:pdf-speak）。
 *
 * 覆盖：切句规则（与 reader-mode 同口径）、句子偏移、文本层定位
 * （精确 + 忽略空白兜底——hasEOL 换行导致的跨行失配）、语速档位、语言粗判。
 *
 * 运行：node test-pdf-speak-core.js
 */

const assert = require('node:assert');
const C = require('./pdf-speak-core.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('pdf-speak-core.js 单元测试');

test('切句：中文句末标点收尾', () => {
  assert.deepStrictEqual(C.splitSentences('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？']);
});

test('切句：英文句点后必须跟空白才算句末（不切 3.14 / example.com）', () => {
  assert.deepStrictEqual(C.splitSentences('圆周率是3.14没错。'), ['圆周率是3.14没错。']);
  // 句点本体收尾（空格归下一句）——与 reader-mode.splitSentences 行为逐字一致
  assert.deepStrictEqual(C.splitSentences('visit example.com today. Next'), ['visit example.com today.', ' Next']);
});

test('切句：结尾无标点的残段也要产出', () => {
  assert.deepStrictEqual(C.splitSentences('你好。世界'), ['你好。', '世界']);
  assert.deepStrictEqual(C.splitSentences(''), []);
  assert.deepStrictEqual(C.splitSentences(null), []);
});

test('buildPageSentences：偏移与原文切片一致', () => {
  const text = '甲句。\n乙句！tail';
  const sents = C.buildPageSentences(text);
  assert.strictEqual(sents.length, 3);
  for (const s of sents) {
    assert.strictEqual(text.slice(s.from, s.to), s.text);
  }
  assert.strictEqual(sents[0].text, '甲句。');
  assert.strictEqual(sents[1].text, '\n乙句！');
  assert.strictEqual(sents[2].text, 'tail');
});

test('buildPageSentences：纯空白片段不进队列', () => {
  const sents = C.buildPageSentences(' \n\n 有字。 \n');
  // 前导空白随所在句保留（朗读时无害）；尾部的纯空白残段被过滤
  assert.strictEqual(sents.length, 1);
  assert.strictEqual(sents[0].text, ' \n\n 有字。');
});

test('buildPageSentences：句数上限防御', () => {
  const text = new Array(3000).fill('句。').join('');
  const sents = C.buildPageSentences(text);
  assert.ok(sents.length <= C.MAX_SENTENCES_PER_PAGE);
});

test('locateRange：精确匹配（同串）', () => {
  const r = C.locateRange('你好', '前缀你好后缀');
  assert.deepStrictEqual(r, { from: 2, to: 4 });
});

test('locateRange：hasEOL 换行失配 → 忽略空白兜底并还原偏移', () => {
  // getPageText：'行一。\n行二。'；textLayer.textContent：'行一。行二。'（无换行）
  const layerText = '行一。行二。';
  const r = C.locateRange('行一。\n行二。', layerText);
  assert.ok(r, '跨行句子必须兜底命中');
  assert.strictEqual(layerText.slice(r.from, r.to), '行一。行二。');
});

test('locateRange：大小写不敏感 + 多余空白差异', () => {
  const r = C.locateRange('Hello  World.', 'xx Hello World. yy');
  assert.ok(r);
  assert.strictEqual('xx Hello World. yy'.slice(r.from, r.to), 'Hello World.');
});

test('locateRange：找不到返回 null', () => {
  assert.strictEqual(C.locateRange('不存在', '正文'), null);
  assert.strictEqual(C.locateRange('  \n ', '正文'), null);
  assert.strictEqual(C.locateRange('a', ''), null);
});

test('locateRange：复现真实页面文本流水线（buildPageSentences → locateRange）', () => {
  // 模拟 getPageText 的文本（hasEOL 换行）与文本层 textContent（无换行）
  const pageText = '第一句。\n第二句！\nThe third sentence. And more.';
  const layerText = pageText.replace(/\n/g, '');
  const sents = C.buildPageSentences(pageText);
  assert.strictEqual(sents.length, 4);
  const spans = sents.map((s) => C.locateRange(s.text, layerText));
  for (let i = 0; i < spans.length; i++) {
    assert.ok(spans[i], '第 ' + i + ' 句必须定位成功');
    assert.strictEqual(layerText.slice(spans[i].from, spans[i].to).replace(/\s+/g, ''),
      sents[i].text.replace(/\s+/g, ''));
  }
  // 区间单调不重叠
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i].from >= spans[i - 1].to);
  }
});

test('clampRate：非法值回退 1，合法域 0.5~3', () => {
  assert.strictEqual(C.clampRate(1), 1);
  assert.strictEqual(C.clampRate(0.1), 0.5);
  assert.strictEqual(C.clampRate(10), 3);
  assert.strictEqual(C.clampRate('abc'), 1);
  assert.strictEqual(C.clampRate(NaN), 1);
});

test('rateStep：按档位步进，越界线性兜底并钳制', () => {
  assert.strictEqual(C.rateStep(1, 1), 1.2);
  assert.strictEqual(C.rateStep(1, -1), 0.8);
  assert.strictEqual(C.rateStep(2, 1), 2.1, '超出最大档位后线性 +0.1');
  assert.strictEqual(C.rateStep(3, 1), 3, '钳在上限');
  assert.strictEqual(C.rateStep(0.5, -1), 0.5, '钳在下限');
});

test('isCjkDominant：中文/英文/混排', () => {
  assert.strictEqual(C.isCjkDominant('你好世界'), true);
  assert.strictEqual(C.isCjkDominant('hello world'), false);
  assert.strictEqual(C.isCjkDominant('你好世界hi'), true, 'CJK 严格占多判中文');
  assert.strictEqual(C.isCjkDominant('你好hi'), false, '打平不算占多（cjk > letters 才算）');
});

test('内联副本与真源导出一致（防内联块漂移导致 viewer 用旧逻辑）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const viewer = fs.readFileSync(path.join(__dirname, 'vendor', 'pdfjs', 'viewer', 'pdf-viewer.js'), 'utf8');
  const BEGIN = '// >>> BEGIN INLINED pdf-speak-core.js';
  const END = '// <<< END INLINED pdf-speak-core.js <<<';
  const a = viewer.indexOf(BEGIN);
  const b = viewer.indexOf(END);
  assert.ok(a >= 0 && b > a, '内联块必须存在');
  const inline = viewer.slice(a, b);
  for (const name of Object.keys(C)) {
    assert.ok(new RegExp('^\\s*' + name + '\\s*[,:=]|^\\s*function\\s+' + name + '\\b', 'm').test(inline)
      || inline.indexOf(name) >= 0, '内联块里缺少导出成员：' + name);
  }
});

console.log('  共 ' + passed + ' 项通过' + (process.exitCode ? '（存在失败）' : ''));
