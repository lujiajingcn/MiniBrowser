'use strict';

/**
 * 诊断：个人知识库 UI + IPC 端到端验证（需 Electron 运行）。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-knowledge-base.js
 *
 * 用临时素材目录 + 临时 HTML（只保留工具栏和「文字收藏」按钮）加载真实
 * preload.js，确认：按钮注入 → 打开面板 → 列出来源数据 → 搜索 → 详情 →
 * 保存笔记/标签 整条链路可用。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const isElectron = process.argv.includes('--electron') || process.versions.electron;
if (!isElectron) {
  console.log('此诊断需在 Electron 中运行：electron --disable-gpu --no-sandbox diag-knowledge-base.js');
  process.exit(0);
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-kb-diag-'));
const CLIPS = path.join(ROOT, 'TextClips');
const ANNOS = path.join(ROOT, 'Annotations');
const KB = path.join(ROOT, 'KnowledgeBase');
fs.mkdirSync(CLIPS, { recursive: true });
fs.mkdirSync(ANNOS, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_KB_DIR = KB;
process.env.MB_NOTES_DIR = path.join(ROOT, 'Notes'); // 隔离真实笔记目录，避免诊断读到用户数据
process.env.MB_USER_DATA_DIR = path.join(ROOT, 'userData');

fs.writeFileSync(path.join(CLIPS, '20260101-000000-0-新加坡.json'), JSON.stringify({
  type: 'text-clip', text: '新加坡外长在东盟会议上强调马六甲海峡的枢纽地位。',
  url: 'https://example.com/news/1', title: '新加坡与马六甲海峡',
  savedAt: '2026-01-01T00:00:00.000Z'
}));
fs.writeFileSync(path.join(CLIPS, '20260102-000000-0-RAG.json'), JSON.stringify({
  type: 'text-clip', text: 'Retrieval Augmented Generation 知识库检索增强问答。',
  url: 'https://example.com/rag', title: 'RAG 入门笔记',
  savedAt: '2026-01-02T00:00:00.000Z'
}));
fs.writeFileSync(path.join(ANNOS, '0123456789abcdef01234567.json'), JSON.stringify({
  type: 'annotations-doc',
  docKey: 'file:///C:/books/cpp-primer.pdf',
  title: 'C++ Primer 中文版',
  items: [{
    id: 'a1', type: 'highlight',
    text: '变量是内存中的一块区域，用于存储程序运行期间可以改变的数据。',
    note: '', createdAt: '2026-01-03T00:00:00.000Z'
  }]
}));

const HTML = path.join(ROOT, 'host.html');
// preload 注入的脚本用相对路径（knowledge-base-ui.js 等），需靠 base 指向应用目录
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

app.whenReady().then(async () => {
  require('./knowledge-base').setupKnowledgeBase();
  // 最小页面下其它预注入 UI 会询问智能体会话列表，给个空实现避免噪音日志
  ipcMain.handle('mb-agent-sessions-list', () => []);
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

    const injected = await waitFor(win, "!!document.getElementById('mb-kb-btn')", 4000);
    check('工具栏注入知识库入口按钮', !!injected);

    await win.webContents.executeJavaScript("document.getElementById('mb-kb-btn').click(); true");
    const opened = await waitFor(win,
      "(()=>{const p=document.getElementById('mb-kb-panel');return p && !p.classList.contains('hidden') && document.querySelectorAll('.kb-item').length;})()", 4000);
    check('点击按钮打开面板并列出 3 条知识', opened === 3, '实际条目数=' + opened);

    // 搜索
    await win.webContents.executeJavaScript(
      "(()=>{const s=document.getElementById('mb-kb-search');s.value='马六甲';s.dispatchEvent(new Event('input',{bubbles:true}));return true;})()");
    const filtered = await waitFor(win,
      "document.querySelectorAll('.kb-item').length === 1 && document.querySelector('.kb-item .title').textContent", 3000);
    check('搜索「马六甲」收敛到 1 条且标题正确', filtered === '新加坡与马六甲海峡', String(filtered));
    const marks = await win.webContents.executeJavaScript(
      "Array.from(document.querySelectorAll('.kb-mark')).map((e)=>e.textContent)");
    check('搜索关键词在列表高亮', Array.isArray(marks) && marks.includes('马六甲'), JSON.stringify(marks));

    // 清空搜索并打开第一条详情
    await win.webContents.executeJavaScript(
      "(()=>{const s=document.getElementById('mb-kb-search');s.value='';s.dispatchEvent(new Event('input',{bubbles:true}));return true;})()");
    await waitFor(win, "document.querySelectorAll('.kb-item').length === 3", 3000);
    await win.webContents.executeJavaScript("document.querySelector('.kb-item').click(); true");
    const detail = await waitFor(win, "!!document.querySelector('.kb-detail-text')", 3000);
    check('点击条目进入详情并展示正文', !!detail);

    // 写笔记 + 加标签
    await win.webContents.executeJavaScript(
      "(()=>{const t=document.getElementById('mb-kb-note');t.value='我的测试笔记';" +
      "const i=document.getElementById('mb-kb-tag-input');i.value='测试标签';" +
      "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));" +
      "document.querySelector('[data-act=\"save-note\"]').click();return true;})()");
    await sleep(500);
    const saved = await win.webContents.executeJavaScript(
      "(async()=>{const r=await window.electronAPI.kbList({tag:'测试标签'});return r && r.ok ? {matched:r.matched,note:r.entries[0]&&r.entries[0].note}:null;})()");
    check('保存标签与笔记后可按标签检索到', !!saved && saved.matched === 1 && saved.note === '我的测试笔记',
      JSON.stringify(saved));

    const status = await win.webContents.executeJavaScript(
      "(document.getElementById('mb-kb-edit-status')||{}).textContent||''");
    check('详情区显示保存状态', /保存/.test(String(status)), String(status));

    // 批注收口到 Notes/：保存后应在 Notes 目录生成一条「知识库批注」笔记本的关联笔记，
    // 且 kb-meta 不再存批注正文
    let noted = 0;
    try {
      for (const n of fs.readdirSync(process.env.MB_NOTES_DIR)) {
        if (!/^\d{8}-\d{6}-[0-9a-f]{6}\.json$/.test(n)) continue;
        try {
          const obj = JSON.parse(fs.readFileSync(path.join(process.env.MB_NOTES_DIR, n), 'utf8'));
          if (obj.notebook === '知识库批注' && obj.content === '我的测试笔记') noted += 1;
        } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }
    let metaNoteLeft = 0;
    try {
      const metaObj = JSON.parse(fs.readFileSync(path.join(KB, 'meta.json'), 'utf8'));
      for (const m of Object.values(metaObj.entries || {})) {
        if (m && m.note) metaNoteLeft += 1;
      }
    } catch (_) { /* ignore */ }
    check('批注收口到 Notes/：生成「知识库批注」关联笔记且 kb-meta 不存正文',
      noted === 1 && metaNoteLeft === 0, 'noted=' + noted + ' metaNoteLeft=' + metaNoteLeft);

    // 打开来源：走应用内新标签（mbAgentHost.openTab），而不是系统浏览器
    await win.webContents.executeJavaScript(
      "(function(){window.__kbOpened='';window.mbAgentHost={openTab:function(u){window.__kbOpened=u;return {action:'new',url:u};}};" +
      "document.querySelector('[data-act=\"open-source\"]').click();return true;})()");
    await sleep(150);
    const openedTarget = await win.webContents.executeJavaScript("window.__kbOpened || ''");
    check('打开来源调用应用内新标签', /cpp-primer\.pdf$/.test(String(openedTarget)), String(openedTarget));

    // 返回列表 → 勾选 → 导出按钮文案变化 → 清除选择
    await win.webContents.executeJavaScript("document.querySelector('[data-act=\"back\"]').click(); true");
    await waitFor(win, "document.querySelectorAll('.kb-item').length === 3", 3000);
    await win.webContents.executeJavaScript("document.querySelector('.kb-item .kb-check').click(); true");
    const exportLabel = await win.webContents.executeJavaScript(
      "document.getElementById('mb-kb-export-btn').textContent");
    check('勾选条目后导出按钮显示所选数量', /所选\(1\)/.test(String(exportLabel)), String(exportLabel));
    await win.webContents.executeJavaScript("document.querySelector('[data-act=\"sel-clear\"]').click(); true");
    const cleared = await win.webContents.executeJavaScript(
      "document.getElementById('mb-kb-export-btn').textContent");
    check('清除选择后恢复「导出」', cleared === '导出', String(cleared));

    // 智能体引用跳转入口：openEntry(id) 打开面板并定位到对应条目
    await win.webContents.executeJavaScript(
      "window.mbKnowledgeBaseUI.openEntry('clip:20260101-000000-0-新加坡.json'); true");
    const jumped = await waitFor(win,
      "document.querySelector('.kb-detail-title') && document.querySelector('.kb-detail-title').textContent", 3000);
    check('openEntry 定位到指定条目', jumped === '新加坡与马六甲海峡', String(jumped));

    // 详情页删除标注条目（确认框自动通过），删除后列表剩 2 条
    await win.webContents.executeJavaScript(
      "window.mbKnowledgeBaseUI.openEntry('anno:0123456789abcdef01234567.json:a1'); true");
    await waitFor(win, "document.querySelector('.kb-detail-title') && document.querySelector('.kb-detail-title').textContent.indexOf('C++') >= 0", 3000);
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-act=\"delete-entry\"]').click(); true");
    const armed = await win.webContents.executeJavaScript(
      "document.querySelector('[data-act=\"delete-entry\"]').textContent");
    check('第一次点击删除进入确认态', armed === '确认删除？', String(armed));
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-act=\"delete-entry\"]').click(); true");
    const afterDelete = await waitFor(win, "document.querySelectorAll('.kb-item').length === 2", 4000);
    check('详情页删除条目后列表刷新为 2 条', !!afterDelete);
    const remaining = await win.webContents.executeJavaScript(
      "(async()=>{const r=await window.electronAPI.kbList({});return r && r.ok ? r.total : -1;})()");
    check('删除后主进程索引同步更新', remaining === 2, 'total=' + remaining);
  } catch (e) {
    check('诊断过程未抛异常', false, (e && e.stack) || String(e));
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
    console.log(failed.length ? 'RESULT: FAIL' : 'RESULT: ALL PASS');
    try { win.destroy(); } catch (_) { /* ignore */ }
    app.exit(failed.length ? 1 : 0);
  }
});
