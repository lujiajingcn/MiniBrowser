'use strict';

/** 单词本存储单测（Node 直接跑，不需要 Electron）。 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-wordbook-test-'));
process.env.MB_WORDBOOK_DIR = TMP_DIR;

const W = require('./wordbook.js');

function sample(extra) {
  return Object.assign({
    word: 'reference',
    phonetic: 'ˈrefrəns',
    translation: 'n. 参考；引用',
    tags: ['CET4', 'ky'],
    docKey: 'mb-view://markdown/C%3A%2Fbooks%2Fnote.md',
    docTitle: 'note.md',
    anchor: {
      start: 24,
      end: 33,
      prefix: 'The dictionary is a ',
      suffix: ' work in this text.',
      scrollY: 120,
      heading: 'Chapter 1',
      page: 0
    }
  }, extra || {});
}

// ---------- 目录与基础规范化 ----------
assert.equal(W.getWordbookDir(), TMP_DIR);
assert.equal(W.getWordbookFile(), path.join(TMP_DIR, 'wordbook.json'));
assert.equal(W.normalizeWord("Don't"), 'dont');
assert.equal(W.normalizeWord('take-off'), 'takeoff');
assert.equal(W.normalizeWord(' 参考 '), '参考');

const norm = W.normalizeItem({ word: '  Apple ', anchor: { start: 10, end: 5, page: '3' } });
assert.equal(norm.word, 'Apple');
assert.equal(norm.normalized, 'apple');
assert.equal(norm.anchor.start, 10);
assert.equal(norm.anchor.end, 10, 'end < start 时应收敛到 start');
assert.equal(norm.anchor.page, 0, '非数字页码按 0 处理');
assert.equal(W.normalizeItem({ word: '   ' }), null);
assert.equal(W.normalizeItem({ word: '---' }), null, '纯符号不是可收藏的单词');

// 初始为空
let r = W.listWords();
assert.equal(r.ok, true);
assert.equal(r.items.length, 0);

// ---------- 收藏并记录位置 ----------
let w = W.addWord(sample());
assert.equal(w.ok, true, w.error || '');
assert.equal(w.duplicate, false);
assert.equal(w.count, 1);
assert.match(w.item.id, /^wb-/);
assert.equal(w.item.word, 'reference');
assert.equal(w.item.anchor.start, 24);
assert.equal(w.item.anchor.end, 33);
assert.equal(w.item.anchor.prefix, 'The dictionary is a ');
assert.equal(w.item.anchor.suffix, ' work in this text.');
assert.equal(w.item.anchor.heading, 'Chapter 1');
assert.equal(w.item.docKey, 'mb-view://markdown/C%3A%2Fbooks%2Fnote.md');

// 落盘内容
assert.equal(fs.existsSync(W.getWordbookFile()), true);
const disk = JSON.parse(fs.readFileSync(W.getWordbookFile(), 'utf8'));
assert.equal(disk.type, 'wordbook');
assert.equal(disk.schemaVersion, W.SCHEMA_VERSION);
assert.equal(disk.items.length, 1);
assert.equal(disk.items[0].anchor.start, 24);

// 同一文档同一位置重复收藏：幂等
w = W.addWord(sample());
assert.equal(w.ok, true);
assert.equal(w.duplicate, true);
assert.equal(w.count, 1);
assert.equal(W.listWords().items.length, 1);

// 同一个词在另一处出现：允许再收藏（记录另一个位置）
w = W.addWord(sample({
  anchor: { start: 100, end: 109, prefix: 'another ', suffix: ' here', heading: 'Chapter 2', page: 4 }
}));
assert.equal(w.ok, true);
assert.equal(w.duplicate, false);
assert.equal(w.count, 2);
const located = W.listWords().items.find((x) => x.anchor.start === 100);
assert.ok(located && located.anchor.page === 4, '应记录第二条收藏的页码');

// 不同单词（大小写/标点归一后相同也算同一个词，但位置不同仍可收藏）
w = W.addWord(sample({ word: 'Reference', anchor: { start: 200, end: 209, prefix: 'x ', suffix: ' y' } }));
assert.equal(w.ok, true);
assert.equal(w.count, 3);
assert.equal(w.item.normalized, 'reference');

// 重复收藏补记释义（AI 翻译兜底场景）：先收藏时无释义，之后带着 AI 翻译结果
// 再收藏同一位置 → 释义补进原条目；已有释义则维持幂等、不被覆盖
w = W.addWord(sample({ word: 'transparently', translation: '', anchor: { start: 300, end: 312, prefix: 'it ', suffix: ' switches' } }));
assert.equal(w.ok, true, w.error || '');
assert.equal(w.duplicate, false);
assert.equal(w.item.translation, '');
w = W.addWord(sample({ word: 'transparently', translation: 'adv. 透明地', anchor: { start: 300, end: 312, prefix: 'it ', suffix: ' switches' } }));
assert.equal(w.ok, true);
assert.equal(w.duplicate, true);
assert.equal(w.updated, true, '空释义应被本次结果补记');
assert.equal(w.item.translation, 'adv. 透明地');
w = W.addWord(sample({ word: 'transparently', translation: '另一个释义', anchor: { start: 300, end: 312, prefix: 'it ', suffix: ' switches' } }));
assert.equal(w.ok, true);
assert.equal(w.duplicate, true);
assert.equal(w.updated, undefined, '已有释义不被覆盖');
assert.equal(w.item.translation, 'adv. 透明地');

// 无效输入
assert.equal(W.addWord({ word: '' }).ok, false);
assert.equal(W.addWord({ word: '!!' }).ok, false);

// ---------- 列表 / 删除 ----------
r = W.listWords();
assert.equal(r.ok, true);
assert.equal(r.count, 4);
assert.equal(r.items.length, 4);

const firstId = r.items[0].id;
const del = W.deleteWord(firstId);
assert.equal(del.ok, true);
assert.equal(del.removed, true);
assert.equal(del.count, 3);
assert.equal(W.listWords().items.some((x) => x.id === firstId), false);

// 删除不存在的 id：幂等
const del2 = W.deleteWord('not-exist');
assert.equal(del2.ok, true);
assert.equal(del2.removed, false);

// ---------- 损坏文件不覆盖 ----------
fs.writeFileSync(W.getWordbookFile(), '{ broken json', 'utf8');
const bad = W.addWord(sample({ word: 'new word', anchor: { start: 1, end: 4 } }));
assert.equal(bad.ok, false);
assert.match(bad.error, /损坏/);
assert.equal(fs.readFileSync(W.getWordbookFile(), 'utf8'), '{ broken json', '损坏文件不能被覆盖');

console.log('wordbook.js 单元测试全部通过');
