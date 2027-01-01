'use strict';

/**
 * PDF 朗读·纯逻辑（无 Electron / DOM 依赖，Node 可直接单测）。
 *
 * 【真源与内联】
 * 本文件是唯一真源：vendor/pdfjs/viewer/pdf-viewer.js 是普通页面脚本
 * （CSP script-src 'self'，不能 require），由 tools/inline-pdf-speak.js
 * 把本文件内联进去（仿 tools/inline-point-read.js 的做法）。
 * 改完本文件后运行 `node tools/inline-pdf-speak.js` 同步，--check 用于测试前校验。
 *
 * 【为什么朗读逻辑要单独一层】
 * vendor 阅读器里查找（mb-find-hit）已经趟出「页面文本 ↔ 文本层 span」
 * 的对齐路子，但它的匹配是「整段关键词 vs 整页文本」，粒度太粗。
 * 朗读需要**句子级**对齐：念到第几句就高亮那几个 span。本文件负责：
 *  - 切句（与 reader-mode.js 的 splitSentences 同一套规则：句末标点收尾，
 *    英文句点后必须跟空白才算句末，避免切开 3.14 / example.com）；
 *  - 句子 → 文本层字符区间定位（精确匹配优先，空白差异兜底——
 *    getPageText 的文本含 hasEOL 换行，而 textLayer.textContent 没有，
 *    跨行句子按原文匹配必然失配，必须走忽略空白）。
 *
 * 【与 reader-mode 的刻意差异】
 * reader-mode 是「改 DOM：把文本节点包成句子 span」；PDF 文本层是 pdf.js
 * 管理的（缩放/翻页会销毁重建，标注锚点依赖字符偏移），绝不能重构它的 DOM，
 * 只允许在现有 span 上加/去 class。所以这里输出**字符区间**而不是 span 列表，
 * 由 viewer 侧用与查找同款的 spansForRange 映射成 span。
 */

/** 语速档位（与工具栏 ± 步进共用；展示用 data-label + CSS attr()）。 */
const RATE_PRESETS = [0.8, 1, 1.2, 1.5, 2];

/** 单页句数安全上限：正常版面一页几十句，防御异常文档撑爆内存。 */
const MAX_SENTENCES_PER_PAGE = 2000;

/**
 * 断句：句末标点收尾；英文句点后必须跟空白/结尾才算句末。
 * 规则与 reader-mode.js splitSentences 逐字对齐（两处口径一旦分叉，
 * 「网页朗读」和「PDF 朗读」的断句听感会不一致）。
 */
function splitSentences(text) {
  const chars = String(text || '');
  const stops = '。！？!?；;…';
  const out = [];
  let buf = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    if (stops.indexOf(ch) >= 0) { out.push(buf); buf = ''; continue; }
    if (ch === '.') {
      const nextCode = i + 1 < chars.length ? chars.charCodeAt(i + 1) : 0;
      if (nextCode === 0 || nextCode === 32 || nextCode === 10 || nextCode === 9) { out.push(buf); buf = ''; }
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * 把整页文本切成带字符偏移的句子。
 * @returns {Array<{from:number,to:number,text:string}>} 区间 [from,to)，text 为原文切片
 */
function buildPageSentences(text) {
  const chars = String(text || '');
  const parts = splitSentences(chars);
  const out = [];
  let at = 0;
  for (let i = 0; i < parts.length && out.length < MAX_SENTENCES_PER_PAGE; i++) {
    const p = parts[i];
    const from = chars.indexOf(p, at);
    if (from < 0) { at += p.length; continue; } // 理论不可达（splitSentences 按序拼接）；防御性跳过
    at = from + p.length;
    if (!p.trim()) continue; // 纯空白/纯换行片段不进朗读队列
    out.push({ from: from, to: from + p.length, text: p });
  }
  return out;
}

/**
 * 在文本层全文里定位一段句子的字符区间（用于映射到 span）。
 *
 * 精确匹配优先；失配时走「忽略空白」兜底并带回原串偏移——
 * getPageText 的文本在 hasEOL 处插了 '\n'，textLayer.textContent 没有，
 * 跨行句子按原文匹配必然失配。
 *
 * @param {string} needle 句子原文（可含换行）
 * @param {string} haystack 文本层全文（textContent 拼接）
 * @returns {{from:number,to:number}|null} 区间 [from,to)；找不到返回 null
 */
function locateRange(needle, haystack) {
  const n = String(needle || '');
  const h = String(haystack || '');
  if (!n.trim() || !h) return null;
  const exact = h.toLowerCase().indexOf(n.toLowerCase());
  if (exact >= 0) return { from: exact, to: exact + n.length };

  // 兜底：两边都把空白去掉再匹配，用索引映射表还原到原串偏移。
  const flatChars = [];
  const map = []; // flat 下标 → haystack 原下标
  for (let i = 0; i < h.length; i++) {
    const ch = h[i];
    if (/\s/.test(ch)) continue;
    flatChars.push(ch.toLowerCase());
    map.push(i);
  }
  const flat = flatChars.join('');
  const needleFlat = n.replace(/\s+/g, '').toLowerCase();
  if (!needleFlat) return null;
  const at = flat.indexOf(needleFlat);
  if (at < 0) return null;
  const from = map[at];
  const lastFlat = at + needleFlat.length - 1;
  const to = map[lastFlat] + 1;
  return { from: from, to: to };
}

/** 语速钳制： SpeechSynthesisUtterance.rate 合法域 0.1~10，这里收紧到 0.5~3。 */
function clampRate(rate) {
  const v = Number(rate);
  if (!Number.isFinite(v)) return 1;
  return Math.min(3, Math.max(0.5, v));
}

/**
 * 语速 ± 步进：贴近当前值向 dir 方向走一档；超出预设范围时线性 ±0.1 兜底。
 * @returns {number} 新语速（已钳制）
 */
function rateStep(rate, dir) {
  const cur = clampRate(rate);
  const d = dir >= 0 ? 1 : -1;
  if (d > 0) {
    for (let i = 0; i < RATE_PRESETS.length; i++) {
      if (RATE_PRESETS[i] > cur + 1e-6) return RATE_PRESETS[i];
    }
    return clampRate(cur + 0.1);
  }
  for (let i = RATE_PRESETS.length - 1; i >= 0; i--) {
    if (RATE_PRESETS[i] < cur - 1e-6) return RATE_PRESETS[i];
  }
  return clampRate(cur - 0.1);
}

/** 粗判句子语言：CJK 占比过半按中文（zh-CN），否则英文（en-US）。 */
function isCjkDominant(text) {
  const s = String(text || '');
  let cjk = 0;
  let letters = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk++;
    else if (/\p{L}/u.test(ch)) letters++;
  }
  return cjk * 2 > cjk + letters;
}

module.exports = {
  RATE_PRESETS,
  MAX_SENTENCES_PER_PAGE,
  splitSentences,
  buildPageSentences,
  locateRange,
  clampRate,
  rateStep,
  isCjkDominant
};
