'use strict';

/**
 * 执行产物面板端到端诊断（Electron）。
 *
 * 验证：
 *  1. 独立 UI 注入成功，智能体工具栏出现「执行产物」入口
 *  2. 点击入口后智能体侧边栏内的产物面板打开，并列出 write_file / save_text_clip 产物
 *  3. 点击列表项能看到文本预览，IPC 读取正常
 *  4. 清单外路径被拒绝读取
 *  5. 对话产物入口 showArtifact(rawPath) 能按相对路径定位并打开详情
 *
 * 运行：electron --disable-gpu --no-sandbox diag-agent-artifacts.js
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-artifacts-diag');
const HOST_HTML = path.join(ROOT, '__artifacts_diag_host.html');
const WS = path.join(OUT_DIR, 'workspace');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

function writeFixtures() {
  fs.mkdirSync(WS, { recursive: true });
  const report = path.join(WS, 'report.md');
  fs.writeFileSync(report, '# 报告\n这是产物正文，用于诊断预览。', 'utf8');
  const clip = path.join(OUT_DIR, 'clip.md');
  fs.writeFileSync(clip, '摘录内容', 'utf8');

  const sessions = [
    {
      id: 'sess-0000000000000-aaaaaa', title: '报告任务',
      messages: [{
        role: 'tool', name: 'write_file',
        content: JSON.stringify({ ok: true, path: 'report.md' }), at: 2000
      }]
    },
    {
      id: 'sess-0000000000001-bbbbbb', title: '收藏任务',
      messages: [{
        role: 'tool', name: 'save_text_clip',
        content: JSON.stringify({ ok: true, file: clip }), at: 1000
      }]
    }
  ];

  const preload = path.join(ROOT, 'preload.js').replace(/\\/g, '/');
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>artifacts diag</title></head><body>',
    '<aside id="sidebar" class="sidebar">',
    '<div class="sidebar-head"></div>',
    '<div class="sidebar-body" id="sidebar-body">',
    '<div class="ag-root"><div class="ag-toolbar"></div><div class="ag-messages"></div></div>',
    '</div></aside></body></html>'
  ].join(''), 'utf8');
  return { sessions, report, clip, preload };
}

function buildResult() {
  return {
    uiReady: false,
    buttonReady: false,
    splitterReady: false,
    toggleOpenOk: false,
    toggleCloseOk: false,
    drawerOpen: false,
    placeholderOk: false,
    listCount: 0,
    detailShown: false,
    previewOk: false,
    showByPathOk: false,
    splitLayoutOk: false,
    apiReadOk: false,
    blockedOutside: false,
    errors: [],
    pass: false
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function evaluate(win, code) {
  return await Promise.race([
    win.webContents.executeJavaScript(code),
    new Promise((_, rej) => setTimeout(() => rej(new Error('evaluate 超时')), 8000))
  ]);
}

function saveResult(result) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
  } catch (e) {
    console.error('DIAG_ARTIFACTS_RESULT_SAVE_FAIL ' + e.message);
  }
}

app.whenReady().then(async () => {
  const result = buildResult();
  let fixture = null;
  let win = null;
  try {
    fixture = writeFixtures();
    const A = require('./agent-artifacts.js');
    const CORE = require('./agent-core.js');
    // 诊断用固定会话与工作区，不碰真实 userData。
    CORE.listSessions = () => fixture.sessions.map((s) => ({ id: s.id }));
    CORE.loadSession = (id) => fixture.sessions.find((s) => s.id === id) || null;
    CORE.loadConfig = () => ({ workspaceRoot: WS });
    CORE.workspaceRoot = () => WS;

    // 其他独立 UI 可能顺带请求会话信息，给它们安全空实现，避免噪声。
    for (const ch of ['mb-agent-sessions-list', 'mb-agent-session-for-doc', 'mb-agent-config-get']) {
      if (!ipcMain.listeners(ch).length) ipcMain.handle(ch, () => ({ ok: true, sessions: [] }));
    }
    A.setupAgentArtifacts();

    win = new BrowserWindow({
      width: 900, height: 700, show: false,
      webPreferences: {
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    await win.loadFile(HOST_HTML);
    await sleep(900);

    result.uiReady = await evaluate(win, '!!window.mbAgentArtifactsUI');
    result.buttonReady = await evaluate(win, "!!document.getElementById('mb-artifact-toggle')");
    result.splitterReady = await evaluate(win, "!!document.querySelector('.mb-artifact-resizer .mb-artifact-resizer-grip')");

    // 工具栏按钮是开/关切换：第一次点开、再点收起，aria-pressed 同步。
    await evaluate(win, "document.getElementById('mb-artifact-toggle').click(); true");
    await sleep(500);
    result.toggleOpenOk = await evaluate(win,
      "!document.getElementById('mb-artifact-drawer').classList.contains('hidden')" +
      " && document.getElementById('mb-artifact-toggle').getAttribute('aria-pressed') === 'true'");
    await evaluate(win, "document.getElementById('mb-artifact-toggle').click(); true");
    await sleep(400);
    result.toggleCloseOk = await evaluate(win,
      "document.getElementById('mb-artifact-drawer').classList.contains('hidden')" +
      " && document.getElementById('mb-artifact-toggle').getAttribute('aria-pressed') === 'false'");

    await evaluate(win, 'window.mbAgentArtifactsUI.open()');
    await sleep(700);
    result.drawerOpen = await evaluate(win,
      "!document.getElementById('mb-artifact-drawer').classList.contains('hidden')");
    // 只有「列表 + 详情」一种状态：未选中时详情区显示占位提示。
    result.placeholderOk = await evaluate(win,
      "document.getElementById('mb-artifact-content').classList.contains('placeholder')" +
      " && document.getElementById('mb-artifact-content').textContent.includes('选择产物')" +
      " && !document.getElementById('mb-artifact-detail').classList.contains('hidden')");
    result.listCount = await evaluate(win, "document.querySelectorAll('.mb-artifact-item').length");

    await evaluate(win, "document.querySelector('.mb-artifact-item').click()");
    await sleep(600);
    result.detailShown = await evaluate(win,
      "!document.getElementById('mb-artifact-detail').classList.contains('hidden')");
    result.previewOk = await evaluate(win,
      "document.getElementById('mb-artifact-content').textContent.includes('产物正文')");

    // 对话里的产物入口走 showArtifact(rawPath)：相对路径应能定位到清单条目并打开详情。
    await evaluate(win, "window.mbAgentArtifactsUI.showArtifact('report.md')");
    await sleep(400);
    result.showByPathOk = await evaluate(win,
      "!document.getElementById('mb-artifact-drawer').classList.contains('hidden')" +
      " && document.getElementById('mb-artifact-detail-name').textContent === 'report.md'" +
      " && document.getElementById('mb-artifact-content').textContent.includes('产物正文')");
    // 详情始终与列表同屏
    result.splitLayoutOk = await evaluate(win,
      "!document.getElementById('mb-artifact-list').classList.contains('hidden')" +
      " && !document.getElementById('mb-artifact-detail').classList.contains('hidden')" +
      " && !!document.getElementById('mb-artifact-vsplitter')" +
      " && getComputedStyle(document.getElementById('mb-artifact-vsplitter')).display !== 'none'");

    result.apiReadOk = await evaluate(win,
      'window.electronAPI.agentArtifactsRead({path:' + JSON.stringify(fixture.clip) + '})' +
      '.then(function(r){return !!(r&&r.ok&&r.text&&r.text.includes("摘录"));})');

    const evil = path.join(OUT_DIR, 'evil.md');
    fs.writeFileSync(evil, '清单外文件', 'utf8');
    result.blockedOutside = await evaluate(win,
      'window.electronAPI.agentArtifactsRead({path:' + JSON.stringify(evil) + '})' +
      '.then(function(r){return !!(r&&r.ok===false&&/不在可查看列表/.test(r.error||""));})');
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    result.pass =
      result.uiReady === true &&
      result.buttonReady === true &&
      result.splitterReady === true &&
      result.toggleOpenOk === true &&
      result.toggleCloseOk === true &&
      result.drawerOpen === true &&
      result.placeholderOk === true &&
      result.listCount === 2 &&
      result.detailShown === true &&
      result.previewOk === true &&
      result.showByPathOk === true &&
      result.splitLayoutOk === true &&
      result.apiReadOk === true &&
      result.blockedOutside === true &&
      result.errors.length === 0;
    saveResult(result);
    console.log('DIAG_ARTIFACTS_RESULT ' + JSON.stringify(result));
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
    app.quit();
  }
});
