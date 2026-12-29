'use strict';

const assert = require('node:assert/strict');
const core = require('./password-core.js');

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

test('originOf：只认 http(s)，端口计入 origin', function () {
  assert.equal(core.originOf('https://a.com/login?x=1'), 'https://a.com');
  assert.equal(core.originOf('http://a.com:8080/x'), 'http://a.com:8080');
  assert.equal(core.originOf('file:///tmp/a.html'), '');
  assert.equal(core.originOf('不是网址'), '');
});

test('normalizeEntry：缺用户名或密码时拒绝', function () {
  assert.equal(core.normalizeEntry({ url: 'https://a.com/', username: '', password: 'p' }), null);
  assert.equal(core.normalizeEntry({ url: 'https://a.com/', username: 'u', password: '' }), null);
  assert.equal(core.normalizeEntry({ url: 'ftp://a.com/', username: 'u', password: 'p' }), null);
  const e = core.normalizeEntry({ url: 'https://a.com/login', username: ' u ', password: 'p' });
  assert.equal(e.username, 'u');
  assert.equal(e.origin, 'https://a.com');
  assert.equal(e.id, 'https://a.com|u');
});

test('upsert：首次创建标记 created，再次保存为更新', function () {
  const first = core.upsert([], { url: 'https://a.com/', username: 'u', password: 'p1' });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  const second = core.upsert(first.vault, { url: 'https://a.com/', username: 'u', password: 'p2' });
  assert.equal(second.created, false);
  assert.equal(second.vault.length, 1);
  assert.equal(second.vault[0].password, 'p2');
});

test('upsert：参数不完整返回失败', function () {
  const r = core.upsert([], { url: 'https://a.com/', username: 'u' });
  assert.equal(r.ok, false);
  assert.ok(r.error);
});

test('findForUrl：精确 origin 匹配，不跨子域泄漏', function () {
  const vault = core.upsert([], { url: 'https://a.com/', username: 'u', password: 'p' }).vault;
  assert.equal(core.findForUrl(vault, 'https://a.com/any/path').length, 1);
  assert.equal(core.findForUrl(vault, 'https://sub.a.com/').length, 0);
  assert.equal(core.findForUrl(vault, 'http://a.com/').length, 0);
  assert.equal(core.findForUrl(vault, 'file:///x').length, 0);
});

test('remove：按 id 删除，不存在返回失败', function () {
  const vault = core.upsert([], { url: 'https://a.com/', username: 'u', password: 'p' }).vault;
  const first = core.remove(vault, 'https://a.com|u');
  assert.equal(first.ok, true);
  assert.equal(first.vault.length, 0);
  // remove 不改原数组：原 vault 仍可再次命中，返回值才是新状态
  assert.equal(vault.length, 1);
  assert.equal(core.remove(first.vault, 'https://a.com|u').ok, false);
});

test('mask：长度落在 6~12 之间且不泄露长度细节', function () {
  assert.equal(core.mask('abc').length, 6);
  assert.equal(core.mask('x'.repeat(50)).length, 12);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
