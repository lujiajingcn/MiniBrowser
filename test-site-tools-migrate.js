'use strict';

/**
 * site-tools-migrate.js 单测：旧「站点功能 → 注入脚本」转成用户脚本记录的纯逻辑。
 */

const assert = require('node:assert/strict');
const migrate = require('./site-tools-migrate.js');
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

const SITE = {
  id: 'demo',
  name: '示例站',
  enabled: true,
  match: ['https://demo.example.com/*', 'https://*.demo.example.com/*'],
  features: [
    {
      id: 'clean',
      type: 'inject-script',
      name: '去广告',
      enabled: true,
      config: { code: 'console.log("clean");' }
    }
  ]
};

test('buildScript：生成带头部的用户脚本记录', function () {
  const s = migrate.buildScript(SITE, SITE.features[0]);
  assert.equal(s.id, 'us_mig_demo_clean');
  assert.equal(s.enabled, true);
  assert.ok(s.code.startsWith('// ==UserScript==\n'));
  assert.ok(s.code.indexOf('// @name 示例站 · 去广告') >= 0);
  assert.ok(s.code.indexOf('// @description 从站点功能迁移（clean）') >= 0);
  assert.ok(s.code.indexOf('// @match https://demo.example.com/*') >= 0);
  assert.ok(s.code.indexOf('// @match https://*.demo.example.com/*') >= 0);
  assert.ok(s.code.endsWith('// ==/UserScript==\nconsole.log("clean");'));
});

test('buildScript：生成的脚本能被元数据解析并按 @match 命中', function () {
  const s = migrate.buildScript(SITE, SITE.features[0]);
  const meta = core.parseMeta(s.code);
  assert.equal(meta.name, '示例站 · 去广告');
  assert.deepEqual(meta.match, ['https://demo.example.com/*', 'https://*.demo.example.com/*']);
  assert.equal(core.shouldRun(meta, 'https://demo.example.com/a/b'), true);
  assert.equal(core.shouldRun(meta, 'https://sub.demo.example.com/x'), true);
  assert.equal(core.shouldRun(meta, 'https://other.example.com/'), false);
  // 正文原样保留，不被元数据解析吞掉
  assert.ok(codeOf(s).indexOf('console.log("clean");') >= 0);
});

function codeOf(s) {
  return s.code.slice(s.code.indexOf('// ==/UserScript=='));
}

test('buildScript：启用状态取站点与功能的交集', function () {
  const f = SITE.features[0];
  assert.equal(migrate.buildScript(Object.assign({}, SITE, { enabled: false }), f).enabled, false);
  assert.equal(migrate.buildScript(SITE, Object.assign({}, f, { enabled: false })).enabled, false);
  assert.equal(migrate.buildScript(Object.assign({}, SITE, { enabled: false }), Object.assign({}, f, { enabled: false })).enabled, false);
  assert.equal(migrate.buildScript(SITE, f).enabled, true);
});

test('buildScript：无法迁移的输入返回 null', function () {
  assert.equal(migrate.buildScript(SITE, { id: 'x', type: 'inject-script', config: { code: '   ' } }), null);
  assert.equal(migrate.buildScript(SITE, { id: 'x', type: 'pick-save', name: 'p', config: {} }), null);
  assert.equal(migrate.buildScript({ id: 's', name: 's', match: [] }, { id: 'x', type: 'inject-script', config: { code: 'a' } }), null);
  assert.equal(migrate.buildScript({ id: 's', name: 's', match: ['不是 @match 写法'] }, { id: 'x', type: 'inject-script', config: { code: 'a' } }), null);
  assert.equal(migrate.buildScript(SITE, { type: 'inject-script', config: { code: 'a' } }), null);
});

test('collect：只摘出 inject-script，其余功能保留，原对象不被改动', function () {
  const doc = {
    version: 1,
    sites: [
      {
        id: 'demo', name: '示例站', enabled: true,
        match: ['https://demo.example.com/*'],
        features: [
          { id: 'btn', type: 'pick-save', name: '勾选保存', enabled: true, config: { cardSelector: '.card' } },
          { id: 'clean', type: 'inject-script', name: '去广告', enabled: true, config: { code: 'void 0;' } },
          { id: 'css', type: 'inject-style', name: '隐藏广告', enabled: true, config: { css: '.ad{display:none}' } }
        ]
      },
      {
        id: 'other', name: '别的站', enabled: true,
        match: ['https://other.example.com/*'],
        features: [{ id: 'x', type: 'pick-save', name: 'p', enabled: true, config: { cardSelector: '.x' } }]
      }
    ]
  };
  const snapshot = JSON.stringify(doc);
  const plan = migrate.collect(doc);
  assert.equal(plan.count, 1);
  assert.equal(plan.scripts.length, 1);
  assert.equal(plan.scripts[0].id, 'us_mig_demo_clean');
  assert.deepEqual(plan.doc.sites[0].features.map(function (f) { return f.id; }), ['btn', 'css']);
  assert.deepEqual(plan.doc.sites[1].features.map(function (f) { return f.id; }), ['x']);
  assert.equal(JSON.stringify(doc), snapshot, '原文档对象不应被改动');
});

test('collect：没有旧功能时 count=0 且原样返回', function () {
  const doc = { sites: [{ id: 'a', match: ['https://a.com/*'], features: [{ id: 'f', type: 'inject-style', config: { css: 'x' } }] }] };
  const plan = migrate.collect(doc);
  assert.equal(plan.count, 0);
  assert.equal(plan.doc, doc);
  assert.deepEqual(plan.scripts, []);
});

test('collect：迁移后的文档不含旧类型（重复执行不再产生脚本）', function () {
  const plan = migrate.collect({ sites: [SITE] });
  assert.equal(plan.count, 1);
  assert.equal(migrate.collect(plan.doc).count, 0);
});

test('stripLegacy：站点没有剩余功能时仍保留站点条目', function () {
  const stripped = migrate.stripLegacy({ sites: [SITE] });
  assert.equal(stripped.sites.length, 1);
  assert.equal(stripped.sites[0].id, 'demo');
  assert.deepEqual(stripped.sites[0].features, []);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
