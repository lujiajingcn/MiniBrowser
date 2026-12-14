'use strict';
/**
 * 回归诊断：窄窗口下工具栏图标换行，不再重叠/被压成 0 宽。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-toolbar-wrap.js
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-toolbar-wrap-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  app.setPath('userData', UD);
  const win = new BrowserWindow({
    width: 1200, height: 780, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1200);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);

  for (const width of [1200, 900, 700, 500, 400, 360]) {
    win.setSize(width, 780);
    await wait(500);
    const r = await js(`(function(){
      const btns = Array.from(document.querySelectorAll('.toolbar button'))
        .filter(b => getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 0)
        .map(b => { const r = b.getBoundingClientRect(); return {
          id: b.id || b.className,
          x: Math.round(r.x), y: Math.round(r.y),
          w: Math.round(r.width), h: Math.round(r.height),
          right: Math.round(r.right), bottom: Math.round(r.bottom)
        }; });
      const overlaps = [];
      for (let i = 0; i < btns.length; i++) {
        for (let j = i + 1; j < btns.length; j++) {
          const a = btns[i], b = btns[j];
          const sameRow = Math.abs(a.y - b.y) < 6;
          if (!sameRow) continue;
          const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
          if (ox > 1) overlaps.push(a.id + ' / ' + b.id + ' (' + ox + 'px)');
        }
      }
      const tb = document.querySelector('.toolbar').getBoundingClientRect();
      const wv = document.getElementById('webview-container').getBoundingClientRect();
      const chromeVar = getComputedStyle(document.documentElement).getPropertyValue('--chrome-h').trim();
      const panel = document.getElementById('saved-pages-panel');
      const panelTop = parseInt(getComputedStyle(panel).top, 10);
      return {
        toolbar: { w: Math.round(tb.width), h: Math.round(tb.height) },
        webviewTop: Math.round(wv.top),
        chromeVar,
        buttonCount: btns.length,
        minWidth: Math.min.apply(null, btns.map(b => b.w)),
        rows: Array.from(new Set(btns.map(b => b.y))).sort((a,b)=>a-b),
        overlaps,
        panelTop
      };
    })()`);
    out.cases.push({ width, ...r });
    if (r.overlaps.length) out.fails.push(width + 'px 按钮重叠：' + r.overlaps.join(', '));
    if (r.minWidth < 20) out.fails.push(width + 'px 有按钮被压到 ' + r.minWidth + 'px');
    if (r.buttonCount < 18) out.fails.push(width + 'px 可见按钮只有 ' + r.buttonCount + ' 个');
    if (parseInt(r.chromeVar, 10) !== r.webviewTop) {
      out.fails.push(width + 'px --chrome-h=' + r.chromeVar + ' 但网页区顶部=' + r.webviewTop);
    }
    if (r.panelTop < r.webviewTop) {
      out.fails.push(width + 'px 浮层面板压到了网页区上方');
    }
    if (width <= 700 && r.toolbar.h <= 46) {
      out.fails.push(width + 'px 工具栏未换行（高度 ' + r.toolbar.h + '）');
    }
  }

  // 700px 截图，人工确认换行后的视觉效果
  win.setSize(700, 780);
  await wait(500);
  await js("document.getElementById('saved-pages').click(); true");
  await wait(800);
  try {
    const png = await win.webContents.capturePage();
    const shot = path.join(UD, 'wrapped.png');
    fs.writeFileSync(shot, png.toPNG());
    out.shot = shot;
  } catch (e) {
    out.shotError = String(e && e.message || e);
  }

  finish(out);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e), fails: ['fatal'] }));
