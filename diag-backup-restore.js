'use strict';

/**
 * 诊断：自动备份 ZIP 恢复（Electron，真实 index.html + 真实 IPC）。
 *
 * 覆盖：
 *  1. 设置面板备份区有「从备份恢复」按钮与说明；
 *  2. 选择框取消：不发确认、不改数据、不重启；
 *  3. 确认框取消：不写任何文件、不生成安全备份、不重启；
 *  4. 非备份文件：拒绝并提示，不弹确认、不改数据；
 *  5. 正常恢复：同名文件覆盖、备份后新增文件保留、未知条目忽略、
 *     恢复前生成 MiniBrowser-prerestore-*.zip 安全备份（含旧数据）、
 *     恢复后请求重启（app.relaunch / app.exit）；
 *  6. 安全备份写入失败：中止恢复，不覆盖当前数据、不重启。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe diag-backup-restore.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-backup-restore-diag-'));
const UD = path.join(ROOT, 'userData');
const CLIPS = path.join(ROOT, 'TextClips');
const NOTES = path.join(ROOT, 'Notes');
const ANNOS = path.join(ROOT, 'Annotations');
const PROGRESS = path.join(ROOT, 'ReadingProgress');
const WORDBOOK = path.join(ROOT, 'WordBook');
const KB = path.join(ROOT, 'KnowledgeBase');
const OUT = path.join(ROOT, 'backups');
for (const d of [UD, CLIPS, NOTES, ANNOS, PROGRESS, WORDBOOK, KB, OUT]) fs.mkdirSync(d, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_NOTES_DIR = NOTES;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_READING_PROGRESS_DIR = PROGRESS;
process.env.MB_WORDBOOK_DIR = WORDBOOK;
process.env.MB_KB_DIR = KB;

const { app, BrowserWindow, ipcMain } = require('electron');
const { dialog } = require('electron');
app.setPath('userData', UD);

const settingsStore = require('./settings-store');
const userStore = require('./user-store');
const autoBackup = require('./auto-backup');
const { writeZip } = require('./zip-writer');
const { readZip } = require('./zip-reader');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? '  OK   ' : '  FAIL ') + name + (ok ? '' : ' :: ' + detail));
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const listSafety = () => fs.readdirSync(OUT).filter((n) => autoBackup.PRERESTORE_RE.test(n));

function makeZip(file, bookmarksTitle) {
  const entries = new Map([
    ['bookmarks.json', Buffer.from(JSON.stringify({
      type: 'folder', title: '', children: [{ type: 'bookmark', title: bookmarksTitle, url: 'https://restored.example/' }]
    }))],
    ['history.json', Buffer.from(JSON.stringify([{ url: 'https://restored.example/', title: '还原历史', time: 1 }]))],
    ['ui-settings.json', Buffer.from(JSON.stringify({ homeUrl: 'https://restored.example/', searchEngine: 'baidu' }))],
    ['settings.json', Buffer.from(JSON.stringify({
      downloadDir: '', askWhereToSave: false, ffmpegPath: '',
      autoBackupEnabled: false, autoBackupDir: OUT, autoBackupIntervalDays: 30,
      autoBackupLastAt: 0, autoBackupLastFile: ''
    }))],
    ['KnowledgeBase/meta.json', Buffer.from(JSON.stringify({ version: 1, tags: ['还原标签'] }))],
    ['TextClips/20260101-120000-0-还原收藏.json', Buffer.from(JSON.stringify({ type: 'text-clip', schemaVersion: 1, text: '还原收藏', url: 'https://restored.example/', title: '还原收藏' }))],
    ['Notes/20260101-120000-abcdef.json', Buffer.from(JSON.stringify({ id: '20260101-120000-abcdef', title: '还原笔记', content: '# 还原' }))],
    ['Annotations/abcdef1234567890abcdef12.json', Buffer.from(JSON.stringify({ type: 'annotations-doc', schemaVersion: 1, items: [] }))],
    ['ReadingProgress/abcdef1234567890abcdef12.json', Buffer.from(JSON.stringify({ ratio: 0.6 }))],
    ['WordBook/wordbook.json', Buffer.from(JSON.stringify({ version: 1, words: [] }))],
    ['SavedPages/ignored.html', Buffer.from('<h1>ignored</h1>')]
  ]);
  fs.writeFileSync(file, writeZip(entries));
}

function seedCurrent() {
  fs.writeFileSync(path.join(UD, 'bookmarks.json'), JSON.stringify({ type: 'folder', title: '', children: [{ type: 'bookmark', title: '旧书签', url: 'https://old.example/' }] }));
  fs.writeFileSync(path.join(UD, 'history.json'), JSON.stringify([{ url: 'https://old.example/', title: '旧历史', time: 1 }]));
  fs.writeFileSync(path.join(UD, 'ui-settings.json'), JSON.stringify({ homeUrl: 'https://old.example/', searchEngine: 'bing' }));
  fs.writeFileSync(path.join(CLIPS, '20260101-000000-0-旧收藏.json'), JSON.stringify({ type: 'text-clip', text: '旧收藏' }));
  fs.writeFileSync(path.join(CLIPS, '20270101-000000-0-新增收藏.json'), JSON.stringify({ type: 'text-clip', text: '新增收藏' }));
  fs.writeFileSync(path.join(NOTES, '20260101-000000-aaaaaa.json'), JSON.stringify({ id: '20260101-000000-aaaaaa', title: '旧笔记' }));
  fs.writeFileSync(path.join(ANNOS, 'aaaaaaaaaaaaaaaaaaaaaaaa.json'), JSON.stringify({ type: 'annotations-doc', items: [] }));
  fs.writeFileSync(path.join(PROGRESS, 'bbbbbbbbbbbbbbbbbbbbbbbb.json'), JSON.stringify({ ratio: 0.1 }));
  fs.writeFileSync(path.join(WORDBOOK, 'wordbook.json'), JSON.stringify({ version: 1, words: [{ word: 'old' }] }));
  fs.writeFileSync(path.join(KB, 'meta.json'), JSON.stringify({ version: 1, tags: ['旧标签'] }));
}

async function main() {
  settingsStore.setupSettingsIpc();
  userStore.setupUserStoreIpc();
  autoBackup.setupAutoBackup();
  settingsStore.setSetting('autoBackupDir', OUT);
  settingsStore.setSetting('autoBackupEnabled', false);
  seedCurrent();

  const zipGood = path.join(OUT, 'MiniBrowser-backup-20260101-120000.zip');
  makeZip(zipGood, '还原书签');
  const zipSecond = path.join(OUT, 'MiniBrowser-backup-20260102-120000.zip');
  makeZip(zipSecond, '不应生效的书签');
  const badFile = path.join(ROOT, 'not-a-backup.zip');
  fs.writeFileSync(badFile, 'this is not a zip');

  // 诊断里拦截原生对话框与重启，避免阻塞或真的退出
  let pickerResult = [];
  const pickerCalls = [];
  dialog.showOpenDialogSync = (...args) => {
    pickerCalls.push(args);
    return pickerResult;
  };
  let boxChoice = 1;
  const boxCalls = [];
  dialog.showMessageBoxSync = (...args) => {
    boxCalls.push(args);
    return boxChoice;
  };
  const origExit = app.exit.bind(app);
  let relaunchCount = 0;
  const exitCodes = [];
  app.relaunch = () => { relaunchCount += 1; };
  app.exit = (code) => { exitCodes.push(code); };

  // preload 以 --mb-sidebar-sync 判定正式窗口会走 sendSync；诊断窗口补齐侧栏同步 stub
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
  const js = (code) => win.webContents.executeJavaScript(code);
  const clickRestore = async () => { await js("document.getElementById('set-backup-restore').click(); true"); };

  try {
    await win.loadFile(path.join(__dirname, 'index.html'));
    await wait(1200);
    await js("document.getElementById('settings').click(); true");
    await wait(300);

    const ui = await js(`(function(){
      var btn = document.getElementById('set-backup-restore');
      var panel = document.getElementById('settings-panel');
      return {
        panelOpen: !panel.classList.contains('hidden'),
        btn: !!btn,
        btnText: btn ? btn.textContent : '',
        api: !!(window.electronAPI && window.electronAPI.backupRestore),
        note: Array.from(panel.querySelectorAll('.settings-note')).map(function(n){ return n.textContent; }).join('|')
      };
    })()`);
    check('设置面板已打开且存在「从备份恢复」按钮',
      ui.panelOpen === true && ui.btn === true && /备份/.test(ui.btnText) && ui.api === true,
      JSON.stringify(ui));
    check('备份说明已改为可从 ZIP 恢复（不再提示手动解压）',
      ui.note.indexOf('从 ZIP 备份恢复') >= 0 && ui.note.indexOf('恢复时手动解压') < 0,
      ui.note);

    // A: 选择框取消
    pickerResult = [];
    await clickRestore();
    await wait(250);
    check('选择框取消：弹出选择框但不发确认、不改数据、不重启',
      pickerCalls.length === 1 && boxCalls.length === 0 && relaunchCount === 0 &&
      readJson(path.join(UD, 'bookmarks.json')).children[0].title === '旧书签',
      JSON.stringify({ pickerCalls: pickerCalls.length, boxCalls: boxCalls.length }));
    const pickOpts = pickerCalls[0] && pickerCalls[0][1];
    check('选择框限定 ZIP 且默认定位到备份目录',
      !!(pickOpts && pickOpts.defaultPath === OUT &&
        Array.isArray(pickOpts.filters) && pickOpts.filters[0].extensions.indexOf('zip') >= 0),
      JSON.stringify(pickOpts));

    // B: 确认框取消
    pickerResult = [zipGood];
    boxChoice = 1;
    await clickRestore();
    await wait(250);
    const boxOpts = boxCalls[0] && boxCalls[0][1];
    check('确认框展示备份文件与数据集摘要（含忽略条目/安全备份说明）',
      boxCalls.length === 1 && !!boxOpts &&
      /MiniBrowser-backup-20260101-120000\.zip/.test(boxOpts.detail) &&
      boxOpts.detail.indexOf('书签') >= 0 && boxOpts.detail.indexOf('笔记') >= 0 &&
      boxOpts.detail.indexOf('已忽略 1 个') >= 0 &&
      boxOpts.detail.indexOf(OUT) >= 0 &&
      boxOpts.buttons[0] === '恢复并重启' && boxOpts.defaultId === 1,
      JSON.stringify(boxOpts));
    check('确认框取消：不改数据、不生成安全备份、不重启',
      readJson(path.join(UD, 'bookmarks.json')).children[0].title === '旧书签' &&
      listSafety().length === 0 && relaunchCount === 0,
      JSON.stringify({ safety: listSafety(), relaunch: relaunchCount }));

    // C: 非备份文件
    pickerResult = [badFile];
    boxChoice = 0;
    await clickRestore();
    await wait(300);
    const toastBad = await js("document.getElementById('toast').textContent");
    check('非备份 ZIP：拒绝并提示，不弹确认、不写文件、不重启',
      /恢复失败/.test(toastBad) && /读取备份 ZIP 失败/.test(toastBad) &&
      boxCalls.length === 1 && relaunchCount === 0 &&
      readJson(path.join(UD, 'bookmarks.json')).children[0].title === '旧书签',
      JSON.stringify({ toast: toastBad, boxCalls: boxCalls.length }));

    // D: 正常恢复
    pickerResult = [zipGood];
    boxChoice = 0;
    await clickRestore();
    await wait(600);
    const toastGood = await js("document.getElementById('toast').textContent");
    const restored = {
      bookmarks: readJson(path.join(UD, 'bookmarks.json')).children[0].title,
      history: readJson(path.join(UD, 'history.json'))[0].url,
      ui: readJson(path.join(UD, 'ui-settings.json')).homeUrl,
      settingsInterval: readJson(settingsStore.settingsFile()).autoBackupIntervalDays,
      kbTags: readJson(path.join(KB, 'meta.json')).tags,
      clipRestored: fs.existsSync(path.join(CLIPS, '20260101-120000-0-还原收藏.json')),
      clipOld: fs.existsSync(path.join(CLIPS, '20260101-000000-0-旧收藏.json')),
      clipNewer: fs.existsSync(path.join(CLIPS, '20270101-000000-0-新增收藏.json')),
      noteRestored: fs.existsSync(path.join(NOTES, '20260101-120000-abcdef.json')),
      noteOld: fs.existsSync(path.join(NOTES, '20260101-000000-aaaaaa.json')),
      annoRestored: readJson(path.join(ANNOS, 'abcdef1234567890abcdef12.json')).type === 'annotations-doc',
      progressRestored: readJson(path.join(PROGRESS, 'abcdef1234567890abcdef12.json')).ratio === 0.6,
      wordbookRestored: readJson(path.join(WORDBOOK, 'wordbook.json')).words.length === 0
    };
    check('恢复覆盖同名数据文件（书签/历史/界面设置/设置/知识库/单词本等）',
      restored.bookmarks === '还原书签' && restored.history === 'https://restored.example/' &&
      restored.ui === 'https://restored.example/' && restored.settingsInterval === 30 &&
      restored.kbTags[0] === '还原标签' && restored.annoRestored && restored.progressRestored &&
      restored.wordbookRestored && restored.noteRestored,
      JSON.stringify(restored));
    check('恢复保留备份之后新增的文件（与手动解压一致，不删除）',
      restored.clipOld === true && restored.clipNewer === true && restored.noteOld === true,
      JSON.stringify(restored));
    const safety = listSafety();
    let safetyOk = false;
    let safetyDetail = '';
    if (safety.length === 1) {
      try {
        const z = readZip(fs.readFileSync(path.join(OUT, safety[0])));
        const bm = JSON.parse(z.entries.get('bookmarks.json').toString('utf8'));
        safetyOk = bm.children[0].title === '旧书签' &&
          z.entries.has('TextClips/20260101-000000-0-旧收藏.json') &&
          z.entries.has('TextClips/20270101-000000-0-新增收藏.json');
        safetyDetail = 'files=' + z.entries.size;
      } catch (e) { safetyDetail = String(e && e.message || e); }
    }
    check('恢复前生成安全备份（含旧书签与旧收藏），放在备份目录',
      safety.length === 1 && safetyOk, JSON.stringify({ safety, safetyDetail }));
    check('恢复成功后提示并请求重启应用（app.relaunch + app.exit(0)）',
      /已从备份恢复/.test(toastGood) && /即将重启/.test(toastGood) &&
      relaunchCount === 1 && exitCodes.length === 1 && exitCodes[0] === 0,
      JSON.stringify({ toast: toastGood, relaunchCount, exitCodes }));
    const btnEnabled = await js("!document.getElementById('set-backup-restore').disabled");
    check('恢复后按钮恢复可用', btnEnabled === true, String(btnEnabled));

    // E: 安全备份写入失败 → 中止恢复，不覆盖当前数据
    const badDir = path.join(ROOT, 'not-a-dir');
    fs.writeFileSync(badDir, 'x');
    settingsStore.setSetting('autoBackupDir', badDir);
    pickerResult = [zipSecond];
    boxChoice = 0;
    const boxBefore = boxCalls.length;
    await clickRestore();
    await wait(400);
    const toastFail = await js("document.getElementById('toast').textContent");
    check('安全备份失败：中止恢复并提示，当前数据未被覆盖、不重启',
      boxCalls.length === boxBefore + 1 && /恢复失败/.test(toastFail) &&
      /保存当前数据失败/.test(toastFail) &&
      readJson(path.join(UD, 'bookmarks.json')).children[0].title === '还原书签' &&
      relaunchCount === 1 && listSafety().length === 1,
      JSON.stringify({ toast: toastFail, relaunchCount, safety: listSafety() }));
  } catch (e) {
    check('诊断过程未抛异常', false, (e && e.stack) || String(e));
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
    console.log(failed.length ? 'RESULT: FAIL' : 'RESULT: ALL PASS');
    try { win.destroy(); } catch (_) { /* ignore */ }
    origExit(failed.length ? 1 : 0);
  }
}

app.whenReady().then(main).catch((e) => {
  console.error((e && e.stack) || e);
  app.exit(1);
});
