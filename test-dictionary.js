'use strict';

const assert = require('node:assert');
const D = require('./dictionary.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('dictionary.js 单元测试');

test('stripWord 归一化：大小写/连字符/撇号', () => {
  assert.strictEqual(D.stripWord('Running'), 'running');
  assert.strictEqual(D.stripWord("don't"), 'dont');
  assert.strictEqual(D.stripWord('take-off'), 'takeoff');
  assert.strictEqual(D.stripWord('C++'), 'c');
  // ECDICT isalnum 口径保留 Unicode 字母（中日韩也算），与 Python 建库脚本逐字符一致
  assert.strictEqual(D.stripWord('  你好 A1  '), '你好a1');
});

test('normalizeTranslation 把字面量 \\n 转真换行', () => {
  assert.strictEqual(D.normalizeTranslation('n. 苹果\\nv. 结果'), 'n. 苹果\nv. 结果');
  assert.strictEqual(D.normalizeTranslation('a\n\n\n\nb'), 'a\n\nb');
});

test('looksLikeWord 判定', () => {
  assert.strictEqual(D.looksLikeWord('running'), true);
  assert.strictEqual(D.looksLikeWord('take-off'), true);
  assert.strictEqual(D.looksLikeWord("don't"), true);
  assert.strictEqual(D.looksLikeWord('hello world'), false);
  assert.strictEqual(D.looksLikeWord('这是一个词'), false);
  assert.strictEqual(D.looksLikeWord(''), false);
  assert.strictEqual(D.looksLikeWord('123'), false);
});

test('status 词库已加载且规模合理', () => {
  const st = D.status();
  assert.strictEqual(st.ok, true, '词库应加载成功: ' + st.error);
  assert.ok(st.count > 10000, '词条数应 > 1万，实际 ' + st.count);
});

test('精确查词：apple 命中中文释义', () => {
  const r = D.lookup('apple');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.found, true);
  assert.strictEqual(r.via, 'exact');
  assert.ok(r.entries.length >= 1);
  assert.ok(r.entries[0].translation.includes('苹果'), 'apple 释义应含苹果：' + r.entries[0].translation);
});

test('大小写归一：APPLE 与 apple 命中相同词条', () => {
  const a = D.lookup('apple');
  const b = D.lookup('APPLE');
  assert.strictEqual(b.found, true);
  assert.strictEqual(a.entries[0].word, b.entries[0].word);
});

test('词形还原：looked 通过 exchange 反查到 look', () => {
  const r = D.lookup('looked');
  assert.strictEqual(r.ok, true);
  // looked 可能本身也是词条；无论 exact/lemma 都应拿到释义
  assert.ok(r.found, 'looked 应能查到：' + JSON.stringify(r));
});

test('查不到时返回空结果并给前缀建议', () => {
  const r = D.lookup('zzzqqqqxx');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.found, false);
  assert.ok(Array.isArray(r.suggestions));
});

test('缓存命中：重复查询结果一致', () => {
  const a = D.lookup('dictionary');
  const b = D.lookup('dictionary');
  assert.deepStrictEqual(a, b);
});

test('空查询被拒绝', () => {
  const r = D.lookup('');
  assert.strictEqual(r.ok, false);
});

console.log('通过 ' + passed + ' 项');
