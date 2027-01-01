'use strict';

/**
 * 站点功能 inject-script → 用户脚本 迁移诊断（真实文件读写，不碰真实用户目录）。
 *
 * 覆盖：
 *  1) 首次加载：inject-script 功能转成 userscripts.json 里的脚本；站点 match → @match；
 *     站点/功能停用状态取交集；迁移后 site-tools.json 不再含 inject-script 且留 .bak
 *  2) 重启再加载（清模块缓存重新读盘）：不会重复迁移出副本
 *  3) 用户脚本数量已满时迁移失败：site-tools.json 原样保留，不丢原功能
 */

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-site-migrate-'));
app.setPath('userData', TMP);

const failures = [];
let passed = 0;
function check(name, ok, extra) {
  if (ok) passed++;
  else failures.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  console.log((ok ? '  OK   ' : '  FAIL ') + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function freshRequire(mod) {
  const file = require.resolve(mod);
  delete require.cache[file];
  return require(mod);
}

function clearStack() {
  for (const m of ['./site-tools', './userscript', './site-tools-migrate', './userscript-core']) {
    try { delete require.cache[require.resolve(m)]; } catch (_) { /* ignore */ }
  }
}

async function main() {
  console.log('\n========== 站点注入脚本迁移 诊断 ==========');
  await app.whenReady();

  const siteToolsFile = path.join(TMP, 'site-tools.json');
  const scriptsFile = path.join(TMP, 'userscripts.json');

  // 已有用户脚本（验证迁移是追加而不是覆盖）
  fs.writeFileSync(scriptsFile, JSON.stringify({
    version: 1,
    scripts: [{ id: 'us_existing', code: '// ==UserScript==\n// @name 已有脚本\n// ==/UserScript==\nvoid 0;', enabled: true, updatedAt: 1 }]
  }), 'utf8');

  const originalDoc = {
    version: 1,
    sites: [
      {
        id: 'demo', name: '示例站', enabled: true, builtin: false,
        match: ['https://demo.example.com/*', 'https://*.demo.example.com/*'],
        features: [
          { id: 'btn', type: 'pick-save', name: '勾选保存', enabled: true, config: { cardSelector: '.card', dirName: 'DemoClips' } },
          { id: 'clean', type: 'inject-script', name: '去广告', enabled: true, config: { code: 'console.log("clean");' } },
          { id: 'css', type: 'inject-style', name: '隐藏广告', enabled: true, config: { css: '.ad{display:none}' } }
        ]
      },
      {
        id: 'paused', name: '停用站', enabled: false, builtin: false,
        match: ['https://paused.example.com/*'],
        features: [
          { id: 'run', type: 'inject-script', name: '离线脚本', enabled: true, config: { code: 'void 0;' } }
        ]
      }
    ]
  };
  fs.writeFileSync(siteToolsFile, JSON.stringify(originalDoc, null, 2), 'utf8');

  // ---- 1) 首次加载 ----
  let st = freshRequire('./site-tools');
  const feats = st.featuresForUrl('https://demo.example.com/page');
  check('加载后不再返回 inject-script 功能', feats.every(function (f) { return f.type !== 'inject-script'; }) && feats.length === 2, feats.map(function (f) { return f.type; }));
  check('pick-save / inject-style 照常返回', feats.some(function (f) { return f.type === 'pick-save'; }) && feats.some(function (f) { return f.type === 'inject-style'; }));

  const scripts = readJson(scriptsFile).scripts;
  check('已有用户脚本仍在（迁移为追加）', scripts.some(function (s) { return s.id === 'us_existing'; }));
  check('迁移出 2 个用户脚本', scripts.length === 3, scripts.map(function (s) { return s.id; }));

  const clean = scripts.find(function (s) { return s.id === 'us_mig_demo_clean'; });
  check('脚本 id 稳定（us_mig_站点_功能）', !!clean);
  check('@name 取自站点名 + 功能名', !!clean && /\/\/ @name 示例站 · 去广告/.test(clean.code), clean && clean.code.split('\n').slice(0, 4));
  check('站点 match 逐条写成 @match', !!clean && clean.code.indexOf('// @match https://demo.example.com/*') >= 0 && clean.code.indexOf('// @match https://*.demo.example.com/*') >= 0);
  check('脚本文本原样保留', !!clean && clean.code.indexOf('console.log("clean");') >= 0);
  check('启用站点 + 启用功能 → 迁移后启用', !!clean && clean.enabled === true);

  const paused = scripts.find(function (s) { return s.id === 'us_mig_paused_run'; });
  check('停用站点下的脚本迁移后默认停用', !!paused && paused.enabled === false, paused && paused.enabled);

  const after = readJson(siteToolsFile);
  const afterTypes = after.sites[0].features.map(function (f) { return f.type; });
  check('site-tools.json 里 inject-script 已移除', afterTypes.indexOf('inject-script') < 0 && after.sites[1].features.length === 0, afterTypes);
  check('其余功能保留', afterTypes.indexOf('pick-save') >= 0 && afterTypes.indexOf('inject-style') >= 0);
  check('迁移前留了 site-tools.json.bak', fs.existsSync(siteToolsFile + '.bak'));
  const bak = readJson(siteToolsFile + '.bak');
  check('.bak 里保留原始 inject-script', bak.sites[0].features.some(function (f) { return f.type === 'inject-script'; }));

  // ---- 2) 重启再加载：不重复迁移 ----
  clearStack();
  st = freshRequire('./site-tools');
  st.featuresForUrl('https://demo.example.com/page2');
  const scripts2 = readJson(scriptsFile).scripts;
  check('再次加载不会生成重复脚本', scripts2.length === 3, scripts2.map(function (s) { return s.id; }));
  const after2 = readJson(siteToolsFile);
  check('再次加载不改变注册表', after2.sites[0].features.length === 2 && after2.sites[1].features.length === 0);

  // ---- 3) 用户脚本数量已满：迁移失败，原注册表保留 ----
  const full = [];
  for (let i = 0; i < 200; i++) full.push({ id: 'us_full_' + i, code: 'void 0;', enabled: true, updatedAt: 1 });
  fs.writeFileSync(scriptsFile, JSON.stringify({ version: 1, scripts: full }), 'utf8');
  fs.rmSync(siteToolsFile + '.bak', { force: true });
  fs.writeFileSync(siteToolsFile, JSON.stringify(originalDoc, null, 2), 'utf8');
  clearStack();
  st = freshRequire('./site-tools');
  st.featuresForUrl('https://demo.example.com/page');
  const over = readJson(siteToolsFile);
  check('脚本数超上限时注册表原样保留（不丢旧功能）', over.sites[0].features.some(function (f) { return f.type === 'inject-script'; }));
  check('脚本数超上限时留下 .bak', fs.existsSync(siteToolsFile + '.bak'));
  check('脚本数超上限时没有只迁一半', readJson(scriptsFile).scripts.length === 200);

  console.log('\n========== 结果 ==========');
  if (failures.length) {
    console.log('失败 ' + failures.length + ' 项：');
    failures.forEach(function (f) { console.log('  - ' + f); });
  } else {
    console.log('全部通过（' + passed + ' 项）');
  }
}

main().then(function () {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  try { app.exit(failures.length ? 1 : 0); } catch (_) { app.quit(); }
}).catch(function (e) {
  console.log('诊断异常：' + String((e && e.stack) || e));
  try { app.exit(2); } catch (_) { app.quit(); }
});
