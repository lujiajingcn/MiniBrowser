'use strict';

/**
 * 退出记录阅读位置 / 下次启动自动续读 端到端诊断（Electron，真实 index.html）。
 *
 * 验证：
 *   A. 打开本地文档 → 滚到 1500 后立刻触发退出保存（不等 600ms 滚动防抖）
 *      → ReadingProgress/ 里记录的位置必须是 1500，且写入 mb_last_reading_doc。
 *   B. 销毁窗口模拟退出，再新建同 userData 的窗口模拟重新启动
 *      → 自动打开上次的本地文档，并跳到 scrollY=1500 的位置。
 *
 * 运行：electron --no-sandbox diag-progress-exit-resume.js
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-progress-exit-resume-diag');
const STORE_DIR = path.join(OUT_DIR, 'store');
const DOC_FILE = path.join(OUT_DIR, 'book.txt');

process.env.MB_READING_PROGRESS_DIR = STORE_DIR;
app.setPath('userData', path.join(OUT_DIR, 'userdata-' + process.pid));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 阶段之间会销毁窗口，不能触发 Electron 默认的「无窗口即退出」。
app.on('window-all-closed', () => { /* keep alive for phase 2 */ });

function writeFixture() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const lines = [];
  for (let i = 1; i <= 260; i++) {
    lines.push('第 ' + i + ' 段：退出保存阅读位置诊断用的长文档内容，确保页面足够高可以滚动。');
  }
  fs.writeFileSync(DOC_FILE, lines.join('\n'), 'utf8');
}

function setupIpc() {
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-anno-list-all': async () => ({ ok: true, items: [] }),
    'mb-agent-sessions-list': async () => ({ ok: true, sessions: [] }),
    'mb-book-index-status': async () => ({ ok: true, status: 'ready' }),
    'mb-book-summary-status': async () => ({ ok: true, status: 'ready' }),
    'mb-settings-get': async () => ({ ok: true }),
    'mb-dict-lookup': async (_e, word) => ({ ok: true, found: false, word, entries: [] })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

function makeWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  return win;
}

async function activeGuestOf(win, expectUrl) {
  for (let i = 0; i < 80; i++) {
    const list = webContents.getAllWebContents().filter((wc) => {
      if (wc.isDestroyed() || wc.getType() !== 'webview') return false;
      try { return String(wc.getURL() || '') === expectUrl; } catch (_) { return false; }
    });
    if (list.length) return list[list.length - 1];
    await sleep(100);
  }
  return null;
}

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  const P = require('./reading-progress');
  P.setupReadingProgress();
  setupIpc();
  writeFixture();
  const docUrl = pathToFileURL(DOC_FILE).href;
  const docKey = docUrl;
  let win1 = null;
  let win2 = null;
  try {
    // ---- 阶段 1：打开文档 → 滚动 → 立刻退出保存 ----
    win1 = makeWindow();
    win1.webContents.on('console-message', (_e, _l, m) => {
      if (m && !/Security|Policy|exposes|consult|electronjs|No handler registered/.test(m)) {
        console.log('  [页面1] ' + m);
      }
    });
    await win1.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1800);
    const created = await win1.webContents.executeJavaScript(`
      (function(){
        if (typeof createTab !== 'function') return { ok: false, reason: 'createTab unavailable' };
        createTab(${JSON.stringify(docUrl)});
        return { ok: true };
      })()
    `);
    log.push(['阶段1 创建本地文档标签', JSON.stringify(created)]);
    exp(created.ok, '阶段1：应能创建本地文档标签');

    const guest1 = await activeGuestOf(win1, docUrl);
    exp(!!guest1, '阶段1：应找到本地文档 webview guest');
    if (guest1) {
      await sleep(1500);
      // 滚到 1500 后立刻退出保存，不等 600ms 滚动上报防抖
      const scrolled = await guest1.executeJavaScript('(function(){window.scrollTo(0,1500);return window.scrollY;})()');
      log.push(['阶段1 滚动后 scrollY', scrolled]);
      const flush = await win1.webContents.executeJavaScript(
        'window.mbReadingProgress.flushForExit()'
      );
      log.push(['阶段1 flushForExit 返回', JSON.stringify(flush)]);
      const rec = P.getProgress(docKey);
      log.push(['阶段1 落盘记录', rec && rec.record
        ? JSON.stringify({ mode: rec.record.mode, scrollY: rec.record.scrollY, ratio: rec.record.ratio })
        : 'null']);
      exp(!!rec && rec.ok && !!rec.record, '阶段1：退出保存后应有进度记录');
      exp(!!rec && rec.record && rec.record.mode === 'scroll' && rec.record.scrollY >= 1400,
        '阶段1：退出保存的位置应为滚动后的 1500，实际 ' +
        JSON.stringify(rec && rec.record && rec.record.scrollY));
      const last = await win1.webContents.executeJavaScript(
        "localStorage.getItem('mb_last_reading_doc')"
      );
      log.push(['阶段1 上次阅读文档', String(last).slice(0, 120)]);
      exp(!!last && String(last).indexOf('book.txt') >= 0,
        '阶段1：应记录上次正在阅读的本地文档');
    }
    try { win1.destroy(); } catch (_) { /* ignore */ }
    win1 = null;
    await sleep(600);

    // ---- 阶段 2：重启（同 userData）→ 自动打开上次文档并恢复位置 ----
    win2 = makeWindow();
    win2.webContents.on('console-message', (_e, _l, m) => {
      if (m && !/Security|Policy|exposes|consult|electronjs|No handler registered/.test(m)) {
        console.log('  [页面2] ' + m);
      }
    });
    await win2.loadFile(path.join(ROOT, 'index.html'));
    const guest2 = await activeGuestOf(win2, docUrl);
    exp(!!guest2, '阶段2：重启后应自动打开上次的本地文档');
    if (guest2) {
      await sleep(2600); // 等进度 UI 注入并发出 mb-progress-restore + 3 次重试滚动
      const state = await win2.webContents.executeJavaScript(`(function(){
        var wv = document.querySelector('webview.active');
        var m = window.mbReadingProgress;
        return {
          url: wv ? wv.getURL() : '',
          docKey: m ? m.getDocKey() : '',
          recordScrollY: m && m.getRecord() ? m.getRecord().scrollY : -1
        };
      })()`);
      const scrollY = Number(await guest2.executeJavaScript('window.scrollY'));
      log.push(['阶段2 激活文档', JSON.stringify(state)]);
      log.push(['阶段2 恢复后 scrollY', scrollY]);
      exp(state.url === docUrl, '阶段2：激活标签应为上次的本地文档');
      exp(scrollY >= 1300, '阶段2：应自动跳转到上次阅读位置 1500，实际 ' + scrollY);
    }
  } catch (e) {
    fails.push((e && e.stack) || String(e));
  } finally {
    console.log('\n======== 退出记录阅读位置 / 启动续读 验证 ========');
    log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(26, ' ') + v));
    console.log('==================================================');
    if (fails.length) {
      console.error('\n失败 ' + fails.length + ' 项：');
      fails.forEach((f) => console.error('  X ' + f));
      process.exitCode = 1;
    } else {
      console.log('\n全部通过：退出保存最后位置，重启自动打开上次文档并续读。');
    }
    try { if (win1 && !win1.isDestroyed()) win1.destroy(); } catch (_) { /* ignore */ }
    try { if (win2 && !win2.isDestroyed()) win2.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
