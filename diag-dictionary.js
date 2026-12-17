'use strict';

/**
 * 划词翻译/词典端到端诊断（Electron 主进程，无需窗口）。
 *
 * 验证：
 *  1. 词库加载状态（约 1.8 万词）
 *  2. IPC handler 已注册（mb-dict-lookup / status / translate）
 *  3. 通过 IPC 走查词：apple / APPLE / looked / 查不到
 *  4. AI 兜底在未配置模型时优雅降级（ok:false，不崩溃）
 *  5. preload 已暴露 API、已注入 dictionary-ui.js
 *
 * 运行：electron --no-sandbox diag-dictionary.js
 * 结果：%TEMP%/mb-dict-diag/result.json
 */
const { app, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-dict-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const D = require('./dictionary.js');

const result = {
  at: new Date().toISOString(),
  status: null,
  handlers: {},
  lookup: {},
  translateFallback: null,
  preload: {},
  uiFile: false,
  dataFile: false,
  errors: [],
  pass: false
};

function getHandler(channel) {
  // Electron 31 的 _invokeHandlers 是 Map（.has/.get），老版本是普通对象。
  const t = ipcMain._invokeHandlers;
  if (!t) return null;
  if (typeof t.get === 'function') return t.has(channel) ? t.get(channel) : null;
  return t[channel] || null;
}

function handlerExists(channel) {
  const fn = getHandler(channel);
  if (fn) return true;
  try {
    if (typeof ipcMain.listeners === 'function') return ipcMain.listeners(channel).length > 0;
  } catch (_) { /* ignore */ }
  return false;
}

function invoke(channel, arg) {
  return new Promise((resolve) => {
    const fn = getHandler(channel);
    if (!fn) { resolve({ ok: false, error: 'handler 未找到' }); return; }
    Promise.resolve(fn({}, arg)).then(resolve, (e) => resolve({ ok: false, error: (e && e.message) || String(e) }));
  });
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 注册 IPC（复用 text-clips 的聚合入口会连带注册一堆别的，这里直接调 dictionary）
  D.setupDictionary();

  result.status = D.status();
  if (!result.status.ok || result.status.count < 10000) {
    result.errors.push('词库加载异常：' + JSON.stringify(result.status));
  }

  for (const ch of ['mb-dict-lookup', 'mb-dict-status', 'mb-dict-translate']) {
    result.handlers[ch] = handlerExists(ch);
  }

  // 通过 IPC 查词
  result.lookup.apple = await invoke('mb-dict-lookup', 'apple');
  result.lookup.upper = await invoke('mb-dict-lookup', 'APPLE');
  result.lookup.lemma = await invoke('mb-dict-lookup', 'looked');
  result.lookup.miss = await invoke('mb-dict-lookup', 'zzzqqqxx');

  if (!(result.lookup.apple && result.lookup.apple.found)) result.errors.push('apple 未命中');
  if (!(result.lookup.upper && result.lookup.upper.found)) result.errors.push('APPLE 未命中');
  if (!(result.lookup.miss && result.lookup.miss.found === false)) result.errors.push('查不到时未返回 found:false');

  // AI 兜底：未配置模型时应返回 ok:false，绝不抛异常崩溃
  result.translateFallback = await invoke('mb-dict-translate', '这是一段需要翻译的很长很长的句子');

  // 静态资源检查
  result.uiFile = fs.existsSync(path.join(ROOT, 'dictionary-ui.js'));
  result.dataFile = fs.existsSync(path.join(ROOT, 'dict-data', 'ecdict-lite.json'));
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  result.preload.api = preloadSrc.includes("dictLookup:") && preloadSrc.includes("mb-dict-lookup");
  result.preload.inject = preloadSrc.includes("dictionary-ui.js");
  if (!result.uiFile) result.errors.push('dictionary-ui.js 缺失');
  if (!result.dataFile) result.errors.push('词库数据文件缺失');
  if (!result.preload.api) result.errors.push('preload 未暴露 dictLookup');
  if (!result.preload.inject) result.errors.push('preload 未注入 dictionary-ui.js');

  result.pass = result.errors.length === 0;
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log('DIAG_DICT_RESULT=' + JSON.stringify({
    pass: result.pass,
    count: result.status && result.status.count,
    handlers: result.handlers,
    apple: result.lookup.apple && result.lookup.apple.found,
    appleDef: result.lookup.apple && result.lookup.apple.entries && result.lookup.apple.entries[0] && result.lookup.apple.entries[0].translation,
    upper: result.lookup.upper && result.lookup.upper.found,
    lemma: result.lookup.lemma && result.lookup.lemma.via,
    miss: result.lookup.miss && result.lookup.miss.found,
    preload: result.preload,
    errors: result.errors,
    resultFile: RESULT_FILE
  }));
  app.quit();
}

app.whenReady().then(() => {
  run().catch((e) => {
    result.errors.push('run 抛异常：' + ((e && e.stack) || String(e)));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.log('DIAG_DICT_RESULT=' + JSON.stringify({ pass: false, errors: result.errors }));
    app.quit();
  });
});
