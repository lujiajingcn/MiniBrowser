'use strict';

/**
 * 本地文档「划词浮层」在右键时收起验证（Electron）。
 *
 * 选中文字后宿主会弹出两个浮层：标注工具栏（高亮/下划线/批注/书签）与词典卡片。
 * 用户在文档内容区右键时，guest 进程把右键上报为 mb-context-menu，宿主弹出
 * 右键菜单；旧实现只弹右键菜单，不收起这两个宿主浮层，导致两个框叠在一起。
 *
 * 验证：
 *  A. 划词 → 工具栏与词典卡片都出现（前置条件）
 *  B. 文档区右键（mb-context-menu 通道）→ 两个划词浮层都收起
 *  C. 重新划词 → 浮层恢复，确认收起不会破坏后续划词
 *  D. 在浮层自身/宿主区域右键（contextmenu）→ 浮层同样收起，只留右键菜单
 *
 * 运行：electron --no-sandbox diag-selection-popup-dismiss.js
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-selection-popup-dismiss-diag');
// 宿主页必须放在应用目录：preload 以相对路径注入 local-doc-ui.js 等脚本。
const HOST_HTML = path.join(ROOT, '__selection_popup_dismiss_diag.html');
const DOC_PDF = path.join(OUT_DIR, 'doc.pdf');

app.setPath('userData', path.join(os.tmpdir(), 'minibrowser-diag-selpopup-' + process.pid));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(DOC_PDF, '%PDF-1.4\n% diag fixture\n', 'ascii');
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>selection popup diag</title>',
    '<style>webview{position:absolute;left:0;top:0;width:900px;height:650px}</style>',
    '</head><body>',
    '<webview id="doc" class="active" src="' + pathToFileURL(DOC_PDF).href + '"></webview>',
    '</body></html>'
  ].join(''), 'utf8');
}

function setupIpc() {
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-dict-lookup': async (_e, word) => ({
      ok: true, found: true, word,
      entries: [{ phonetic: 'æpl', translation: '苹果', tags: ['CET4'] }]
    }),
    'mb-dict-translate': async () => ({ ok: false, error: '诊断不调用模型' })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

function snapshot(wc) {
  return wc.executeJavaScript([`
    (function(){
      var t = document.getElementById('mb-anno-toolbar');
      var d = document.getElementById('mb-dict-card');
      return {
        toolbar: !!t && !t.classList.contains('hidden'),
        dict: !!d && d.classList.contains('mb-dict-show')
      };
    })()
  `].join(''));
}

function fireGuestMessage(wc, channel, payload) {
  return wc.executeJavaScript(`
    (function(){
      var wv = document.getElementById('doc');
      if (!wv) return false;
      var e = new CustomEvent('ipc-message');
      e.channel = ${JSON.stringify(channel)};
      e.args = [${JSON.stringify(payload || {})}];
      wv.dispatchEvent(e);
      return true;
    })()
  `);
}

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  let win = null;
  try {
    setupIpc();
    writeFixtures();
    win = new BrowserWindow({
      width: 1000,
      height: 800,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, 'preload.js'),
        webviewTag: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    const wc = win.webContents;
    wc.on('console-message', (_e, _l, m) => {
      if (m && !/Security|Policy|exposes|consult|electronjs/.test(m)) {
        console.log('  [页面] ' + m);
      }
    });
    await win.loadFile(HOST_HTML);
    await sleep(1600);

    const select = async () => {
      await fireGuestMessage(wc, 'mb-anno-selection', {
        anchor: { text: 'apple' }, x: 100, y: 160
      });
      await sleep(400);
    };

    // ---- 场景 A：划词弹层出现（前置条件） ----
    await select();
    const selected = await snapshot(wc);
    log.push(['A 划词后', JSON.stringify(selected)]);
    exp(selected.toolbar, 'A：划词后应显示标注工具栏');
    exp(selected.dict, 'A：划词后应显示词典卡片');

    // ---- 场景 B：文档区右键 → 划词浮层收起 ----
    await fireGuestMessage(wc, 'mb-context-menu', {
      x: 100, y: 160, selection: 'apple'
    });
    await sleep(250);
    const afterRight = await snapshot(wc);
    log.push(['B 右键菜单消息后', JSON.stringify(afterRight)]);
    exp(!afterRight.toolbar, 'B：文档区右键后标注工具栏应收起');
    exp(!afterRight.dict, 'B：文档区右键后词典卡片应收起');

    // ---- 场景 C：重新划词 → 浮层恢复 ----
    await select();
    const reselected = await snapshot(wc);
    log.push(['C 重新划词后', JSON.stringify(reselected)]);
    exp(reselected.toolbar && reselected.dict,
      'C：重新划词后划词浮层应重新弹出，实际 ' + JSON.stringify(reselected));

    // ---- 场景 D：在浮层/宿主区域右键 → 浮层收起 ----
    await wc.executeJavaScript(`
      (function(){
        var btn = document.querySelector('#mb-anno-toolbar button');
        if (btn) {
          btn.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, button: 2, clientX: 100, clientY: 160
          }));
        }
      })()
    `);
    await sleep(200);
    const afterHostRight = await snapshot(wc);
    log.push(['D 宿主浮层上右键后', JSON.stringify(afterHostRight)]);
    exp(!afterHostRight.toolbar, 'D：浮层上右键后标注工具栏应收起');
    exp(!afterHostRight.dict, 'D：宿主区域右键后词典卡片应收起');
  } catch (e) {
    fails.push((e && e.stack) || String(e));
  } finally {
    console.log('\n======== 划词浮层右键收起 验证 ========');
    log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(24, ' ') + v));
    console.log('=======================================');
    if (fails.length) {
      console.error('\n失败 ' + fails.length + ' 项：');
      fails.forEach((f) => console.error('  X ' + f));
      process.exitCode = 1;
    } else {
      console.log('\n全部通过：右键后划词浮层收起，只保留右键菜单。');
    }
    try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
