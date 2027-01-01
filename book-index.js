'use strict';

/**
 * 全文视野：PDF 分块索引（Electron 主进程）。
 *
 * 【解决什么】
 * 过去 AI 只能读「当前页 + 相邻几页」（agent-protocol MAX_PAGE_CHARS=12000），
 * 用户问「总结这本书」「第 3 章讲什么」答不了。本模块在后台把整本 PDF 的
 * 文字按页建成索引，提供三个只读工具让 AI 按需检索/分段阅读：
 *   search_book / read_book_pages / book_outline
 *
 * 【为什么不全文 OCR】
 * 实测 C++ Primer（53MB / 1384 页）纯文字提取只要约 2 秒；但 126 页空文本
 * 若逐页 OCR 需要 2 分钟以上。所以索引阶段对空文本页只标记 img=1，
 * 等用户真正翻到那页时由既有 readCurrentPageText 按需 OCR（每次约 1 秒）。
 *
 * 【性能与安全】
 *  - 分批（50 页/批）复用 pdf-text.js 的 utility process，批间 setImmediate
 *    让出事件循环，AI 读当前页的请求能插队，不阻塞阅读器；
 *  - 索引按 docKey 存到程序同级 BookIndex/，文件名 sha256，原子写；
 *  - 以 filePath 的 mtimeMs + size 做增量失效，文件变了自动重建；
 *  - 并发去重：同一 docKey 同时只跑一个构建任务。
 *
 * 目录约定（与 reading-progress.js 一致）：
 *  - 打包版：<exe 所在目录>/BookIndex
 *  - 开发版：<main.js 所在目录>/BookIndex
 *  - MB_BOOK_INDEX_DIR 环境变量可覆盖（诊断/测试用）
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PDFURL = require('./pdf-url.js');
const { ipcMain, app, shell } = require('electron');

const DIR_NAME = 'BookIndex';
const INDEX_VERSION = 1;
const BATCH_PAGES = 50;
const MAX_CHUNK_CHARS = 8000;
const MAX_INDEX_CHARS = 8000000; // 单本索引字数硬上限，防异常文件撑爆磁盘
const MAX_QUERY_LEN = 100;
const MAX_RESULTS = 8;
const SNIPPET_CHARS = 180;
const MAX_OUTLINE = 400;
const MAX_TITLE_LEN = 300;
const MAX_DOCKEY_LEN = 2048;

// 依赖注入：生产用 pdf-text.js；单元测试注入假 reader，避免碰真实 pdf.js。
let deps = { pdf: null };
function pdf() {
  if (!deps.pdf) deps.pdf = require('./pdf-text.js');
  return deps.pdf;
}
function setDeps(d) {
  if (d && d.pdf) deps.pdf = d.pdf;
}

/** 索引目录的权威来源。 */
function getIndexDir() {
  if (process.env.MB_BOOK_INDEX_DIR) return path.resolve(process.env.MB_BOOK_INDEX_DIR);
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, DIR_NAME);
}

/** docKey → 安全文件名（sha256 前 24 位）。 */
function docKeyToFileName(docKey) {
  const key = String(docKey || '');
  if (!key) throw new Error('docKey 不能为空');
  if (key.length > MAX_DOCKEY_LEN) throw new Error('docKey 过长');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) + '.json';
}

function indexFilePath(docKey) {
  return path.join(getIndexDir(), docKeyToFileName(docKey));
}

/** 去掉 # 片段与查询串，得到稳定 docKey（本地 PDF 统一回落 file:// URL）。 */
function computeDocKey(url) {
  const s = String(url || '').trim();
  const mapped = PDFURL.docKeyOf(s);
  return String(mapped || s).split('#')[0].split('?')[0];
}

/** 规范化索引记录；损坏字段退回安全值。 */
function normalizeIndex(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type !== 'book-index-doc') return null;
  const chunks = [];
  const seen = new Set();
  for (const c of Array.isArray(raw.chunks) ? raw.chunks : []) {
    if (!c || typeof c !== 'object') continue;
    const p = Math.floor(Number(c.p) || 0);
    if (p < 1 || seen.has(p)) continue;
    seen.add(p);
    const img = !!c.img;
    const ocr = !!(img && c.ocr); // OCR 标记只对图片页有意义
    let t = String(c.t || '').slice(0, MAX_CHUNK_CHARS);
    if (img && !ocr) t = ''; // 无 OCR 文本的图片页不携带正文
    if (!img && !t) continue;
    chunks.push({ p, t, img: img ? 1 : 0, ocr: ocr ? 1 : 0 });
  }
  chunks.sort((a, b) => a.p - b.p);
  const imagePages = chunks.filter((c) => c.img).map((c) => c.p);
  const outline = [];
  for (const o of Array.isArray(raw.outline) ? raw.outline : []) {
    if (!o || typeof o !== 'object') continue;
    const title = String(o.title || '').slice(0, 80);
    const page = Math.floor(Number(o.page) || 0);
    if (!title || page < 1) continue;
    outline.push({ title, page, level: Math.max(1, Math.min(3, Number(o.level) || 1)) });
    if (outline.length >= MAX_OUTLINE) break;
  }
  return {
    type: 'book-index-doc',
    version: INDEX_VERSION,
    docKey: String(raw.docKey || '').slice(0, MAX_DOCKEY_LEN),
    filePath: String(raw.filePath || '').slice(0, 4096),
    title: String(raw.title || '').slice(0, MAX_TITLE_LEN),
    totalPages: Math.floor(Number(raw.totalPages) || 0),
    mtimeMs: Number(raw.mtimeMs) || 0,
    size: Number(raw.size) || 0,
    builtAt: String(raw.builtAt || ''),
    chars: Math.floor(Number(raw.chars) || 0),
    chunks,
    imagePages,
    outline
  };
}

// 内存缓存：避免每次检索都解析 1~2MB 的 JSON。最多 5 本，简单 LRU。
const memCache = new Map();
const MEM_CACHE_MAX = 5;
function cachePut(key, index) {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, { index, at: Date.now() });
  while (memCache.size > MEM_CACHE_MAX) {
    memCache.delete(memCache.keys().next().value);
  }
}
function cacheGet(key) {
  const hit = memCache.get(key);
  if (hit) {
    // 刷新 LRU 顺序
    memCache.delete(key);
    memCache.set(key, hit);
    return hit.index;
  }
  return null;
}

/** 读索引（不缓存，供状态检查用）。 */
function loadIndex(docKey) {
  let file;
  try {
    file = indexFilePath(docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), index: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, index: null, file, newFile: true };
    return { ok: false, error: '读取索引失败：' + ((e && e.message) || String(e)), index: null };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    // 文案必须与实际行为一致：buildIndex 只认 status==='ready' 短路，损坏文件
    // 重建后会被 writeIndex 直接覆盖——旧文案「不会覆盖」会把排查方向带偏。
    return { ok: false, error: '索引文件损坏（已忽略；重建时将覆盖）', index: null };
  }
  const index = normalizeIndex(obj);
  if (!index) return { ok: false, error: '索引文件格式不正确', index: null };
  return { ok: true, index, file };
}

/** 读索引（带内存缓存）。 */
function loadIndexCached(docKey) {
  const hit = cacheGet(docKey);
  if (hit) return { ok: true, index: hit };
  const r = loadIndex(docKey);
  if (r.ok && r.index) cachePut(docKey, r.index);
  return r;
}

/** 原子写入。 */
function writeIndex(docKey, index) {
  let file;
  try {
    file = indexFilePath(docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(index), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, file };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入索引失败：' + ((e && e.message) || String(e)) };
  }
}

// ---------- 非 PDF 文档取文 ----------
//
// 全文索引原本只处理 PDF。这里补上本地文本类文档：txt / md 直接读，
// docx / epub / rtf / csv 等复用 content-convert 的转换器，再把 HTML 剥成纯文本。
// 取文失败就明确报错，不静默产出空索引。

const TEXT_TAB = String.fromCharCode(9);
const TEXT_LF = String.fromCharCode(10);
const TEXT_CR = String.fromCharCode(13);
const REPLACEMENT_CHAR = String.fromCharCode(65533);

// 容器型文档：扩展名 → content-convert 的 kind
const CONVERT_KINDS = {
  '.docx': 'docx', '.epub': 'epub', '.rtf': 'rtf', '.csv': 'csv',
  '.mobi': 'mobi', '.azw': 'azw', '.azw3': 'azw3', '.xlsx': 'xlsx', '.pptx': 'pptx',
  '.cbz': 'cbz', '.fb2': 'fb2'
};
// 纯文本型文档
const PLAIN_EXTS = ['.txt', '.text', '.md', '.markdown', '.log'];

function isIndexableFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.pdf') return true;
  if (PLAIN_EXTS.indexOf(ext) >= 0) return true;
  if (CONVERT_KINDS[ext]) return true;
  return ext === '.html' || ext === '.htm';
}

/** HTML → 纯文本（按块级标签断行，去脚本样式与实体） */
function htmlToText(html) {
  let t = String(html || '');
  t = t.replace(new RegExp('<script[^>]*>[^]*?</script[^>]*>', 'gi'), ' ');
  t = t.replace(new RegExp('<style[^>]*>[^]*?</style[^>]*>', 'gi'), ' ');
  // <title> 是文档名不是正文，去掉，否则标题会在索引里重复一遍
  t = t.replace(new RegExp('<title[^>]*>[^]*?</title[^>]*>', 'gi'), ' ');
  t = t.replace(new RegExp('</(?:p|div|h[1-6]|li|tr|section|article|blockquote|pre)[^>]*>', 'gi'), TEXT_LF);
  t = t.replace(new RegExp('<br[^>]*>', 'gi'), TEXT_LF);
  t = t.replace(new RegExp('<[^>]*>', 'g'), ' ');
  t = t.split('&nbsp;').join(' ').split('&amp;').join('&').split('&lt;').join('<')
    .split('&gt;').join('>').split('&quot;').join('"').split('&#39;').join("'");
  t = t.split(TEXT_CR).join('').split(TEXT_TAB).join(' ');
  t = t.replace(new RegExp(' {2,}', 'g'), ' ');
  t = t.replace(new RegExp('(?:' + TEXT_LF + '){3,}', 'g'), TEXT_LF + TEXT_LF);
  return t.trim();
}

/** 读文本文件：UTF-8 优先，出现替换字符再按 GBK 解 */
function decodeTextBuffer(buf) {
  const utf8 = buf.toString('utf8');
  if (utf8.indexOf(REPLACEMENT_CHAR) < 0) return utf8;
  try {
    const iconv = require('iconv-lite');
    return iconv.decode(buf, 'gbk');
  } catch (_) {
    try { return require('./vendor/iconv-lite').decode(buf, 'gbk'); } catch (__) { return utf8; }
  }
}

/** 非 PDF 文档取纯文本 */
function extractPlainText(filePath) {
  const fp = String(filePath || '');
  const ext = path.extname(fp).toLowerCase();
  let buf;
  try { buf = fs.readFileSync(fp); } catch (e) { return { ok: false, error: '读取文件失败：' + ((e && e.message) || String(e)) }; }
  if (ext === '.html' || ext === '.htm') return { ok: true, text: htmlToText(decodeTextBuffer(buf)) };
  if (ext === '.md' || ext === '.markdown') {
    // Markdown 走一次转换：索引里不留 # ** 这些标记，目录推断也才认得出标题
    const raw = decodeTextBuffer(buf);
    try {
      const conv = require('./content-convert.js');
      return { ok: true, text: htmlToText(String(conv.renderDocument('markdown', raw, { filePath: fp }) || '')) };
    } catch (_) {
      return { ok: true, text: raw.trim() };
    }
  }
  if (PLAIN_EXTS.indexOf(ext) >= 0) return { ok: true, text: decodeTextBuffer(buf).trim() };
  const kind = CONVERT_KINDS[ext];
  if (!kind) return { ok: false, error: '暂不支持为该格式建立全文索引' };
  try {
    const conv = require('./content-convert.js');
    // renderDocument 返回的是整页 HTML 字符串（不是对象）
    const html = String(conv.renderDocument(kind, buf, { filePath: fp }) || '');
    return { ok: true, text: htmlToText(html) };
  } catch (e) {
    return { ok: false, error: '解析文档失败：' + ((e && e.message) || String(e)) };
  }
}

/** 长文本切块（尽量在换行处断开） */
function chunkText(text) {
  const out = [];
  const s = String(text || '');
  let pos = 0;
  while (pos < s.length && out.length < 4000) {
    let end = Math.min(s.length, pos + MAX_CHUNK_CHARS);
    if (end < s.length) {
      const cut = s.slice(pos, end).lastIndexOf(TEXT_LF);
      if (cut > MAX_CHUNK_CHARS / 2) end = pos + cut + 1;
    }
    const piece = s.slice(pos, end).trim();
    if (piece) out.push({ p: out.length + 1, t: piece, img: 0, ocr: 0 });
    pos = end;
  }
  return out;
}

/** 从每页开头几行推断目录；不追求精确，作为 AI 的阅读地图。 */
function inferOutline(chunks) {
  const rules = [
    { re: /^\s*第\s*[0-9０-９一二三四五六七八九十百]+\s*[章节部篇]/, level: 1 },
    { re: /^\s*(chapter|part|section)\s+\d+/i, level: 1 },
    { re: /^\s*\d+(\.\d+){1,2}\s+[\u4e00-\u9fa5A-Za-z]/, level: 2 }
  ];
  const seenTitles = new Set();
  const out = [];
  for (const ch of chunks) {
    if (ch.img || !ch.t) continue;
    const lines = ch.t.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4);
    for (const line of lines) {
      if (!line || line.length > 40 || /^\d+$/.test(line)) continue;
      let level = 0;
      for (const rule of rules) {
        if (rule.re.test(line)) { level = rule.level; break; }
      }
      // 短行、无句末标点，可能是居中标题；仅作三级线索
      if (!level && line.length <= 24 && !/[。！？，；：,.!?;:]$/.test(line)) level = 3;
      if (!level) continue;
      const key = line.toLowerCase();
      if (seenTitles.has(key)) continue; // 页眉重复，跳过
      seenTitles.add(key);
      out.push({ title: line.slice(0, 80), page: ch.p, level });
      break;
    }
    if (out.length >= MAX_OUTLINE) break;
  }
  return out;
}

// 构建任务表：docKey -> { state, done, total, startedAt, error, promise }
const building = new Map();

/** 查索引状态。传入 filePath 可判断是否需要增量重建。 */
function getStatus(docKey, filePath) {
  const b = building.get(docKey);
  if (b && b.state === 'building') {
    return {
      status: 'building',
      done: b.done,
      total: b.total,
      progress: b.total ? b.done / b.total : 0
    };
  }
  const r = loadIndexCached(docKey);
  if (!r.ok) return { ok: false, status: 'error', error: r.error };
  if (!r.index) return { ok: true, status: 'none' };
  let stale = false;
  if (filePath) {
    try {
      const st = fs.statSync(filePath);
      stale = st.mtimeMs !== r.index.mtimeMs || st.size !== r.index.size;
    } catch (_) {
      stale = true;
    }
  }
  return {
    ok: true,
    status: stale ? 'stale' : 'ready',
    totalPages: r.index.totalPages,
    builtAt: r.index.builtAt,
    imagePages: r.index.imagePages.length,
    chunks: r.index.chunks.length,
    // 图片页 OCR 进度（book-ocr-core 纯逻辑，无环依赖）
    ocr: require('./book-ocr-core').ocrProgress(r.index.chunks)
  };
}

/**
 * 构建索引（await 到完成；并发调用共享同一个任务）。
 * @param {object} opts { url, docKey, filePath, title, onProgress }
 */
async function buildIndex(opts) {
  const o = opts || {};
  const key = o.docKey || computeDocKey(o.url);
  const url = o.url || key;
  let fp = o.filePath || '';
  if (!fp) {
    try { fp = PDFURL.filePathOf(url) || ''; } catch (_) { /* ignore */ }
  }
  if (!fp) return { ok: false, error: '全文索引目前仅支持本地文档（PDF / TXT / Markdown / DOCX / EPUB 等）' };

  // 已构建且文件未变：直接返回
  const st = getStatus(key, fp);
  if (st.status === 'ready') {
    return { ok: true, cached: true, totalPages: st.totalPages, imagePages: st.imagePages };
  }

  // 并发去重：正在构建则等待同一个 promise
  const existing = building.get(key);
  if (existing) {
    if (existing.state === 'building') {
      const r = await existing.promise;
      return Object.assign({ shared: true }, r);
    }
    if (existing.state === 'done') {
      // 关键：进程内已完成也不能无条件复用 —— 文件可能在上次构建后被改写。
      const recheck = getStatus(key, fp);
      if (recheck.status === 'ready') {
        return { ok: true, cached: true, totalPages: existing.totalPages, imagePages: existing.imagePages };
      }
      building.delete(key); // 文件已变化（stale）或索引丢失，重新构建
    } else {
      building.delete(key); // 上次失败，重新来
    }
  }

  const task = { state: 'building', done: 0, total: 0, startedAt: Date.now(), error: '', promise: null };
  building.set(key, task);

  task.promise = (async () => {
    // 非 PDF（txt / md / docx / epub 等）走纯文本索引：块的序号当作段号用
    if (path.extname(fp).toLowerCase() !== '.pdf') {
      const r = extractPlainText(fp);
      if (!r.ok) throw new Error(r.error || '无法提取正文');
      const chunks = chunkText(r.text);
      if (!chunks.length) throw new Error('文档里没有可索引的文字');
      const stat = fs.statSync(fp);
      let chars = 0;
      for (const c of chunks) chars += c.t.length;
      const index = {
        type: 'book-index-doc',
        version: INDEX_VERSION,
        docKey: key,
        filePath: fp,
        title: String(o.title || '').slice(0, MAX_TITLE_LEN),
        totalPages: chunks.length,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        builtAt: new Date().toISOString(),
        chars: chars,
        chunks: chunks,
        imagePages: [],
        outline: inferOutline(chunks)
      };
      const w = writeIndex(key, index);
      if (!w.ok) throw new Error(w.error);
      cachePut(key, index);
      task.state = 'done';
      task.totalPages = chunks.length;
      task.imagePages = 0;
      return { ok: true, totalPages: chunks.length, imagePages: 0, chars: chars, text: true };
    }

    const reader = pdf();
    const total = await reader.readTotalPages(fp);
    if (!Number(total) || total <= 0) throw new Error('无法读取 PDF 页数，可能是文件损坏或已加密');
    task.total = total;

    const chunks = [];
    let chars = 0;
    for (let start = 1; start <= total; start += BATCH_PAGES) {
      const end = Math.min(total, start + BATCH_PAGES - 1);
      const pages = [];
      for (let p = start; p <= end; p++) pages.push(p);
      const res = await reader.readPagesText(fp, pages);
      const byPage = new Map();
      if (res && res.ok && Array.isArray(res.items)) {
        for (const it of res.items) {
          if (!it) continue;
          byPage.set(Number(it.page) || 0, String(it.text || ''));
        }
      }
      for (const p of pages) {
        const text = (byPage.get(p) || '').slice(0, MAX_CHUNK_CHARS);
        if (text.trim()) {
          chunks.push({ p, t: text, img: 0, ocr: 0 });
          chars += text.length;
        } else {
          // 空文本页只标记，不做 OCR —— 后台全书 OCR 由 book-ocr.js 在建完后接手
          chunks.push({ p, t: '', img: 1, ocr: 0 });
        }
      }
      task.done = end;
      if (typeof o.onProgress === 'function') {
        try { o.onProgress(task.done, task.total); } catch (_) { /* ignore */ }
      }
      // 让出事件循环：AI 读当前页的请求可以插队，读大书时阅读器不卡顿。
      await new Promise((r) => setImmediate(r));
      if (chars >= MAX_INDEX_CHARS) break;
    }

    const stat = fs.statSync(fp);
    const index = {
      type: 'book-index-doc',
      version: INDEX_VERSION,
      docKey: key,
      filePath: fp,
      title: String(o.title || '').slice(0, MAX_TITLE_LEN),
      totalPages: total,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      builtAt: new Date().toISOString(),
      chars,
      chunks,
      imagePages: chunks.filter((c) => c.img).map((c) => c.p),
      outline: inferOutline(chunks)
    };
    const w = writeIndex(key, index);
    if (!w.ok) throw new Error(w.error);
    cachePut(key, index);
    task.state = 'done';
    task.totalPages = total;
    task.imagePages = index.imagePages.length;
    // 扫描书（有图片页）：建完索引后自动接手后台全书 OCR（可 MB_BOOK_OCR=0 关闭）。
    // 懒加载避免 book-ocr.js ⇄ book-index.js 环依赖；启动失败不影响索引结果。
    if (index.imagePages.length && process.env.MB_BOOK_OCR !== '0') {
      try {
        const ocrStart = require('./book-ocr.js').ensureOcr({ docKey: key, filePath: fp });
        if (ocrStart && ocrStart.promise) ocrStart.promise.catch(() => {});
      } catch (_) { /* ignore */ }
    }
    return { ok: true, totalPages: total, imagePages: index.imagePages.length, chars };
  })();

  try {
    return await task.promise;
  } catch (e) {
    task.state = 'error';
    task.error = String((e && e.message) || e);
    return { ok: false, error: task.error };
  }
}

/** 后台确保索引存在：不等待完成，供打开 PDF 时预建（幂等）。 */
function ensureIndex(opts) {
  const o = opts || {};
  const key = o.docKey || computeDocKey(o.url);
  const url = o.url || key;
  let fp = o.filePath || '';
  if (!fp) {
    try { fp = PDFURL.filePathOf(url) || ''; } catch (_) { /* ignore */ }
  }
  if (!fp) return { ok: false, started: false, error: '仅支持本地文档' };
  const st = getStatus(key, fp);
  if (st.status === 'ready' || st.status === 'building') {
    return { ok: true, started: false, status: st.status };
  }
  // 故意不 await：让打开流程立即继续，构建在后台跑。
  buildIndex({ url, docKey: key, filePath: fp, title: o.title }).catch(() => {});
  return { ok: true, started: true, status: 'building' };
}

/** 检索词切分：英文/数字按词，中文按 2-gram，兼顾召回与实现简单。 */
function queryTerms(query) {
  const q = String(query || '').toLowerCase().trim().slice(0, MAX_QUERY_LEN);
  const terms = [];
  for (const m of q.matchAll(/[a-z0-9_]{2,}/g)) terms.push(m[0]);
  const cjk = q.replace(/[^\u4e00-\u9fa5]/g, '');
  for (let i = 0; i + 1 < cjk.length; i++) terms.push(cjk.slice(i, i + 2));
  if (!terms.length && cjk.length === 1) terms.push(cjk);
  return Array.from(new Set(terms)).slice(0, 24);
}

/** 在正文里找命中词附近的一段，给模型当证据。 */
function makeSnippet(text, terms) {
  const s = String(text || '');
  let at = -1;
  for (const t of terms) {
    const i = s.toLowerCase().indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) at = 0;
  const from = Math.max(0, at - Math.floor(SNIPPET_CHARS / 3));
  const piece = s.slice(from, from + SNIPPET_CHARS);
  return (from > 0 ? '…' : '') + piece + (from + SNIPPET_CHARS < s.length ? '…' : '');
}

/** 全书关键词检索。 */
function searchBook(docKey, query, limit) {
  const r = loadIndexCached(docKey);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.index) return { ok: false, error: '这本书的全文索引尚未建立，请稍候或先用当前页回答' };
  const terms = queryTerms(query);
  if (!terms.length) return { ok: false, error: '检索词为空' };
  const scored = [];
  for (const ch of r.index.chunks) {
    // 图片页若已有 OCR 文本（ocr=1）同样参与检索
    if (!ch.t) continue;
    const low = ch.t.toLowerCase();
    let hit = 0;
    for (const t of terms) if (low.indexOf(t) >= 0) hit++;
    if (hit > 0) scored.push({ page: ch.p, hit, text: ch.t, ocr: !!ch.img });
  }
  scored.sort((a, b) => b.hit - a.hit || a.page - b.page);
  const n = Math.max(1, Math.min(20, Number(limit) || MAX_RESULTS));
  const results = scored.slice(0, n).map((x) => ({
    page: x.page,
    score: x.hit,
    snippet: makeSnippet(x.text, terms),
    fromOcr: x.ocr ? 1 : 0
  }));
  return {
    ok: true,
    query: String(query || '').slice(0, MAX_QUERY_LEN),
    totalPages: r.index.totalPages,
    totalHits: scored.length,
    results
  };
}

/** 读取指定页范围正文（给模型分段读书用）。 */
function readBookPages(docKey, start, end) {
  const r = loadIndexCached(docKey);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.index) return { ok: false, error: '这本书的全文索引尚未建立' };
  const total = r.index.totalPages;
  const s = Math.max(1, Math.floor(Number(start) || 1));
  const e = Math.min(total, Math.floor(Number(end) || s));
  if (e < s) return { ok: false, error: '页码范围无效（结束页小于起始页）' };
  if (e - s + 1 > 40) return { ok: false, error: '单次最多读 40 页，请缩小页码范围' };

  let out = '';
  let used = 0;
  const imagePages = [];
  const LIMIT = 30000;
  for (const ch of r.index.chunks) {
    if (ch.p < s || ch.p > e) continue;
    const head = '\n【第 ' + ch.p + ' 页】\n';
    if (ch.img && ch.t) {
      // 图片页的 OCR 识别文本（book-ocr 后台缓存产出）
      imagePages.push(ch.p);
      const piece = head + '（OCR 识别文本）\n' + ch.t + '\n';
      if (used + piece.length > LIMIT) {
        out += head + '（OCR 文本超长，本次已截断）\n';
        break;
      }
      out += piece;
      used += piece.length;
      continue;
    }
    if (ch.img) {
      imagePages.push(ch.p);
      out += head + '（此页为图片页，索引中没有文字；后台 OCR 进行中或未开始，可稍后再问）\n';
      used += head.length + 30;
      continue;
    }
    if (used + head.length + ch.t.length > LIMIT) {
      const room = Math.max(0, LIMIT - used - head.length);
      out += head + ch.t.slice(0, room) + '\n…（本次读取已截断）';
      break;
    }
    out += head + ch.t;
    used += head.length + ch.t.length;
  }
  return {
    ok: true,
    start: s,
    end: e,
    totalPages: total,
    text: out,
    imagePages,
    note: imagePages.length
      ? '其中图片页（无文字层）：' + imagePages.join('、') + '；已有 OCR 文本的页已直接给出，其余可稍后再问（后台 OCR 会逐步补全）'
      : ''
  };
}

/** 返回目录/大纲（若索引未识别出标题，则按页给出粗略分段）。 */
function bookOutline(docKey) {
  const r = loadIndexCached(docKey);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.index) return { ok: false, error: '这本书的全文索引尚未建立' };
  let outline = r.index.outline || [];
  if (!outline.length && r.index.totalPages > 0) {
    // 没识别出标题时，每 50 页给一个粗略锚点，至少能分段阅读。
    outline = [];
    for (let p = 1; p <= r.index.totalPages; p += 50) {
      outline.push({ title: '第 ' + p + ' 页起', page: p, level: 2 });
    }
  }
  return {
    ok: true,
    title: r.index.title,
    totalPages: r.index.totalPages,
    chars: r.index.chars,
    imagePages: r.index.imagePages.length,
    outline: outline.slice(0, MAX_OUTLINE)
  };
}

/** 清除索引（移入回收站，可恢复）。 */
async function clearIndex(docKey) {
  let file;
  try {
    file = indexFilePath(docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  memCache.delete(docKey);
  building.delete(docKey);
  if (!fs.existsSync(file)) return { ok: true, removed: false };
  if (!shell || !shell.trashItem) return { ok: false, error: '当前环境不支持回收站' };
  try {
    await shell.trashItem(file);
  } catch (e) {
    if (fs.existsSync(file)) return { ok: false, error: (e && e.message) || String(e) };
  }
  return { ok: true, removed: true };
}

function setupBookIndex() {
  ipcMain.handle('mb-book-index-status', (_e, payload) => {
    const p = payload || {};
    return getStatus(p.docKey, p.filePath || '');
  });
  ipcMain.handle('mb-book-index-ensure', (_e, payload) => ensureIndex(payload || {}));
  ipcMain.handle('mb-book-index-build', async (_e, payload) => buildIndex(payload || {}));
}

module.exports = {
  setupBookIndex,
  setDeps,
  getIndexDir,
  docKeyToFileName,
  indexFilePath,
  computeDocKey,
  normalizeIndex,
  loadIndex,
  loadIndexCached,
  writeIndex,
  cachePut,
  getStatus,
  buildIndex,
  ensureIndex,
  queryTerms,
  makeSnippet,
  searchBook,
  readBookPages,
  bookOutline,
  inferOutline,
  clearIndex,
  extractPlainText,
  chunkText,
  htmlToText,
  isIndexableFile,
  DIR_NAME,
  BATCH_PAGES
};
