'use strict';

/**
 * 用户脚本（Electron 主进程）。
 *
 * 只负责存取与匹配；注入由渲染层在 <webview> 的 dom-ready 时用
 * executeJavaScript 完成（那是唯一能稳定进入页面主世界的路径）。
 * 本实现不提供 GM_* API——脚本正文按原样在页面里执行。
 */

const { ipcMain, app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./userscript-core');

const FILE = 'userscripts.json';
const MAX_SCRIPTS = 200;
const MAX_CODE = 512 * 1024;

let cache = null;

function storeFile() {
  return path.join(app.getPath('userData'), FILE);
}

function load() {
  if (cache) return cache;
  let raw = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    raw = parsed && Array.isArray(parsed.scripts) ? parsed.scripts : [];
  } catch (_) {
    raw = [];
  }
  cache = raw.filter(function (s) {
    return s && typeof s.code === 'string' && s.code.length <= MAX_CODE;
  }).map(function (s) {
    return {
      id: String(s.id || ''),
      code: s.code,
      enabled: s.enabled !== false,
      meta: core.parseMeta(s.code),
      updatedAt: Number(s.updatedAt) > 0 ? Number(s.updatedAt) : Date.now()
    };
  }).filter(function (s) { return !!s.id; });
  return cache;
}

function save(list) {
  cache = list;
  try {
    const tmp = storeFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, scripts: cache }, null, 2), 'utf8');
    fs.renameSync(tmp, storeFile());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function publicScript(s) {
  return {
    id: s.id,
    enabled: s.enabled,
    meta: s.meta,
    updatedAt: s.updatedAt,
    size: s.code.length
  };
}

function setupUserscript() {
  ipcMain.handle('mb-userscript-list', () => ({
    ok: true,
    scripts: load().map(publicScript)
  }));

  ipcMain.handle('mb-userscript-get', (_e, id) => {
    const s = load().find(function (x) { return x.id === String(id); });
    if (!s) return { ok: false, error: '脚本不存在' };
    return { ok: true, script: Object.assign(publicScript(s), { code: s.code }) };
  });

  ipcMain.handle('mb-userscript-save', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const code = String(p.code || '');
    if (!code.trim()) return { ok: false, error: '脚本内容为空' };
    if (code.length > MAX_CODE) return { ok: false, error: '脚本过大（上限 512KB）' };
    const list = load();
    if (list.length >= MAX_SCRIPTS) return { ok: false, error: '脚本数量已达上限' };
    const meta = core.parseMeta(code);
    const id = p.id ? String(p.id) : 'us_' + crypto.randomBytes(6).toString('hex');
    const idx = list.findIndex(function (x) { return x.id === id; });
    const record = {
      id: id,
      code: code,
      enabled: p.enabled !== false,
      meta: meta,
      updatedAt: Date.now()
    };
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    const w = save(list);
    if (!w.ok) return { ok: false, error: w.error };
    return { ok: true, script: publicScript(record) };
  });

  ipcMain.handle('mb-userscript-remove', (_e, id) => {
    const list = load();
    const idx = list.findIndex(function (x) { return x.id === String(id); });
    if (idx < 0) return { ok: false, error: '脚本不存在' };
    list.splice(idx, 1);
    save(list);
    return { ok: true };
  });

  ipcMain.handle('mb-userscript-toggle', (_e, id, enabled) => {
    const list = load();
    const s = list.find(function (x) { return x.id === String(id); });
    if (!s) return { ok: false, error: '脚本不存在' };
    s.enabled = !!enabled;
    s.updatedAt = Date.now();
    save(list);
    return { ok: true, script: publicScript(s) };
  });

  // 渲染层在 dom-ready 时按 URL 取应注入的脚本（含正文）。
  ipcMain.handle('mb-userscript-for-url', (_e, url) => {
    const u = String(url || '');
    const hits = load().filter(function (s) {
      return s.enabled && core.shouldRun(s.meta, u);
    }).map(function (s) {
      return { id: s.id, name: s.meta.name, runAt: s.meta.runAt, code: s.code };
    });
    return { ok: true, scripts: hits };
  });
}

module.exports = { setupUserscript, storeFile };
