'use strict';

/**
 * 整页翻译（Electron 主进程）。
 *
 * 复用 agent-core 的 translateText（划词翻译那条 AI 通道），按批把页面文本
 * 交给模型。为了控制调用次数，先把同一批文本用分隔符拼成一次请求，
 * 切分结果对不上时再退回逐条翻译——模型偶尔会吃掉分隔符，不能假设它一定守规矩。
 */

const { ipcMain } = require('electron');
const agent = require('./agent-core');

const SEP = '[[MBSEP]]';
const CHUNK = 12;
const MAX_TEXTS = 120;

function splitTranslated(text) {
  return String(text || '').split(/\s*\[\[MBSEP\]\]\s*/).map(function (s) { return s.trim(); });
}

async function translateChunk(list) {
  const joined = list.join('\n' + SEP + '\n');
  let out = null;
  try {
    const raw = await agent.translateText(joined);
    const parts = splitTranslated(raw);
    if (parts.length === list.length) out = parts;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  if (out) return { ok: true, translations: out };

  // 退回逐条：更慢但结果确定。
  const each = [];
  for (const t of list) {
    try {
      each.push(await agent.translateText(t));
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }
  return { ok: true, translations: each };
}

function setupPageTranslate() {
  ipcMain.handle('mb-translate-batch', async (_e, texts) => {
    const list = (Array.isArray(texts) ? texts : [])
      .map(function (t) { return typeof t === 'string' ? t.trim() : ''; })
      .filter(function (t) { return !!t; })
      .slice(0, MAX_TEXTS);
    if (!list.length) return { ok: true, translations: [] };

    const all = [];
    for (let i = 0; i < list.length; i += CHUNK) {
      const r = await translateChunk(list.slice(i, i + CHUNK));
      if (!r.ok) return { ok: false, error: r.error, partial: all };
      all.push.apply(all, r.translations);
    }
    return { ok: true, translations: all };
  });
}

module.exports = { setupPageTranslate };
