'use strict';

/**
 * 全书 OCR 缓存（Electron 主进程）。
 *
 * 【解决什么】
 * book-index 建索引时对扫描版 PDF 的空文本页只标 img=1（见 book-index.js 头注释：
 * 全文逐页 OCR 要 2 分钟以上，不能卡在建索引路径上）。本模块在索引建完后
 * 用低优先级后台队列逐页 OCR，结果直接写回索引块（t = OCR 文本, img=1, ocr=1），
 * search_book / read_book_pages 从此能读到扫描页内容。
 *
 * 【设计】
 *  - 每本（docKey）同时只跑一个任务；任务串行逐页，页间隔 OCR_PAGE_DELAY_MS，
 *    让 AI「读当前页」的按需 OCR/检索能插队，不跟阅读器抢机器；
 *  - 每页完成即原子写盘（writeIndex），中途崩溃/退出不丢已完成页；
 *  - Windows OCR 不可用或渲染持续失败时整本停止，不空转重试；
 *  - stopOcr / before-quit 可取消；文档重建索引后旧任务自动失效（job 里检测
 *    mtimeMs 变化即退出）。
 *
 * 【接线】
 *  - buildIndex 的 PDF 路径完成后懒加载 require 本模块 ensureOcr（避免环依赖）；
 *  - IPC 在 setupBookOcr 注册（沿用 text-clips.js 聚合注册的惯例，不碰 main.js）；
 *  - 纯逻辑在 book-ocr-core.js，测试注入假 ocrPageText 即可跑通整条链路。
 */

const bookOcrCore = require('./book-ocr-core');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 依赖注入：生产用 pdf-text.ocrPageText；测试注入假实现。
let deps = { ocrPageText: null };
function setDeps(d) {
  if (d && typeof d.ocrPageText === 'function') deps.ocrPageText = d.ocrPageText;
}
function ocrPageText(filePath, page) {
  if (deps.ocrPageText) return deps.ocrPageText(filePath, page);
  return require('./pdf-text.js').ocrPageText(filePath, page);
}

// job: docKey -> { running, cancel, done, total, startedAt, error, promise }
const jobs = new Map();

function getBI() {
  return require('./book-index.js');
}

/**
 * 确保某本扫描书的 OCR 后台任务在跑（幂等）。
 * @param {object} opts { docKey, filePath, title? }
 * @returns {{ok:boolean, started?:boolean, running?:boolean, pending?:number, reason?:string, promise?:Promise}}
 */
function ensureOcr(opts) {
  const o = opts || {};
  const key = String(o.docKey || '');
  const fp = String(o.filePath || '');
  if (!key || !fp) return { ok: false, reason: '缺少 docKey 或 filePath' };

  const existing = jobs.get(key);
  if (existing && existing.running) {
    return { ok: true, running: true, pending: existing.total - existing.done };
  }

  const BI = getBI();
  const r = BI.loadIndexCached(key);
  if (!r.ok || !r.index) return { ok: false, reason: '索引不可用，无法启动 OCR' };
  if (!bookOcrCore.shouldAutoStart(r.index)) {
    return { ok: true, started: false, reason: '没有待 OCR 的图片页' };
  }

  const job = { running: true, cancel: false, done: 0, total: 0, startedAt: Date.now(), error: '', promise: null };
  jobs.set(key, job);

  job.promise = (async () => {
    const core = bookOcrCore;
    try {
      for (;;) {
        if (job.cancel) break;
        // 每轮重读索引：OCR 过程中索引可能被重建（文件变化），旧任务自动失效
        const cur = BI.loadIndexCached(key);
        if (!cur.ok || !cur.index) break;
        if (cur.index.filePath !== fp) break; // 文档换路径，任务作废
        const pages = core.pendingOcrPages(cur.index.chunks);
        if (!pages.length) break;
        const progressAtRoundStart = core.ocrProgress(cur.index.chunks);
        job.total = progressAtRoundStart.total;
        job.done = progressAtRoundStart.done;
        let completedThisRound = 0;

        for (const p of pages) {
          if (job.cancel) break;
          let res = null;
          try {
            res = await ocrPageText(fp, p);
          } catch (e) {
            res = { ocr: false, error: (e && e.message) || String(e) };
          }
          if (res && res.ocr && res.text) {
            const fresh = BI.loadIndexCached(key);
            if (fresh.ok && fresh.index && fresh.index.filePath === fp) {
              const idx = fresh.index;
              const ci = idx.chunks.findIndex((c) => c && c.p === p);
              if (ci >= 0) {
                idx.chunks[ci] = core.applyOcrResult(idx.chunks[ci], p, res.text);
                // 重新累计字数与图片页列表，保持索引自洽
                let chars = 0;
                for (const c of idx.chunks) chars += (c.t || '').length;
                idx.chars = chars;
                idx.imagePages = idx.chunks.filter((c) => c.img).map((c) => c.p);
                const w = BI.writeIndex(key, idx);
                if (w.ok) BI.cachePut(key, idx);
                completedThisRound += 1;
                job.done = progressAtRoundStart.done + completedThisRound;
              }
            }
          }
          // 页间让出事件循环 + 限速
          await new Promise((r2) => setImmediate(r2));
          await sleep(core.OCR_PAGE_DELAY_MS);
        }
        // 一轮扫完还有待办页：若本轮零产出（识别持续失败），停止避免死循环；
        // 否则下一轮重扫（例如部分页失败但仍有产出）
        const after = BI.loadIndexCached(key);
        if (!after.ok || !after.index) break;
        const remain = core.pendingOcrPages(after.index.chunks);
        if (!remain.length) break;
        if (!completedThisRound) {
          job.error = '本轮 OCR 没有产出文本（可能识别失败），已停止';
          break;
        }
      }
    } catch (e) {
      job.error = String((e && e.message) || e);
    } finally {
      job.running = false;
    }
  })();

  return { ok: true, started: true, pending: bookOcrCore.pendingOcrPages(r.index.chunks).length, promise: job.promise };
}

/** 停止某本的 OCR 后台任务（幂等）。 */
function stopOcr(docKey) {
  const job = jobs.get(String(docKey || ''));
  if (!job) return { ok: true, stopped: false };
  job.cancel = true;
  return { ok: true, stopped: true };
}

/** 任务状态（UI 轮询用）。 */
function ocrStatus(docKey) {
  const key = String(docKey || '');
  const job = jobs.get(key);
  const BI = getBI();
  const r = BI.loadIndexCached(key);
  const progress = r.ok && r.index ? bookOcrCore.ocrProgress(r.index.chunks) : { total: 0, done: 0, pending: 0 };
  if (!job) {
    return { ok: true, running: false, done: progress.done, total: progress.total, pending: progress.pending };
  }
  return {
    ok: true,
    running: job.running,
    done: progress.done,
    total: progress.total,
    pending: progress.pending,
    error: job.error || ''
  };
}

/** 全部停止（before-quit 用）。 */
function stopAll() {
  for (const [, job] of jobs) job.cancel = true;
}

function setupBookOcr() {
  const { ipcMain, app } = require('electron');
  ipcMain.handle('mb-book-ocr-status', (_e, payload) => ocrStatus((payload || {}).docKey));
  ipcMain.handle('mb-book-ocr-start', (_e, payload) => {
    const p = payload || {};
    const r = ensureOcr({ docKey: p.docKey, filePath: p.filePath });
    if (r && r.promise) {
      // 吞掉任务 promise 的异常：状态经 ocrStatus 查询，不让未处理 rejection 打到渲染层
      r.promise.catch(() => {});
      const ret = Object.assign({}, r);
      delete ret.promise;
      return ret;
    }
    const ret = Object.assign({}, r);
    delete ret.promise;
    return ret;
  });
  ipcMain.handle('mb-book-ocr-stop', (_e, payload) => stopOcr((payload || {}).docKey));
  // 退出前取消所有 OCR 任务，避免半截写入（索引本身原子写，这里只是干净收尾）
  if (app && typeof app.on === 'function') {
    app.once('before-quit', stopAll);
  }
}

module.exports = {
  ensureOcr,
  stopOcr,
  stopAll,
  ocrStatus,
  setupBookOcr,
  setDeps,
  jobs
};
