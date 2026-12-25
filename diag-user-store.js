'use strict';

/**
 * 诊断：第一阶段文件存储 + 自动备份（Electron，真实 index.html）。
 *
 * 覆盖：
 *  1. 旧 localStorage（mb_bookmarks / mb_history / mb_settings）首次迁移到
 *     userData/bookmarks.json、history.json、ui-settings.json，并删除旧键；
 *  2. 外壳深浅首帧套用（跟随系统 prefers-color-scheme）；界面设置修改写回文件；
 *  3. 历史记录经防抖写盘到 history.json；
 *  4. 设置面板自动备份区域：状态读取、立即备份生成 ZIP、ZIP 内含书签/历史/设置文件。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-user-store.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-user-store-diag-'));
const UD = path.join(ROOT, 'userData');
const CLIPS = path.join(ROOT, 'TextClips');
const ANNOS = path.join(ROOT, 'Annotations');
const PROGRESS = path.join(ROOT, 'ReadingProgress');
const KB = path.join(ROOT, 'KnowledgeBase');
const OUT = path.join(ROOT, 'backups');
for (const d of [UD, CLIPS, ANNOS, PROGRESS, KB, OUT]) fs.mkdirSync(d, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_READING_PROGRESS_DIR = PROGRESS;
process.env.MB_KB_DIR = KB;

const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
app.setPath('userData', UD);

const settingsStore = require('./settings-store');
const userStore = require('./user-store');
const autoBackup = require('./auto-backup');
const { readZip } = require('./zip-reader');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? '  OK   ' : '  FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function main() {
  // 外壳深浅只跟随系统主题：固定为浅色，首帧断言才确定。
  nativeTheme.themeSource = 'light';
  settingsStore.setupSettingsIpc();
  userStore.setupUserStoreIpc();
  autoBackup.setupAutoBackup();
  // preload 以 --mb-sidebar-sync 判定正式窗口会走 sendSync；诊断窗口需要补齐侧栏同步 stub
  ipcMain.on('mb-can-adjust-window-for-sidebar', (e) => { e.returnValue = false; });
  ipcMain.on('mb-adjust-window-for-sidebar-sync', (e) => { e.returnValue = null; });

  const win = new BrowserWindow({
    width: 1200, height: 820, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: ['--mb-sidebar-sync']
    }
  });
  win.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2 && !/Security Warning/.test(msg)) console.log('  [renderer] ' + msg);
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  try {
    await win.loadFile(path.join(__dirname, 'index.html'));
    await wait(1200);
    // 首次加载可能已因默认页面导航写出历史/设置文件；清掉后模拟「旧版本只有 localStorage」的升级现场
    for (const f of ['bookmarks.json', 'history.json', 'ui-settings.json']) {
      try { fs.rmSync(path.join(UD, f), { force: true }); } catch (_) { /* ignore */ }
    }

    // 写入旧版 localStorage 数据，然后重载触发迁移
    await js(`(function(){
      localStorage.setItem('mb_bookmarks', JSON.stringify({
        type: 'folder', title: '',
        children: [{ type: 'bookmark', title: '迁移书签', url: 'https://legacy.example/' }]
      }));
      localStorage.setItem('mb_history', JSON.stringify([
        { url: 'https://legacy.example/h', title: '旧历史', time: 123456 }
      ]));
      localStorage.setItem('mb_settings', JSON.stringify({
        theme: 'dark', homeUrl: 'https://legacy.example', searchEngine: 'google',
        restoreSession: false, openLinksInNewTab: true, zoomLevels: {}
      }));
      return true;
    })()`);
    win.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await wait(1200);

    // 触发懒加载迁移（书签启动时渲染；历史与设置在调用时迁移）
    await js('(function(){ getBookmarks(); getHistory(); getSettings(); return true; })()');
    await wait(300);

    const files = {
      bookmarks: path.join(UD, 'bookmarks.json'),
      history: path.join(UD, 'history.json'),
      settings: path.join(UD, 'ui-settings.json')
    };
    check('迁移生成 bookmarks.json', fs.existsSync(files.bookmarks));
    check('迁移生成 history.json', fs.existsSync(files.history));
    check('迁移生成 ui-settings.json', fs.existsSync(files.settings));

    const bmData = fs.existsSync(files.bookmarks) ? JSON.parse(fs.readFileSync(files.bookmarks, 'utf8')) : null;
    check('书签内容迁移正确',
      !!(bmData && bmData.children && bmData.children[0] && bmData.children[0].title === '迁移书签'),
      JSON.stringify(bmData));
    const histData = fs.existsSync(files.history) ? JSON.parse(fs.readFileSync(files.history, 'utf8')) : null;
    check('历史内容迁移正确',
      !!(Array.isArray(histData) && histData.some((x) => x && x.url === 'https://legacy.example/h')),
      JSON.stringify(histData));
    const uiData = fs.existsSync(files.settings) ? JSON.parse(fs.readFileSync(files.settings, 'utf8')) : null;
    check('界面设置迁移正确',
      !!(uiData && uiData.homeUrl === 'https://legacy.example' && uiData.searchEngine === 'google'),
      JSON.stringify(uiData));

    const legacyLeft = await js(`(function(){
      return {
        bm: localStorage.getItem('mb_bookmarks'),
        hist: localStorage.getItem('mb_history'),
        settings: localStorage.getItem('mb_settings')
      };
    })()`);
    check('迁移后旧 localStorage 键已清理',
      !legacyLeft.bm && !legacyLeft.hist && !legacyLeft.settings, JSON.stringify(legacyLeft));

    const themeNow = await js('document.documentElement.dataset.theme');
    check('外壳深浅首帧跟随系统（诊断固定浅色）', themeNow === 'light', String(themeNow));
    const themeSelGone = await js("!document.getElementById('set-theme')");
    check('设置面板已移除外观主题下拉框', themeSelGone === true, String(themeSelGone));

    // 历史记录防抖写盘
    await js("addHistory('https://new.example/p', '新页面'); true");
    await wait(500);
    const histAfter = JSON.parse(fs.readFileSync(files.history, 'utf8'));
    check('addHistory 经防抖写回 history.json',
      histAfter[0] && histAfter[0].url === 'https://new.example/p' && histAfter[0].title === '新页面',
      JSON.stringify(histAfter[0]));

    // 打开设置面板，修改搜索引擎并验证写回文件（外观主题已移除，改用其余设置项）
    await js("document.getElementById('settings').click(); true");
    await wait(300);
    const panelOpen = await js("!document.getElementById('settings-panel').classList.contains('hidden')");
    check('设置面板可打开', panelOpen === true, String(panelOpen));
    await js(`(function(){
      var sel = document.getElementById('set-engine');
      sel.value = 'baidu';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await wait(200);
    const uiAfter = JSON.parse(fs.readFileSync(files.settings, 'utf8'));
    check('界面设置修改写回 ui-settings.json', uiAfter.searchEngine === 'baidu', JSON.stringify(uiAfter.searchEngine));
    check('旧版本 theme 字段保存时被清理', !('theme' in uiAfter), JSON.stringify(uiAfter.theme));

    // 历史记录里可能混入导航条目，但旧数据迁移项应仍存在且未被覆盖
    const histNow = JSON.parse(fs.readFileSync(files.history, 'utf8'));
    check('迁移后的历史条目未被后续导航覆盖',
      histNow.some((x) => x && x.url === 'https://legacy.example/h'), JSON.stringify(histNow.map((x) => x && x.url)));

    // 自动备份：配置目录并点击「立即备份」
    const cfg = await js(`window.electronAPI.backupSet({ enabled: true, dir: ${JSON.stringify(OUT)}, intervalDays: 7 })`);
    check('backupSet 保存配置成功', !!(cfg && cfg.ok && cfg.enabled && cfg.dir === OUT), JSON.stringify(cfg));
    // 直接调用 API 不会经过面板回调，手动刷新一次状态（真实操作会由 saveBackupConfig 自动刷新）
    await js('loadBackupStatus(); true');
    await wait(300);
    const uiState = await js(`(function(){
      var dir = document.getElementById('set-backup-dir');
      var last = document.getElementById('set-backup-last');
      var enabled = document.getElementById('set-backup-enabled');
      return {
        enabled: enabled ? enabled.checked : null,
        dir: dir ? dir.textContent : '',
        last: last ? last.textContent : ''
      };
    })()`);
    check('备份 UI 状态与配置同步',
      uiState.enabled === true && uiState.dir === OUT,
      JSON.stringify(uiState));

    await js("document.getElementById('set-backup-now').click(); true");
    await wait(900);
    const zips = fs.readdirSync(OUT).filter((n) => autoBackup.BACKUP_RE.test(n)).sort();
    check('立即备份生成 ZIP 文件', zips.length >= 1, JSON.stringify(zips));
    const lastLabel = await js("document.getElementById('set-backup-last').textContent");
    check('备份完成后 UI 显示上次备份时间', lastLabel && lastLabel !== '尚未备份', String(lastLabel));
    if (zips.length) {
      // 开启自动备份后可能已自动生成过一份，取最新的一份验证内容
      const zipData = readZip(fs.readFileSync(path.join(OUT, zips[zips.length - 1])));
      const names = Array.from(zipData.entries.keys());
      check('备份 ZIP 含书签/历史/界面设置文件',
        names.includes('bookmarks.json') && names.includes('history.json') && names.includes('ui-settings.json'),
        names.join(','));
      const zipBookmarks = zipData.entries.get('bookmarks.json');
      check('备份 ZIP 内容与当前文件一致',
        !!zipBookmarks && zipBookmarks.toString('utf8') === fs.readFileSync(files.bookmarks, 'utf8'));
    }
  } catch (e) {
    check('诊断过程未抛异常', false, (e && e.stack) || String(e));
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
    console.log(failed.length ? 'RESULT: FAIL' : 'RESULT: ALL PASS');
    try { win.destroy(); } catch (_) { /* ignore */ }
    app.exit(failed.length ? 1 : 0);
  }
}

app.whenReady().then(main).catch((e) => {
  console.error(e && e.stack || e);
  app.exit(1);
});
