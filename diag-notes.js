'use strict';

/**
 * 诊断：笔记面板 UI + IPC 端到端验证（需 Electron 运行）。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-notes.js
 *
 * 用临时 Notes 目录 + 临时 HTML（只保留工具栏锚点）加载真实 preload.js，
 * 重点回归「新建笔记 → 输入 → 保存」链路，包括：
 *   - 空笔记点保存要有提示（不能静默）
 *   - 手动保存必须真正落盘
 *   - 打开旧笔记后立刻点「新建」（保存未完成）不得把新笔记覆盖回旧笔记
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const isElectron = process.argv.includes('--electron') || process.versions.electron;
if (!isElectron) {
  console.log('此诊断需在 Electron 中运行：electron --disable-gpu --no-sandbox diag-notes.js');
  process.exit(0);
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-notes-diag-'));
const NOTES = path.join(ROOT, 'Notes');
fs.mkdirSync(NOTES, { recursive: true });
process.env.MB_NOTES_DIR = NOTES;
process.env.MB_TEXT_CLIPS_DIR = path.join(ROOT, 'TextClips');
process.env.MB_ANNOTATIONS_DIR = path.join(ROOT, 'Annotations');
process.env.MB_KB_DIR = path.join(ROOT, 'KnowledgeBase');
process.env.MB_USER_DATA_DIR = path.join(ROOT, 'userData');

const HTML = path.join(ROOT, 'host.html');
// preload 注入的脚本用相对路径（notes-ui.js 等），需靠 base 指向应用目录
const BASE = require('node:url').pathToFileURL(__dirname + path.sep).href;
fs.writeFileSync(HTML,
  '<!doctype html><html><head><meta charset="utf-8"><base href="' + BASE + '"></head><body>' +
  '<div class="toolbar"><div class="extra-buttons"><button id="text-clips"></button></div></div>' +
  '</body></html>');

const { app, BrowserWindow, ipcMain } = require('electron');
app.setPath('userData', process.env.MB_USER_DATA_DIR);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? '  OK  ' : '  FAIL ') + name + (detail && !ok ? ': ' + detail : ''));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(win, expr, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 4000);
  while (Date.now() < deadline) {
    try {
      const v = await win.webContents.executeJavaScript(expr);
      if (v) return v;
    } catch (_) { /* 页面尚未就绪 */ }
    await sleep(80);
  }
  return null;
}

function noteFiles() {
  try {
    return fs.readdirSync(NOTES).filter((f) => /\.json$/.test(f));
  } catch (_) {
    return [];
  }
}

function readNote(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(NOTES, file), 'utf8'));
  } catch (_) {
    return null;
  }
}

app.whenReady().then(async () => {
  require('./notes').setupNotes();
  // 其它预注入 UI 会询问智能体会话列表 / Markdown 渲染，给最小实现避免噪音
  ipcMain.handle('mb-agent-sessions-list', () => []);
  ipcMain.handle('mb-agent-render-markdown', (_e, src) => '<p>stub:' + String(src || '').slice(0, 20) + '</p>');

  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) console.log('  [renderer] ' + msg);
  });

  try {
    await win.loadFile(HTML);

    const injected = await waitFor(win, "!!document.getElementById('mb-notes-btn')", 4000);
    check('工具栏注入笔记入口按钮', !!injected);

    await win.webContents.executeJavaScript("document.getElementById('mb-notes-btn').click(); true");
    const opened = await waitFor(win,
      "(()=>{const p=document.getElementById('mb-notes-panel');return p && !p.classList.contains('hidden');})()", 4000);
    check('点击按钮打开笔记面板', !!opened);

    const emptyHint = await win.webContents.executeJavaScript(
      "(document.querySelector('#mb-notes-panel .nt-empty')||{}).textContent||''");
    check('空库时给出「还没有笔记」提示', /还没有笔记/.test(String(emptyHint)), String(emptyHint));

    // ---- 回归 1：空笔记点保存必须有反馈 ----
    await win.webContents.executeJavaScript(
      "document.querySelector('#mb-notes-panel [data-act=\"new\"]').click(); true");
    const editor = await waitFor(win, "!!document.getElementById('mb-notes-content')", 3000);
    check('点「新建」进入编辑器', !!editor);

    await win.webContents.executeJavaScript(
      "document.querySelector('#mb-notes-panel [data-act=\"save\"]').click(); true");
    await sleep(300);
    const emptyStatus = await win.webContents.executeJavaScript(
      "(document.getElementById('mb-notes-status')||{}).textContent||''");
    check('空笔记点保存给出提示（不再静默）', /内容为空/.test(String(emptyStatus)), String(emptyStatus));
    check('空笔记点保存不会写出文件', noteFiles().length === 0, JSON.stringify(noteFiles()));

    // ---- 回归 2：手动保存必须真正落盘 ----
    await win.webContents.executeJavaScript(
      "(()=>{const t=document.getElementById('mb-notes-title');t.value='第一条笔记';t.dispatchEvent(new Event('input',{bubbles:true}));" +
      "const c=document.getElementById('mb-notes-content');c.value='正文内容 A';c.dispatchEvent(new Event('input',{bubbles:true}));" +
      "const nb=document.getElementById('mb-notes-notebook');nb.value='读书';nb.dispatchEvent(new Event('input',{bubbles:true}));" +
      "const tg=document.getElementById('mb-notes-tags');tg.value='测试, 地理';tg.dispatchEvent(new Event('input',{bubbles:true}));" +
      "document.querySelector('#mb-notes-panel [data-act=\"save\"]').click();return true;})()");
    const savedStatus = await waitFor(win,
      "(document.getElementById('mb-notes-status')||{}).textContent==='已保存'", 3000);
    check('点保存后状态显示「已保存」', !!savedStatus);
    check('保存后 Notes 目录出现 1 个文件', noteFiles().length === 1, JSON.stringify(noteFiles()));
    const first = noteFiles()[0] ? readNote(noteFiles()[0]) : null;
    check('落盘内容正确（标题/正文/笔记本/标签）',
      !!first && first.title === '第一条笔记' && first.content === '正文内容 A' &&
      first.notebook === '读书' && Array.isArray(first.tags) && first.tags.includes('测试') && first.tags.includes('地理'),
      JSON.stringify(first));
    check('保存后出现「删除」按钮',
      !!(await win.webContents.executeJavaScript("!!document.getElementById('mb-notes-del')")));

    // 自动保存不得重复创建
    await sleep(1600);
    check('自动保存不会重复创建笔记', noteFiles().length === 1, JSON.stringify(noteFiles()));

    // ---- 回归 3：竞态（旧笔记保存未完成时点新建）----
    await win.webContents.executeJavaScript(
      "(()=>{const c=document.getElementById('mb-notes-content');c.value='正文内容 A（已修改）';c.dispatchEvent(new Event('input',{bubbles:true}));" +
      "document.querySelector('#mb-notes-panel [data-act=\"new\"]').click();return true;})()");
    const freshEditor = await waitFor(win,
      "(()=>{const t=document.getElementById('mb-notes-title');return t && t.value==='' ? 'empty' : '';})()", 4000);
    check('保存未完成时点「新建」仍能进入空白编辑器', freshEditor === 'empty', String(freshEditor));

    await win.webContents.executeJavaScript(
      "(()=>{const t=document.getElementById('mb-notes-title');t.value='第二条笔记';t.dispatchEvent(new Event('input',{bubbles:true}));" +
      "const c=document.getElementById('mb-notes-content');c.value='正文内容 B';c.dispatchEvent(new Event('input',{bubbles:true}));" +
      "document.querySelector('#mb-notes-panel [data-act=\"save\"]').click();return true;})()");
    const two = await (async () => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (noteFiles().length === 2) return true;
        await sleep(100);
      }
      return false;
    })();
    check('新建的第二条笔记真正落盘（未被旧笔记覆盖）', two, JSON.stringify(noteFiles()));

    const notes = noteFiles().map(readNote).filter(Boolean);
    const n2 = notes.find((n) => n.title === '第二条笔记');
    const n1 = notes.find((n) => n.title === '第一条笔记');
    check('第二条笔记内容正确', !!n2 && n2.content === '正文内容 B', JSON.stringify(n2));
    check('旧笔记的改动没有丢', !!n1 && n1.content === '正文内容 A（已修改）', JSON.stringify(n1));

    // ---- 列表 / 检索 / 预览 ----
    await win.webContents.executeJavaScript(
      "document.querySelector('#mb-notes-panel [data-act=\"back\"]').click(); true");
    const listCount = await waitFor(win, "document.querySelectorAll('#mb-notes-panel .nt-item').length", 4000);
    check('返回列表显示 2 条笔记', listCount === 2, String(listCount));

    await win.webContents.executeJavaScript(
      "(()=>{const s=document.getElementById('mb-notes-search');s.value='第二条';s.dispatchEvent(new Event('input',{bubbles:true}));return true;})()");
    const searched = await waitFor(win,
      "document.querySelectorAll('#mb-notes-panel .nt-item').length === 1", 3000);
    check('搜索「第二条」收敛到 1 条', !!searched);

    await win.webContents.executeJavaScript(
      "document.querySelector('#mb-notes-panel .nt-item').click(); true");
    await waitFor(win, "!!document.getElementById('mb-notes-content')", 3000);
    await win.webContents.executeJavaScript(
      "document.querySelector('#mb-notes-panel [data-act=\"preview\"]').click(); true");
    const preview = await waitFor(win,
      "(document.getElementById('mb-notes-preview')||{}).textContent||''", 3000);
    check('预览走主进程 Markdown 渲染', /stub:/.test(String(preview)), String(preview));
  } catch (e) {
    check('诊断脚本执行', false, (e && e.stack) || String(e));
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过');
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  app.exit(failed.length ? 1 : 0);
});
