'use strict';
/**
 * 回归诊断：左侧栏可收起/展开，网页区宽度联动，状态持久化。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-sidebar.js
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-sidebar-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  app.setPath('userData', UD);
  const win = new BrowserWindow({
    width: 1200, height: 800, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1400);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const snap = () => js(`(function(){
    const sb = document.getElementById('sidebar');
    const wv = document.getElementById('webview-container');
    const btn = document.getElementById('sidebar-toggle');
    const sbR = sb.getBoundingClientRect();
    const wvR = wv.getBoundingClientRect();
    const tbR = document.querySelector('.toolbar').getBoundingClientRect();
    const bmPop = document.getElementById('bm-popover');
    return {
      collapsed: document.body.classList.contains('sidebar-collapsed'),
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      sidebarW: Math.round(sbR.width),
      sidebarTop: Math.round(sbR.top),
      sidebarH: Math.round(sbR.height),
      toolbarX: Math.round(tbR.x),
      webviewW: Math.round(wvR.width),
      webviewX: Math.round(wvR.x),
      bmLeft: Math.round(parseFloat(getComputedStyle(bmPop).left)),
      btnTitle: btn.title,
      btnPressed: btn.getAttribute('aria-pressed'),
      btnHref: btn.querySelector('use').getAttribute('href'),
      stored: localStorage.getItem('mb_sidebar_collapsed'),
      storedWidth: localStorage.getItem('mb_sidebar_width'),
      resizerLeft: Math.round(document.getElementById('sidebar-resizer').getBoundingClientRect().left),
      shieldOn: getComputedStyle(document.getElementById('sidebar-drag-shield')).display !== 'none',
      shieldCovers: (() => {
        const r = document.getElementById('sidebar-drag-shield').getBoundingClientRect();
        return Math.round(r.width) >= innerWidth - 2 && Math.round(r.height) >= innerHeight - 2;
      })(),
      agentReady: !!document.querySelector('#sidebar-body .ag-root') &&
        !!document.querySelector('#sidebar-body .ag-composer')
    };
  })()`).then((r) => { out.cases.push(r); return r; });

  // 1. 初始：默认展开
  const s0 = await snap();
  if (s0.collapsed) out.fails.push('初始不应收起');
  if (s0.sidebarW < 200) out.fails.push('初始侧边栏宽度异常：' + s0.sidebarW);
  if (!s0.agentReady) out.fails.push('侧边栏应挂载智能体面板');
  if (s0.sidebarTop !== 0) out.fails.push('侧边栏应从窗口最顶端开始：top=' + s0.sidebarTop);
  if (s0.sidebarH < s0.innerH - 2) out.fails.push('侧边栏应占满窗口高度：h=' + s0.sidebarH + ' innerH=' + s0.innerH);
  if (s0.toolbarX < 250) out.fails.push('浏览器主体应在侧边栏右侧：toolbar.x=' + s0.toolbarX);
  if (s0.bmLeft < 250) out.fails.push('收藏夹弹层应右移到网页区：left=' + s0.bmLeft);
  if (s0.btnTitle !== '收起侧边栏') out.fails.push('初始按钮 title 应为收起：' + s0.btnTitle);
  if (s0.btnHref !== '#i-sidebar-collapse') out.fails.push('初始图标应为收起图标');

  // 2. 点工具栏切换按钮 → 收起
  await js("document.getElementById('sidebar-toggle').click(); true");
  await wait(700);
  const s1 = await snap();
  if (!s1.collapsed) out.fails.push('点击切换按钮后应收起');
  if (s1.sidebarW > 2) out.fails.push('收起后侧边栏宽度应≈0：' + s1.sidebarW);
  if (s1.webviewW <= s0.webviewW) out.fails.push('收起后网页区应变宽');
  if (s1.webviewX >= s0.webviewX) out.fails.push('收起后网页区应左移');
  if (s1.toolbarX >= s0.toolbarX) out.fails.push('收起后浏览器主体应左移');
  if (s1.bmLeft >= s0.bmLeft) out.fails.push('收起后收藏夹弹层应左移');
  if (s1.btnTitle !== '展开侧边栏') out.fails.push('收起后按钮 title 应为展开：' + s1.btnTitle);
  if (s1.btnHref !== '#i-sidebar-expand') out.fails.push('收起后图标应为展开图标');
  if (s1.stored !== '1') out.fails.push('收起状态未持久化：' + s1.stored);

  // 3. 再点切换按钮 → 展开
  await js("document.getElementById('sidebar-toggle').click(); true");
  await wait(700);
  const s2 = await snap();
  if (s2.collapsed) out.fails.push('再次点击后应展开');
  if (s2.sidebarW < 200) out.fails.push('展开后侧边栏宽度异常：' + s2.sidebarW);
  if (s2.stored !== '0') out.fails.push('展开状态未持久化：' + s2.stored);

  // 4. 再次点工具栏切换按钮 → 收起（头部收起按钮已删除，工具栏按钮可双向切换）
  await js("document.getElementById('sidebar-toggle').click(); true");
  await wait(700);
  const s3 = await snap();
  if (!s3.collapsed) out.fails.push('再次点击切换按钮后应收起');
  if (s3.sidebarW > 2) out.fails.push('再次收起后侧边栏宽度应≈0：' + s3.sidebarW);

  // 5. 重新加载页面，验证从 localStorage 恢复收起状态
  await win.webContents.reload();
  await wait(1400);
  const s4 = await snap();
  if (!s4.collapsed) out.fails.push('重载后应保持收起状态');

  // 6. 拖拽调宽：先展开，抓住手柄向右拖 120px
  await js("document.getElementById('sidebar-toggle').click(); true");
  await wait(700);
  const beforeDrag = await snap();
  const gripX = beforeDrag.resizerLeft + 4;
  const gripY = 400;
  await win.webContents.sendInputEvent({ type: 'mouseDown', x: gripX, y: gripY, button: 'left', clickCount: 1 });
  // 逐步右移，每一步都立刻读取宽度：验证指针进入 webview 区域后仍即时跟手
  for (const dx of [20, 60, 100, 120]) {
    await win.webContents.sendInputEvent({ type: 'mouseMove', x: gripX + dx, y: gripY, button: 'left', buttons: 1 });
    await wait(30);
    const stepSnap = await snap();
    const expected = beforeDrag.sidebarW + dx;
    if (Math.abs(stepSnap.sidebarW - expected) > 3) {
      out.fails.push('拖拽第 ' + dx + 'px 步宽度未及时跟上：expected=' + expected + ' actual=' + stepSnap.sidebarW);
    }
    if (!stepSnap.shieldOn || !stepSnap.shieldCovers) {
      out.fails.push('拖拽第 ' + dx + 'px 步遮罩应覆盖整个窗口：on=' + stepSnap.shieldOn + ' covers=' + stepSnap.shieldCovers);
    }
  }
  const duringDrag = await snap();
  await win.webContents.sendInputEvent({ type: 'mouseUp', x: gripX + 120, y: gripY, button: 'left', clickCount: 1 });
  await wait(200);
  const afterDrag = await snap();
  if (afterDrag.shieldOn) out.fails.push('拖拽结束后遮罩应隐藏');

  if (duringDrag.sidebarW <= beforeDrag.sidebarW + 80) {
    out.fails.push('拖拽后侧边栏应变宽：before=' + beforeDrag.sidebarW + ' during=' + duringDrag.sidebarW);
  }
  if (duringDrag.webviewW >= beforeDrag.webviewW - 80) {
    out.fails.push('拖拽后网页区应变窄：before=' + beforeDrag.webviewW + ' during=' + duringDrag.webviewW);
  }
  if (Math.abs(duringDrag.resizerLeft - duringDrag.sidebarW) > 6) {
    out.fails.push('手柄位置应跟随侧边栏右边缘：left=' + duringDrag.resizerLeft + ' w=' + duringDrag.sidebarW);
  }
  if (afterDrag.storedWidth !== String(afterDrag.sidebarW)) {
    out.fails.push('拖拽宽度未持久化：stored=' + afterDrag.storedWidth + ' w=' + afterDrag.sidebarW);
  }
  const resizingCleared = await js("!document.body.classList.contains('sidebar-resizing')");
  if (!resizingCleared) out.fails.push('拖拽结束后应清除 sidebar-resizing 类');

  // 7. 重载后宽度应保持
  await win.webContents.reload();
  await wait(1400);
  const sReload = await snap();
  if (Math.abs(sReload.sidebarW - afterDrag.sidebarW) > 2) {
    out.fails.push('重载后宽度应保持：before=' + afterDrag.sidebarW + ' reload=' + sReload.sidebarW);
  }

  // 8. 最大宽度应为窗口宽度的 3/4：拖到远超旧上限 600px 处验证
  const capGripX = afterDrag.resizerLeft + 4;
  await win.webContents.sendInputEvent({ type: 'mouseDown', x: capGripX, y: 400, button: 'left', clickCount: 1 });
  await win.webContents.sendInputEvent({ type: 'mouseMove', x: capGripX + 800, y: 400, button: 'left', buttons: 1 });
  await wait(80);
  const atCap = await snap();
  await win.webContents.sendInputEvent({ type: 'mouseUp', x: capGripX + 800, y: 400, button: 'left', clickCount: 1 });
  await wait(100);
  const expectCap = Math.round(atCap.innerW * 0.75);
  if (Math.abs(atCap.sidebarW - expectCap) > 3) {
    out.fails.push('最大宽度应为窗口 3/4：expected=' + expectCap + ' actual=' + atCap.sidebarW);
  }

  // 9. 窗口缩小时上限变小，已保存宽度自动收敛
  await win.setBounds({ width: 800, height: 800 });
  await wait(700);
  const shrunk = await snap();
  const expectShrunk = Math.round(shrunk.innerW * 0.75);
  if (Math.abs(shrunk.sidebarW - expectShrunk) > 3) {
    out.fails.push('窗口缩小后宽度应收敛到 3/4：expected=' + expectShrunk + ' actual=' + shrunk.sidebarW);
  }
  if (shrunk.storedWidth !== String(shrunk.sidebarW)) {
    out.fails.push('收敛后宽度应持久化：stored=' + shrunk.storedWidth + ' actual=' + shrunk.sidebarW);
  }
  await win.setBounds({ width: 1200, height: 800 });
  await wait(700);

  // 10. 截图（展开状态）
  try {
    const png = await win.webContents.capturePage();
    out.shot = path.join(UD, 'sidebar.png');
    fs.writeFileSync(out.shot, png.toPNG());
  } catch (e) {
    out.shotError = String(e && e.message || e);
  }

  out.pass = out.fails.length === 0;
  finish(out);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e), fails: ['fatal'] }));
