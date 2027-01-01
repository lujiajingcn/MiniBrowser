'use strict';

/**
 * 跨文档库全文检索（Electron 主进程）。
 *
 * 【解决什么】
 * book-index 的 search_book 是单文档的，知识库只搜收藏/标注/笔记。
 * 「我在哪本书里读到过 XX」目前无处可搜。本模块聚合 BookIndex/ 里的
 * 所有文档索引（含扫描页 OCR 文本，见 book-ocr.js），一次关键词检索返回
 * 「哪些文档、第几页、命中片段」。
 *
 * 【设计】
 *  - 数据源就是 BookIndex/*.json 磁盘文件，不建第二份索引：检索是低频操作，
 *    现场扫文件足够快（单文件 ≤8MB 字数上限，扫描 ≤120 个索引）；
 *  - 词切分与片段提取复用 book-index 的 queryTerms / makeSnippet（同口径）；
 *  - 每个文档给总命中数 + 前 3 个最命中页；文档按总命中数排序；
 *  - 损坏/陈旧索引文件跳过不报错（陈旧由 book-index 自身的 mtime 失效机制处理）；
 *  - 纯检索逻辑（matchIndexObject）无 Electron 依赖，Node 单测直接 require。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_SEARCH_DOCS = 120;   // 最多扫多少个索引文件（按 mtime 新到旧）
const MAX_HITS_PER_DOC = 3;    // 每个文档返回的命中页数
const MAX_DOCS_RETURNED = 10;  // 返回的文档数上限
const MAX_QUERY_LEN = 100;

function getBI() {
  return require('./book-index.js');
}

/** 列出 BookIndex 目录里的索引文件（mtime 新到旧）。 */
function listIndexFiles() {
  const BI = getBI();
  let dir;
  try { dir = BI.getIndexDir(); } catch (_) { return []; }
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const files = [];
  for (const n of names) {
    if (!/\.json$/i.test(n) || n.includes('.tmp-')) continue;
    const full = path.join(dir, n);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) files.push({ file: full, mtimeMs: st.mtimeMs });
    } catch (_) { /* ignore */ }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, MAX_SEARCH_DOCS);
}

/**
 * 在单个索引对象里检索（纯逻辑，book-search-all 自身可测）。
 * @returns {{docKey,title,filePath,totalPages,totalHits,hits:Array}|null} 无命中返回 null
 */
function matchIndexObject(index, terms) {
  if (!index || typeof index !== 'object' || !Array.isArray(index.chunks)) return null;
  const scored = [];
  for (const ch of index.chunks) {
    if (!ch || !ch.t) continue; // 图片页无 OCR 文本则跳过（有 OCR 文本照常检索）
    const low = ch.t.toLowerCase();
    let hit = 0;
    for (const t of terms) if (low.indexOf(t) >= 0) hit++;
    if (hit > 0) scored.push({ page: ch.p, hit, text: ch.t });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.hit - a.hit || a.page - b.page);
  return {
    docKey: String(index.docKey || ''),
    title: String(index.title || ''),
    filePath: String(index.filePath || ''),
    totalPages: Math.floor(Number(index.totalPages) || 0),
    totalHits: scored.length,
    hits: scored.slice(0, MAX_HITS_PER_DOC).map((x) => ({
      page: x.page,
      score: x.hit,
      snippet: getBI().makeSnippet(x.text, terms),
      fromOcr: x.page && index.chunks.find((c) => c && c.p === x.page && c.img) ? 1 : 0
    }))
  };
}

/**
 * 跨文档库检索。
 * @param {string} query 关键词（空格分隔多词，与 book-index 同口径）
 * @returns {{ok:boolean, query?:string, docsScanned?:number, totalHits?:number, docs?:Array, error?:string}}
 */
function searchAll(query) {
  const BI = getBI();
  const q = String(query || '').trim().slice(0, MAX_QUERY_LEN);
  const terms = BI.queryTerms(q);
  if (!terms.length) return { ok: false, error: '检索词为空' };

  const files = listIndexFiles();
  const docs = [];
  let docsScanned = 0;
  for (const f of files) {
    let raw;
    try { raw = fs.readFileSync(f.file, 'utf8'); } catch (_) { continue; }
    let obj;
    try { obj = JSON.parse(raw); } catch (_) { continue; }
    const index = BI.normalizeIndex(obj);
    if (!index || !index.docKey) continue;
    docsScanned += 1;
    const m = matchIndexObject(index, terms);
    if (m) docs.push(m);
  }
  docs.sort((a, b) => b.totalHits - a.totalHits ||
    (b.hits[0] && b.hits[0].score || 0) - (a.hits[0] && a.hits[0].score || 0));
  const result = docs.slice(0, MAX_DOCS_RETURNED);
  return {
    ok: true,
    query: q,
    docsScanned,
    totalHits: docs.reduce((s, d) => s + d.totalHits, 0),
    docs: result
  };
}

function setupBookSearchAll() {
  const { ipcMain } = require('electron');
  ipcMain.handle('mb-book-search-all', (_e, payload) => {
    const p = payload || {};
    return searchAll(p.query);
  });
}

module.exports = {
  searchAll,
  matchIndexObject,
  listIndexFiles,
  setupBookSearchAll,
  MAX_SEARCH_DOCS,
  MAX_HITS_PER_DOC,
  MAX_DOCS_RETURNED
};
