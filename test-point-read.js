'use strict';

/**
 * point-read-core.js 单元测试。
 *
 * 【为什么单独测这个模块】点读取词规则是「点读」体验的地基：
 * 取词口径一旦与查词口径分叉，就会出现「点读认得但查不到」「查得到但点不中」。
 * 规则又是从 AudioBook 移植来的，移植过程中最容易丢的就是边界条件
 * （连接符、CJK、数字、落点在词外），所以逐条钉死。
 *
 * 运行：node test-point-read.js
 */

const assert = require('node:assert');
const P = require('./point-read-core.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('point-read-core.js 单元测试');

test('词中间落点：取到完整单词', () => {
  assert.strictEqual(P.pointReadWordAt('hello world', 2), 'hello');
  assert.strictEqual(P.pointReadWordAt('hello world', 0), 'hello');
  assert.strictEqual(P.pointReadWordAt('hello world', 4), 'hello');
  assert.strictEqual(P.pointReadWordAt('hello world', 6), 'world');
});

test('落点在词外（空白/标点/行尾）→ 不命中', () => {
  assert.strictEqual(P.pointReadWordAt('hello world', 5), null, '空格不命中');
  assert.strictEqual(P.pointReadWordAt('hello,', 5), null, '逗号不命中');
  assert.strictEqual(P.pointReadWordAt('hello', 99), null, '越界不命中');
  assert.strictEqual(P.pointReadWordAt('hello', -1), null, '负数不命中');
});

test('CJK 一律不命中（中文没有空格分词，且 ECDICT 查不了中文）', () => {
  assert.strictEqual(P.pointReadWordAt('你好世界', 1), null);
  assert.strictEqual(P.pointReadWordAt('hello 世界', 7), null);
  // 中英混排时整个词被判不命中（与 AudioBook isEnglishWord 同口径）
  assert.strictEqual(P.pointReadWordAt('你好hello', 2), null);
});

test('词内连接符并入词：take-off / don\'t / it\'s', () => {
  assert.strictEqual(P.pointReadWordAt('take-off', 2), 'take-off');
  assert.strictEqual(P.pointReadWordAt('take-off', 6), 'take-off');
  assert.strictEqual(P.pointReadWordAt("don't", 2), "don't");
  assert.strictEqual(P.pointReadWordAt("don't", 4), "don't");
  assert.strictEqual(P.pointReadWordAt("it's fine", 1), "it's");
});

test('连接符两侧不是字母数字时不算词的一部分', () => {
  // 破折号两侧有空格 → 只是普通分隔符
  assert.strictEqual(P.pointReadWordAt('word - word', 0), 'word');
  assert.strictEqual(P.pointReadWordAt('word - word', 8), 'word');
  // 引号包裹的词：引号在外侧，词本身完整
  assert.strictEqual(P.pointReadWordAt('"book"', 2), 'book');
});

test('数字并入词内，但落点必须是字母', () => {
  assert.strictEqual(P.pointReadWordAt('COVID19', 0), 'COVID19');
  assert.strictEqual(P.pointReadWordAt('COVID19', 4), 'COVID19');
  // 点数字本身不命中（数字串不是可朗读的英文词）
  assert.strictEqual(P.pointReadWordAt('COVID19', 7), null);
  assert.strictEqual(P.pointReadWordAt('COVID-19', 0), 'COVID-19');
  assert.strictEqual(P.pointReadWordAt('COVID-19', 4), 'COVID-19', '点字母时连字符与数字整体并入');
  assert.strictEqual(P.pointReadWordAt('COVID-19', 7), null, '点数字本身不命中');
});

test('纯数字 / 纯符号不命中', () => {
  assert.strictEqual(P.pointReadWordAt('2021', 0), null);
  assert.strictEqual(P.pointReadWordAt('---', 1), null);
});

test('区间版与词版口径一致（半开区间）', () => {
  const r = P.pointReadWordRangeAt('hello world', 2);
  assert.deepStrictEqual(r, { start: 0, end: 5 });
  const r2 = P.pointReadWordRangeAt('take-off', 3);
  assert.deepStrictEqual(r2, { start: 0, end: 8 });
  assert.strictEqual(P.pointReadWordRangeAt('hello', 5), null);
});

test('超长词不命中（与查词上限一致，避免白等一次查词）', () => {
  const long = 'a'.repeat(P.MAX_WORD_LEN + 1);
  assert.strictEqual(P.pointReadWordAt(long, 0), null);
  const ok = 'a'.repeat(P.MAX_WORD_LEN);
  assert.strictEqual(P.pointReadWordAt(ok, 0), ok);
});

test('isEnglishWord：含 CJK / 纯符号都判否', () => {
  assert.strictEqual(P.isEnglishWord('hello'), true);
  assert.strictEqual(P.isEnglishWord('take-off'), true);
  assert.strictEqual(P.isEnglishWord('你好'), false);
  assert.strictEqual(P.isEnglishWord('---'), false);
  assert.strictEqual(P.isEnglishWord('   '), false);
});

test('stripWord 与 dictionary.js 同口径（去非字母数字 + 小写）', () => {
  assert.strictEqual(P.stripWord('Running'), 'running');
  assert.strictEqual(P.stripWord("don't"), 'dont');
  assert.strictEqual(P.stripWord('take-off'), 'takeoff');
});

test('CJK 判定覆盖中文/假名/韩文', () => {
  assert.strictEqual(P.isCjk('你'), true);
  assert.strictEqual(P.isCjk('あ'), true);
  assert.strictEqual(P.isCjk('한'), true);
  assert.strictEqual(P.isCjk('a'), false);
  assert.strictEqual(P.isEnglishLetter('a'), true);
  assert.strictEqual(P.isEnglishLetter('你'), false);
});

console.log('通过 ' + passed + ' 项');
