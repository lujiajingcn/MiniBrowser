'use strict';

/**
 * 周期任务调度器：统一的「固定间隔轮询 + 可选启动延迟执行一次」定时逻辑。
 * auto-backup.js 与 webdav-sync.js 共用，避免各自复制 startInterval / startupTimer 样板。
 */
function createPollScheduler(opts) {
  const o = opts || {};
  const intervalMs = Number(o.intervalMs) > 0 ? Number(o.intervalMs) : 0;
  const startupDelayMs = Number(o.startupDelayMs) > 0 ? Number(o.startupDelayMs) : 0;
  const shouldRun = typeof o.shouldRun === 'function' ? o.shouldRun : function () { return true; };
  const run = typeof o.run === 'function' ? o.run : function () {};
  let timer = null;
  let startupTimer = null;

  function safeRun() {
    try {
      if (shouldRun()) run();
    } catch (_) { /* 定时任务失败不影响主流程 */ }
  }

  function clearStartup() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  }

  /**
   * 重建定时器：
   *  - 固定间隔轮询总是重建；
   *  - 只有显式传入 { startup: true } 才安排一次「启动延迟」执行（应用启动首轮用）；
   *  - 每次调用都会先清掉旧的启动延迟定时器，避免保存配置时意外多触发一次同步。
   */
  function reschedule(reschedOpts) {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (intervalMs > 0) {
      timer = setInterval(safeRun, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    clearStartup();
    if (reschedOpts && reschedOpts.startup && startupDelayMs > 0) {
      startupTimer = setTimeout(function () {
        startupTimer = null;
        safeRun();
      }, startupDelayMs);
      if (startupTimer && typeof startupTimer.unref === 'function') startupTimer.unref();
    }
  }

  function clear() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    clearStartup();
  }

  return { reschedule, clear };
}

module.exports = { createPollScheduler };
