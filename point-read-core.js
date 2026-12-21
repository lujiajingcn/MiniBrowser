'use strict';

/**
 * 点读取词规则（纯逻辑，不依赖 Electron / DOM，可在 Node 里直接单测）。
 *
 * 【移植来源】AudioBook 客户端
 *   AudioBookPlayer/app/src/main/java/com/audiobook/audiobookplayer/DictionaryManager.kt
 *   的 pointReadWordRangeAt / pointReadWordAt / isEnglishWord / stripWord，
 *   规则逐条对齐（各函数注释里标注了对照关系）。
 *
 * 【为什么点读要有一套自己的取词规则】
 * 「划词查词」（MiniBrowser 已有，见 dictionary-ui.js）拿到的选区**已经是一个词**，
 * 只需剥掉首尾标点；而「点读」拿到的是**单击落点** —— 落点可能落在词中间
 * （点 hello 的 e），也可能落在空白 / 标点 / 汉字上，必须自己确定词的边界。
 * 输入形态不同，判定口径也不同，分开写才不会互相污染。
 *
 * 【与 AudioBook 的一处刻意偏差】
 * AudioBook 不限词长；这里超过 MAX_WORD_LEN（64，与 dictionary.js 查词上限一致）
 * 直接判定为不命中 —— 超长「词」在 ECDICT 里必然查不到，放行只会让用户
 * 白等一次查词。
 *
 * 【本文件会被内联进 webview-preload.js】
 * <webview> 的 preload 跑在完全沙箱化的 guest 进程里，require 不了任何外部模块，
 * 不内联会导致**整个 preload 加载失败**、页内能力全部失效。
 * 真源仍是本文件（Node 单测直接 require 它），由 tools/inline-point-read.js
 * 同步进 webview-preload.js 的内联块。
 */

/** 查词词长上限：与 dictionary.js 的 MAX_WORD_LEN 一致。 */
const MAX_WORD_LEN = 64;

/**
 * CJK / 假名 / 韩文的码位区间。
 * 与 AudioBook DictionaryManager.isCjkOrKana **完全同口径** ——
 * 「能否点读」与「能否查词」两处判定一旦分叉，就会出现
 * 「点读认得但查不到」或「查得到但点不中」的错位。
 */
function isCjkCode(code) {
  return (code >= 0x2e80 && code <= 0x9fff) ||
         (code >= 0xac00 && code <= 0xd7af) ||
         (code >= 0xf900 && code <= 0xfaff);
}

/** 是不是 CJK / 假名 / 韩文。 */
function isCjk(ch) {
  if (!ch) return false;
  return isCjkCode(ch.codePointAt(0));
}

/**
 * 是不是「英文字母」：Unicode 字母 **且** 不是 CJK。
 * 对应 AudioBook 的「落点本身必须是 Char.isLetter 且不是 CJK」。
 */
function isEnglishLetter(ch) {
  if (!ch) return false;
  if (isCjk(ch)) return false;
  return /\p{L}/u.test(ch);
}

/**
 * 字母或数字。
 *
 * 【数字要不要并入词内】要 —— COVID19 / COVID-19 要能整体取到，
 * 查询侧再由 stripWord 归一（连字符、撇号都被剔掉）命中词条。
 * 注意这里包含 CJK 字母：与 AudioBook 的 Char.isLetterOrDigit 同口径，
 * 「你好hello」会被扩成「你好hello」，随后被 isEnglishWord 判掉。
 */
function isAlnum(ch) {
  if (!ch) return false;
  return /[\p{L}\p{N}]/u.test(ch);
}

/**
 * 词内允许出现的「连接符」—— 只在**词的内部**才继续扩展。
 *
 * 只有当连字符 / 撇号两侧都是字母数字时才算一个词的一部分：
 *  - take-off / don't / it's  ⇒ 整个是一个词（ECDICT 里是真词条）
 *  - word — word（破折号两侧有空格）、引号"、句尾 .  ⇒ 不是
 *
 * 判定「两侧有字母」是关键：不带这个条件，hello-world 连字符两侧都有字母会被
 * 当成一整个词，而 he--ll 这种畸形串会被切碎。
 */
function isInnerJoiner(text, i) {
  if (i <= 0 || i >= text.length - 1) return false;
  const c = text[i];
  if (c !== '-' && c !== '\u2019' && c !== '\u2018' && c !== "'") return false;
  return isAlnum(text[i - 1]) && isAlnum(text[i + 1]);
}

/**
 * strip-word：只保留字母数字并转小写。
 * 与 MiniBrowser dictionary.js 的 stripWord、AudioBook DictionaryManager.stripWord
 * 三方同口径（查词侧靠它把 take-off / Take Off / TAKEOFF 归一到同一个键）。
 */
function stripWord(text) {
  return String(text || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * 是不是「可查的英文词」：
 *  - 含 CJK 字符 → 不是英文词（点读不命中）
 *  - stripWord 后为空（纯符号 / 标点）→ 不是
 */
function isEnglishWord(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return false;
  for (const ch of s) {
    if (isCjk(ch)) return false;
  }
  return stripWord(s).length > 0;
}

/**
 * 点读取词（区间版）：返回命中词在 text 里的 **[start, end) 半开区间**；不命中返回 null。
 *
 * 与 AudioBook pointReadWordRangeAt 同规则（它返回闭区间，这里用半开区间，
 * 方便直接喂给 DOM Range 的 setStart/setEnd）：
 *  1. 落点必须是**字母且非 CJK** —— 点中文、点标点、点空白一律不命中；
 *  2. 向两侧扩展：字母数字继续扩，词内连接符（take-off / don't）整体并入；
 *  3. 扩出来的词必须通过 isEnglishWord（纯符号 / 含 CJK 一律不命中）。
 *
 * 【为什么落点不在词上就返回 null，而不是「找右边最近的词」】
 * 那会让用户点句号弹出上一个词、或点中文字却查到英文 —— 定位错觉比「没反应」
 * 更糟。调用方拿到 null 应当什么都不做，不要自己找替补词。
 *
 * @param {string} text 词所在的文本（一般是某个文本节点的内容）
 * @param {number} offset 落点在该文本中的字符下标
 * @returns {{start:number,end:number}|null}
 */
function pointReadWordRangeAt(text, offset) {
  const s = String(text == null ? '' : text);
  if (!s.length) return null;
  const off = Number(offset);
  if (!Number.isFinite(off) || off < 0 || off >= s.length) return null;
  const idx = Math.floor(off);
  // 落点本身必须是字母且非 CJK
  if (!isEnglishLetter(s[idx])) return null;

  let start = idx;
  while (start > 0) {
    if (isInnerJoiner(s, start - 1)) {
      start -= 2;
      continue;
    }
    if (!isAlnum(s[start - 1])) break;
    start--;
  }

  let end = idx + 1;
  while (end < s.length) {
    if (isInnerJoiner(s, end)) {
      end += 2;
      continue;
    }
    if (!isAlnum(s[end])) break;
    end++;
  }

  const word = s.slice(start, end);
  if (!word || word.length > MAX_WORD_LEN) return null;
  if (!isEnglishWord(word)) return null;
  return { start, end };
}

/**
 * 点读取词（只要词，不要位置）。区间版见 pointReadWordRangeAt。
 * @returns {string|null}
 */
function pointReadWordAt(text, offset) {
  const r = pointReadWordRangeAt(text, offset);
  if (!r) return null;
  return String(text).slice(r.start, r.end);
}

module.exports = {
  MAX_WORD_LEN,
  isCjkCode,
  isCjk,
  isEnglishLetter,
  isAlnum,
  isInnerJoiner,
  stripWord,
  isEnglishWord,
  pointReadWordRangeAt,
  pointReadWordAt
};
