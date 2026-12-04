'use strict';
/**
 * 端到端诊断：「已保存页面」删除功能。
 *
 * 1. 在独立临时目录构造样本：完整网页(HTML+资源目录) / 单文件 MHTML / 非存档文件 / 子目录文件
 * 2. 加载真实 index.html，确认面板每项出现「删除」按钮
 * 3. 经真实 IPC 桥接删除，验证主文件与同名 _files/ 都进入回收站（原路径消失）
 * 4. 验证安全边界：非存档扩展名 / 子目录 / 目录本身 / 存档目录外的路径一律拒绝
 *
 * 注意：本诊断会真实调用 shell.trashItem，但只操作自己刚创建的临时文件。
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe diag-saved-delete.js
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.setPath('userData', path.join(os.tmpdir(), 'mb-delete-diag-' + process.pid));
const OUT = path.join(app.getPath('userData'), 'result.json');
const DIR = path.join(os.tmpdir(), 'mb-delete-seeds-' + process.pid);
process.env.MB_SAVED_PAGES_DIR = DIR;

function finish(o, code) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) {}
  setTimeout(() => app.exit(code || 0), 300);
}
const wd = setTimeout(() => finish({ watchdog: true }, 5), 120000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => { try { fs.statSync(p); return true; } catch (_) { return false; } };

function seed() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, 'page.html'), '<!-- saved from url=(0010)https://a.com --><h1>page</h1>');
  fs.mkdirSync(path.join(DIR, 'page_files'));
  fs.writeFileSync(path.join(DIR, 'page_files', 'style.css'), 'body{color:red}');
  fs.writeFileSync(path.join(DIR, 'single.mhtml'), 'Snapshot-Content-Location: https://b.com\r\n\r\nbody');
  fs.writeFileSync(path.join(DIR, 'note.txt'), 'not an archive');
  fs.mkdirSync(path.join(DIR, 'nested'));
  fs.writeFileSync(path.join(DIR, 'nested', 'inner.html'), '<h1>inner</h1>');
}

async function main() {
  const out = { ui: {}, remove: {}, rejected: {} };
  seed();

  const savedPages = require('./saved-pages');
  savedPages.setupSavedPages();

  const win = new BrowserWindow({
    width: 1100, height: 760, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false
    }
  });
  const wc = win.webContents;
  await wc.loadURL('file:///' + path.join(__dirname, 'index.html').replace(/\\/g, '/'));
  await wait(1800);
  out.ui.apiReady = await wc.executeJavaScript(
    '!!(window.electronAPI && window.electronAPI.deleteSavedPage)'
  );
  await wc.executeJavaScript("document.getElementById('saved-pages').click(); true");
  await wait(2000);
  out.ui.buttons = await wc.executeJavaScript(`(function () {
    var items = document.querySelectorAll('#saved-pages-list li.saved-page-item');
    return {
      itemCount: items.length,
      deleteButtons: items.length ? items[0].querySelectorAll('.sp-delete').length : 0,
      labels: items.length ? Array.from(items[0].querySelectorAll('.sp-actions button')).map(b => b.textContent) : []
    };
  })()`);

  try {
    const png = await wc.capturePage();
    const shot = path.join(app.getPath('userData'), 'panel.png');
    fs.writeFileSync(shot, png.toPNG());
    out.ui.shot = shot;
  } catch (e) { out.ui.shotErr = String(e && e.message || e); }

  // 通过真实 IPC 桥接删除（不经 UI 的 confirm，避免无头环境阻塞）
  const call = async (p) => wc.executeJavaScript(
    `window.electronAPI.deleteSavedPage(${JSON.stringify(p)})`
  );

  out.remove.html = await call(path.join(DIR, 'page.html'));
  out.remove.html.afterFile = exists(path.join(DIR, 'page.html'));
  out.remove.html.afterResourceDir = exists(path.join(DIR, 'page_files'));

  out.remove.mhtml = await call(path.join(DIR, 'single.mhtml'));
  out.remove.mhtml.afterFile = exists(path.join(DIR, 'single.mhtml'));

  // 安全边界：这些都必须被拒绝，且目标必须仍然存在
  const badTargets = {
    wrongExtension: path.join(DIR, 'note.txt'),
    subDirectoryFile: path.join(DIR, 'nested', 'inner.html'),
    directoryItself: DIR,
    outsideDir: 'C:/Windows/win.ini'
  };
  for (const [key, target] of Object.entries(badTargets)) {
    const r = await call(target);
    out.rejected[key] = {
      refused: !!(r && r.ok === false),
      error: r && r.error,
      stillExists: exists(target)
    };
  }

  clearTimeout(wd);
  finish(out, 0);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e) }, 1));
