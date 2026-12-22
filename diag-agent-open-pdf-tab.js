'use strict';

/**
 * 端到端回归：智能体 open_tab 打开本地 PDF 并定位页（新标签页）。
 *
 * 验证：
 *  1. 模型传 file:// PDF 链接 + page 参数 → 参数校验通过、无需回退 control_document；
 *  2. 主进程解析本地 PDF 为 mb-view 阅读器 URL 并带 #page=2；
 *  3. 渲染层新建标签页（不是复用当前标签），阅读器定位到第 2 页；
 *  4. 工具事件成功并带出「已在新标签页打开…（第 2 页）」摘要。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-agent-open-pdf-tab.js
 * 结果写到 %TEMP%/mb-open-pdf-tab-<pid>/result.json
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, protocol } = require('electron');
const cp = require('./content-protocol.js');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-open-pdf-tab-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.mkdirSync(UD, { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

let port = 0;
let pdfUrl = '';
let pdfFileName = '';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    const msgs = body.messages || [];
    let lastUserIdx = -1;
    msgs.forEach((m, i) => { if (m.role === 'user') lastUserIdx = i; });
    const hasToolResult = msgs.some((m, i) => m.role === 'tool' && i > lastUserIdx);
    if (!hasToolResult) {
      const args = JSON.stringify({ url: pdfUrl, page: 2 });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_open_pdf_1', type: 'function',
        function: { name: 'open_tab', arguments: '' }
      }] } }] });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: args }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      write({ choices: [{ delta: { content: '已在新标签页打开目标页面' } }] });
      write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  fs.mkdirSync(UD, { recursive: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  app.setPath('userData', UD);
  cp.registerPrivileges(protocol);
  setupAgent();
  await app.whenReady();
  cp.registerHandler(protocol);

  const guests = [];
  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') guests.push(wc);
  });

  const win = new BrowserWindow({
    width: 1000, height: 700, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      offscreen: true
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1000);

  // 3 页 PDF fixture
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent([
    '<html><body>',
    '<h1>第一章 测试</h1><p style="font-size:20px">第一页内容。</p>',
    '<div style="page-break-before:always"></div><h1>第二章 定位</h1><p style="font-size:20px">第二页目标内容。</p>',
    '<div style="page-break-before:always"></div><h1>第三章 结尾</h1><p style="font-size:20px">第三页内容。</p>',
    '</body></html>'
  ].join('')));
  const pdfPath = path.join(UD, 'book.pdf');
  fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
  maker.destroy();
  pdfFileName = path.basename(pdfPath);
  pdfUrl = pathToFileURL(pdfPath).href;

  const fails = [];
  const js = (code) => win.webContents.executeJavaScript(code);
  const base = 'http://127.0.0.1:' + port + '/v1';
  const saved = await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-open-pdf-diag', includePage: false, autoTitle: false
  }) + ')');
  if (!saved || !saved.ok) fails.push('配置写入失败：' + JSON.stringify(saved));

  const beforeCount = await js('document.querySelectorAll("webview").length');

  await js('window.__openPdfEvents=[];' +
    'window.electronAPI.onAgentEvent(function(e){ window.__openPdfEvents.push(e);' +
    ' if(e && e.type==="approval") window.electronAPI.agentApprovalResponse(e.token, true); }); true');

  const sent = await js('window.electronAPI.agentChat(' + JSON.stringify({
    requestId: 'open-pdf-diag-1', text: '在新标签页打开第 2 页'
  }) + ')');
  if (!sent || !sent.ok) fails.push('发起对话失败：' + JSON.stringify(sent));

  let events = [];
  for (let i = 0; i < 150; i++) {
    await wait(200);
    events = await js('window.__openPdfEvents.slice()');
    if (events.some((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled')) break;
  }
  const tool = events.find((e) => e.type === 'tool' && e.name === 'open_tab');
  if (!tool || !tool.ok) {
    fails.push('open_tab 未成功：' + JSON.stringify(tool || events.map((e) => e.type)));
  } else {
    const detail = String(tool.detail || '');
    if (!/已在新标签页打开/.test(detail) || !/第 2 页/.test(detail)) {
      fails.push('工具结果未说明新标签页与页码：' + detail);
    }
  }

  const afterCount = await js('document.querySelectorAll("webview").length');
  if (afterCount !== beforeCount + 1) {
    fails.push('应新开一个标签页：before=' + beforeCount + ' after=' + afterCount);
  }

  // 新标签页应加载 PDF 阅读器 URL 且带 #page=2，阅读器实际定位到第 2 页。
  let newUrl = '';
  let pdfState = null;
  for (let i = 0; i < 80; i++) {
    await wait(300);
    try {
      newUrl = await js('(document.querySelector("webview.active") && document.querySelector("webview.active").getURL) ? document.querySelector("webview.active").getURL() : ""');
    } catch (_) { newUrl = ''; }
    for (const wc of guests) {
      try {
        let u = '';
        try { u = wc.getURL(); } catch (_) { u = ''; }
        if (!/mb-view:\/\/pdf\//i.test(u) || !/#page=2/i.test(u)) continue;
        const st = await wc.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready) { pdfState = st; break; }
      } catch (_) { /* still loading */ }
    }
    if (pdfState) break;
  }
  if (!pdfState) {
    fails.push('新标签页未加载 PDF 阅读器：url=' + newUrl);
  } else {
    if (pdfState.page !== 2) fails.push('PDF 应定位到第 2 页，实际第 ' + pdfState.page + ' 页');
    if (String(pdfState.filePath || '').toLowerCase() !== path.resolve(pdfPath).toLowerCase()) {
      fails.push('PDF 文件路径不符：' + pdfState.filePath);
    }
  }

  finish({
    pass: fails.length === 0,
    fails,
    pdfUrl,
    pdfFileName,
    beforeCount,
    afterCount,
    newUrl,
    pdfState,
    tool: tool && { name: tool.name, ok: tool.ok, detail: tool.detail }
  });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
