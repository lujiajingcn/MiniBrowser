'use strict';
/**
 * 回归：智能体读取本地 PDF「当前页」的正文。
 *
 * 覆盖：
 *  1) PDF 由 Chromium 内置阅读器打开时，DOM 里读不到正文，
 *     智能体仍能拿到阅读器当前页的文字；
 *  2) 翻页后页码随之更新（CDP PageDown → window.viewer.pageNo_ 由 1 变 2），
 *     智能体读到的是翻页之后的那一页；
 *  3) 工具结果与自动附带的上下文里都带上当前页正文与页码，且不再有「正文为空」。
 *
 * 夹具用 Chromium 自己 printToPDF 生成，保证内置阅读器（PDFium）能正常渲染。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron diag-agent-pdf.js
 * 结果写到 %TEMP%/mb-agent-pdf-<pid>/result.json
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, webContents } = require('electron');
const { setupAgent } = require('./agent-core');
const PDF = require('./pdf-text.js');

const UD = path.join(os.tmpdir(), 'mb-agent-pdf-' + process.pid);
const OUT = path.join(UD, 'result.json');
const PDF_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try {
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2));
  } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

/** 用 Chromium 打印一份两页 PDF（PDFium 一定能渲染）。 */
async function makePdf() {
  const html = '<!doctype html><html><head><meta charset="utf-8"><style>' +
    '@page{size:A4;margin:20mm}body{margin:0;font-family:Arial,sans-serif}' +
    'h1{font-size:30pt}.pg{page-break-after:always}' +
    '</style></head><body>' +
    '<div class="pg"><h1>PAGE ONE CONTENT</h1></div>' +
    '<div class="pg"><h1>PAGE TWO CONTENT</h1></div>' +
    '</body></html>';
  const w = new BrowserWindow({ show: false, width: 900, height: 1200 });
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(600);
  const buf = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
  w.destroy();
  return buf;
}

/** 找到 PDF 阅读器扩展帧（找不到返回 null）。 */
function viewerFrame() {
  for (const wc of webContents.getAllWebContents()) {
    let u = '';
    try { u = String(wc.getURL() || ''); } catch (_) { continue; }
    if (u.indexOf(PDF_ORIGIN) === 0) return wc;
  }
  return null;
}

/** 用 CDP 发一次 PageDown，模拟用户翻页；返回翻页后的页码。 */
async function turnPage(frame) {
  try {
    frame.debugger.attach('1.3');
  } catch (e) {
    return { ok: false, error: '无法附加调试器：' + ((e && e.message) || e) };
  }
  try {
    // 先点一下让阅读器拿到焦点，否则按键不会送达 PDF 插件。
    await frame.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: 400, y: 300, button: 'left', clickCount: 1
    });
    await frame.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: 400, y: 300, button: 'left', clickCount: 1
    });
    await wait(300);
    await frame.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', windowsVirtualKeyCode: 34, key: 'PageDown', code: 'PageDown'
    });
    await frame.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp', windowsVirtualKeyCode: 34, key: 'PageDown', code: 'PageDown'
    });
  } catch (e) {
    return { ok: false, error: '翻页输入失败：' + ((e && e.message) || e) };
  } finally {
    try { frame.debugger.detach(); } catch (_) { /* ignore */ }
  }
  return { ok: true };
}

const TEST_KEY = 'sk-diag-agent-pdf';
let firstUserContent = '';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    const toolCount = (body.messages || []).filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    if (toolCount === 0) {
      const um = (body.messages || []).find((m) => m.role === 'user');
      if (um && !firstUserContent) firstUserContent = String(um.content || '');
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_read_1', type: 'function',
        function: { name: 'read_current_page', arguments: '{}' }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      write({ choices: [{ delta: { content: '已读取当前页' } }] });
      write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  fs.mkdirSync(UD, { recursive: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  app.setPath('userData', UD);
  setupAgent();
  await app.whenReady();

  const win = new BrowserWindow({
    width: 1280, height: 860, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 不能用 offscreen：离屏渲染下 Chromium 的 PDF 插件不绘制，
      // 阅读器拿不到当前页码。
      paintWhenInitiallyHidden: true
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1500);

  // 夹具 PDF：必须在主窗口加载完成之后再打印
  // （Electron 下先 printToPDF 再加载文件会让随后的 loadFile 失败）。
  const pdfPath = path.join(UD, 'diag-two-pages.pdf');
  fs.writeFileSync(pdfPath, await makePdf());

  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const base = 'http://127.0.0.1:' + port + '/v1';
  try {
    await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
      baseUrl: base, model: 'mock-model', apiKey: TEST_KEY, includePage: true
    }) + ')');
  } catch (e) {
    finish({ pass: false, fails: ['配置写入失败：' + ((e && e.message) || e)] });
    return;
  }

  const fileUrl = 'file:///' + pdfPath.replace(/\\/g, '/');
  try {
    await js('createTab(' + JSON.stringify(fileUrl) + '); true');
  } catch (e) {
    finish({ pass: false, fails: ['打开 PDF 标签失败：' + ((e && e.message) || e)] });
    return;
  }

  // 等阅读器就绪：先停在第 1 页
  let frame = null;
  let page = 0;
  for (let i = 0; i < 40; i++) {
    await wait(500);
    frame = viewerFrame();
    if (!frame) continue;
    const st = await PDF.readViewerState(fileUrl);
    page = st.page || 0;
    if (page > 0) break;
  }
  const pageBeforeTurn = page;

  // 模拟用户翻到第 2 页。
  // 阅读器刚起来时插件还没接管键盘，先给它一点时间，再重复几次直到翻过去。
  let turn = { ok: false, error: '没有拿到阅读器帧' };
  if (frame) {
    await wait(3000);
    for (let attempt = 0; attempt < 3; attempt++) {
      turn = await turnPage(frame);
      if (!turn.ok) break;
      for (let i = 0; i < 10; i++) {
        await wait(400);
        const st = await PDF.readViewerState(fileUrl);
        page = st.page || 0;
        if (page === 2) break;
      }
      if (page === 2) break;
      await wait(1000);
    }
  }
  const pageAfterTurn = page;

  await js("window.__agentEvents=[]; window.electronAPI.onAgentEvent(e=>window.__agentEvents.push(e)); true");
  await js(`(() => {
    const ta = document.querySelector('#sidebar-body .ag-composer textarea');
    ta.value = '当前窗口显示的文字内容是什么';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = Array.from(document.querySelectorAll('#sidebar-body .ag-composer-actions button'))
      .find((b) => b.textContent.trim() === '发送');
    if (!btn) throw new Error('找不到发送按钮');
    btn.click();
    return true;
  })()`);

  let events = [];
  for (let i = 0; i < 120; i++) {
    await wait(200);
    events = await js('window.__agentEvents.slice()');
    if (events.some((e) => e.type === 'done' || e.type === 'error')) break;
  }

  // 从会话文件里取工具结果（含完整 pageText）
  const sessions = await js('window.electronAPI.agentSessionsList()');
  let toolResult = null;
  if (Array.isArray(sessions) && sessions.length) {
    const file = path.join(UD, 'AgentSessions', sessions[0].id + '.json');
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const msg = (s.messages || []).find((m) => m.role === 'tool');
      if (msg) toolResult = JSON.parse(msg.content || '{}');
    } catch (_) { /* ignore */ }
  }

  // 附加验证：把 window.viewer.pageNo_ 伪造成读不到（返回 0），
  // 这时应改用「工具栏页码框」这条路径（用户眼睛看到的那个数字）。
  let axFallback = null;
  if (frame) {
    try {
      const patched = await frame.executeJavaScript(
        '(function(){try{Object.defineProperty(window.viewer,"pageNo_",' +
        '{configurable:true,get:function(){return 0;}});return "ok";}catch(e){return "ERR:"+e.message;}})()'
      );
      const st = await PDF.readViewerState(fileUrl);
      axFallback = { patched: String(patched), page: st.page, source: st.source };
    } catch (e) {
      axFallback = { error: String((e && e.message) || e) };
    }
  }

  // 附加验证：模拟「阅读器尚未就绪」（一个帧都找不到）——
  // 必须如实说明未就绪，不能谎报成第 1 页（封面）。
  let notReady = null;
  try {
    const { webContents: wcApi } = require('electron');
    const orig = wcApi.getAllWebContents.bind(wcApi);
    wcApi.getAllWebContents = () => [];
    notReady = await PDF.readCurrentPageText(fileUrl);
    wcApi.getAllWebContents = orig;
  } catch (e) {
    notReady = { error: String((e && e.message) || e) };
  }

  const fails = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  exp(notReady && notReady.pageUnknown === true,
    '阅读器未就绪时应标记 pageUnknown，实际：' + JSON.stringify(notReady && notReady.pageUnknown));
  exp(notReady && Number(notReady.page) === 0,
    '阅读器未就绪时不应谎报页码，实际：' + (notReady && notReady.page));
  exp(notReady && /尚未就绪/.test(String(notReady.pageError || '')),
    '阅读器未就绪时应给出明确说明，实际：' + String((notReady && notReady.pageError) || ''));
  exp(axFallback && axFallback.page === 2,
    'viewer.pageNo_ 读不到时没有退回工具栏页码：' + JSON.stringify(axFallback));
  exp(!!frame, '没有出现 PDF 阅读器扩展帧');
  exp(pageBeforeTurn === 1, '初始页码不对，应为 1，实际：' + pageBeforeTurn);
  exp(turn.ok, '翻页失败：' + (turn.error || ''));
  exp(pageAfterTurn === 2, '翻页后页码不对，应为 2，实际：' + pageAfterTurn);
  exp(/PAGE TWO CONTENT/.test(firstUserContent),
    '自动附带的上下文里没有当前页正文，实际：' + firstUserContent.slice(0, 200));
  exp(/PDF 文档当前第 2 页/.test(firstUserContent),
    '自动附带的上下文里没有 PDF 页码，实际：' + firstUserContent.slice(0, 200));
  exp(/相邻第 1 页正文/.test(firstUserContent) && /PAGE ONE CONTENT/.test(firstUserContent),
    '自动附带的上下文里没有相邻页正文，实际：' + firstUserContent.slice(0, 300));
  exp(!!toolResult, '没有拿到 read_current_page 的工具结果');
  if (toolResult) {
    exp(!!toolResult.pageText, '工具结果里没有正文');
    exp(/PAGE TWO CONTENT/.test(String(toolResult.pageText || '')),
      '未读到第 2 页正文，实际：' + String(toolResult.pageText || '').slice(0, 120));
    exp(!toolResult.pageTextError, '仍带「正文为空」类错误：' + String(toolResult.pageTextError || ''));
    exp(Number(toolResult.pdfPage) === 2, '页码不对，pdfPage=' + toolResult.pdfPage + ' pdfPages=' + toolResult.pdfPages);
    exp(Array.isArray(toolResult.pdfContext) && toolResult.pdfContext.length === 1 &&
      Number(toolResult.pdfContext[0].page) === 1 && /PAGE ONE CONTENT/.test(String(toolResult.pdfContext[0].text || '')),
      '工具结果里没有相邻页正文：' + JSON.stringify(toolResult.pdfContext));
  }
  finish({
    pass: fails.length === 0,
    fails,
    pageBeforeTurn,
    pageAfterTurn,
    axFallback,
    notReady: notReady ? { page: notReady.page, total: notReady.total, pageUnknown: !!notReady.pageUnknown,
      pageError: notReady.pageError || null } : null,
    types: events.map((e) => e.type),
    firstUserContent: firstUserContent.slice(0, 400),
    toolResult: toolResult ? {
      pageText: String(toolResult.pageText || '').slice(0, 160),
      pdfPage: toolResult.pdfPage,
      pdfPages: toolResult.pdfPages,
      pdfContext: toolResult.pdfContext || null,
      pageTextError: toolResult.pageTextError || null,
      note: toolResult.note || null
    } : null
  });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
