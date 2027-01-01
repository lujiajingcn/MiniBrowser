'use strict';

/**
 * 全书 OCR 缓存·纯逻辑（无 Electron 依赖，Node 可直接单测）。
 *
 * 【解决什么】
 * book-index 对扫描版 PDF 的空文本页只标记 img=1，AI 全书问答/检索对扫描内容是盲的。
 * 本模块提供 OCR 队列的纯逻辑：从索引里挑出待 OCR 页、把 OCR 结果合并回索引块、
 * 分批与限速参数。真正的后台循环与 IPC 在 book-ocr.js（主进程）。
 *
 * 【数据形态约定（与 book-index.js 一致）】
 *  索引块：{ p: 页码, t: 文本, img: 0|1, ocr: 0|1 }
 *  - img=1 且 ocr=1：t 是该页的 OCR 识别文本（可检索/可读）；
 *  - img=1 且 ocr=0：该页还没有 OCR 文本（t 为空），属于待办页。
 */

const OCR_BATCH = 4;          // 每批页数（一次 await 批次的粒度）
const OCR_PAGE_DELAY_MS = 300; // 页间隔：让出主线程，AI 读当前页的请求能插队
const MAX_OCR_PAGE_CHARS = 8000; // 与 book-index MAX_CHUNK_CHARS 同口径

/** 从索引块里挑出待 OCR 的页码（图片页且没有 OCR 文本），按页码升序。 */
function pendingOcrPages(chunks) {
  const out = [];
  for (const c of Array.isArray(chunks) ? chunks : []) {
    if (!c || typeof c !== 'object') continue;
    const p = Math.floor(Number(c.p) || 0);
    if (p < 1) continue;
    if (c.img && !c.t) out.push(p);
  }
  out.sort((a, b) => a - b);
  return out;
}

/** 把一页 OCR 结果合并回索引块；返回新块对象（不改入参）。非 OCR 结果返回原引用。 */
function applyOcrResult(chunk, page, text) {
  if (!chunk || typeof chunk !== 'object') return chunk;
  if (Math.floor(Number(chunk.p) || 0) !== Math.floor(Number(page) || 0)) return chunk;
  const t = String(text || '').trim().slice(0, MAX_OCR_PAGE_CHARS);
  if (!t) return chunk;
  return { p: chunk.p, t, img: 1, ocr: 1 };
}

/** 把页码列表切成 OCR 批次。 */
function batchesOf(pages, size) {
  const n = Math.max(1, Math.floor(Number(size) || OCR_BATCH));
  const out = [];
  const list = Array.isArray(pages) ? pages : [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** 是否值得自动启动 OCR（有图片页且确实还有待办页）。 */
function shouldAutoStart(index) {
  if (!index || typeof index !== 'object') return false;
  if (!Array.isArray(index.imagePages) || !index.imagePages.length) return false;
  return pendingOcrPages(index.chunks).length > 0;
}

/** 状态快照（给 getStatus / UI 用）。 */
function ocrProgress(chunks) {
  const list = Array.isArray(chunks) ? chunks : [];
  let total = 0;
  let done = 0;
  for (const c of list) {
    if (!c || typeof c !== 'object' || !c.img) continue;
    total += 1;
    if (c.t) done += 1;
  }
  return { total, done, pending: total - done };
}

module.exports = {
  pendingOcrPages,
  applyOcrResult,
  batchesOf,
  shouldAutoStart,
  ocrProgress,
  OCR_BATCH,
  OCR_PAGE_DELAY_MS,
  MAX_OCR_PAGE_CHARS
};
