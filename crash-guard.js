'use strict';

/**
 * ---------- 崩溃日志与异常分类 ----------
 *
 * 从 main.js 抽出的独立模块，便于单测「哪些异常会杀死进程」。
 *
 * 背景：打包版是 GUI，未捕获异常只会弹原生 Error 对话框，stderr 看不到，
 * 故把异常写进 %TEMP%\minibrowser-start-error.log 留堆栈。
 *
 * 【为什么要分类放行】
 * 实测（2026-12-04）：首次打开微博点击「登录/注册」时整个程序退出。
 * 崩溃日志留有：
 *   [uncaughtException] Error: Render frame was disposed before
 *   WebFrameMain could be accessed
 *     at WebContents.<anonymous> (node:electron/js2c/browser_init:2:95438)
 * 堆栈里没有业务代码 —— 这是 Electron 内部的已知良性竞态：
 * window.open / 导航切换时 frame 正在被销毁，内部监听器仍去访问它。
 * 它本身无害，页面与后续操作都不受影响（用户复测再点就正常）。
 * 真正致命的是「任何未捕获异常一律 process.exit(1)」这条策略。
 *
 * 因此：只放行这一类精确匹配的内部竞态，其它异常仍按原策略退出，
 * 避免把真正的启动错误/逻辑错误静默吞掉。
 */

const LOG = (() => {
  try {
    return require('node:path').join(require('node:os').tmpdir(), 'minibrowser-start-error.log');
  } catch (_) {
    return null;
  }
})();

function dump(kind, detail) {
  if (!LOG) return;
  try {
    require('node:fs').appendFileSync(
      LOG,
      '[' + kind + '] ' + String(detail) + '\r\n'
    );
  } catch (_) {
    /* ignore */
  }
}

/**
 * 良性竞态白名单：Electron 内部在 frame 销毁瞬间访问 WebFrameMain。
 * 精确匹配这一条消息，不放过其它异常。
 */
const BENIGN_RACE_RE = /Render frame was disposed before WebFrameMain could be accessed/i;

function isBenignElectronRace(err) {
  const msg = (err && (err.message || err.stack)) || String(err || '');
  return BENIGN_RACE_RE.test(msg);
}

/**
 * 安装全局异常处理器。
 * @param {{exit?: (code:number)=>void}} opts 仅用于测试注入 exit；生产不传。
 */
function installCrashLogging(opts) {
  const exit = (opts && opts.exit) || ((code) => process.exit(code));

  process.on('uncaughtException', (err) => {
    const benign = isBenignElectronRace(err);
    const stack = (err && err.stack) || String(err);
    dump(benign ? 'benign-race' : 'uncaughtException', stack);
    if (benign) {
      // 不退出：这是 Electron 内部竞态，页面仍可正常使用。
      // 保留日志即可，方便日后确认「又撞上了」。
      return;
    }
    // 记录后退出：带着不确定的状态继续跑更容易掩盖问题。
    // 这里不用 app.quit() —— 此刻 app 可能还没 ready。
    exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    dump('unhandledRejection',
      (reason && reason.stack) || (reason && reason.message) || String(reason));
  });
}

module.exports = { installCrashLogging, isBenignElectronRace, dump };
