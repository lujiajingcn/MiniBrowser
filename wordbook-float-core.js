'use strict';

/**
 * 单词本悬浮释义的匹配规则（纯逻辑，不依赖 Electron / DOM，可在 Node 里直接单测）。
 *
 * 【这个模块做什么】
 * 宿主工具栏「悬浮释义」开关打开后，guest 要把单词本里收藏过的单词在正文中的
 * 每一处出现都标出来、并在附近悬浮它的音标与释义。本文件负责其中的两步纯逻辑：
 *   1. wbfBuildDict   —— 把单词本条目规范化成「归一词 → 条目」映射（去重、释义优先）；
 *   2. wbfFindMatches —— 扫描一段文本，返回其中所有收藏词的命中区间。
 * DOM 包裹、浮卡渲染、视口可见性判定在 webview-preload.js 的悬浮释义段。
 *
 * 【分词规则：与 point-read-core 的一处刻意偏差】
 * 点读取词（pointReadWordRangeAt）从落点向两侧扩展，CJK 也参与扩展、含 CJK 的
 * 词一律判不命中 —— 因为点读要弹词典卡，宁可不出也不能出错词。
 * 悬浮释义的目标不同：它只是给正文里已有的词做注释。学习者的文档里中英混排
 * 非常常见（「这个scenario很重要」），紧贴中文的英文单词恰恰是最需要悬浮释义的。
 * 所以这里把 CJK 及一切非拉丁字母字符都当作词边界，token 只由拉丁字母/数字
 * （含拉丁扩展变音）与词内连接符（连字符/撇号）构成。
 *
 * 【归一词口径与 wordbook.js 一致】
 * wbfNormKey 与 wordbook.js 的 normalizeWord、point-read-core.js 的 stripWord
 * 同口径：只保留 Unicode 字母数字并转小写。收藏时存的词（"don't"）与文本里的
 * 词（"Don't"）都归一成 "dont"，才能对上。test-wordbook-float.js 里钉死了这条。
 *
 * 【本文件会被内联进 webview-preload.js】
 * <webview> 的 preload 跑在完全沙箱化的 guest 进程里，require 不了任何外部模块，
 * 不内联会导致**整个 preload 加载失败**、页内能力全部失效。
 * 真源仍是本文件（Node 单测直接 require 它），由 tools/inline-wordbook-float.js
 * 同步进 webview-preload.js 的内联块。
 */

/** 词长上限：与 dictionary.js / point-read-core.js 的 MAX_WORD_LEN 一致。 */
const WBF_MAX_WORD_LEN = 64;

/** 单篇文档最多包裹的标记数：防止极高频词（如 the）铺出几千个 span 拖垮页面。 */
const WBF_MAX_MATCHES = 2000;

/** 单次扫描的字符预算：超长文档（>800 万字符）只扫前段，保证开关即时响应。 */
const WBF_MAX_SCAN_CHARS = 8000000;

/**
 * token 正则：拉丁字母/数字串（含拉丁扩展变音），词内允许连字符/撇号连接。
 *
 * - Latin Extended-A/B 变音区（café / naïve / résumé）：
 *   离线 ECDICT 词头全是 ASCII，但 AI 翻译兜底收藏可能产生带变音的词；
 * - CJK、假名、韩文、标点、空白都不在字符类里 → 天然是词边界，
 *   「这个scenario很重要」能取出 scenario；
 * - 连接符只在两侧都是字母数字时才把两段连起来（与 point-read-core 的
 *   isInnerJoiner 同理）：take-off / don't 是一个词，word - word 是两个词。
 */
const WBF_TOKEN_RE = /[A-Za-z0-9\u00C0-\u024F]+(?:['\u2019\u2018-][A-Za-z0-9\u00C0-\u024F]+)*/g;

/** 归一词：与 wordbook.js normalizeWord / point-read-core stripWord 同口径。 */
function wbfNormKey(word) {
  return String(word == null ? '' : word).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * 把单词本条目规范化成匹配词典：key=归一词 → { word, phonetic, translation }。
 * - 跳过无效条目（没有单词 / 归一后为空 / 超过词长上限）；
 * - 同一个词有多条收藏（从不同文档、不同位置收藏过）时合并成一条：
 *   释义优先取有释义的那条、音标补缺 —— 悬浮卡内容以最丰富者为准。
 *
 * @param {Array<{word:string, phonetic?:string, translation?:string}>} items
 * @returns {Map<string, {word:string, phonetic:string, translation:string}>}
 */
function wbfBuildDict(items) {
  const map = new Map();
  const list = Array.isArray(items) ? items : [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const word = String(it.word == null ? '' : it.word).trim();
    if (!word) continue;
    const key = wbfNormKey(word);
    if (!key || key.length > WBF_MAX_WORD_LEN) continue;
    const phonetic = String(it.phonetic == null ? '' : it.phonetic).trim();
    const translation = String(it.translation == null ? '' : it.translation).trim();
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { word: word, phonetic: phonetic, translation: translation });
      continue;
    }
    // 同词多条：有释义/音标的条目补进已有记录，空值不覆盖非空值
    if (!prev.translation && translation) prev.translation = translation;
    if (!prev.phonetic && phonetic) prev.phonetic = phonetic;
  }
  return map;
}

/**
 * 找出一段文本里所有收藏词的出现位置（不重叠、按文本顺序）。
 *
 * @param {string} text 单个文本节点的文本
 * @param {Map<string, {word:string, phonetic:string, translation:string}>} dict wbfBuildDict 的产物
 * @returns {Array<{start:number, end:number, key:string}>} 半开区间，可直接喂给 DOM Range
 */
function wbfFindMatches(text, dict) {
  const s = String(text == null ? '' : text);
  const out = [];
  if (!s || !dict || typeof dict.get !== 'function' || !dict.size) return out;
  WBF_TOKEN_RE.lastIndex = 0; // /g 正则是模块级共享的，用前复位
  let m;
  while ((m = WBF_TOKEN_RE.exec(s)) !== null) {
    const token = m[0];
    const key = wbfNormKey(token);
    if (!key || key.length > WBF_MAX_WORD_LEN) continue;
    if (!dict.has(key)) continue;
    out.push({ start: m.index, end: m.index + token.length, key: key });
    if (out.length >= WBF_MAX_MATCHES) break;
  }
  return out;
}

/**
 * 计算右侧释义栏（文档右侧空白处的竖排卡片列）的几何位置。
 *
 * 卡片列总是右对齐贴着视口右缘（扣掉滚动条宽度后的 clientWidth）：
 *  - 正文右边界到视口右缘之间的留白够宽（>= minWidth + 两侧 margin）时，
 *    栏宽取留白宽度、封顶 maxWidth —— 卡片完全落在右侧空白处，不盖正文；
 *  - 留白不够（放大阅读、窄窗口、正文铺满整宽）时退化为贴右缘的窄浮栏
 *    （宽 min(260, maxWidth)），宁可略压到正文边缘也不让卡片甩到中间；
 *  - 顶部 topInset / 底部 bottomInset 避开 PDF 工具栏与宿主右下角状态胶囊。
 *
 * @param {{viewportWidth:number, viewportHeight:number, contentRight:number,
 *   topInset?:number, bottomInset?:number, margin?:number, minWidth?:number,
 *   maxWidth?:number, gap?:number}} opts
 * @returns {{x:number, width:number, top:number, bottom:number, gap:number, inMargin:boolean}}
 */
function wbfPlanColumn(opts) {
  const o = opts || {};
  const vw = Math.max(0, Number(o.viewportWidth) || 0);
  const vh = Math.max(0, Number(o.viewportHeight) || 0);
  const margin = o.margin == null ? 8 : Math.max(0, Number(o.margin) || 0);
  const minWidth = o.minWidth == null ? 160 : Math.max(40, Number(o.minWidth) || 0);
  const maxWidth = o.maxWidth == null ? 300 : Math.max(minWidth, Number(o.maxWidth) || 0);
  const gap = o.gap == null ? 6 : Math.max(0, Number(o.gap) || 0);
  const top = Math.max(0, Number(o.topInset) || 0);
  const bottom = Math.max(top, vh - Math.max(0, Number(o.bottomInset) || 0));
  let contentRight = Number(o.contentRight);
  if (!Number.isFinite(contentRight) || contentRight <= 0) contentRight = vw;
  contentRight = Math.min(contentRight, vw);
  const blank = vw - contentRight;
  let width = 0;
  let inMargin = false;
  if (blank >= minWidth + margin * 2) {
    width = Math.min(maxWidth, Math.floor(blank - margin * 2));
    inMargin = true;
  } else {
    // 右侧没有足够留白：贴右缘的浮栏，宽度尽量小以减少遮挡
    width = Math.min(maxWidth, Math.floor(vw - margin * 2), 260);
  }
  width = Math.max(1, width);
  const x = Math.max(margin, vw - margin - width);
  return { x: x, width: width, top: top, bottom: bottom, gap: gap, inMargin: inMargin };
}

/**
 * 把释义卡排进右侧竖栏：按对应单词的纵向锚点排序，逐张向下摆放，
 * 锚点太密放不下时顺延到上一张下方 + gap —— 卡片之间永不重叠。
 * 同一个词（key 相同）只保留最靠上的一处，避免同一屏出现多张重复卡；
 * 超出底边的卡片丢弃（调用方据此隐藏，不硬挤成重叠）。
 *
 * @param {Array<{key:string, anchorY:number, height:number}>} cards
 * @param {{top:number, bottom:number, gap?:number}} opts
 * @returns {{placed:Array<{key:string, y:number, height:number}>, dropped:number}}
 */
function wbfStackCards(cards, opts) {
  const o = opts || {};
  const top = Number(o.top) || 0;
  const bottom = Number.isFinite(Number(o.bottom)) ? Number(o.bottom) : Infinity;
  const gap = o.gap == null ? 6 : Math.max(0, Number(o.gap) || 0);
  const list = Array.isArray(cards) ? cards.filter((c) => c && typeof c === 'object') : [];
  const sorted = list.slice().sort((a, b) => {
    const ay = Number.isFinite(Number(a.anchorY)) ? Number(a.anchorY) : top;
    const by = Number.isFinite(Number(b.anchorY)) ? Number(b.anchorY) : top;
    return ay - by;
  });
  const placed = [];
  const seen = new Set();
  let cursor = top;
  let dropped = 0;
  for (const c of sorted) {
    const key = String(c.key == null ? '' : c.key);
    if (!key || seen.has(key)) { dropped++; continue; }
    seen.add(key);
    const h = Math.max(0, Number(c.height) || 0);
    const anchor = Number.isFinite(Number(c.anchorY)) ? Number(c.anchorY) : top;
    let y = Math.max(top, Math.min(anchor, bottom - h));
    y = Math.max(y, cursor);
    if (y + h > bottom + 0.5) { dropped++; continue; }
    placed.push({ key: key, y: Math.round(y), height: h });
    cursor = y + h + gap;
  }
  return { placed: placed, dropped: dropped };
}
module.exports = {
  WBF_MAX_WORD_LEN,
  WBF_MAX_MATCHES,
  WBF_MAX_SCAN_CHARS,
  wbfNormKey,
  wbfBuildDict,
  wbfFindMatches,
  wbfPlanColumn,
  wbfStackCards
};