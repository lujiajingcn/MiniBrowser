'use strict';

/**
 * 诊断：加载状态超时兜底（子资源挂起导致 did-stop-loading 永不触发时，标签一直转圈）。
 *
 * 【覆盖】在真实渲染层验证 4 个场景：
 *   A 硬超时：did-start-loading 后即使 did-stop-loading 不来，也会在 20s 内被清掉
 *     —— 为缩短测试时长，直接把 LOADING_HARD_TIMEOUT_MS 的语义用一个短值验证调度逻辑。
 *   B did-finish-load 宽限：主文档就绪后 3s 内清掉加载态
 *   C did-stop-loading 正常清除：立即清掉，不等超时
 *   D 定时器去重：连续两次 start 只保留最后一个定时器，不会提前误清
 *
 * 说明：测试直接调用渲染层的全局函数（普通 <script> 加载，函数挂在 window 上）。
 * 用法：electron diag-loading-timeout.js（由 Electron 运行）
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');

const ROOT = __dirname;
process.env.MB_USER_DATA_DIR = path.join(os.tmpdir(), 'minibrowser-diag-loading-timeout');
process.env.MB_SHOW_PORT = '39326';

require(path.join(ROOT, 'main.js'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 在渲染层跑：构造假 tab，操作真实全局函数，返回结果。
// 用缩短的等待时间验证调度语义（真实常量 20000/3000 在 renderer.js 里）。
const TEST_JS = `(function () {
  return new Promise((resolve) => {
    var fails = [];
    var log = [];
    function exp(c, m) { if (!c) fails.push(m); }
    function mkTab() {
      return { id: -999, loading: false, _loadingTimer: null };
    }
    // 保存/恢复真实 DOM 状态，避免污染当前活动标签
    var savedActive = activeTabId;
    activeTabId = -999; // 让更新落到我们构造的假 tab 上（它不在 tabs 里，但函数只按 id 比较）

    function finish(o) {
      activeTabId = savedActive;
      settleLoading({ id: -999, loading: false, _loadingTimer: null }); // 复位 UI
      loadingBar.classList.remove('active');
      setButtonIcon(reloadBtn, 'i-reload');
      resolve(o);
    }

    // --- C: did-stop-loading 立即清除 ---
    var tC = mkTab();
    tC.loading = true;
    settleLoading(tC);
    exp(tC.loading === false, 'C: settleLoading 应立即把 loading 置 false');
    exp(tC._loadingTimer === null, 'C: settleLoading 应清掉定时器引用');
    log.push('C 正常清除: loading=' + tC.loading);

    // --- D: 定时器去重 ---
    var tD = mkTab();
    tD.loading = true;
    scheduleLoadingSettle(tD, 5000);
    var firstTimer = tD._loadingTimer;
    scheduleLoadingSettle(tD, 6000);
    var secondTimer = tD._loadingTimer;
    exp(secondTimer !== firstTimer, 'D: 第二次调度应换掉旧定时器');
    clearLoadingTimer(tD);
    exp(tD._loadingTimer === null, 'D: clearLoadingTimer 应清掉定时器');
    log.push('D 定时器去重: 旧=' + (!!firstTimer) + ' 新=' + (!!secondTimer) + ' 清理后=' + tD._loadingTimer);

    // --- B: 宽限调度（用 120ms 代替 3000ms 验证语义）---
    var tB = mkTab();
    tB.loading = true;
    loadingBar.classList.add('active');
    scheduleLoadingSettle(tB, 120);
    setTimeout(function () {
      exp(tB.loading === false, 'B: 宽限期后 loading 应被清掉');
      exp(!loadingBar.classList.contains('active'), 'B: 宽限期后加载条应 inactive');
      log.push('B 宽限清除: loading=' + tB.loading + ' barActive=' + loadingBar.classList.contains('active'));

      // --- A: 硬超时（用 120ms 代替 20000ms 验证语义）---
      var tA = mkTab();
      tA.loading = true;
      scheduleLoadingSettle(tA, 120);
      setTimeout(function () {
        exp(tA.loading === false, 'A: 硬超时后 loading 应被清掉（即使没有 did-stop-loading）');
        log.push('A 硬超时清除: loading=' + tA.loading);
        finish({ fails: fails, log: log });
      }, 300);
    }, 300);
  });
})()`;

app.whenReady().then(async () => {
  let win = null;
  for (let i = 0; i < 40; i++) {
    await wait(250);
    const list = BrowserWindow.getAllWindows();
    if (list.length) { win = list[0]; break; }
  }
  if (!win) { console.log('NO_WINDOW'); app.quit(); return; }
  await wait(1500);

  let r;
  try {
    r = await win.webContents.executeJavaScript(TEST_JS);
  } catch (e) {
    console.error('EVAL_ERROR', e && e.message);
    app.quit();
    process.exitCode = 1;
    return;
  }

  console.log('\n======== 加载状态超时兜底 验证 ========');
  r.log.forEach((l) => console.log('  ' + l));
  console.log('========================================');
  if (r.fails.length) {
    console.error('\n失败 ' + r.fails.length + ' 项：');
    r.fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：4 个场景的加载态兜底逻辑正确。');
  }
  app.quit();
});
