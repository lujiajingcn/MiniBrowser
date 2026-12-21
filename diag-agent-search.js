'use strict';
/**
 * 诊断：智能体联网搜索的真实抽取效果。
 *
 * 用 Electron 起隐藏窗口打开搜索页，跑 agent-search.js 的 guest 抽取脚本，
 * 打印每个引擎抽到的条目，用来确认：
 *   1) 中文查询在百度 / 360 上真的能抽到目标内容（而不是必应那种单字词典噪音）；
 *   2) 标题、真实链接、摘要都对得上；
 *   3) 视频检索能给出可打开的视频页链接。
 *
 * 用法：node start.js diag-agent-search.js
 *   或：electron --disable-gpu --no-sandbox diag-agent-search.js
 * 结果写到 %TEMP%/mb-agent-search-<pid>/result.json
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');
const S = require('./agent-search.js');

const WEBVIEW_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const UD = path.join(os.tmpdir(), 'mb-agent-search-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 诊断用的查询：中文长查询（必应会退化成单字匹配的那种）、英文查询、视频查询。
const QUERIES = [
  { q: '毛大庆 房子质量', kind: 'web' },
  { q: 'vue 3 响应式原理', kind: 'web' },
  { q: '毛大庆 房子质量', kind: 'video' },
  // 回归：长而具体的投诉类查询（用户在浏览器里用百度能搜到，智能体却搜不到）
  { q: '李沧森林公园的噪音问题的投诉和抱怨', kind: 'web' }
];

const PER_ENGINE_MS = 9000;

function finish(o) {
  try {
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2));
  } catch (_) { /* ignore */ }
  console.log('\n结果文件：' + OUT);
  setTimeout(() => app.exit(0), 300);
}

setTimeout(() => finish({ timeout: true, note: '看门狗超时' }), 240000);

// 复用同一个隐藏窗口在各引擎之间跳转：
// 反复销毁/新建窗口会让 Electron 在换页瞬间崩掉（ERR_FAILED + crashpad），
// 那是诊断脚手架的问题，不是搜索功能的问题。
let sharedWin = null;
function getWin() {
  if (!sharedWin || sharedWin.isDestroyed()) {
    sharedWin = new BrowserWindow({
      show: false,
      width: 1200,
      height: 900,
      webPreferences: { contextIsolation: true, nodeIntegration: false }
    });
    sharedWin.webContents.setUserAgent(WEBVIEW_UA);
  }
  return sharedWin;
}

/** 打开 url，跑抽取脚本，返回解析结果。 */
async function probe(engineId, query) {
  const url = S.buildUrl(engineId, query);
  const win = getWin();
  const script = S.buildExtractScript(engineId);
  let last = { results: [], text: '' };
  try {
    const loaded = new Promise((resolve) => {
      const onLoad = () => { cleanup(); resolve(true); };
      const onFail = () => { cleanup(); resolve(false); };
      const cleanup = () => {
        win.webContents.removeListener('did-finish-load', onLoad);
        win.webContents.removeListener('did-fail-load', onFail);
      };
      win.webContents.once('did-finish-load', onLoad);
      win.webContents.once('did-fail-load', onFail);
    });
    win.loadURL(url);
    await loaded;
    // 与 renderer.js 同一套「连续两次条数不变才算稳定」的判定
    let stable = -1;
    let best = { results: [], text: '' };
    let bestCount = 0;
    for (let i = 0; i < Math.ceil(PER_ENGINE_MS / 700); i++) {
      await wait(700);
      let raw = '';
      try {
        raw = await win.webContents.executeJavaScript(script, true);
      } catch (e) {
        console.log('      轮询 ' + (i + 1) + ' 异常：' + ((e && e.message) || String(e)));
        continue;
      }
      let obj = {};
      try { obj = JSON.parse(raw || '{}'); } catch (e) {
        console.log('      轮询 ' + (i + 1) + ' 返回的不是 JSON：' + String(raw).slice(0, 120));
        continue;
      }
      const n = (obj.results || []).length;
      if (n > bestCount) { bestCount = n; best = obj; }
      if (n > 0 && n === stable) break;
      if (n > 0) stable = n;
    }
    last = best;
  } catch (e) {
    return { engine: engineId, error: (e && e.message) || String(e) };
  }
  const results = S.normalizeResults(last.results, engineId);
  return {
    engine: engineId,
    url: url,
    count: results.length,
    results: results,
    textLen: (last.text || '').length
  };
}

app.whenReady().then(async () => {
  const report = [];
  for (const q of QUERIES) {
    const engines = S.pickEngines(q.q, q.kind);
    console.log('\n=== 查询：' + q.q + '（' + q.kind + '）引擎顺序：' +
      engines.map((e) => e.id).join(' → ') + ' ===');
    for (const eng of engines) {
      const t0 = Date.now();
      const r = await probe(eng.id, q.q);
      const ms = Date.now() - t0;
      console.log('  [' + eng.id + '] ' + (r.error ? ('失败：' + r.error) : (r.count + ' 条')) +
        '  用时 ' + ms + 'ms');
      if (r.results) {
        r.results.slice(0, 3).forEach((x, i) => {
          console.log('     ' + (i + 1) + '. ' + x.title);
          console.log('        ' + x.url);
          if (x.snippet) console.log('        ' + x.snippet.slice(0, 90));
        });
        // 与 agent-core.js 完全一致：这就是模型最终看到的 searchText
        if (!report.some((x) => x.query === q.q && x.kind === q.kind)) {
          console.log('  --- 模型最终看到的 searchText（前 1200 字）---');
          const text = S.formatResults({
            query: q.q,
            engine: eng.id,
            engineLabel: eng.label,
            results: r.results
          });
          console.log(text.slice(0, 1200));
          console.log('  --- 共 ' + text.length + ' 字 ---');
        }
      }
      report.push({ query: q.q, kind: q.kind, engine: eng.id, ms: ms, count: r.count || 0, result: r });
      await wait(800);
    }
  }
  try { if (sharedWin && !sharedWin.isDestroyed()) sharedWin.destroy(); } catch (_) { /* ignore */ }
  finish({ report: report });
});
