'use strict';

/**
 * 旧版「站点功能 → 注入脚本（inject-script）」迁移（纯逻辑，可在 Node 中单测）。
 *
 * 背景：
 *  站点功能里的 inject-script 与用户脚本重叠——两者都是「按 URL 匹配，在页面主世界
 *  执行一段任意 JS」。现在任意脚本统一由用户脚本负责，站点功能只保留声明式的
 *  pick-save 与 inject-style。旧数据在首次加载时由 site-tools.js 转成用户脚本记录：
 *
 *    - 站点 + 功能的启用状态取交集（站点被停用则迁移后的脚本也默认停用）
 *    - 站点 match 逐条写成 @match；不生成 @exclude（旧功能没有这个能力）
 *    - id 固定为 us_mig_<站点id>_<功能id>，重复执行不会产生副本
 *    - 原功能是 pick-save 的高级提取脚本 config.script，不属于这一类，保持原样
 */

const core = require('./userscript-core');

const LEGACY_TYPE = 'inject-script';
const MAX_NAME = 60;

function matchList(site) {
  const raw = site && Array.isArray(site.match) ? site.match : [];
  const out = [];
  for (const m of raw) {
    const s = String(m == null ? '' : m).trim();
    if (!s || out.indexOf(s) >= 0) continue;
    if (!core.patternToRegExp(s)) continue;
    out.push(s);
  }
  return out;
}

/**
 * 把一个旧 inject-script 功能转成用户脚本记录。
 * 无法迁移（空正文 / 没有合法 @match / 缺 id）时返回 null。
 */
function buildScript(site, feature) {
  if (!site || !feature) return null;
  if (feature.type !== LEGACY_TYPE) return null;
  const code = feature.config && typeof feature.config.code === 'string' ? feature.config.code : '';
  if (!code.trim()) return null;
  const siteId = String(site.id || '').trim();
  const featId = String(feature.id || '').trim();
  if (!siteId || !featId) return null;
  const match = matchList(site);
  if (!match.length) return null;
  const siteName = String(site.name || siteId).trim();
  const featName = String(feature.name || featId).trim();
  const name = (siteName + ' · ' + featName).slice(0, MAX_NAME);
  const header = [
    '// ==UserScript==',
    '// @name ' + name,
    '// @description 从站点功能迁移（' + featId + '）'
  ].concat(match.map(function (m) { return '// @match ' + m; }))
    .concat(['// ==/UserScript=='])
    .join('\n');
  return {
    id: 'us_mig_' + siteId + '_' + featId,
    code: header + '\n' + code,
    enabled: site.enabled !== false && feature.enabled !== false
  };
}

/** 去掉文档里所有 inject-script 功能（返回新对象，不改原对象）。 */
function stripLegacy(doc) {
  const copy = JSON.parse(JSON.stringify(doc || {}));
  const sites = Array.isArray(copy.sites) ? copy.sites : [];
  for (const site of sites) {
    if (!site || !Array.isArray(site.features)) continue;
    site.features = site.features.filter(function (f) {
      return !(f && f.type === LEGACY_TYPE);
    });
  }
  return copy;
}

/**
 * 收集一份站点注册表里需要迁移的脚本。
 * 返回 { count, scripts, doc }；count 为 0 时 doc 就是原对象（调用方无需改写文件）。
 */
function collect(doc) {
  const sites = doc && Array.isArray(doc.sites) ? doc.sites : [];
  const scripts = [];
  for (const site of sites) {
    const features = site && Array.isArray(site.features) ? site.features : [];
    for (const f of features) {
      const s = buildScript(site, f);
      if (s) scripts.push(s);
    }
  }
  if (!scripts.length) return { count: 0, scripts: [], doc: doc };
  return { count: scripts.length, scripts: scripts, doc: stripLegacy(doc) };
}

module.exports = {
  LEGACY_TYPE,
  buildScript,
  stripLegacy,
  collect
};
