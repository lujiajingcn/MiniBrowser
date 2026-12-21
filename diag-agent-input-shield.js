'use strict';
/**
 * 诊断：智能体对话输入框「时常无法输入」——拖拽遮罩残留回归。
 *
 * 场景：侧边栏调宽 / 产物面板两条分割线 / 并排标签分隔线拖动时，会显示覆盖整窗的
 * 透明遮罩（#sidebar-drag-shield / #tile-drag-shield）。若松开鼠标时指针已移出窗口或
 * 窗口失焦，mouseup 丢失 → body 上的 resizing 类残留 → 透明遮罩一直盖在输入框上，
 * 点击输入框没有反应，表现为「无法输入」。
 *
 * 本脚本对每个可拖拽分隔线做：
 *  1) 合成 mousedown 进入拖拽（body 加上对应 resizing 类、遮罩显示）；
 *  2) 不发 mouseup，改发 window blur（模拟指针移出窗口后松开）；
 *  3) 断言 resizing 类被清掉、遮罩隐藏；
 *  4) 用真实鼠标点击输入框中心并输入文字，断言能聚焦、能输入。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-agent-input-shield.js
 * 结果写入 %TEMP%\mb-diag-agent-input-shield.json
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
const { setupAgentArtifacts } = require('./agent-artifacts');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

setupAgent();
setupAgentArtifacts();

const UD = path.join(os.tmpdir(), 'mb-diag-input-shield-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-input-shield.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  console.log('DIAG_INPUT_SHIELD ' + JSON.stringify(o.fails || []));
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  app.setPath('userData', UD);
  const win = new BrowserWindow({
    width: 1280, height: 860, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1800);
  win.focus();

  const out = { cases: [], fails: [], __jsErrors: [] };
  const js = async (code) => {
    try { return await win.webContents.executeJavaScript(code); }
    catch (e) { out.__jsErrors.push(String(e && e.message || e)); return { __err: String(e && e.message || e) }; }
  };
  const check = (name, cond, detail) => {
    out.cases.push({ name, ok: !!cond, detail });
    if (!cond) out.fails.push(name + (detail ? ' :: ' + detail : ''));
  };

  // 输入框中心坐标（视口坐标 = webContents 输入事件坐标）。
  const inputRect = await js(`(function(){
    var ta = document.querySelector('#sidebar-body .ag-composer textarea.ag-input');
    if (!ta) return null;
    var r = ta.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  check('找到智能体对话输入框', !!(inputRect && inputRect.w > 40 && inputRect.h > 20), JSON.stringify(inputRect));

  const hitTest = () => js(`(function(){
    var ta = document.querySelector('#sidebar-body .ag-composer textarea.ag-input');
    var r = ta.getBoundingClientRect();
    var el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { tag: el && el.tagName, cls: el && el.className, isInput: el === ta };
  })()`);

  async function clickAndType(tag) {
    await js(`(function(){ var ta=document.querySelector('#sidebar-body .ag-composer textarea.ag-input'); ta.value=''; document.body.focus(); ta.blur(); return true; })()`);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: inputRect.x, y: inputRect.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: inputRect.x, y: inputRect.y, button: 'left', clickCount: 1 });
    await wait(120);
    const focused = await js(`document.activeElement && document.activeElement.matches('#sidebar-body .ag-composer textarea.ag-input')`);
    await win.webContents.insertText('输入测试' + tag);
    await wait(120);
    const val = await js(`(document.querySelector('#sidebar-body .ag-composer textarea.ag-input') || {}).value || ''`);
    const hit = await hitTest();
    check(tag + '：点击输入框中心可聚焦', focused === true, JSON.stringify({ focused, hit }));
    check(tag + '：聚焦后可输入文字', val.indexOf('输入测试' + tag) >= 0, JSON.stringify({ val, hit }));
  }

  // ---- 0. 基线：无遮罩时能点能输 ----
  const baseHit = await hitTest();
  check('基线：输入框中心命中输入框本身', baseHit && baseHit.isInput === true, JSON.stringify(baseHit));
  await clickAndType('基线');

  // ---- 1. 侧边栏调宽手柄 ----
  const sidebarDrag = await js(`(function(){
    var h = document.getElementById('sidebar-resizer');
    if (!h) return { err: 'no-resizer' };
    var r = h.getBoundingClientRect();
    h.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, button:0, clientX: r.left + 4, clientY: r.top + 100 }));
    var on = document.body.classList.contains('sidebar-resizing');
    window.dispatchEvent(new Event('blur'));
    return { on: on, after: document.body.classList.contains('sidebar-resizing'),
      shield: getComputedStyle(document.getElementById('sidebar-drag-shield')).display };
  })()`);
  check('侧边栏调宽：mousedown 后进入拖拽态', sidebarDrag.on === true, JSON.stringify(sidebarDrag));
  check('侧边栏调宽：blur 后清掉遮罩', sidebarDrag.after === false && sidebarDrag.shield === 'none', JSON.stringify(sidebarDrag));
  await clickAndType('侧边栏拖拽后');

  // ---- 2. 执行产物面板：打开后测试两条分割线 ----
  await js(`(function(){ if (window.mbAgentArtifactsUI) window.mbAgentArtifactsUI.open(); return true; })()`);
  await wait(600);
  const drawerReady = await js(`(function(){
    var d = document.getElementById('mb-artifact-drawer');
    return { open: !!d && !d.classList.contains('hidden'),
      splitter: !!document.querySelector('.mb-artifact-resizer'),
      vsplitter: !!document.getElementById('mb-artifact-vsplitter') };
  })()`);
  check('产物面板已打开且两条分割线存在',
    drawerReady.open && drawerReady.splitter && drawerReady.vsplitter, JSON.stringify(drawerReady));

  const artDrag = await js(`(function(){
    var s = document.querySelector('.mb-artifact-resizer');
    if (!s) return { err: 'no-splitter' };
    var r = s.getBoundingClientRect();
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, button:0, clientX: r.left + 4, clientY: r.top + 200 }));
    var on = document.body.classList.contains('mb-artifact-resizing');
    var shieldOn = getComputedStyle(document.getElementById('sidebar-drag-shield')).display;
    window.dispatchEvent(new Event('blur'));
    var after = document.body.classList.contains('mb-artifact-resizing');
    var shieldAfter = getComputedStyle(document.getElementById('sidebar-drag-shield')).display;
    return { on: on, shieldOn: shieldOn, after: after, shieldAfter: shieldAfter };
  })()`);
  check('产物横分割线：mousedown 后遮罩显示', artDrag.on === true && artDrag.shieldOn === 'block', JSON.stringify(artDrag));
  check('产物横分割线：blur 后遮罩清除', artDrag.after === false && artDrag.shieldAfter === 'none', JSON.stringify(artDrag));
  await clickAndType('产物横分割线拖拽后');

  // 再测 mouseleave（指针拖出窗口边缘，浏览器不一定先触发 blur）。
  const artLeave = await js(`(function(){
    var s = document.querySelector('.mb-artifact-resizer');
    var r = s.getBoundingClientRect();
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, button:0, clientX: r.left + 4, clientY: r.top + 200 }));
    var on = document.body.classList.contains('mb-artifact-resizing');
    window.dispatchEvent(new Event('mouseleave'));
    return { on: on, after: document.body.classList.contains('mb-artifact-resizing'),
      shield: getComputedStyle(document.getElementById('sidebar-drag-shield')).display };
  })()`);
  check('产物横分割线：mouseleave 后遮罩清除',
    artLeave.on === true && artLeave.after === false && artLeave.shield === 'none', JSON.stringify(artLeave));

  const artVDrag = await js(`(function(){
    var s = document.getElementById('mb-artifact-vsplitter');
    if (!s) return { err: 'no-vsplitter' };
    var r = s.getBoundingClientRect();
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, button:0, clientX: r.left + 40, clientY: r.top + 4 }));
    var on = document.body.classList.contains('mb-artifact-resizing-v');
    var shieldOn = getComputedStyle(document.getElementById('sidebar-drag-shield')).display;
    window.dispatchEvent(new Event('blur'));
    return { on: on, shieldOn: shieldOn, after: document.body.classList.contains('mb-artifact-resizing-v'),
      shieldAfter: getComputedStyle(document.getElementById('sidebar-drag-shield')).display };
  })()`);
  check('产物纵分割线：blur 后遮罩清除',
    artVDrag.on === true && artVDrag.shieldOn === 'block' &&
    artVDrag.after === false && artVDrag.shieldAfter === 'none', JSON.stringify(artVDrag));
  await clickAndType('产物纵分割线拖拽后');

  // 关闭产物面板，避免它挤窄对话区影响后面的输入坐标。
  await js(`(function(){ if (window.mbAgentArtifactsUI) window.mbAgentArtifactsUI.close(); return true; })()`);
  await wait(400);

  // ---- 3. 并排标签分隔线 ----
  await js(`createTab('about:blank'); createTab('about:blank'); true`);
  await wait(600);
  await js(`(function(){ var b=document.getElementById('tile-tabs'); if(b) b.click(); return true; })()`);
  await wait(900);
  const tileDrag = await js(`(function(){
    var d = document.querySelector('.tile-divider');
    if (!d) return { err: 'no-divider' };
    var r = d.getBoundingClientRect();
    d.dispatchEvent(new MouseEvent('mousedown', { bubbles:true, cancelable:true, button:0, clientX: r.left + 4, clientY: r.top + 200 }));
    var on = document.body.classList.contains('tile-resizing');
    var shieldOn = getComputedStyle(document.getElementById('tile-drag-shield')).display;
    window.dispatchEvent(new Event('mouseleave'));
    return { on: on, shieldOn: shieldOn, after: document.body.classList.contains('tile-resizing'),
      shieldAfter: getComputedStyle(document.getElementById('tile-drag-shield')).display };
  })()`);
  check('并排标签分隔线：mouseleave 后遮罩清除',
    tileDrag.on === true && tileDrag.shieldOn === 'block' &&
    tileDrag.after === false && tileDrag.shieldAfter === 'none', JSON.stringify(tileDrag));
  await clickAndType('并排拖拽后');

  finish({
    pass: out.fails.length === 0,
    fails: out.fails,
    cases: out.cases,
    jsErrors: out.__jsErrors
  });
}

app.whenReady().then(main).catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
