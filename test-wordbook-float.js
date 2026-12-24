'use strict';

/**
 * wordbook-float-core.js 单元测试（Node 直接跑，不需要 Electron）。
 *
 * 【为什么单独测这个模块】悬浮释义的命中规则是「收藏的词能不能在原文里被找出来」
 * 的地基：归一词口径一旦与 wordbook.js 的 normalizeWord 分叉，就会出现
 * 「收藏了却永远悬浮不出来」；分词规则错了则会把词的一部分当成命中。
 * 规则里有大量边界条件（大小写、连字符/撇号、CJK 相邻、词数上限），逐条钉死。
 *
 * 运行：node test-wordbook-float.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// wordbook.js 顶层 require('electron')，纯 Node 下解构出 undefined 不报错；
// 目录用环境变量指到临时目录，避免碰到真实单词本（与 test-wordbook.js 同法）。
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-wbf-test-'));
process.env.MB_WORDBOOK_DIR = TMP_DIR;

const C = require('./wordbook-float-core.js');
const W = require('./wordbook.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('wordbook-float-core.js 单元测试');

test('wbfNormKey 与 wordbook.js normalizeWord 同口径', () => {
  const cases = ["Don't", 'take-off', 'Running', 'REFERENCE', 'café', '你好', '  a-b  ', 'COIVD-19', ''];
  for (const c of cases) {
    assert.equal(C.wbfNormKey(c), W.normalizeWord(c), 'normKey(' + JSON.stringify(c) + ') 应与 normalizeWord 一致');
  }
  assert.equal(C.wbfNormKey(null), '');
  assert.equal(C.wbfNormKey(undefined), '');
});

test('wbfBuildDict：跳过无效条目', () => {
  const d = C.wbfBuildDict([
    null,
    'x',
    { word: '' },
    { word: "  " },
    { word: "'''"} ,                       // 归一后为空
    { word: 'a'.repeat(C.WBF_MAX_WORD_LEN + 1) }, // 超长
    { word: 'hello' }
  ]);
  assert.equal(d.size, 1);
  assert.ok(d.has('hello'));
});

test('wbfBuildDict：同词多条合并，释义/音标优先取有值者', () => {
  const d = C.wbfBuildDict([
    { word: 'work', phonetic: '', translation: '' },                 // 先见（无释义）
    { word: 'Work', phonetic: 'wɜːk', translation: 'n. 工作' }       // 后见（有释义）
  ]);
  assert.equal(d.size, 1);
  const it = d.get('work');
  assert.equal(it.translation, 'n. 工作');
  assert.equal(it.phonetic, 'wɜːk');
  // 非空字段不被空值覆盖
  const d2 = C.wbfBuildDict([
    { word: 'work', phonetic: 'wɜːk', translation: 'n. 工作' },
    { word: 'WORK', phonetic: '', translation: '' }
  ]);
  assert.equal(d2.get('work').translation, 'n. 工作');
  assert.equal(d2.get('work').phonetic, 'wɜːk');
});

test('wbfBuildDict：空输入 → 空 Map', () => {
  assert.equal(C.wbfBuildDict(null).size, 0);
  assert.equal(C.wbfBuildDict([]).size, 0);
  assert.equal(C.wbfBuildDict('x').size, 0);
});

function dictOf(words) {
  return C.wbfBuildDict(words.map((w) => ({ word: w, phonetic: 'ph', translation: 'tr' })));
}

function matchesOf(text, dict) {
  return C.wbfFindMatches(text, dict).map((m) => ({
    s: m.start, e: m.end, key: m.key, text: text.slice(m.start, m.end)
  }));
}

test('基础命中：位置正确、大小写不敏感', () => {
  const d = dictOf(['dictionary', 'reference']);
  const text = 'The DICTIONARY is a reference work.';
  const ms = matchesOf(text, d);
  assert.deepEqual(ms, [
    { s: 4, e: 14, key: 'dictionary', text: 'DICTIONARY' },
    { s: 20, e: 29, key: 'reference', text: 'reference' }
  ]);
});

test('整词命中：词内部/紧邻字母数字不算', () => {
  const d = dictOf(['work']);
  assert.deepEqual(matchesOf('work', d), [{ s: 0, e: 4, key: 'work', text: 'work' }]);
  assert.deepEqual(matchesOf('workshop', d), [], 'workshop 不该命中 work');
  assert.deepEqual(matchesOf('unwork', d), [], 'unwork 不该命中 work');
  assert.deepEqual(matchesOf('works', d), [], 'works 是另一形态，整词口径不命中');
  assert.equal(matchesOf('work, work. (work)', d).length, 3, '标点相邻仍算整词');
});

test('词内连接符：don\'t / take-off / 弯撇号', () => {
  const d = dictOf(["don't", 'take-off']);
  const ms = matchesOf("Don't take-off slowly", d);
  assert.equal(ms.length, 2);
  assert.equal(ms[0].text, "Don't");
  assert.equal(ms[0].key, 'dont');
  assert.equal(ms[1].text, 'take-off');
  assert.equal(ms[1].key, 'takeoff');
  // 弯撇号书写也归一到同一键
  const d2 = dictOf(['dont']);
  assert.equal(matchesOf('don\u2019t stop', d2)[0].text, 'don\u2019t');
  // 连接符在词尾/两侧无字母 → 不算词的一部分
  assert.deepEqual(matchesOf('work- d', dictOf(['work'])), [{ s: 0, e: 4, key: 'work', text: 'work' }]);
});

test('CJK 视为词边界：中英混排能命中（与点读取词的刻意偏差）', () => {
  const d = dictOf(['scenario', 'hello']);
  const ms = matchesOf('这个scenario很重要，hello世界', d);
  assert.equal(ms.length, 2);
  assert.equal(ms[0].text, 'scenario');
  assert.equal(ms[1].text, 'hello');
  // 纯中文文本不产生命中
  assert.deepEqual(matchesOf('这个单词很重要', d), []);
});

test('未收藏的词不命中；空词典/空文本安全', () => {
  const d = dictOf(['apple']);
  assert.deepEqual(matchesOf('banana apple pie', d), [{ s: 7, e: 12, key: 'apple', text: 'apple' }]);
  assert.deepEqual(C.wbfFindMatches('apple', null), []);
  assert.deepEqual(C.wbfFindMatches('apple', new Map()), []);
  assert.deepEqual(C.wbfFindMatches('', dictOf(['apple'])), []);
  assert.deepEqual(C.wbfFindMatches(null, d), []);
});

test('多次出现全部命中、按文本顺序、区间不重叠', () => {
  const d = dictOf(['work']);
  const text = 'Work on the work is the work.';
  const ms = matchesOf(text, d);
  assert.equal(ms.length, 3);
  for (let i = 1; i < ms.length; i++) assert.ok(ms[i].s >= ms[i - 1].e, '命中应按序不重叠');
});

test('命中数达到上限即停止（WBF_MAX_MATCHES）', () => {
  const d = dictOf(['the']);
  const text = ('the '.repeat(C.WBF_MAX_MATCHES + 50)).trim();
  const ms = C.wbfFindMatches(text, d);
  assert.equal(ms.length, C.WBF_MAX_MATCHES);
});

test('超长 token 不参与匹配（归一后超过词长上限）', () => {
  const d = C.wbfBuildDict([{ word: 'a'.repeat(C.WBF_MAX_WORD_LEN) }]);
  const long = 'a'.repeat(C.WBF_MAX_WORD_LEN + 5);
  assert.deepEqual(C.wbfFindMatches(long, d), [], '超长 token 不该命中短词词典');
  assert.equal(C.wbfFindMatches('a'.repeat(C.WBF_MAX_WORD_LEN), d).length, 1);
});

test('wbfPlanColumn：右侧留白足够时栏宽落入留白内、不压正文', () => {
  // 宽屏下正文 860px 居中：右侧留白很大 → 封顶 300，右对齐贴边
  const wide = C.wbfPlanColumn({ viewportWidth: 1920, viewportHeight: 1000, contentRight: 860, margin: 8, maxWidth: 300, minWidth: 160 });
  assert.equal(wide.inMargin, true);
  assert.equal(wide.width, 300);
  assert.equal(wide.x, 1920 - 8 - 300);
  assert.ok(wide.x >= 860, '卡片左缘应在正文右边界之外');
  // 留白刚好 200px（类似截图里 PDF 页面的右侧白边）：栏宽 = 200 - 2*8
  const tight = C.wbfPlanColumn({ viewportWidth: 1900, viewportHeight: 1000, contentRight: 1700, margin: 8, maxWidth: 300, minWidth: 160 });
  assert.equal(tight.inMargin, true);
  assert.equal(tight.width, 184);
  assert.equal(tight.x, 1700 + 8);
  assert.ok(tight.x + tight.width <= 1900 - 8);
});

test('wbfPlanColumn：右侧没有留白时退化为贴右缘窄浮栏', () => {
  const none = C.wbfPlanColumn({ viewportWidth: 1000, viewportHeight: 800, contentRight: 1000 });
  assert.equal(none.inMargin, false);
  assert.equal(none.width, 260);
  assert.equal(none.x, 1000 - 8 - 260);
  // contentRight 缺失/非法按铺满视口处理
  const bad = C.wbfPlanColumn({ viewportWidth: 1000, viewportHeight: 800 });
  assert.equal(bad.inMargin, false);
  // 窄窗口：宽度不超出视口
  const narrow = C.wbfPlanColumn({ viewportWidth: 220, viewportHeight: 600, contentRight: 220 });
  assert.equal(narrow.width, 204);
  assert.equal(narrow.x, 8);
  // 上下留白：bottom = vh - bottomInset，且不小于 top
  const vert = C.wbfPlanColumn({ viewportWidth: 1000, viewportHeight: 800, contentRight: 1000, topInset: 44, bottomInset: 64, gap: 6 });
  assert.equal(vert.top, 44);
  assert.equal(vert.bottom, 736);
  assert.equal(vert.gap, 6);
});

test('wbfStackCards：卡片按单词纵向锚点排列，密集处顺延不重叠', () => {
  const res = C.wbfStackCards([
    { key: 'a', anchorY: 100, height: 60 },
    { key: 'b', anchorY: 120, height: 60 },   // 与 a 太近 → 顺延到 100+60+6=166
    { key: 'c', anchorY: 400, height: 50 }    // 离得远 → 跟随自己的锚点 400
  ], { top: 44, bottom: 900, gap: 6 });
  assert.equal(res.dropped, 0);
  assert.deepEqual(res.placed, [
    { key: 'a', y: 100, height: 60 },
    { key: 'b', y: 166, height: 60 },
    { key: 'c', y: 400, height: 50 }
  ]);
  // 相邻两张不重叠（y2 >= y1 + h1 + gap）
  for (let i = 1; i < res.placed.length; i++) {
    assert.ok(res.placed[i].y >= res.placed[i - 1].y + res.placed[i - 1].height + 6);
  }
});

test('wbfStackCards：同一单词只留最靠上的一张；乱序输入也能排好', () => {
  const res = C.wbfStackCards([
    { key: 'work', anchorY: 300, height: 40 },
    { key: 'work', anchorY: 100, height: 40 },  // 同词更靠上 → 应胜出
    { key: 'dictionary', anchorY: 200, height: 40 }
  ], { top: 10, bottom: 900, gap: 6 });
  assert.equal(res.dropped, 1);
  assert.deepEqual(res.placed.map((p) => p.key), ['work', 'dictionary']);
  assert.equal(res.placed[0].y, 100);
  assert.equal(res.placed[1].y, 200);
});

test('wbfStackCards：贴底锚点向上收、放不下的丢弃而不是叠加', () => {
  const res = C.wbfStackCards([
    { key: 'top', anchorY: 10, height: 50 },    // 锚点在顶部留白之上 → 收到 top=20
    { key: 'low', anchorY: 890, height: 60 },
    { key: 'over', anchorY: 880, height: 60 }   // 比 low 靠上：收到 bottom-h = 840 先占位
  ], { top: 20, bottom: 900, gap: 6 });
  assert.deepEqual(res.placed, [
    { key: 'top', y: 20, height: 50 },
    { key: 'over', y: 840, height: 60 }
  ]);
  assert.equal(res.dropped, 1, '更低的 low 顺延后放不下 → 丢弃');
  assert.equal(res.dropped, 1);
  // 单张卡比整栏还高：丢弃
  const huge = C.wbfStackCards([{ key: 'huge', anchorY: 20, height: 500 }], { top: 20, bottom: 300, gap: 6 });
  assert.equal(huge.placed.length, 0);
  assert.equal(huge.dropped, 1);
  // 空输入安全
  assert.deepEqual(C.wbfStackCards(null, { top: 0, bottom: 100 }), { placed: [], dropped: 0 });
});


test('导出常量与函数齐全', () => {
  assert.equal(typeof C.wbfNormKey, 'function');
  assert.equal(typeof C.wbfBuildDict, 'function');
  assert.equal(typeof C.wbfFindMatches, 'function');
  assert.equal(typeof C.wbfPlanColumn, 'function');
  assert.equal(typeof C.wbfStackCards, 'function');
  assert.ok(C.WBF_MAX_WORD_LEN > 0 && C.WBF_MAX_MATCHES > 0 && C.WBF_MAX_SCAN_CHARS > 0);
});

try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
console.log('通过 ' + passed + ' 项');