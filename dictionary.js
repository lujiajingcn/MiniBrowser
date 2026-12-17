'use strict';

/**
 * 离线英汉词典模块（Electron 主进程）。
 *
 * 词库来源：ECDICT（https://github.com/skywind3000/ECDICT），由
 *   tools/build-dictionary-data.py 从全量 CSV 抽取高频词生成
 *   dict-data/ecdict-lite.json（约 1.8 万词 / 2.9MB）。
 *
 * 三条与 AudioBook DictionaryManager 一致的约定：
 *  ① 查询走 sw（strip-word：去非字母数字 + 小写），不是原词精确匹配。
 *     Running / take-off / don't 都要能命中。
 *  ② translation 里的 "\\n" 是字面量两字符，normalize 时转成真换行。
 *  ③ 一个 sw 可能命中多个 word（大小写/连字符撞车），全部返回。
 *
 * 词形还原用 ECDICT exchange 字段（如 "d:looked/s:looks/p:looked/i:looking"），
 * 避免引入额外词形库：查 looked 未命中时按 exchange 反查原型 looked→look。
 *
 * 对外只提供查词能力，不含网络；长句/查不到的兜底由调用方（agent-core）负责。
 */

const fs = require('node:fs');
const path = require('node:path');

const DICT_FILE = path.join(__dirname, 'dict-data', 'ecdict-lite.json');
const MAX_WORD_LEN = 64;
const MAX_SUGGEST = 8;
const MAX_CACHE = 500;
const MAX_TRANSLATION_CHARS = 1200;

let dict = null;          // { version, count, bySw: Map<string, entry[]>, byLemma: Map<string, string[]> }
let loadError = '';

/** strip-word：去所有非字母数字 + 转小写。 */
function stripWord(s) {
  return String(s || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/** 是否值得走离线查词：单个词（含连字符/撇号），长度合理。 */
function looksLikeWord(text) {
  const t = String(text || '').trim();
  if (!t || t.length > MAX_WORD_LEN) return false;
  // 含空格/换行/中文 → 不是单词，交给 AI 兜底
  if (/[\s\u4e00-\u9fff]/.test(t)) return false;
  // 至少要有一个字母
  return /[A-Za-z]/.test(t);
}

/** 把字面量 \n 转成真换行，压缩多余空行。 */
function normalizeTranslation(t) {
  return String(t || '')
    .replace(/\\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TRANSLATION_CHARS);
}

function loadDict() {
  if (dict) return dict;
  if (loadError) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(DICT_FILE, 'utf8'));
    const bySw = new Map();
    const byLemma = new Map();
    for (const e of raw.words || []) {
      if (!e || !e.s) continue;
      if (!bySw.has(e.s)) bySw.set(e.s, []);
      bySw.get(e.s).push(e);
      // 收集词形 → 原型：d:/p:/i:/s:/r: 都指向主词条 e.w
      if (e.x) {
        // ECDICT exchange 用 / 分隔（如 p:looked/i:looking/3:looks/d:looked），
        // 少数库也用空格，两种都兼容。
        for (const token of String(e.x).split(/[\s/]+/)) {
          const m = /^([0-9dpsiert]):(.+)$/.exec(token);
          if (!m) continue;
          const form = stripWord(m[2]);
          if (!form || form === e.s) continue;
          if (!byLemma.has(form)) byLemma.set(form, new Set());
          byLemma.get(form).add(e.s);
        }
      }
    }
    // Set → Array
    for (const [k, v] of byLemma) byLemma.set(k, Array.from(v));
    dict = { version: raw.version || 1, count: raw.count || 0, bySw, byLemma };
    return dict;
  } catch (err) {
    loadError = (err && err.message) || String(err);
    return null;
  }
}

const cache = new Map();
function cacheGet(k) {
  if (!cache.has(k)) return undefined;
  const v = cache.get(k);
  cache.delete(k);
  cache.set(k, v);
  return v;
}
function cacheSet(k, v) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(k, v);
}

function entryToResult(e) {
  return {
    word: e.w,
    phonetic: e.p || '',
    translation: normalizeTranslation(e.t),
    collins: e.c || 0,
    oxford: e.o || 0,
    tags: e.g ? String(e.g).split(',') : [],
    exchange: e.x || ''
  };
}

/**
 * 查词。返回 { ok, query, sw, found, entries, via, suggestions }。
 * - via: 'exact' | 'lemma' | 'none'
 * - found: entries.length > 0
 */
function lookup(rawWord) {
  const word = String(rawWord || '').trim();
  if (!word || word.length > MAX_WORD_LEN) {
    return { ok: false, error: '查询词为空或过长' };
  }
  const ck = word.toLowerCase();
  const cached = cacheGet(ck);
  if (cached) return cached;

  const d = loadDict();
  if (!d) {
    return { ok: false, error: '词库加载失败：' + loadError };
  }

  const sw = stripWord(word);
  let via = 'none';
  let hits = d.bySw.get(sw) || [];

  // 词形还原：looked → look（用 ECDICT exchange 反查）
  if (!hits.length) {
    const lemmas = d.byLemma.get(sw) || [];
    for (const lm of lemmas) {
      const arr = d.bySw.get(lm) || [];
      for (const e of arr) {
        if (!hits.some(x => x.w === e.w)) hits.push(e);
      }
    }
    if (hits.length) via = 'lemma';
  } else {
    via = 'exact';
  }

  // 前缀/近似推荐（仅未命中时）
  let suggestions = [];
  if (!hits.length && sw.length >= 3) {
    for (const key of d.bySw.keys()) {
      if (key.startsWith(sw) && suggestions.length < MAX_SUGGEST) {
        const first = d.bySw.get(key)[0];
        if (first) suggestions.push(first.w);
      }
    }
  }

  const result = {
    ok: true,
    query: word,
    sw,
    found: hits.length > 0,
    via,
    entries: hits.slice(0, 5).map(entryToResult),
    suggestions
  };
  cacheSet(ck, result);
  return result;
}

function status() {
  const d = loadDict();
  return {
    ok: !!d,
    count: d ? d.count : 0,
    version: d ? d.version : 0,
    file: DICT_FILE,
    error: loadError
  };
}

/** 仅供测试/诊断：清空缓存与词库（重新加载）。 */
function _reset() {
  dict = null;
  loadError = '';
  cache.clear();
}

/**
 * 注册 IPC。聚在 text-clips.js 统一调用，避免改 main.js（有他人 WIP）。
 * - mb-dict-lookup：离线查词
 * - mb-dict-translate：AI 兜底（查不到 / 长句段落）
 */
function setupDictionary() {
  const { ipcMain } = require('electron');
  ipcMain.handle('mb-dict-lookup', (_e, word) => lookup(word));
  ipcMain.handle('mb-dict-status', () => status());
  ipcMain.handle('mb-dict-translate', async (_e, payload) => {
    const text = payload && typeof payload === 'object' ? payload.text : payload;
    try {
      // 惰性 require，避免循环依赖；翻译走 agent-core 的轻量单次调用。
      const { translateText } = require('./agent-core.js');
      const translation = await translateText(text);
      return { ok: true, translation };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

module.exports = {
  stripWord,
  looksLikeWord,
  normalizeTranslation,
  lookup,
  status,
  setupDictionary,
  _reset
};
