'use strict';
/**
 * 端到端诊断：「已保存页面」+ 存档目录（程序同级 SavedPages/）。
 *
 * 1. 验证默认目录解析：打包版 = exe 同级，未打包 = 源码目录同级，目录名 SavedPages
 * 2. 用 MB_SAVED_PAGES_DIR 指向临时目录，放入两份真实存档，验证生产模块扫描结果
 * 3. 加载真实 index.html，点击面板按钮，验证列表渲染
 * 4. 点击第一项，验证新标签以 file:// 打开且 did-finish-load
 * 5. 调生产 savePage IPC，验证文件确实落到存档目录（而非系统下载目录）
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe diag-saved-pages.js
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.setPath('userData', path.join(os.tmpdir(), 'minibrowser-diag-savedpages-' + process.pid));
const OUT = path.join(app.getPath('userData'), 'result.json');
const REAL_DOWNLOADS = 'C:/Users/lujiajing/Downloads';
const DIAG_SAVED = path.join(os.tmpdir(), 'mb-diag-savedpages-' + process.pid);

// 让写入/扫描都落到独立临时目录，避免污染真实程序目录；不影响默认解析的验证
process.env.MB_SAVED_PAGES_DIR = DIAG_SAVED;
fs.mkdirSync(DIAG_SAVED, { recursive: true });

function finish(o, code) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) {}
  setTimeout(() => app.exit(code || 0), 300);
}
const wd = setTimeout(() => finish({ watchdog: true }, 5), 180000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从真实下载目录取一份 .html 和一份 .mhtml 作为扫描样本（只读源、只写临时目录） */
function seedArchives() {
  let names = [];
  try { names = fs.readdirSync(REAL_DOWNLOADS); } catch (_) { return []; }
  const preferredHtml = '136. 只出现一次的数字 - 力扣（LeetCode）.html';
  const preferredMhtml = '向山向海、宝藏小城...... 盘点今年暑运这些热词-新华网.mhtml';
  const html = (names.includes(preferredHtml) ? preferredHtml : null) || names.find((n) => /\.html$/i.test(n));
  const mhtml = (names.includes(preferredMhtml) ? preferredMhtml : null) || names.find((n) => /\.mhtml$/i.test(n));
  const picked = [];
  for (const name of [html, mhtml]) {
    if (!name) continue;
    try {
      fs.copyFileSync(path.join(REAL_DOWNLOADS, name), path.join(DIAG_SAVED, name));
      picked.push(name);
    } catch (_) { /* 样本不可读就跳过，不阻断诊断 */ }
  }
  // 混一个 0 字节占位文件，验证列表会过滤 uniquePath 留下的空壳
  try { fs.writeFileSync(path.join(DIAG_SAVED, 'empty-placeholder.html'), ''); } catch (_) {}
  return picked;
}

async function main() {
  const result = { dir: {}, direct: {}, ui: {}, save: {} };
  const seeded = seedArchives();
  result.seeded = seeded;

  const savedPages = require('./saved-pages');
  result.dir.override = savedPages.getSavedPagesDir();
  // 临时摘掉环境变量，检查默认解析（生产行为）
  const override = process.env.MB_SAVED_PAGES_DIR;
  delete process.env.MB_SAVED_PAGES_DIR;
  const defaultDir = savedPages.getSavedPagesDir();
  process.env.MB_SAVED_PAGES_DIR = override;
  result.dir.default = {
    path: defaultDir,
    name: path.basename(defaultDir),
    siblingOfSource: path.dirname(defaultDir) === __dirname,
    notDownloadDir: !defaultDir.startsWith(REAL_DOWNLOADS.replace(/\//g, path.sep))
  };

  // 注册与生产 main.js 相同的 IPC handler
  savedPages.setupSavedPages();
  require('./save-page').setupSavePage();

  // ---- 1. 直接调用生产扫描模块 ----
  const direct = savedPages.listSavedPages();
  result.direct = {
    ok: direct.ok,
    dir: direct.dir,
    usesOverrideDir: direct.dir === DIAG_SAVED,
    count: direct.files.length,
    types: direct.files.reduce((acc, f) => { acc[f.type] = (acc[f.type] || 0) + 1; return acc; }, {}),
    firstThree: direct.files.slice(0, 3).map((f) => ({
      name: f.name, type: f.type, sizeText: f.sizeText, timeText: f.timeText,
      sourceUrl: f.sourceUrl, path: f.path
    })),
    noEmptyPlaceholder: !direct.files.some((f) => f.name === 'empty-placeholder.html'),
    hasKnownHtml: direct.files.some((f) => f.name.indexOf('只出现一次的数字') >= 0),
    hasKnownMhtml: direct.files.some((f) => f.name.indexOf('新华网') >= 0)
  };

  // ---- 2. 真实 UI ----
  const guests = [];
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() === 'webview') guests.push(contents);
  });

  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  const wc = win.webContents;
  const indexPath = path.join(__dirname, 'index.html').replace(/\\/g, '/');
  await wc.loadURL('file:///' + indexPath);
  await wait(2000);

  result.ui.apiReady = await wc.executeJavaScript('!!(window.electronAPI && window.electronAPI.listSavedPages)');
  result.ui.revealRejectOutside = await wc.executeJavaScript(
    "window.electronAPI.revealSavedPage('C:/Windows').then(r => !!(r && r.ok === false))"
  );

  await wc.executeJavaScript("document.getElementById('saved-pages').click(); true");
  await wait(2500);

  result.ui.panel = await wc.executeJavaScript(`(function () {
    const p = document.getElementById('saved-pages-panel');
    const items = document.querySelectorAll('#saved-pages-list li.saved-page-item');
    const first = items[0];
    return {
      visible: !p.classList.contains('hidden'),
      itemCount: items.length,
      firstText: first ? first.innerText.replace(/\\s+/g, ' ').slice(0, 220) : '',
      dirPath: document.getElementById('saved-pages-dirpath').textContent
    };
  })()`);
  result.ui.panel.pointsToOverrideDir = result.ui.panel.dirPath === DIAG_SAVED;

  // 点击第一项，验证新标签用 file:// 打开
  const before = guests.length;
  await wc.executeJavaScript("(document.querySelector('#saved-pages-list li.saved-page-item')||{}).click && document.querySelector('#saved-pages-list li.saved-page-item').click(); true");
  let guest = null;
  for (let i = 0; i < 60 && !guest; i++) {
    await wait(250);
    if (guests.length > before) guest = guests[guests.length - 1];
  }
  if (guest) {
    result.ui.opened = { guestCreated: true, url: guest.getURL() };
    result.ui.opened.load = await new Promise((resolve) => {
      const t = setTimeout(() => resolve('timeout'), 25000);
      guest.once('did-finish-load', () => { clearTimeout(t); resolve('did-finish-load'); });
      guest.once('did-fail-load', (_ev, code, desc) => { clearTimeout(t); resolve('did-fail-load ' + code + ' ' + desc); });
    });
    await wait(1500);
    try {
      const png = await guest.capturePage();
      const shot = path.join(app.getPath('userData'), 'opened.png');
      fs.writeFileSync(shot, png.toPNG());
      result.ui.opened.shot = shot;
      result.ui.opened.shotBytes = fs.statSync(shot).size;
    } catch (e) {
      result.ui.opened.shotErr = (e && e.message) || String(e);
    }

    // ---- 3. 真实保存链路：验证落点在存档目录 ----
    const beforeCount = fs.readdirSync(DIAG_SAVED).filter((n) => /\.mhtml$/i.test(n)).length;
    try {
      const saved = await wc.executeJavaScript(
        `window.electronAPI.savePage(${guest.id}, 'MHTML')`
      );
      result.save = {
        ok: !!(saved && saved.ok),
        path: saved && saved.path,
        error: saved && saved.error,
        dirIsOverride: !!(saved && saved.path && path.dirname(saved.path) === DIAG_SAVED),
        fileExists: !!(saved && saved.path && fs.existsSync(saved.path)),
        fileSize: saved && saved.path && fs.existsSync(saved.path) ? fs.statSync(saved.path).size : 0,
        mhtmlCountBefore: beforeCount,
        mhtmlCountAfter: fs.readdirSync(DIAG_SAVED).filter((n) => /\.mhtml$/i.test(n)).length
      };
    } catch (e) {
      result.save = { error: (e && e.message) || String(e) };
    }
  } else {
    result.ui.opened = { guestCreated: false };
  }

  clearTimeout(wd);
  finish(result, 0);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e) }, 1));
