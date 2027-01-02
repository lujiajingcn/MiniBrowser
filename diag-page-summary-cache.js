'use strict';

/**
 * 诊断：整页摘要缓存与结果去向（Electron，真实 main.js + preload + features-ui + notes-ui）。
 *
 * 覆盖：
 *  1. 摘要前不显示「重新生成」「存为笔记」按钮；
 *  2. 首次整页摘要：调用模型 1 次，显示摘要结果与完成提示，结果落盘到页面摘要缓存（1 个文件，字段完整）；
 *  3. 再次点整页摘要：同样正文命中缓存，面板提示「来自缓存」，模型调用次数不增加；
 *  4. 有摘要后出现「重新生成」「存为笔记」按钮；
 *  5. 「重新生成」跳过缓存：再次调用模型并覆盖缓存；
 *  6. 「存为笔记」：打开笔记面板，带入带「摘要」的标题与含摘要正文的编辑区；
 *  7. 直接 IPC 语义：新 URL 生成 → 命中 → 同 URL 正文变化视为过期重新生成 → force 强制重算；
 *     非 http URL 不写缓存文件。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron --disable-gpu --no-sandbox diag-page-summary-cache.js
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const OUT = path.join(os.tmpdir(), 'mb-page-summary-diag');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const UD = path.join(OUT, 'userData');
const NOTES = path.join(OUT, 'Notes');
const CACHE = path.join(OUT, 'PageSummary');
for (const d of [UD, NOTES, CACHE]) fs.mkdirSync(d, { recursive: true });

process.env.MB_USER_DATA_DIR = UD;
process.env.MB_NOTES_DIR = NOTES;
process.env.MB_PAGE_SUMMARY_DIR = CACHE;

const { app, BrowserWindow } = require('electron');
app.setPath('userData', UD);
require('./main.js');

const SUMMARY = '诊断摘要：这是一段由模拟模型返回的整页摘要。';

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };
function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? ' :: ' + d : ''));
  if (!ok) process.exitCode = 1;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let base = '';
let modelCalls = 0;
const chatRequests = [];
let server = null;

function articleHtml() {
  return '<!doctype html><html><head><meta charset="utf-8"><title>摘要缓存诊断页</title></head><body><article><h1>摘要缓存诊断页</h1>' +
    Array.from({ length: 10 }, (_, i) => '<p>第 ' + (i + 1) + ' 段：这是用于诊断整页摘要缓存的正文内容，内容足够长以便提取页面文字。</p>').join('') +
    '</article></body></html>';
}

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const u = req.url.split('?')[0];
      if (u === '/article') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(articleHtml());
        return;
      }
      if (u === '/v1/chat/completions') {
        let raw = '';
        req.on('data', (c) => { raw += c.toString('utf8'); });
        req.on('end', () => {
          modelCalls += 1;
          try { chatRequests.push(JSON.parse(raw || '{}')); } catch (_) { chatRequests.push(null); }
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: SUMMARY } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

function cacheFiles() {
  try {
    return fs.readdirSync(CACHE).filter((n) => /^[0-9a-f]{24}\.json$/.test(n));
  } catch (_) {
    return [];
  }
}

app.whenReady().then(async () => {
  try {
    await startServer();
    await wait(3500);
    const isMain = (w) => (w.webContents.getURL() || '').indexOf('index.html') >= 0;
    const win = BrowserWindow.getAllWindows().find(isMain);
    if (!win) throw new Error('主窗口未创建');
    const wc = win.webContents;
    const js = (code) => wc.executeJavaScript(code, true);
    wc.on('console-message', function (a, b, c) {
      const msg = (a && a.message) ? a.message : (typeof b === 'string' ? b : String(c || ''));
      if (msg) console.log('[renderer] ' + msg);
    });
    await wait(1500);

    // 模型配置指向本地假服务
    const cfgSet = await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
      baseUrl: base + '/v1', model: 'mock-model', apiKey: 'test-key', includePage: false
    }) + ')');
    check('模型配置已指向本地模拟服务', cfgSet && cfgSet.ok === true, JSON.stringify(cfgSet && cfgSet.ok));
    await wait(300);

    // 打开测试文章页
    await js('createTab(' + JSON.stringify(base + '/article') + ', true)');
    await wait(2500);
    const loaded = await js('(function(){var wv=document.querySelector("webview.active"); return wv ? wv.getURL() : "";})()');
    check('测试文章页已加载', String(loaded).indexOf('/article') > 0, loaded);

    // 打开功能面板 → 页面分区
    const openPageSection = async () => {
      await js('(function(){var p=document.getElementById("mb-feat-panel"); if(p&&p.classList.contains("hidden")) document.getElementById("mb-feat-hub").click();})()');
      await wait(400);
      await js('(function(){var b=[].slice.call(document.querySelectorAll("#mb-feat-panel nav button")).find(function(x){return x.textContent==="页面";}); if(b) b.click();})()');
      await wait(800);
    };
    const panelText = () => js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body"); return b?b.textContent:"";})()');
    const panelActs = () => js('(function(){return [].slice.call(document.querySelectorAll("#mb-feat-panel .mb-feat-body [data-act]")).map(function(b){return b.getAttribute("data-act");});})()');
    await openPageSection();

    // 1) 摘要前不显示两个新按钮
    const actsBefore = await panelActs();
    check('摘要前不显示「重新生成」「存为笔记」',
      actsBefore.indexOf('summarize') >= 0 && actsBefore.indexOf('summarizeRegen') < 0 && actsBefore.indexOf('summarizeToNote') < 0,
      JSON.stringify(actsBefore));

    // 2) 首次整页摘要
    await js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body [data-act=summarize]"); if(b) b.click();})()');
    let t1 = '';
    for (let i = 0; i < 60; i++) {
      await wait(200);
      t1 = await panelText();
      if (t1.indexOf(SUMMARY) >= 0) break;
    }
    check('首次摘要：显示摘要结果与完成提示', t1.indexOf(SUMMARY) >= 0 && /摘要完成/.test(t1), t1.replace(/\s+/g, ' ').slice(0, 160));
    check('首次摘要调用模型 1 次', modelCalls === 1, 'modelCalls=' + modelCalls);
    const files1 = cacheFiles();
    check('摘要结果已落盘到页面摘要缓存', files1.length === 1, JSON.stringify(files1));
    let rec = null;
    if (files1.length === 1) {
      try { rec = JSON.parse(fs.readFileSync(path.join(CACHE, files1[0]), 'utf8')); } catch (_) { rec = null; }
    }
    check('缓存记录字段完整（type/url/textHash/summary/truncated/updatedAt）',
      !!(rec && rec.type === 'page-summary' && /\/article$/.test(rec.url) && /^[0-9a-f]{24}$/.test(rec.textHash) &&
        rec.summary === SUMMARY && rec.truncated === false && !!rec.updatedAt),
      JSON.stringify(rec && { type: rec.type, url: rec.url, textHash: (rec.textHash || '').slice(0, 8), truncated: rec.truncated }));

    // 3) 再次点击整页摘要 → 命中缓存
    await js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body [data-act=summarize]"); if(b) b.click();})()');
    await wait(1800);
    const t2 = await panelText();
    check('再次点整页摘要命中缓存：显示结果、提示来自缓存、不再调用模型',
      t2.indexOf(SUMMARY) >= 0 && /摘要完成/.test(t2) && /来自缓存/.test(t2) && modelCalls === 1,
      'modelCalls=' + modelCalls + ' :: ' + t2.replace(/\s+/g, ' ').slice(0, 140));

    // 4) 已有摘要后出现两个按钮
    const actsAfter = await panelActs();
    check('有摘要后显示「重新生成」「存为笔记」按钮',
      actsAfter.indexOf('summarizeRegen') >= 0 && actsAfter.indexOf('summarizeToNote') >= 0,
      JSON.stringify(actsAfter));

    // 5) 重新生成 → 强制调用模型并覆盖缓存
    await js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body [data-act=summarizeRegen]"); if(b) b.click();})()');
    let t3 = '';
    for (let i = 0; i < 60; i++) {
      await wait(200);
      t3 = await panelText();
      if (modelCalls >= 2 && t3.indexOf(SUMMARY) >= 0 && /摘要完成/.test(t3)) break;
    }
    check('重新生成跳过缓存：再次调用模型并显示新结果',
      modelCalls === 2 && t3.indexOf(SUMMARY) >= 0 && !/来自缓存/.test(t3),
      'modelCalls=' + modelCalls + ' :: ' + t3.replace(/\s+/g, ' ').slice(0, 140));

    // 6) 存为笔记 → 笔记面板打开并带入标题与正文
    await js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body [data-act=summarizeToNote]"); if(b) b.click();})()');
    await wait(700);
    const note = await js(`(function(){
      var p=document.getElementById('mb-notes-panel');
      if(!p) return {panel:false};
      var ta=document.getElementById('mb-notes-content');
      var titleEl=document.getElementById('mb-notes-title');
      return {
        panel: !p.classList.contains('hidden'),
        title: titleEl ? titleEl.value : '',
        text: ta ? ta.value : ''
      };
    })()`);
    check('存为笔记：打开笔记面板并带入「… · 摘要」标题与摘要正文',
      !!(note && note.panel && /摘要/.test(note.title || '') && String(note.text || '').indexOf(SUMMARY) >= 0),
      JSON.stringify(note && { panel: note.panel, title: note.title, textLen: (note.text || '').length }));
    // 关闭笔记面板，避免干扰后续
    await js('(function(){var b=document.getElementById("mb-notes-panel"); if(b && !b.classList.contains("hidden")){var h=b.querySelector("header button"); if(h) h.click();}})()');
    await wait(200);

    // 7) 直接 IPC 语义：新 URL 生成 → 命中 → 正文变化过期重算 → force 重算 → 非 http 不缓存
    const api = (payload) => js('window.electronAPI.summarizePage(' + JSON.stringify(payload) + ')');
    const urlA = base + '/api-a';
    const r1 = await api({ url: urlA, title: '接口页 A', text: '正文第一版' });
    const callsAfterR1 = modelCalls;
    check('IPC：新 URL 首次生成，cached=false', r1 && r1.ok === true && r1.cached === false && r1.summary === SUMMARY, JSON.stringify(r1));
    const r2 = await api({ url: urlA, title: '接口页 A', text: '正文第一版' });
    check('IPC：同 URL 同正文命中缓存，cached=true 且不调模型',
      r2 && r2.ok === true && r2.cached === true && modelCalls === callsAfterR1, JSON.stringify(r2) + ' calls=' + modelCalls);
    const r3 = await api({ url: urlA, title: '接口页 A', text: '正文第二版' });
    check('IPC：同 URL 正文变化视为过期，重新生成并覆盖缓存',
      r3 && r3.ok === true && r3.cached === false && modelCalls === callsAfterR1 + 1,
      JSON.stringify(r3) + ' calls=' + modelCalls);
    const r4 = await api({ url: urlA, title: '接口页 A', text: '正文第二版' });
    check('IPC：覆盖后再次命中新缓存', r4 && r4.ok === true && r4.cached === true && modelCalls === callsAfterR1 + 1, JSON.stringify(r4));
    const r5 = await api({ url: urlA, title: '接口页 A', text: '正文第二版', force: true });
    check('IPC：force=true 强制重新生成，cached=false', r5 && r5.ok === true && r5.cached === false && modelCalls === callsAfterR1 + 2, JSON.stringify(r5));
    const filesBeforeBad = cacheFiles().length;
    const r6 = await api({ url: 'about:blank', title: '内部页', text: '内部页面正文' });
    check('IPC：非 http URL 不写缓存文件且仍能生成摘要',
      r6 && r6.ok === true && r6.cached === false && cacheFiles().length === filesBeforeBad,
      JSON.stringify(r6) + ' files=' + cacheFiles().length);
    const r7 = await api({ url: urlA, title: '接口页 A', text: '' });
    check('IPC：空正文明确拒绝', r7 && r7.ok === false && !!r7.error, JSON.stringify(r7));
    // 兼容旧调用：直接传字符串
    const r8 = await api('兼容旧调用的正文');
    check('IPC：兼容旧字符串参数调用', r8 && r8.ok === true && r8.summary === SUMMARY && r8.cached === false, JSON.stringify(r8));

    result.pass = result.cases.every((c) => c.ok);
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.log('\n======== 整页摘要缓存诊断 ========');
    console.log('  通过 ' + result.cases.filter((c) => c.ok).length + ' / ' + result.cases.length);
    if (result.errors.length) {
      console.log('  备注：');
      result.errors.forEach((e) => console.log('   - ' + e));
    }
    console.log('  结果目录：' + OUT);
    console.log('================================');
  } catch (e) {
    result.errors.push(String((e && e.stack) || e));
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.error('诊断脚本异常：', e && e.stack);
    process.exitCode = 1;
  }
  try { if (server) server.close(); } catch (_) { /* ignore */ }
  setTimeout(() => { try { app.quit(); } catch (_) { /* ignore */ } }, 600);
}).catch((e) => { console.error(e && e.stack); process.exitCode = 1; });
