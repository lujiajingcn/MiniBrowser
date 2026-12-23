'use strict';
/**
 * 诊断：智能体对话消息内选中文本后的浮动菜单（复制 / 添加到对话 / 收藏）。
 *
 * 覆盖：
 *  1. 在 .ag-msg-body 内选中文字 → 浮动菜单出现，含「复制」「添加到对话」「收藏」三项；
 *  2. 菜单定位在视口内、贴近选区；
 *  3. 点「复制」→ 文本写入剪贴板（stub 记录）、菜单收起、toast 提示；
 *  4. 点「添加到对话」→ 选中文本复制粘贴进输入框（光标停在内容末尾）、上下文提示条仍出现、
 *     剪贴板同步写入、菜单收起；
 *  4b. 输入框已有内容时，粘贴插到光标处，不覆盖用户已写的字；
 *  4c. 点「收藏」→ 写入 TextClips/ 独立文件，删除会话后文件仍在；
 *  5. 在菜单外部点击 → 菜单收起；
 *  6. 选区落在对话正文之外（如输入框）→ 菜单不弹出。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-agent-sel-menu.js
 * 结果写入 %TEMP%\mb-diag-agent-sel-menu.json
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT_DIR = path.join(os.tmpdir(), 'mb-diag-selmenu-' + process.pid);
const CLIPS_DIR = path.join(ROOT_DIR, 'TextClips');
const UD = path.join(ROOT_DIR, 'userData');
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-sel-menu.json');
process.env.MB_TEXT_CLIPS_DIR = CLIPS_DIR;
process.env.MB_ANNOTATIONS_DIR = path.join(ROOT_DIR, 'Annotations');
process.env.MB_KB_DIR = path.join(ROOT_DIR, 'KnowledgeBase');
const AC = require('./agent-core');
AC.setupAgent();
require('./text-clips').setupTextClips(); // 注册 mb-text-clip-* IPC（收藏按钮依赖）
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) {}
  console.log('DIAG_SEL_MENU ' + JSON.stringify(o.fails || []));
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  app.setPath('userData', UD);
  const win = new BrowserWindow({
    width: 1200, height: 800, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1500);

  const out = { cases: [], fails: [], __jsErrors: [] };
  const rawJs = (code) => win.webContents.executeJavaScript(code);
  // 包装：渲染层抛错时记录并继续，避免整个诊断中断、便于定位是哪一步失败。
  const js = async (code) => {
    try { return await rawJs(code); }
    catch (e) { out.__jsErrors.push(String(e && e.message || e)); return { __err: String(e && e.message || e) }; }
  };
  const check = (name, cond, detail) => {
    out.cases.push({ name, ok: !!cond, detail });
    if (!cond) out.fails.push(name + (detail ? ' :: ' + detail : ''));
  };

  // 造一条助手消息，选中其中一段文字。同时 stub 剪贴板写入以便验证。
  await js(`(function(){
    var box = document.querySelector('#sidebar-body .ag-messages');
    var wrap = document.createElement('div');
    wrap.className = 'ag-msg assistant';
    var body = document.createElement('div');
    body.className = 'ag-msg-body';
    body.id = 'diag-msg-body';
    body.textContent = '这是一段用于诊断的回复文本，需要选中其中一部分。';
    wrap.appendChild(body);
    box.appendChild(wrap);
    window.__copied = '';
    try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: function(t){ window.__copied = t; return Promise.resolve(); } }, configurable: true }); } catch(e) {}
    return true;
  })()`);

  // 选中文本节点的一部分，并在消息容器上派发 mouseup。
  const selectAndFire = await js(`(function(){
    var body = document.getElementById('diag-msg-body');
    if (!body) return false;
    var node = body.firstChild;
    var range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 6); // "这是一段用于"
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  check('选中并触发 mouseup', selectAndFire === true, String(selectAndFire));
  await wait(80); // 等 setTimeout(showSelMenu,0)

  const menuState = await js(`(function(){
    var m = document.querySelector('.ag-sel-menu');
    if (!m) return { exists:false };
    var r = m.getBoundingClientRect();
    return {
      exists: true,
      hidden: m.classList.contains('hidden'),
      text: m.textContent.replace(/\\s+/g,' ').trim(),
      left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom),
      vw: window.innerWidth, vh: window.innerHeight
    };
  })()`);
  check('菜单存在且已显示', menuState.exists && !menuState.hidden, JSON.stringify(menuState));
  check('菜单含「复制」「添加到对话」「收藏」',
    /复制/.test(menuState.text || '') && /添加到对话/.test(menuState.text || '') &&
    /收藏/.test(menuState.text || ''), menuState.text);
  check('菜单定位在视口内',
    menuState.left >= 0 && menuState.top >= 0 && menuState.right <= menuState.vw && menuState.bottom <= menuState.vh,
    JSON.stringify(menuState));

  // 点「复制」
  await js(`(function(){ document.querySelectorAll('.ag-sel-item')[0].click(); return true; })()`);
  await wait(80);
  const afterCopy = await js(`(function(){
    return {
      copied: window.__copied || '',
      menuHidden: document.querySelector('.ag-sel-menu').classList.contains('hidden'),
      toast: document.querySelector('.ag-sel-toast') ? document.querySelector('.ag-sel-toast').textContent : '',
      toastHidden: document.querySelector('.ag-sel-toast') ? document.querySelector('.ag-sel-toast').classList.contains('hidden') : true
    };
  })()`);
  check('点复制写入剪贴板', afterCopy.copied === '这是一段用于', JSON.stringify(afterCopy));
  check('复制后菜单收起', afterCopy.menuHidden === true, JSON.stringify(afterCopy));
  check('复制后 toast 提示出现', afterCopy.toast === '已复制' && afterCopy.toastHidden === false, JSON.stringify(afterCopy));

  // 再次选中，点「添加到对话」
  await js(`(function(){
    var body = document.getElementById('diag-msg-body');
    var node = body.firstChild;
    var range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, 6);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  await wait(80);
  await js(`(function(){ document.querySelectorAll('.ag-sel-item')[1].click(); return true; })()`);
  await wait(80);
  const afterAdd = await js(`(function(){
    var c = document.querySelector('#sidebar-body .ag-context');
    var ta = document.querySelector('#sidebar-body .ag-composer textarea.ag-input');
    var toast = document.querySelector('.ag-sel-toast');
    return {
      ctxHidden: c ? c.classList.contains('hidden') : true,
      ctxText: c ? c.textContent : '',
      menuHidden: document.querySelector('.ag-sel-menu').classList.contains('hidden'),
      inputValue: ta ? ta.value : '',
      caret: ta ? ta.selectionStart : -1,
      copied: window.__copied || '',
      toast: toast ? toast.textContent : '',
      toastHidden: toast ? toast.classList.contains('hidden') : true
    };
  })()`);
  check('添加到对话后上下文条显示且含选中文字',
    afterAdd.ctxHidden === false && /这是一段用于/.test(afterAdd.ctxText || ''), JSON.stringify(afterAdd));
  check('添加后菜单收起', afterAdd.menuHidden === true, JSON.stringify(afterAdd));
  check('添加到对话后选中文本粘贴进输入框',
    afterAdd.inputValue === '这是一段用于', JSON.stringify(afterAdd));
  check('粘贴后光标停在插入内容末尾',
    afterAdd.caret === '这是一段用于'.length, JSON.stringify(afterAdd));
  check('添加到对话同时写入剪贴板',
    afterAdd.copied === '这是一段用于', JSON.stringify(afterAdd));
  check('粘贴后 toast 提示已粘贴到输入框',
    afterAdd.toast === '已粘贴到输入框' && afterAdd.toastHidden === false, JSON.stringify(afterAdd));

  // 输入框已有内容时：粘贴应插到光标处，不能把用户已写的字覆盖掉。
  // 注意顺序：先用合成事件选中消息文字并弹出菜单（菜单此时已缓存选中文本），
  // 再设置输入框内容和光标——反过来做，合成选区会把输入框光标重置成 0。
  await js(`(function(){
    var body = document.getElementById('diag-msg-body');
    var node = body.firstChild;
    var range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, 6);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  await wait(80);
  await js(`(function(){
    var ta = document.querySelector('#sidebar-body .ag-composer textarea.ag-input');
    if (!ta) return false;
    ta.value = '前缀';
    ta.focus();
    ta.setSelectionRange(2, 2);
    return ta.selectionStart === 2;
  })()`);
  await js(`(function(){ document.querySelectorAll('.ag-sel-item')[1].click(); return true; })()`);
  await wait(80);
  const afterMerge = await js(`(function(){
    var ta = document.querySelector('#sidebar-body .ag-composer textarea.ag-input');
    return { inputValue: ta ? ta.value : '', caret: ta ? ta.selectionStart : -1 };
  })()`);
  check('输入框已有内容时粘贴不覆盖原内容',
    afterMerge.inputValue === '前缀这是一段用于', JSON.stringify(afterMerge));
  check('合并粘贴后光标停在插入内容末尾',
    afterMerge.caret === '前缀这是一段用于'.length, JSON.stringify(afterMerge));

  // 点「收藏」：选中文本写入独立 TextClips 文件，且删除会话后仍保留
  const tmpSession = AC.createSession({ title: '收藏测试对话' });
  AC.saveSession(tmpSession);
  await js(`(function(){
    var body = document.getElementById('diag-msg-body');
    var node = body.firstChild;
    var range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 6);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  await wait(80);
  await js(`(function(){
    var btns = document.querySelectorAll('.ag-sel-item');
    var fav = null;
    for (var i = 0; i < btns.length; i++) if (btns[i].textContent.trim() === '收藏') fav = btns[i];
    if (fav) fav.click();
    return !!fav;
  })()`);
  await wait(400);
  const afterFav = await js(`(async function(){
    var toast = document.querySelector('.ag-sel-toast');
    var menuHidden = document.querySelector('.ag-sel-menu').classList.contains('hidden');
    var list = await window.electronAPI.listTextClips();
    var file = list && list.ok && list.files && list.files[0] ? list.files[0] : null;
    var rec = file ? await window.electronAPI.readTextClip(file.path) : null;
    return {
      toast: toast ? toast.textContent : '',
      toastHidden: toast ? toast.classList.contains('hidden') : true,
      menuHidden: menuHidden,
      fileCount: list && list.files ? list.files.length : -1,
      filePath: file ? file.path : '',
      text: rec && rec.ok ? rec.text : '',
      title: rec && rec.ok ? rec.title : ''
    };
  })()`);
  check('点收藏后写入 TextClips 文件',
    afterFav.fileCount === 1 && afterFav.text === '这是一段用于' &&
    /智能体对话收藏/.test(afterFav.title || ''),
    JSON.stringify(afterFav));
  check('收藏后菜单收起并提示已收藏',
    afterFav.menuHidden === true && /已收藏/.test(afterFav.toast || '') && afterFav.toastHidden === false,
    JSON.stringify(afterFav));
  check('收藏文件落在隔离的 TextClips 目录',
    afterFav.filePath && path.dirname(afterFav.filePath) === path.resolve(CLIPS_DIR), afterFav.filePath);

  // 删除该对话后，收藏文件依然存在且内容不变
  const delRes = await js(`(async function(){
    return await window.electronAPI.agentSessionDelete(${JSON.stringify(tmpSession.id)});
  })()`);
  await wait(150);
  const stillExists = !!(afterFav.filePath && fs.existsSync(afterFav.filePath));
  const sessionFile = path.join(UD, 'AgentSessions', tmpSession.id + '.json');
  check('删除对话后收藏内容仍在（不随会话删除）',
    stillExists && !fs.existsSync(sessionFile) && !!delRes,
    'exists=' + stillExists + ' sessionFileGone=' + !fs.existsSync(sessionFile) + ' del=' + JSON.stringify(delRes));
  if (afterFav.filePath && fs.existsSync(afterFav.filePath)) {
    const kept = JSON.parse(fs.readFileSync(afterFav.filePath, 'utf8'));
    check('删除对话后收藏正文未变', kept.text === '这是一段用于', kept.text);
  }

  // 菜单外点击收起
  await js(`(function(){
    var body = document.getElementById('diag-msg-body');
    var node = body.firstChild;
    var range = document.createRange(); range.setStart(node,0); range.setEnd(node,6);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  await wait(80);
  await js(`(function(){ document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); return true; })()`);
  await wait(60);
  const afterOutside = await js(`document.querySelector('.ag-sel-menu').classList.contains('hidden')`);
  check('菜单外点击收起', afterOutside === true, String(afterOutside));

  // 选区落在输入框（非 .ag-msg-body）→ 不弹菜单
  const outsideSel = await js(`(function(){
    // 输入框不在 .ag-msg-body 内：用它的文本节点造一个选区，验证菜单不弹。
    var input = document.querySelector('#sidebar-body .ag-input') || document.querySelector('.ag-input');
    if (!input) return 'no-input';
    var node = input.firstChild;
    if (!node || node.nodeType !== 3) {
      // textarea 等无子文本节点的输入框：清空选区后直接触发，菜单应保持隐藏。
      window.getSelection().removeAllRanges();
      document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return 'no-text-node';
    }
    var range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, Math.min(1, node.textContent.length));
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.querySelector('#sidebar-body .ag-messages').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`);
  await wait(80);
  const afterOutsideSel = await js(`document.querySelector('.ag-sel-menu').classList.contains('hidden')`);
  check('非消息正文选区不弹菜单', afterOutsideSel === true, String(outsideSel) + '/' + String(afterOutsideSel));

  finish(out);
}
app.whenReady().then(() => main()).catch((e) => finish({ error: String(e && e.stack || e), fails: ['exception'] }));
