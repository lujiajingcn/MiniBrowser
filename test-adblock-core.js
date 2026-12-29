'use strict';

const assert = require('node:assert/strict');
const core = require('./adblock-core.js');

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

test('parseRuleLine：hosts 风格', function () {
  const r = core.parseRuleLine('0.0.0.0 ads.example.com');
  assert.equal(r.type, 'host');
  assert.equal(r.value, 'ads.example.com');
  assert.equal(r.allow, false);
});

test('parseRuleLine：||domain^ 与 $third-party', function () {
  const r = core.parseRuleLine('||ads.example.com^$third-party');
  assert.equal(r.type, 'host');
  assert.equal(r.value, 'ads.example.com');
  assert.equal(r.thirdPartyOnly, true);
});

test('parseRuleLine：@@ 例外与子串规则', function () {
  const allow = core.parseRuleLine('@@||safe.example.com^');
  assert.equal(allow.allow, true);
  const sub = core.parseRuleLine('ads-banner');
  assert.equal(sub.type, 'substr');
  assert.equal(sub.value, 'ads-banner');
});

test('parseRuleLine：注释 / 段落头 / 元素隐藏规则被忽略', function () {
  assert.equal(core.parseRuleLine('! 注释'), null);
  assert.equal(core.parseRuleLine('[Adblock Plus 2.0]'), null);
  assert.equal(core.parseRuleLine('example.com##.ad-slot'), null);
  assert.equal(core.parseRuleLine(''), null);
});

test('parseRules：按 block / allow 分桶', function () {
  const rules = core.parseRules('||a.com^\n@@||b.com^\n# 注释\n||c.com^');
  assert.equal(rules.block.length, 2);
  assert.equal(rules.allow.length, 1);
});

test('shouldBlock：命中域名与其子域', function () {
  const rules = core.parseRules('||ads.example.com^');
  assert.equal(core.shouldBlock('https://ads.example.com/x.js', { rules: rules }), true);
  assert.equal(core.shouldBlock('https://cdn.ads.example.com/x.js', { rules: rules }), true);
  assert.equal(core.shouldBlock('https://example.com/x.js', { rules: rules }), false);
  assert.equal(core.shouldBlock('https://notads.example.com/x.js', { rules: rules }), false);
});

test('shouldBlock：例外规则优先', function () {
  const rules = core.parseRules('||ads.example.com^\n@@||safe.ads.example.com^');
  assert.equal(core.shouldBlock('https://safe.ads.example.com/x.js', { rules: rules }), false);
  assert.equal(core.shouldBlock('https://ads.example.com/x.js', { rules: rules }), true);
});

test('shouldBlock：顶层导航与非 http 协议永不拦截', function () {
  const rules = core.parseRules('||ads.example.com^');
  assert.equal(core.shouldBlock('https://ads.example.com/', { rules: rules, resourceType: 'mainFrame' }), false);
  assert.equal(core.shouldBlock('file:///tmp/ads.example.com.js', { rules: rules }), false);
  assert.equal(core.shouldBlock('mb-view://pdf/ads.example.com', { rules: rules }), false);
  assert.equal(core.shouldBlock('不是网址', { rules: rules }), false);
});

test('shouldBlock：$third-party 只拦第三方', function () {
  const rules = core.parseRules('||ads.example.com^$third-party');
  assert.equal(core.shouldBlock('https://ads.example.com/x.js', {
    rules: rules, initiatorUrl: 'https://ads.example.com/page'
  }), false);
  assert.equal(core.shouldBlock('https://ads.example.com/x.js', {
    rules: rules, initiatorUrl: 'https://news.com/page'
  }), true);
});

test('registrableDomain：识别二级后缀', function () {
  assert.equal(core.registrableDomain('a.b.example.com.cn'), 'example.com.cn');
  assert.equal(core.registrableDomain('a.b.example.com'), 'example.com');
  assert.equal(core.registrableDomain('192.168.1.1'), '192.168.1.1');
});

test('builtinRules：内置规则可拦截常见广告域', function () {
  const rules = core.builtinRules();
  assert.ok(rules.block.length >= 20);
  assert.equal(core.shouldBlock('https://hm.baidu.com/hm.js', { rules: rules }), true);
  assert.equal(core.shouldBlock('https://www.baidu.com/', { rules: rules, resourceType: 'mainFrame' }), false);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
