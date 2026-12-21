'use strict';

/**
 * 诊断：智能体「截取整个应用窗口」能力（capture_window 工具的底座 + 端到端链路）。
 *
 * 阶段 A（合成窗口）：验证宿主截图本身
 *  1. captureAppWindow 能把宿主窗口的合成画面保存成 PNG（guest 里做不到，只有主进程能）；
 *  2. 画面里**同时**有网页内容（<webview> 合成进来的）与右侧智能体侧边栏（宿主 DOM）——
 *     只截到其中一半也算失败；
 *  3. 截图尺寸 = 窗口内容尺寸 × 缩放比（物理像素，不是 CSS 像素）；
 *  4. 产物落在工作区 screenshots/ 下，且同时给出工作区相对路径与绝对路径。
 *
 * 阶段 B（真实应用 + 假模型）：验证智能体链路
 *  1. 模型发起 capture_window 工具调用 → 渲染层弹出审批 → 自动允许；
 *  2. 工具执行成功，对话里出现产物入口（artifact 字段）；
 *  3. 截图文件真的落盘，且能被「执行产物」清单扫到。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-agent-capture.js
 */

const { app, BrowserWindow, screen, nativeImage } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-agent-capture-diag');
const WORKSPACE = path.join(OUT_DIR, 'workspace');
const AGENT_WS = path.join(OUT_DIR, 'agent-workspace');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const HOST_HTML = path.join(OUT_DIR, 'host.html');
const GUEST_HTML = path.join(OUT_DIR, 'guest.html');

const CAPTURE = require('./agent-capture.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// userData 必须在 app ready 之前指定，避免污染真实用户数据
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

// 阶段 A 会销毁窗口；不接管 window-all-closed 的话 Electron 默认会退出进程，
// 阶段 B（端到端链路）就没机会跑了。
app.on('window-all-closed', () => { /* 诊断脚本不退出 */ });

// 画面上三块区域的颜色（RGB）：顶部工具栏（宿主 DOM）、网页内容（<webview>）、
// 右侧智能体侧边栏（宿主 DOM）。三块颜色必须互不相同，才能证明截图覆盖了整窗。
const COLOR_BAR = [255, 0, 0];
const COLOR_PAGE = [0, 0, 255];
const COLOR_SIDE = [0, 200, 0];

/** nativeImage.toBitmap() 的字节序是 BGRA。 */
function bgra(rgb) {
  return [rgb[2], rgb[1], rgb[0], 255];
}

function pixelOf(img, x, y) {
  const size = img.getSize();
  const bmp = img.toBitmap();
  const i = (y * size.width + x) * 4;
  if (x < 0 || y < 0 || x >= size.width || y >= size.height || i + 3 >= bmp.length) return null;
  return [bmp[i], bmp[i + 1], bmp[i + 2], bmp[i + 3]];
}

function near(px, rgb, tol) {
  if (!px) return false;
  const want = bgra(rgb);
  for (let i = 0; i < 3; i++) {
    if (Math.abs(px[i] - want[i]) > (tol || 14)) return false;
  }
  return true;
}

function buildPages() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(GUEST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"></head>',
    '<body style="margin:0;background:rgb(0,0,255)"></body></html>'
  ].join('\n'), 'utf8');
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><style>',
    'html,body{margin:0;height:100%;overflow:hidden}',
    '#bar{position:absolute;left:0;top:0;width:100%;height:40px;background:rgb(255,0,0);z-index:3}',
    '#wv{position:absolute;left:0;top:40px;width:700px;height:460px}',
    '#side{position:absolute;right:0;top:0;width:200px;height:100%;background:rgb(0,200,0);z-index:3}',
    '</style></head><body>',
    '<div id="bar"></div>',
    '<webview id="wv" src="' + GUEST_HTML.replace(/\\/g, '/') + '"></webview>',
    '<div id="side"></div>',
    '</body></html>'
  ].join('\n'), 'utf8');
}

const result = { at: new Date().toISOString(), pass: false, fails: [], checks: {} };

function check(name, ok, detail) {
  result.checks[name] = { ok: !!ok, detail: detail === undefined ? '' : String(detail) };
  if (ok) {
    console.log('  ok  ' + name + (detail ? ' — ' + detail : ''));
  } else {
    console.error('  FAIL ' + name + (detail ? ' — ' + detail : ''));
    result.fails.push(name);
  }
}

function finish() {
  result.pass = result.fails.length === 0;
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
  } catch (_) { /* 忽略 */ }
  console.log(result.pass ? '[diag-agent-capture] PASS' : '[diag-agent-capture] FAIL: ' + result.fails.join('; '));
  console.log('[diag-agent-capture] result: ' + RESULT_FILE);
  setTimeout(() => app.quit(), 200);
}

async function waitFor(fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(300);
  }
  return null;
}

/** 阶段 A：宿主截图本身（含 <webview> 与侧边栏）。 */
async function phaseCapture() {
  console.log('=== 阶段 A：宿主窗口截图 ===');
  buildPages();
  const win = new BrowserWindow({
    width: 900,
    height: 500,
    frame: false,
    show: true,
    webPreferences: {
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.loadFile(HOST_HTML);
  await sleep(2500);

  const shot = await CAPTURE.captureAppWindow(win, { workspaceRoot: WORKSPACE });
  check('截图成功', shot && shot.ok === true, shot && shot.error ? shot.error : JSON.stringify({
    path: shot.path, width: shot.width, height: shot.height, bytes: shot.bytes
  }));
  if (!shot || !shot.ok) { win.destroy(); return; }

  check('文件真实落盘', fs.existsSync(shot.file), shot.file);
  const head = fs.readFileSync(shot.file).subarray(0, 4);
  check('是合法 PNG', head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47, head.toString('hex'));
  check('落在工作区 screenshots/ 下', String(shot.path || '').indexOf('screenshots/') === 0, shot.path);
  check('同时给出绝对路径', path.isAbsolute(String(shot.file || '')), shot.file);

  const img = nativeImage.createFromPath(shot.file);
  check('图片可读且非空', !img.isEmpty(), JSON.stringify(img.getSize()));

  const content = win.getContentSize();
  const dpr = screen.getPrimaryDisplay().scaleFactor || 1;
  const expectW = Math.round(content[0] * dpr);
  const expectH = Math.round(content[1] * dpr);
  check('尺寸 = 窗口内容尺寸 × 缩放比（物理像素）',
    img.getSize().width === expectW && img.getSize().height === expectH,
    JSON.stringify(img.getSize()) + ' 期望 ' + expectW + '×' + expectH);

  const sx = img.getSize().width / content[0];
  const sy = img.getSize().height / content[1];
  const barPx = pixelOf(img, Math.round(100 * sx), Math.round(20 * sy));
  const pagePx = pixelOf(img, Math.round(350 * sx), Math.round(250 * sy));
  const sidePx = pixelOf(img, Math.round(800 * sx), Math.round(250 * sy));
  check('顶部工具栏在截图里（宿主 DOM）', near(barPx, COLOR_BAR), JSON.stringify(barPx));
  check('网页内容在截图里（<webview> 合成）', near(pagePx, COLOR_PAGE), JSON.stringify(pagePx));
  check('智能体侧边栏在截图里（宿主 DOM）', near(sidePx, COLOR_SIDE), JSON.stringify(sidePx));
  win.destroy();
  await sleep(300);
}

/** 阶段 B：智能体链路（假模型 → 工具调用 → 审批 → 截图 → 产物）。 */
async function phaseAgent() {
  console.log('=== 阶段 B：智能体端到端链路 ===');
  const { setupAgent } = require('./agent-core.js');

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
      const hasToolResult = (body.messages || []).some((m) => m.role === 'tool');
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
      if (!hasToolResult) {
        write({ choices: [{ delta: { tool_calls: [{
          index: 0, id: 'call_capture_1', type: 'function',
          function: { name: 'capture_window', arguments: '{"note":"看看当前界面"}' }
        }] } }] });
        write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        write({ choices: [{ delta: { content: '已截取应用窗口，' } }] });
        write({ choices: [{ delta: { content: 'PNG 已保存到工作区。' } }] });
        write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port + '/v1';

  setupAgent();
  // 产物面板的 IPC 由 main.js 注册，诊断里要自己补上；
  // 另外给渲染层启动时问的「新窗口启动参数」一个空实现，免得刷错误日志。
  require('./agent-artifacts.js').setupAgentArtifacts();
  require('electron').ipcMain.handle('mb-take-window-launch', () => null);
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.loadFile(path.join(ROOT, 'index.html'));
  await sleep(1500);

  const js = (code) => win.webContents.executeJavaScript(code);
  const cfg = await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-diag-key', workspaceRoot: AGENT_WS
  }) + ')');
  check('智能体配置写入成功', !!(cfg && cfg.ok), JSON.stringify(cfg && cfg.error));

  // 收集事件，并在收到审批请求时自动允许
  await js([
    'window.__ev = [];',
    'window.electronAPI.onAgentEvent(function (e) {',
    '  window.__ev.push(e);',
    '  if (e && e.type === "approval") { window.electronAPI.agentApprovalResponse(e.token, true); }',
    '});',
    'true'
  ].join('\n'));

  const sent = await js('window.electronAPI.agentChat({requestId:"diag-capture-1",text:"把现在的界面截图保存下来"})');
  check('发起对话成功', !!(sent && sent.ok), JSON.stringify(sent && sent.error));

  const events = await waitFor(async () => {
    const ev = await js('window.__ev');
    return (ev && ev.some((e) => e.type === 'done')) ? ev : null;
  }, 40000);
  check('对话有结束事件', !!events, events ? String(events.length) + ' 个事件' : '超时');
  if (!events) { win.destroy(); server.close(); return; }

  const appr = events.find((e) => e.type === 'approval' && e.name === 'capture_window');
  check('模型触发了 capture_window 的审批', !!appr, appr ? appr.title + ' · ' + appr.detail : '');
  const toolEv = events.find((e) => e.type === 'tool' && e.name === 'capture_window');
  check('工具执行成功', !!(toolEv && toolEv.ok), toolEv ? toolEv.detail : '没有工具事件');
  check('对话里给出产物入口', !!(toolEv && toolEv.artifact), toolEv ? toolEv.artifact : '');

  const rel = String((toolEv && toolEv.artifact) || '');
  const abs = rel ? path.resolve(AGENT_WS, rel) : '';
  check('截图文件真的落盘', !!abs && fs.existsSync(abs), abs);

  // 产物面板要把截图当图片直接显示（readArtifact 返回 data URL），否则用户只能另开看图程序
  const read = await js('window.electronAPI.agentArtifactsRead({path:' + JSON.stringify(abs) + '})');
  check('产物详情能直接给出图片数据（侧边栏内嵌预览）',
    !!(read && read.ok && read.image && String(read.image.dataUrl || '').indexOf('data:image/png;base64,') === 0),
    read && read.image ? read.image.mime + ' · ' + String(read.image.dataUrl || '').length + ' 字符' : JSON.stringify(read && read.error));

  const list = await js('window.electronAPI.agentArtifactsList()');
  const items = (list && list.items) || [];
  check('执行产物清单能扫到这张截图',
    items.some((x) => x.tool === 'capture_window' && x.path === abs),
    items.filter((x) => x.tool === 'capture_window').map((x) => x.displayPath).join(' | '));

  win.destroy();
  server.close();
  await sleep(200);
}

app.whenReady().then(async () => {
  try {
    await phaseCapture();
  } catch (e) {
    check('阶段 A 未抛异常', false, (e && e.stack) || String(e));
  }
  try {
    await phaseAgent();
  } catch (e) {
    check('阶段 B 未抛异常', false, (e && e.stack) || String(e));
  }
  finish();
});

setTimeout(() => {
  console.error('[diag-agent-capture] 看门狗超时');
  result.fails.push('看门狗超时');
  finish();
}, 120000);
