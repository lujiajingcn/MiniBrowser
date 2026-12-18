'use strict';

/**
 * 摘要缓存与增量索引（Electron 主进程）。
 *
 * 【解决什么】
 * 全文视野（book-index）解决了「读得到」，但用户问「总结这本书」「第 3 章讲什么」时，
 * 过去每次都要 search_book + read_book_pages 把原文重新塞给模型实时总结——慢且贵。
 * 本模块把全书按页分块，逐块生成摘要并缓存到磁盘；下次直接读缓存，不再重复调模型。
 *
 * 【增量机制】
 * 每个块存原文 hash（页码 + 正文的 sha256）。全文索引因文件变化重建后，
 * 逐块比对 hash：相同的块直接复用旧摘要，只有变化的块才重新生成；
 * 整书 digest 也按「块摘要集合的 hash」判定是否复用。文件没变时零模型调用。
 *
 * 【成本控制】
 *  - 分块 60 页/块，单块正文截断到 6000 字，避免单次 token 过大；
 *  - 块间 setImmediate 让出事件循环，不阻塞阅读器；
 *  - 并发去重：同一 docKey 同时只跑一个 build 任务；
 *  - 无模型 / 模型失败时用抽取式摘要兜底，功能始终可用。
 *
 * 目录约定（与 book-index.js 一致）：
 *  - 打包版：<exe 所在目录>/BookSummary
 *  - 开发版：<main.js 所在目录>/BookSummary
 *  - MB_BOOK_SUMMARY_DIR 环境变量可覆盖（诊断/测试用）
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, shell } = require('electron');

const DIR_NAME = 'BookSummary';
const SUMMARY_VERSION = 1;
const BLOCK_PAGES = 60;
const MAX_BLOCK_CHARS = 6000;
const EXTRACT_CHARS = 320;
const DIGEST_CHARS = 2400;
const MAX_SUMMARY_CHARS = 4000;
const MAX_DIGEST_TEXT = 6000;
const MAX_DOCKEY_LEN = 2048;
const MAX_BLOCKS = 200;

// 依赖注入：生产用真实 book-index + agent-core 的轻量摘要调用；
// 单元测试注入假的，避免碰真实 electron / 模型。
let deps = { bookIndex: null, summarize: null };
function bookIndex() {
  if (!deps.bookIndex) deps.bookIndex = require('./book-index.js');
  return deps.bookIndex;
}
function setDeps(d) {
  if (!d) return;
  if (d.bookIndex) deps.bookIndex = d.bookIndex;
  // 显式传 null 可清除注入（测试「无模型」降级路径用）。
  if ('summarize' in d) deps.summarize = typeof d.summarize === 'function' ? d.summarize : null;
}

/** 摘要目录的权威来源。 */
function getSummaryDir() {
  if (process.env.MB_BOOK_SUMMARY_DIR) return path.resolve(process.env.MB_BOOK_SUMMARY_DIR);
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, DIR_NAME);
}

function docKeyToFileName(docKey) {
  const key = String(docKey || '');
  if (!key) throw new Error('docKey 不能为空');
  if (key.length > MAX_DOCKEY_LEN) throw new Error('docKey 过长');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) + '.json';
}

function summaryFilePath(docKey) {
  return path.join(getSummaryDir(), docKeyToFileName(docKey));
}

function computeDocKey(url) {
  return bookIndex().computeDocKey(url);
}

/** 规范化摘要记录；损坏字段退回安全值。 */
function normalizeSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type !== 'book-summary-doc') return null;
  const blocks = [];
  const seen = new Set();
  for (const b of Array.isArray(raw.blocks) ? raw.blocks : []) {
    if (!b || typeof b !== 'object') continue;
    const start = Math.floor(Number(b.start) || 0);
    const end = Math.floor(Number(b.end) || 0);
    if (start < 1 || end < start || seen.has(start + ':' + end)) continue;
    seen.add(start + ':' + end);
    blocks.push({
      start,
      end,
      hash: String(b.hash || '').slice(0, 64),
      chars: Math.floor(Number(b.chars) || 0),
      imgOnly: !!b.imgOnly,
      summary: String(b.summary || '').slice(0, MAX_SUMMARY_CHARS),
      mode: b.mode === 'model' ? 'model' : 'extractive'
    });
  }
  blocks.sort((a, b) => a.start - b.start);
  let digest = null;
  if (raw.digest && typeof raw.digest === 'object') {
    const text = String(raw.digest.text || '').slice(0, MAX_DIGEST_TEXT);
    if (text) {
      digest = {
        text,
        blocksHash: String(raw.digest.blocksHash || '').slice(0, 64),
        mode: raw.digest.mode === 'model' ? 'model' : 'extractive',
        builtAt: String(raw.digest.builtAt || '')
      };
    }
  }
  const stats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  return {
    type: 'book-summary-doc',
    version: SUMMARY_VERSION,
    docKey: String(raw.docKey || '').slice(0, MAX_DOCKEY_LEN),
    filePath: String(raw.filePath || '').slice(0, 4096),
    title: String(raw.title || '').slice(0, 300),
    totalPages: Math.floor(Number(raw.totalPages) || 0),
    indexBuiltAt: String(raw.indexBuiltAt || ''),
    indexSize: Number(raw.indexSize) || 0,
    indexMtimeMs: Number(raw.indexMtimeMs) || 0,
    blocks,
    digest,
    stats: {
      blockCount: Math.floor(Number(stats.blockCount) || 0),
      reusedCount: Math.floor(Number(stats.reusedCount) || 0),
      generatedCount: Math.floor(Number(stats.generatedCount) || 0),
      chars: Math.floor(Number(stats.chars) || 0)
    },
    builtAt: String(raw.builtAt || '')
  };
}

// 内存缓存（最多 4 本）。
const memCache = new Map();
const MEM_CACHE_MAX = 4;
function cachePut(key, value) {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, { value, at: Date.now() });
  while (memCache.size > MEM_CACHE_MAX) memCache.delete(memCache.keys().next().value);
}
function cacheGet(key) {
  const hit = memCache.get(key);
  if (!hit) return null;
  memCache.delete(key);
  memCache.set(key, hit);
  return hit.value;
}

function loadSummary(docKey) {
  let file;
  try { file = summaryFilePath(docKey); } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  const hit = cacheGet(docKey);
  if (hit) return { ok: true, summary: hit, file };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, summary: null, file, newFile: true };
    return { ok: false, error: '读取摘要失败：' + ((e && e.message) || String(e)) };
  }
  let obj;
  try { obj = JSON.parse(raw); } catch (_) { return { ok: false, error: '摘要文件损坏（已忽略；重建时将覆盖）' }; }
  const summary = normalizeSummary(obj);
  if (!summary) return { ok: false, error: '摘要文件格式不正确' };
  cachePut(docKey, summary);
  return { ok: true, summary, file };
}

function writeSummary(docKey, summary) {
  let file;
  try { file = summaryFilePath(docKey); } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(summary), 'utf8');
    fs.renameSync(tmp, file);
    cachePut(docKey, summary);
    return { ok: true, file };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入摘要失败：' + ((e && e.message) || String(e)) };
  }
}

/** 把索引 chunks 切成块，每块算原文 hash。 */
function makeBlocks(index) {
  const total = index.totalPages;
  const byPage = new Map();
  for (const ch of index.chunks || []) byPage.set(ch.p, ch);
  const blocks = [];
  for (let start = 1; start <= total && blocks.length < MAX_BLOCKS; start += BLOCK_PAGES) {
    const end = Math.min(total, start + BLOCK_PAGES - 1);
    let text = '';
    let chars = 0;
    let imgOnly = true;
    for (let p = start; p <= end; p++) {
      const ch = byPage.get(p);
      if (!ch || ch.img || !ch.t) continue;
      imgOnly = false;
      const piece = '\n【第 ' + p + ' 页】\n' + ch.t;
      if (chars + piece.length > MAX_BLOCK_CHARS) {
        // 首页就超限（单页 chunk 可达 8000 字 > 块上限 6000）：截断收录而非整块丢弃——
        // 否则 text='' 会生成「没有可提取的文字」占位摘要，且 sha256('') 被 hash 缓存
        // 固化，之后每次重建都复用占位符、永不重算。截断时避开代理对 halves。
        if (chars === 0) {
          let cut = MAX_BLOCK_CHARS;
          const last = piece.charCodeAt(cut - 1);
          if (last >= 0xd800 && last <= 0xdbff) cut--;
          text = piece.slice(0, cut);
          chars = text.length; // chars 会进统计（stats.chars），截断收录也要计数
        }
        break;
      }
      text += piece;
      chars += piece.length;
    }
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 64);
    blocks.push({ start, end, hash, chars, imgOnly, text });
  }
  return blocks;
}

/** 抽取式兜底摘要：无模型或模型失败时用。 */
function extractive(text, maxChars) {
  const clean = String(text || '').replace(/\n{2,}/g, '\n').replace(/\s+/g, ' ').trim();
  if (!clean) return '（此段没有可提取的文字，可能是图片页）';
  const n = Math.max(120, Math.min(EXTRACT_CHARS, Number(maxChars) || EXTRACT_CHARS));
  return clean.slice(0, n) + (clean.length > n ? '…' : '');
}

/** 调用注入的摘要函数；失败/缺失自动退回抽取式。返回 { text, mode }。 */
async function makeSummary(text, kind) {
  if (imgOnlyGuard(text)) return { text: extractive(text), mode: 'extractive' };
  try {
    if (typeof deps.summarize !== 'function') return { text: extractive(text), mode: 'extractive' };
    const r = await deps.summarize(text, kind);
    const s = String((r && r.content) || r || '').trim();
    return s ? { text: s, mode: 'model' } : { text: extractive(text), mode: 'extractive' };
  } catch (_) {
    return { text: extractive(text), mode: 'extractive' };
  }
}
function imgOnlyGuard(text) {
  return !String(text || '').replace(/\s/g, '');
}

/** 块摘要集合的 hash（用于 digest 增量判定）。 */
function blocksHashOf(blocks) {
  const h = crypto.createHash('sha256');
  for (const b of blocks) h.update(b.start + ':' + b.end + ':' + b.hash + ':' + b.mode + '\n');
  return h.digest('hex').slice(0, 64);
}

// 构建任务表：docKey -> { state, done, total, startedAt, error, promise }
const building = new Map();

/** 查摘要状态。 */
function getStatus(docKey, filePath) {
  const b = building.get(docKey);
  if (b && b.state === 'building') {
    return { status: 'building', done: b.done, total: b.total, progress: b.total ? b.done / b.total : 0 };
  }
  const r = loadSummary(docKey);
  if (!r.ok) return { ok: false, status: 'error', error: r.error };
  if (!r.summary) return { ok: true, status: 'none' };
  // 判断关联文档是否已变化：用文件指纹（mtimeMs + size），与全文索引同口径。
  // 不能用 blocksHash 比对——诊断/增量场景用 maxBlocks 限制块数，块集合不同会误判 stale。
  let stale = false;
  if (filePath) {
    try {
      const st = fs.statSync(filePath);
      stale = st.mtimeMs !== r.summary.indexMtimeMs || st.size !== r.summary.indexSize;
    } catch (_) {
      stale = true;
    }
  }
  return {
    ok: true,
    status: stale ? 'stale' : 'ready',
    blockCount: r.summary.blocks.length,
    hasDigest: !!r.summary.digest,
    builtAt: r.summary.builtAt,
    stats: r.summary.stats
  };
}

/**
 * 构建/更新摘要（await 到完成；并发调用共享同一任务）。
 * @param {object} opts { url, docKey, filePath, title, onProgress, maxBlocks }
 */
async function buildSummary(opts) {
  const o = opts || {};
  const key = o.docKey || computeDocKey(o.url);
  if (!key) return { ok: false, error: 'docKey 不能为空' };

  const ir = bookIndex().loadIndex(key);
  if (!ir.ok) return { ok: false, error: ir.error };
  if (!ir.index) return { ok: false, notReady: true, error: '全文索引尚未建立，请先打开该 PDF 稍候' };
  const index = ir.index;

  const existing = building.get(key);
  if (existing) {
    if (existing.state === 'building') {
      const r = await existing.promise;
      return Object.assign({ shared: true }, r);
    }
    building.delete(key);
  }

  const task = { state: 'building', done: 0, total: 0, startedAt: Date.now(), error: '', promise: null };
  building.set(key, task);

  task.promise = (async () => {
    const allBlocks = makeBlocks(index);
    const maxBlocks = Math.max(1, Math.min(allBlocks.length, Number(o.maxBlocks) || allBlocks.length));
    const blocks = allBlocks.slice(0, maxBlocks);
    task.total = blocks.length;

    const old = loadSummary(key);
    const oldBlocks = new Map();
    if (old.ok && old.summary) {
      for (const b of old.summary.blocks) oldBlocks.set(b.start + ':' + b.end, b);
    }

    let reused = 0;
    let generated = 0;
    let chars = 0;
    const outBlocks = [];
    for (const b of blocks) {
      const k = b.start + ':' + b.end;
      const prev = oldBlocks.get(k);
      let block;
      if (prev && prev.hash === b.hash && prev.summary) {
        block = { start: b.start, end: b.end, hash: b.hash, chars: b.chars, imgOnly: b.imgOnly, summary: prev.summary, mode: prev.mode };
        reused++;
      } else {
        const made = await makeSummary(b.text, 'block');
        block = { start: b.start, end: b.end, hash: b.hash, chars: b.chars, imgOnly: b.imgOnly, summary: made.text, mode: made.mode };
        generated++;
      }
      outBlocks.push(block);
      chars += block.chars;
      task.done++;
      if (typeof o.onProgress === 'function') {
        try { o.onProgress(task.done, task.total); } catch (_) { /* ignore */ }
      }
      await new Promise((r) => setImmediate(r));
    }

    // digest：块摘要集合没变且旧 digest 可用则复用，否则重新生成。
    const bHash = blocksHashOf(outBlocks);
    let digest = null;
    const oldDigest = old.ok && old.summary && old.summary.digest && old.summary.digest.blocksHash === bHash
      ? old.summary.digest : null;
    if (oldDigest) {
      digest = { text: oldDigest.text, blocksHash: bHash, mode: oldDigest.mode, builtAt: oldDigest.builtAt || '' };
    } else {
      const digestInput = outBlocks.map((b) => '【第 ' + b.start + '-' + b.end + ' 页】\n' + b.summary).join('\n\n').slice(0, DIGEST_CHARS);
      const made = await makeSummary(digestInput, 'digest');
      digest = {
        text: String(made.text).slice(0, MAX_DIGEST_TEXT),
        blocksHash: bHash,
        mode: made.mode,
        builtAt: new Date().toISOString()
      };
    }

    const summary = {
      type: 'book-summary-doc',
      version: SUMMARY_VERSION,
      docKey: key,
      filePath: String(o.filePath || index.filePath || ''),
      title: String(o.title || index.title || ''),
      totalPages: index.totalPages,
      indexBuiltAt: index.builtAt || '',
      indexSize: index.size || 0,
      indexMtimeMs: index.mtimeMs || 0,
      blocks: outBlocks.map((b) => ({ start: b.start, end: b.end, hash: b.hash, chars: b.chars, imgOnly: b.imgOnly, summary: b.summary, mode: b.mode })),
      digest,
      stats: { blockCount: outBlocks.length, reusedCount: reused, generatedCount: generated, chars },
      builtAt: new Date().toISOString()
    };
    const w = writeSummary(key, summary);
    if (!w.ok) throw new Error(w.error);
    task.state = 'done';
    return {
      ok: true,
      blockCount: outBlocks.length,
      reusedCount: reused,
      generatedCount: generated,
      hasDigest: !!digest,
      mode: digest ? digest.mode : 'extractive'
    };
  })();

  try {
    return await task.promise;
  } catch (e) {
    task.state = 'error';
    task.error = String((e && e.message) || e);
    return { ok: false, error: task.error };
  }
}

/** 后台确保摘要存在：不等待完成。 */
function ensureSummary(opts) {
  const o = opts || {};
  const key = o.docKey || computeDocKey(o.url);
  const st = getStatus(key, o.filePath || '');
  if (st.status === 'ready' || st.status === 'building') return { ok: true, started: false, status: st.status };
  buildSummary(o).catch(() => {});
  return { ok: true, started: true, status: 'building' };
}

/** 取整书摘要（含各章块概览）。 */
function getDigest(docKey) {
  const r = loadSummary(docKey);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.summary) return { ok: false, notReady: true, error: '这本书的摘要尚未建立' };
  const s = r.summary;
  return {
    ok: true,
    title: s.title,
    totalPages: s.totalPages,
    digest: s.digest ? s.digest.text : '',
    digestMode: s.digest ? s.digest.mode : '',
    builtAt: s.builtAt,
    stats: s.stats,
    chapters: s.blocks.map((b) => ({ start: b.start, end: b.end, summary: b.summary }))
  };
}

/** 按页范围 / 主题取块摘要。 */
function getBlockSummary(docKey, opts) {
  const o = opts || {};
  const r = loadSummary(docKey);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.summary) return { ok: false, notReady: true, error: '这本书的摘要尚未建立' };
  const blocks = r.summary.blocks;
  const start = Number(o.start);
  const end = Number(o.end);
  let picked = blocks;
  if (Number.isFinite(start) && start > 0) {
    const s = Math.floor(start);
    const e = Number.isFinite(end) && end >= s ? Math.floor(end) : s;
    picked = blocks.filter((b) => b.end >= s && b.start <= e);
  } else if (o.topic) {
    const q = String(o.topic).toLowerCase().trim();
    picked = blocks.filter((b) => b.summary.toLowerCase().indexOf(q) >= 0);
  }
  if (!picked.length) {
    return { ok: true, totalPages: r.summary.totalPages, blocks: [], note: '没有匹配的摘要块，可换页码范围或用 search_book 检索关键词。' };
  }
  return {
    ok: true,
    totalPages: r.summary.totalPages,
    blocks: picked.map((b) => ({ start: b.start, end: b.end, summary: b.summary, mode: b.mode, imgOnly: b.imgOnly }))
  };
}

/** 清除摘要（移入回收站，可恢复）。 */
async function clearSummary(docKey) {
  let file;
  try { file = summaryFilePath(docKey); } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  memCache.delete(docKey);
  building.delete(docKey);
  if (!fs.existsSync(file)) return { ok: true, removed: false };
  try {
    if (shell && shell.trashItem) await shell.trashItem(file);
    else fs.unlinkSync(file);
  } catch (e) {
    if (fs.existsSync(file)) return { ok: false, error: (e && e.message) || String(e) };
  }
  return { ok: true, removed: true };
}

function setupBookSummary() {
  ipcMain.handle('mb-book-summary-status', (_e, payload) => {
    const p = payload || {};
    return getStatus(p.docKey, p.filePath || '');
  });
  ipcMain.handle('mb-book-summary-build', async (_e, payload) => buildSummary(payload || {}));
  ipcMain.handle('mb-book-summary-ensure', (_e, payload) => ensureSummary(payload || {}));
  ipcMain.handle('mb-book-summary-digest', (_e, docKey) => getDigest(docKey));
  ipcMain.handle('mb-book-summary-blocks', (_e, payload) => getBlockSummary((payload || {}).docKey, payload || {}));
  ipcMain.handle('mb-book-summary-clear', async (_e, docKey) => clearSummary(docKey));
}

module.exports = {
  setupBookSummary,
  setDeps,
  getSummaryDir,
  docKeyToFileName,
  summaryFilePath,
  computeDocKey,
  normalizeSummary,
  loadSummary,
  writeSummary,
  makeBlocks,
  extractive,
  blocksHashOf,
  getStatus,
  buildSummary,
  ensureSummary,
  getDigest,
  getBlockSummary,
  clearSummary,
  DIR_NAME,
  BLOCK_PAGES
};
