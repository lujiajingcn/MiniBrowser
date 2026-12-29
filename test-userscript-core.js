'use strict';

const assert = require('node:assert/strict');
const core = require('./userscript-core.js');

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

const SAMPLE = [
  '// ==UserScript==',
  '// @name         示例脚本',
  '// @description  改页面背景',
  '// @version      1.2',
  '// @match        https://example.com/*',
  '// @match        https://*.foo.org/*',
  '// @exclude      https://example.com/private/*',
  '// @run-at       document-end',
  '// ==/UserScript==',
  'document.body.style.background = "#fff";'
].join('\n');

test('parseMeta：解析元数据块', function () {
  const meta = core.parseMeta(SAMPLE);
  assert.equal(meta.name, '示例脚本');
  assert.equal(meta.description, '改页面背景');
  assert.equal(meta.version, '1.2');
  assert.deepEqual(meta.match, ['https://example.com/*', 'https://*.foo.org/*']);
  assert.deepEqual(meta.exclude, ['https://example.com/private/*']);
  assert.equal(meta.runAt, 'document-end');
});

test('parseMeta：无元数据块时用首行兜底', function () {
  const meta = core.parseMeta('// 随手写的脚本\nconsole.log(1);');
  assert.equal(meta.name, '随手写的脚本');
  assert.deepEqual(meta.match, []);
  assert.equal(meta.runAt, 'document-idle');
});

test('normalizeRunAt：非法值回落 document-idle', function () {
  assert.equal(core.normalizeRunAt('document-start'), 'document-start');
  assert.equal(core.normalizeRunAt('乱写'), 'document-idle');
});

test('patternToRegExp：精确主机 / 子域通配 / 路径通配', function () {
  assert.ok(core.patternToRegExp('https://example.com/*').test('https://example.com/a/b'));
  assert.ok(!core.patternToRegExp('https://example.com/*').test('https://other.com/a'));
  assert.ok(core.patternToRegExp('https://*.foo.org/*').test('https://bar.foo.org/x'));
  assert.ok(core.patternToRegExp('https://*.foo.org/*').test('https://foo.org/x'));
  assert.ok(!core.patternToRegExp('https://*.foo.org/*').test('https://evilfoo.org/x'));
  assert.equal(core.patternToRegExp('这不是模式'), null);
});

test('patternToRegExp：<all_urls> 与 scheme 通配', function () {
  assert.ok(core.patternToRegExp('<all_urls>').test('https://a.com/'));
  assert.ok(core.patternToRegExp('*://example.com/*').test('http://example.com/x'));
  assert.ok(!core.patternToRegExp('*://example.com/*').test('ftp://example.com/x'));
});

test('globToRegExp：@include 通配', function () {
  const re = core.globToRegExp('https://example.com/*/detail');
  assert.ok(re.test('https://example.com/a/detail'));
  assert.ok(!re.test('https://example.com/a/detail/more'));
});

test('shouldRun：命中 match / exclude 优先 / 无规则不注入', function () {
  const meta = core.parseMeta(SAMPLE);
  assert.equal(core.shouldRun(meta, 'https://example.com/a'), true);
  assert.equal(core.shouldRun(meta, 'https://sub.foo.org/x'), true);
  assert.equal(core.shouldRun(meta, 'https://example.com/private/x'), false);
  assert.equal(core.shouldRun(meta, 'https://other.com/'), false);
  assert.equal(core.shouldRun(meta, 'file:///tmp/a.html'), false);
  const bare = { match: [], include: [], exclude: [] };
  assert.equal(core.shouldRun(bare, 'https://example.com/'), false);
});

test('shouldRun：@include 生效', function () {
  const meta = core.parseMeta('// ==UserScript==\n// @name t\n// @include https://a.com/*\n// ==/UserScript==');
  assert.equal(core.shouldRun(meta, 'https://a.com/x'), true);
  assert.equal(core.shouldRun(meta, 'https://b.com/x'), false);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
