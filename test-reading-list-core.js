'use strict';

const assert = require('node:assert/strict');
const core = require('./reading-list-core.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    failed++;
    console.error('  FAIL ' + name + ' — ' + (e && e.message));
  }
}

test('normalizeItem：只接受 http(s)，标题与摘要截断', function () {
  assert.equal(core.normalizeItem({ url: 'javascript:alert(1)' }), null);
  assert.equal(core.normalizeItem(null), null);
  const it = core.normalizeItem({ url: 'https://a.com/', title: 'x'.repeat(400), excerpt: 'y'.repeat(900) });
  assert.equal(it.title.length, 300);
  assert.equal(it.excerpt.length, 500);
  assert.equal(it.read, false);
});

test('addItem：新增并按未读优先、时间倒序排序', function () {
  let list = [];
  list = core.addItem(list, { url: 'https://a.com/', title: 'A', addedAt: 1000 }).list;
  list = core.addItem(list, { url: 'https://b.com/', title: 'B', addedAt: 2000 }).list;
  assert.equal(list.length, 2);
  assert.equal(list[0].url, 'https://b.com/');
  assert.equal(list[1].url, 'https://a.com/');
});

test('addItem：同一 URL 去重并保留原加入时间', function () {
  const first = core.addItem([], { url: 'https://a.com/', title: '旧标题', addedAt: 1000 });
  const second = core.addItem(first.list, { url: 'https://a.com/', title: '新标题', addedAt: 5000 });
  assert.equal(second.existed, true);
  assert.equal(second.list.length, 1);
  assert.equal(second.list[0].title, '新标题');
  assert.equal(second.list[0].addedAt, 1000);
});

test('addItem：无效网址返回失败且不改动列表', function () {
  const r = core.addItem([{ id: 'x', url: 'https://a.com/', title: 'A', addedAt: 1, read: false }], { url: 'ftp://a.com/' });
  assert.equal(r.ok, false);
  assert.equal(r.list.length, 1);
});

test('setRead：已读条目排到未读之后', function () {
  let list = core.addItem([], { url: 'https://a.com/', addedAt: 1000 }).list;
  list = core.addItem(list, { url: 'https://b.com/', addedAt: 2000 }).list;
  const r = core.setRead(list, 'https://b.com/', true);
  assert.equal(r.ok, true);
  assert.equal(r.list[0].url, 'https://a.com/');
  assert.equal(r.list[1].read, true);
});

test('removeItem：按 id 或 url 都能删', function () {
  const list = core.addItem([], { url: 'https://a.com/', addedAt: 1 }).list;
  const byUrl = core.removeItem(list, 'https://a.com/');
  assert.equal(byUrl.ok, true);
  assert.equal(byUrl.list.length, 0);
  assert.equal(core.removeItem(list, '不存在').ok, false);
});

test('clearRead：只保留未读', function () {
  let list = core.addItem([], { url: 'https://a.com/', addedAt: 1 }).list;
  list = core.addItem(list, { url: 'https://b.com/', addedAt: 2 }).list;
  list = core.setRead(list, 'https://a.com/', true).list;
  const r = core.clearRead(list);
  assert.equal(r.removed, 1);
  assert.equal(r.list.length, 1);
  assert.equal(r.list[0].url, 'https://b.com/');
});

test('normalizeList：去重、清洗并限制条数', function () {
  const raw = [
    { url: 'https://a.com/', addedAt: 1 },
    { url: 'https://a.com/', addedAt: 2 },
    { url: 'javascript:x', addedAt: 3 }
  ];
  const list = core.normalizeList(raw);
  assert.equal(list.length, 1);
  assert.equal(core.normalizeList('不是数组').length, 0);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
