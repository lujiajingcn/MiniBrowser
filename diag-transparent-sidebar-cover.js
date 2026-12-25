'use strict';
/**
 * 回归诊断：侧边栏展开/收起遮罩在透明模式下同样生效，点击不再「闪一下」。
 *
 * 【背景】
 * 侧边栏切换时主窗口需要同步 setBounds 调整窗口宽度（保持网页区大小不变）。
 * Windows 上 setBounds 后新一帧渲染完成前，系统会把旧画面贴到新窗口位置上
 * （内容瞬移/裁切一下，即用户看到的「闪一下」）。普通模式用置顶不透明遮罩
 * 窗口盖住这段时间；透明模式此前被排除在遮罩之外，中间帧直接裸露。
 * 现在遮罩窗口自身是透明窗口、按截图的 alpha 通道显示：不透明像素盖住旧
 * 画面，透明像素直接透出桌面。切換期间主窗口临时 setOpacity(0) 隐藏（否则
 * 透明像素会透出主窗口 resize 过程中的错位旧帧），完成时先恢复主窗口、再撤
 * 遮罩，中间不留空档。
 *
 * 【本诊断断言】
 * 1. 透明模式下点击收起 / 展开：
 *    - 切换期间遮罩窗口可见、主窗口 opacity 曾降为 0，结束后恢复 1；
 *    - 不存在「主窗口不可见且无遮罩可见」的空档帧；
 *    - 最终 collapsed / innerWidth / 侧边栏宽度与窗口 bounds 正确，遮罩最终隐藏。
 * 2. 透明模式下手动展示的遮罩：主窗口 opacity 变 0、遮罩页面底色保持透明
 *    （截图透明像素可透出桌面）；隐藏后主窗口 opacity 恢复 1。
 * 3. 非透明模式对照：切换期间主窗口 opacity 保持 1；遮罩页面铺不透明底色。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-transparent-sidebar-cover.js
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = __dirname;
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-tsb-'));
app.setPath('userData', UD);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

require(path.join(ROOT, 'agent-core')).setupAgent();
const userStore = require(path.join(ROOT, 'user-store'));
const settingsStore = require(path.join(ROOT, 'settings-store'));
const { setupSidebarCover } = require(path.join(ROOT, 'sidebar-cover'));

app.whenReady().then(async () => {
  userStore.setupUserStoreIpc();
  settingsStore.setupSettingsIpc();
  ipcMain.handle('mb-take-window-launch', () => null);
  const { ensureSidebarCovers } = setupSidebarCover();

  const win = new BrowserWindow({
    width: 1100, height: 720, x: 100, y: 100, show: true,
    transparent: true, backgroundColor: '#00000000', frame: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false,
      sandbox: false, backgroundThrottling: false,
      additionalArguments: ['--mb-sidebar-sync']
    }
  });
  const wc = win.webContents;
  wc.on('console-message', (_e, _l, m) => {
    if (!/Security Warning/.test(m)) console.log('  [页面] ' + m);
  });
  const js = (code) => wc.executeJavaScript(code);

  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1600);
  await ensureSidebarCovers(win);
  await wait(300);

  const fails = [];
  const exp = (cond, msg) => { if (!cond) fails.push(msg); };

  const coversInfo = () => BrowserWindow.getAllWindows()
    .filter((w) => w.__mbSidebarCover)
    .map((w) => ({ vis: w.isVisible(), op: w.getOpacity(), bounds: w.getBounds() }));

  const stateSnap = () => js(`({
    iw: window.innerWidth,
    collapsed: document.body.classList.contains('sidebar-collapsed'),
    sbw: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
    cls: document.body.className
  })`);

  /** 点击切换并 4ms 采样窗口/遮罩状态 */
  async function clickAndSample() {
    const samples = [];
    let stop = false;
    const timer = setInterval(() => {
      if (stop) return;
      try {
        samples.push({ op: win.getOpacity(), bounds: win.getBounds(), covers: coversInfo() });
      } catch (_) { /* ignore */ }
    }, 4);
    await js("document.getElementById('sidebar-toggle').click(); true");
    await wait(1100);
    stop = true;
    clearInterval(timer);
    const st = await stateSnap();
    const last = samples[samples.length - 1];
    const coverShown = samples.some((s) => s.covers.some((c) => c.vis && c.op > 0));
    const winHidden = samples.some((s) => s.op === 0);
    // 空档帧：主窗口不可见（透明模式下被隐藏）且没有任何可见遮罩
    const gapFrame = samples.some((s) => s.op === 0 &&
      !s.covers.some((c) => c.vis && c.op > 0));
    return { samples, st, last, coverShown, winHidden, gapFrame };
  }

  // ================= 场景 A：透明模式 =================
  await js('setTransparentLevel(1); transparentLevel()');
  await wait(400);
  const s0 = await stateSnap();
  exp(!s0.collapsed, '透明模式初始应展开');
  exp(s0.iw === 1100, '透明模式初始 innerWidth 应为 1100，实际 ' + s0.iw);

  // A1 点击收起（展开 -> 收起）
  const c1 = await clickAndSample();
  exp(c1.coverShown, 'A1 透明模式收起：切换期间应显示遮罩窗口');
  exp(c1.winHidden, 'A1 透明模式收起：切换期间主窗口应临时隐藏（opacity=0）');
  exp(!c1.gapFrame, 'A1 透明模式收起：不应出现主窗口不可见且无遮罩的空档帧');
  exp(c1.st.collapsed && c1.st.sbw <= 2, 'A1 收起后侧边栏应收起，实际 ' + JSON.stringify(c1.st));
  exp(c1.st.iw === 840, 'A1 收起后 innerWidth 应为 840，实际 ' + c1.st.iw);
  exp(c1.last.bounds.width === 840, 'A1 收起后窗口宽度应为 840，实际 ' + c1.last.bounds.width);
  exp(c1.last.op === 1, 'A1 收起完成后主窗口 opacity 应恢复 1，实际 ' + c1.last.op);
  exp(c1.last.covers.every((c) => c.op === 0), 'A1 收起完成后遮罩应全部隐藏');

  // A2 点击展开（收起 -> 展开）
  const c2 = await clickAndSample();
  exp(c2.coverShown, 'A2 透明模式展开：切换期间应显示遮罩窗口');
  exp(c2.winHidden, 'A2 透明模式展开：切换期间主窗口应临时隐藏（opacity=0）');
  exp(!c2.gapFrame, 'A2 透明模式展开：不应出现主窗口不可见且无遮罩的空档帧');
  exp(!c2.st.collapsed && c2.st.sbw >= 200, 'A2 展开后侧边栏应展开，实际 ' + JSON.stringify(c2.st));
  exp(c2.st.iw === 1100, 'A2 展开后 innerWidth 应为 1100，实际 ' + c2.st.iw);
  exp(c2.last.bounds.width === 1100, 'A2 展开后窗口宽度应为 1100，实际 ' + c2.last.bounds.width);
  exp(c2.last.op === 1, 'A2 展开完成后主窗口 opacity 应恢复 1，实际 ' + c2.last.op);
  exp(c2.last.covers.every((c) => c.op === 0), 'A2 展开完成后遮罩应全部隐藏');

  // ================= 遮罩外观（手动 prepare / hide） =================
  async function manualCover(transparent) {
    const prep = await js(`(async () => {
      const ar = document.querySelector('.app-main').getBoundingClientRect();
      const r = await window.electronAPI.sidebarCoverPrepare({
        mode: 'collapse', delta: -260,
        rect: { x: ar.x, y: ar.y, width: ar.width, height: ar.height },
        bgColor: getComputedStyle(document.body).backgroundColor,
        transparent: ${transparent ? 'true' : 'false'}
      });
      return { r, bg: getComputedStyle(document.body).backgroundColor };
    })()`);
    await wait(200);
    const covers = coversInfo();
    const coverWin = BrowserWindow.getAllWindows()
      .find((w) => w.__mbSidebarCover && w.isVisible() && w.getOpacity() > 0);
    let coverBg = null;
    let coverHtmlBg = null;
    if (coverWin) {
      coverBg = await coverWin.webContents.executeJavaScript(
        'getComputedStyle(document.body).backgroundColor');
      coverHtmlBg = await coverWin.webContents.executeJavaScript(
        'getComputedStyle(document.documentElement).backgroundColor');
    }
    const winOp = win.getOpacity();
    await js('window.electronAPI.sidebarCoverHide()');
    await wait(200);
    return {
      prep, covers, coverBg, coverHtmlBg, winOp,
      afterOp: win.getOpacity(),
      afterCovers: coversInfo()
    };
  }
  const isClear = (c) => c === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(c);

  const m1 = await manualCover(true);
  exp(m1.prep && m1.prep.r && m1.prep.r.ok, 'A3 透明模式遮罩 prepare 应成功：' + JSON.stringify(m1.prep));
  exp(m1.covers.some((c) => c.vis && c.op > 0), 'A3 透明模式遮罩应可见');
  exp(m1.winOp === 0, 'A3 透明模式遮罩期间主窗口应隐藏（opacity=0），实际 ' + m1.winOp);
  exp(isClear(m1.coverHtmlBg) && isClear(m1.coverBg),
    'A3 透明模式遮罩页面底色应透明，实际 html=' + m1.coverHtmlBg + ' body=' + m1.coverBg);
  exp(m1.afterOp === 1, 'A3 隐藏遮罩后主窗口 opacity 应恢复 1，实际 ' + m1.afterOp);
  exp(m1.afterCovers.every((c) => c.op === 0), 'A3 隐藏遮罩后遮罩应全部不可见');

  // ================= 场景 B：非透明模式对照 =================
  await js('setTransparentLevel(0); transparentLevel()');
  await wait(400);
  const b0 = await stateSnap();
  exp(!b0.cls.includes('transparent'), 'B 非透明模式 body 不应带 transparent 类：' + b0.cls);

  // B1 点击收起（展开 -> 收起）
  const b1 = await clickAndSample();
  exp(b1.coverShown, 'B1 非透明模式收起：切换期间应显示遮罩窗口');
  exp(!b1.winHidden, 'B1 非透明模式收起：主窗口不应被隐藏（opacity 应始终为 1）');
  exp(b1.st.collapsed && b1.st.iw === 840, 'B1 收起后状态应为收起/iW=840，实际 ' + JSON.stringify(b1.st));
  exp(b1.last.op === 1 && b1.last.covers.every((c) => c.op === 0),
    'B1 收起完成后主窗口可见且遮罩隐藏');

  // B2 点击展开（收起 -> 展开）
  const b2 = await clickAndSample();
  exp(b2.coverShown, 'B2 非透明模式展开：切换期间应显示遮罩窗口');
  exp(!b2.winHidden, 'B2 非透明模式展开：主窗口不应被隐藏（opacity 应始终为 1）');
  exp(!b2.st.collapsed && b2.st.iw === 1100, 'B2 展开后状态应为展开/iW=1100，实际 ' + JSON.stringify(b2.st));
  exp(b2.last.op === 1 && b2.last.covers.every((c) => c.op === 0),
    'B2 展开完成后主窗口可见且遮罩隐藏');

  const m2 = await manualCover(false);
  exp(m2.prep && m2.prep.r && m2.prep.r.ok, 'B3 非透明模式遮罩 prepare 应成功');
  exp(m2.winOp === 1, 'B3 非透明模式遮罩期间主窗口不应隐藏，实际 opacity=' + m2.winOp);
  exp(!!m2.coverHtmlBg && !isClear(m2.coverHtmlBg),
    'B3 非透明模式遮罩页面应铺不透明底色，实际 html=' + m2.coverHtmlBg);
  exp(m2.afterOp === 1 && m2.afterCovers.every((c) => c.op === 0),
    'B3 隐藏遮罩后主窗口可见、遮罩隐藏');

  const summary = {
    A1: { coverShown: c1.coverShown, winHidden: c1.winHidden, gapFrame: c1.gapFrame, st: c1.st, op: c1.last.op },
    A2: { coverShown: c2.coverShown, winHidden: c2.winHidden, gapFrame: c2.gapFrame, st: c2.st, op: c2.last.op },
    A3: { winOp: m1.winOp, coverBg: m1.coverBg, htmlBg: m1.coverHtmlBg, afterOp: m1.afterOp },
    B1: { coverShown: b1.coverShown, winHidden: b1.winHidden, st: b1.st },
    B2: { coverShown: b2.coverShown, winHidden: b2.winHidden, st: b2.st },
    B3: { winOp: m2.winOp, coverBg: m2.coverBg, htmlBg: m2.coverHtmlBg, afterOp: m2.afterOp }
  };
  console.log('======== 透明模式侧边栏切换遮罩验证 ========');
  console.log(JSON.stringify(summary, null, 2));
  if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('全部通过：透明模式切换期间遮罩可见、主窗口临时隐藏且完成时先恢复再撤遮罩，无空档帧；' +
      '透明遮罩页面底色透明；非透明模式对照主窗口始终可见且遮罩底色不透明。');
  }
  app.quit();
}).catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
  app.quit();
});
