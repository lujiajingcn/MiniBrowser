'use strict';

/**
 * 广告 / 跟踪拦截（Electron 主进程）。
 *
 * 【为什么必须由本模块独占 onBeforeRequest】
 * Electron 的 session.webRequest 同一事件只保留最后一个监听器：
 * web-net-tap.js 已经挂了 onBeforeRequest（网页端网络层证据），video-sniff.js
 * 占了 onBeforeSendHeaders / onHeadersReceived。本模块因此接管 onBeforeRequest，
 * 并把 web-net-tap 的记录函数作为 tapBeforeRequest 回调进来——
 * 谁后注册谁生效，直接再挂一个会把别人的监听顶掉。
 *
 * 拦截默认关闭：改默认行为可能让站点白屏，宁可让用户显式打开。
 */

const { ipcMain, app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./adblock-core');

const FILE = 'adblock.json';
const MAX_CUSTOM_RULES = 5000;
const DEFAULTS = { enabled: false, useBuiltin: true, customRules: '' };

let configCache = null;
let rulesCache = null;
const stats = { blocked: 0, since: Date.now(), lastUrl: '' };
const attachedSessions = new WeakSet();

function configFile() {
  return path.join(app.getPath('userData'), FILE);
}

function loadConfig() {
  if (configCache) return configCache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch (_) {
    raw = {};
  }
  const cfg = Object.assign({}, DEFAULTS, raw && typeof raw === 'object' ? raw : {});
  cfg.enabled = !!cfg.enabled;
  cfg.useBuiltin = cfg.useBuiltin !== false;
  cfg.customRules = String(cfg.customRules || '').slice(0, 200000);
  configCache = cfg;
  return cfg;
}

function saveConfig(cfg) {
  configCache = cfg;
  rulesCache = null;
  try {
    const tmp = configFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, configFile());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function currentRules() {
  if (rulesCache) return rulesCache;
  const cfg = loadConfig();
  const text = cfg.useBuiltin
    ? core.BUILTIN_LINES.join('\n') + '\n' + cfg.customRules
    : cfg.customRules;
  const parsed = core.parseRules(text);
  if (parsed.block.length + parsed.allow.length > MAX_CUSTOM_RULES * 4) {
    parsed.block = parsed.block.slice(0, MAX_CUSTOM_RULES * 4);
  }
  rulesCache = parsed;
  return parsed;
}

function initiatorUrlOf(details) {
  try {
    const wc = details && details.webContents;
    if (wc && typeof wc.getURL === 'function' && !wc.isDestroyed()) return wc.getURL() || '';
  } catch (_) { /* ignore */ }
  return '';
}

/**
 * 给一个 session 装上拦截监听。重复调用同一 session 会被忽略。
 * @param {Electron.Session} ses
 * @param {{tapBeforeRequest?:Function}} [opts] 复用 web-net-tap 的记录函数
 */
function attachSession(ses, opts) {
  if (!ses || attachedSessions.has(ses)) return false;
  attachedSessions.add(ses);
  const tap = opts && typeof opts.tapBeforeRequest === 'function' ? opts.tapBeforeRequest : null;

  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    try { if (tap) tap(details); } catch (_) { /* 记录失败不影响请求 */ }

    let cancel = false;
    try {
      if (loadConfig().enabled) {
        cancel = core.shouldBlock(details.url, {
          rules: currentRules(),
          initiatorUrl: initiatorUrlOf(details),
          resourceType: details.resourceType
        });
      }
    } catch (_) {
      cancel = false; // 规则出错时放行，绝不因为拦截器把页面搞挂
    }

    if (cancel) {
      stats.blocked++;
      stats.lastUrl = String(details.url || '').slice(0, 300);
    }
    try { callback({ cancel: cancel }); } catch (_) { /* ignore */ }
  });
  return true;
}

function publicState() {
  const cfg = loadConfig();
  const rules = currentRules();
  return {
    ok: true,
    config: { enabled: cfg.enabled, useBuiltin: cfg.useBuiltin, customRules: cfg.customRules },
    stats: { blocked: stats.blocked, since: stats.since, lastUrl: stats.lastUrl },
    ruleCount: { block: rules.block.length, allow: rules.allow.length }
  };
}

function setupAdblock(opts) {
  const o = opts || {};
  attachSession(o.session, { tapBeforeRequest: o.tapBeforeRequest });

  ipcMain.handle('mb-adblock-get', () => publicState());

  ipcMain.handle('mb-adblock-set', (_e, patch) => {
    const p = patch && typeof patch === 'object' ? patch : {};
    const cfg = Object.assign({}, loadConfig());
    if (Object.prototype.hasOwnProperty.call(p, 'enabled')) cfg.enabled = !!p.enabled;
    if (Object.prototype.hasOwnProperty.call(p, 'useBuiltin')) cfg.useBuiltin = !!p.useBuiltin;
    if (Object.prototype.hasOwnProperty.call(p, 'customRules')) {
      cfg.customRules = String(p.customRules || '').slice(0, 200000);
    }
    const w = saveConfig(cfg);
    if (!w.ok) return { ok: false, error: w.error };
    return publicState();
  });

  ipcMain.handle('mb-adblock-test', (_e, url, initiatorUrl) => ({
    ok: true,
    blocked: core.shouldBlock(url, {
      rules: currentRules(),
      initiatorUrl: initiatorUrl || '',
      resourceType: 'script'
    })
  }));

  ipcMain.handle('mb-adblock-reset-stats', () => {
    stats.blocked = 0;
    stats.since = Date.now();
    stats.lastUrl = '';
    return publicState();
  });
}

module.exports = { setupAdblock, attachSession, publicState };
