'use strict';

/**
 * 诊断：WebDAV 多设备同步（Electron，真实 preload / 设置面板 / net.request）。
 *
 * 覆盖：
 *  1. safeStorage 加密保存应用密码：配置文件只有密文，状态 IPC 不回传密码
 *  2. Electron net.request 传输对本地假 WebDAV 服务器完成一次真实同步
 *  3. 设置面板填地址/用户名/密码 → 点「立即同步」→ 云端书签落到本地并刷新渲染层缓存
 *
 * 用法：electron --disable-gpu --no-sandbox diag-webdav-sync.js
 * 结果：%TEMP%/mb-webdav-sync-diag/result.json
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const OUT_DIR = path.join(os.tmpdir(), 'mb-webdav-sync-diag');
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const UD = path.join(OUT_DIR, 'userData');
const CLIPS = path.join(OUT_DIR, 'TextClips');
const ANNOS = path.join(OUT_DIR, 'Annotations');
const PROGRESS = path.join(OUT_DIR, 'ReadingProgress');
const WORDBOOK = path.join(OUT_DIR, 'WordBook');
const KB = path.join(OUT_DIR, 'KnowledgeBase');
for (const d of [UD, CLIPS, ANNOS, PROGRESS, WORDBOOK, KB]) fs.mkdirSync(d, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_READING_PROGRESS_DIR = PROGRESS;
process.env.MB_WORDBOOK_DIR = WORDBOOK;
process.env.MB_KB_DIR = KB;

const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
app.setPath('userData', UD);

const settingsStore = require('./settings-store');
const userStore = require('./user-store');
const webdavSync = require('./webdav-sync');

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };
function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? ' :: ' + d : ''));
  if (!ok) process.exitCode = 1;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 假 WebDAV 服务器 ----------
function startFakeWebdav() {
  const dirs = new Set(['/dav', '/dav/MiniBrowser', '/dav/MiniBrowser/clips', '/dav/MiniBrowser/annotations', '/dav/MiniBrowser/progress']);
  const files = new Map();
  const auth = 'Basic ' + Buffer.from('alice:app-pass-123', 'utf8').toString('base64');
  let seq = 0;
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== auth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dav"' });
      res.end('unauthorized');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const p = decodeURIComponent(req.url.split('?')[0]).replace(/\/+$/, '') || '/';
      if (req.method === 'MKCOL') {
        if (dirs.has(p)) { res.writeHead(405); res.end(); return; }
        dirs.add(p);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'PROPFIND') {
        if (!dirs.has(p)) { res.writeHead(404); res.end(); return; }
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end('<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"></d:multistatus>');
        return;
      }
      if (req.method === 'GET') {
        const f = files.get(p);
        if (!f) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: f.etag, 'Content-Length': f.buf.length });
        res.end(f.buf);
        return;
      }
      if (req.method === 'PUT') {
        const cur = files.get(p);
        if (req.headers['if-match'] !== undefined && (!cur || req.headers['if-match'] !== cur.etag)) {
          res.writeHead(412);
          res.end();
          return;
        }
        seq += 1;
        const etag = '"v' + seq + '"';
        files.set(p, { buf: Buffer.from(body), etag });
        res.writeHead(cur ? 200 : 201, { ETag: etag });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        files.delete(p);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, files, dirs, baseUrl: 'http://127.0.0.1:' + server.address().port + '/dav/MiniBrowser' });
    });
  });
}

app.whenReady().then(async () => {
  let win = null;
  let dav = null;
  try {
    dav = await startFakeWebdav();
    // 云端预置一份书签，验证"云端 → 本地"
    dav.files.set('/dav/MiniBrowser/bookmarks.json', {
      buf: Buffer.from(JSON.stringify({
        type: 'folder', title: '',
        children: [{ type: 'bookmark', title: '云端书签', url: 'https://cloud.example/' }]
      }), 'utf8'),
      etag: '"seed"'
    });

    settingsStore.setupSettingsIpc();
    userStore.setupUserStoreIpc();
    webdavSync.setupWebdavSync();
    ipcMain.on('mb-can-adjust-window-for-sidebar', (e) => { e.returnValue = false; });
    ipcMain.on('mb-adjust-window-for-sidebar-sync', (e) => { e.returnValue = null; });

    check('safeStorage 在当前环境可用（Windows DPAPI）', safeStorage.isEncryptionAvailable(), 'isEncryptionAvailable=' + safeStorage.isEncryptionAvailable());

    // ---- 1) 配置与密码保护 ----
    const setRes = webdavSync.setConfig({ url: dav.baseUrl, username: 'alice', password: 'app-pass-123', enabled: false });
    check('setConfig 保存地址/用户名/密码', setRes && setRes.ok && setRes.hasPassword === true, JSON.stringify(setRes && { ok: setRes.ok, hasPassword: setRes.hasPassword, error: setRes.error }));
    check('状态对象不包含密码字段', setRes && !('password' in setRes) && !('passEnc' in setRes), Object.keys(setRes || {}).join(','));
    const cfgRaw = fs.readFileSync(path.join(UD, 'webdav-sync.json'), 'utf8');
    check('配置文件只存密文，不出现明文密码', cfgRaw.indexOf('app-pass-123') === -1 && /"passEnc"\s*:/.test(cfgRaw), 'len=' + cfgRaw.length);
    const badEnable = webdavSync.setConfig({ url: 'ftp://bad', enabled: true });
    check('非法 WebDAV 地址被拒绝', badEnable && badEnable.ok === false && /http/.test(badEnable.error || ''), badEnable && badEnable.error);

    // ---- 2) 真实 Electron 传输：手动同步（禁用自动调度） ----
    const run = await webdavSync.runSync();
    check('runSync 经 Electron net.request 同步成功', run && run.ok, JSON.stringify(run && { ok: run.ok, error: run.error, errors: run.errors }));
    const localBm = userStore.readStore('bookmarks');
    const hasCloud = !!(localBm.data && JSON.stringify(localBm.data).indexOf('云端书签') >= 0);
    check('云端书签落到本地 userData/bookmarks.json', localBm.exists && hasCloud, JSON.stringify(localBm.data));
    check('证书/状态：lastAt 已记录', webdavSync.getStatus().lastAt > 0, webdavSync.getStatus().lastMessage);

    // ---- 3) 界面：设置面板 + 立即同步按钮 ----
    webdavSync.setConfig({ enabled: false });
    // 清空配置与本地书签，改由界面输入重新配置，走完整 UI 路径
    for (const f of ['webdav-sync.json', 'webdav-sync-state.json', 'bookmarks.json']) {
      try { fs.rmSync(path.join(UD, f), { force: true }); } catch (_) { /* ignore */ }
    }
    win = new BrowserWindow({
      width: 1200, height: 820, show: false,
      webPreferences: {
        webviewTag: true,
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
        additionalArguments: ['--mb-sidebar-sync']
      }
    });
    await win.loadFile(path.join(__dirname, 'index.html'));
    await wait(1200);
    const js = (code) => win.webContents.executeJavaScript(code);

    const hasApi = await js('!!(window.electronAPI && window.electronAPI.syncStatus && window.electronAPI.syncSet && window.electronAPI.syncRun)');
    check('preload 暴露 syncStatus / syncSet / syncRun', hasApi === true);
    const domOk = await js('!!(document.getElementById("set-sync-url") && document.getElementById("set-sync-user") && document.getElementById("set-sync-pass") && document.getElementById("set-sync-enabled") && document.getElementById("set-sync-now"))');
    check('设置面板包含云端同步控件', domOk === true);

    // 打开设置面板并通过 DOM 填值 + 点击「立即同步」
    await js('openSettingsPanel ? openSettingsPanel() : 0');
    await js('(function(){ document.getElementById("set-sync-url").value = ' + JSON.stringify(dav.baseUrl) + '; document.getElementById("set-sync-user").value = "alice"; document.getElementById("set-sync-pass").value = "app-pass-123"; return true; })()');
    await js('(function(){ document.getElementById("set-sync-now").click(); return true; })()');
    await wait(2500);

    const statusText = await js('(function(){ var e = document.getElementById("set-sync-last"); return e ? e.textContent : ""; })()');
    check('界面「立即同步」后状态栏更新', /已同步|已是最新|同步/.test(statusText), statusText);
    const passCleared = await js('document.getElementById("set-sync-pass").value === ""');
    check('保存后密码输入框清空', passCleared === true);
    const passPlaceholder = await js('document.getElementById("set-sync-pass").placeholder');
    check('密码框提示已保存', /已保存/.test(passPlaceholder), passPlaceholder);
    const toastText = await js('(function(){ var e = document.getElementById("toast"); return e ? e.textContent : ""; })()');
    check('同步完成有提示', /同步完成/.test(toastText), toastText);

    const barText = await js('(function(){ var b = document.getElementById("bookmarks-bar"); return b ? b.textContent : ""; })()');
    check('渲染层书签栏已刷新出云端书签', barText.indexOf('云端书签') >= 0, barText.slice(0, 120));
    const stored = JSON.parse(fs.readFileSync(path.join(UD, 'bookmarks.json'), 'utf8'));
    check('运行后配置文件已由界面写入', fs.existsSync(path.join(UD, 'webdav-sync.json')) && fs.existsSync(path.join(UD, 'webdav-sync-state.json')));
    check('本地书签文件与云端一致（含云端书签）', JSON.stringify(stored).indexOf('云端书签') >= 0);
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    try { webdavSync.setConfig({ enabled: false }); } catch (_) { /* ignore */ }
    result.pass = result.cases.length > 0 && result.cases.every((c) => c.ok) && !result.errors.length;
    try { fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8'); } catch (_) { /* ignore */ }
    console.log('\n结果：' + (result.pass ? '✔ 全部通过' : '✘ 有失败项'));
    console.log('详情：' + RESULT_FILE);
    if (win && !win.isDestroyed()) win.destroy();
    if (dav) { try { dav.server.close(); } catch (_) { /* ignore */ } }
    app.exit(process.exitCode || 0);
  }
});
