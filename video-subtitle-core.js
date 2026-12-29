(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VideoSubtitleCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 视频字幕轨的识别与挑选（纯逻辑，可在 Node 中单测）。
   *
   * 注意与 video-sniff-core.js 的关系：那里的 EXCLUDED_EXT 明确排除了
   * vtt/srt/ass 等字幕扩展名（避免把字幕当成视频源去下载）。本模块只负责
   * 「识别字幕地址并挑一条最合适的」，下载走独立的字幕通道。
   */

  const SUB_EXTS = ['vtt', 'srt', 'ass', 'ssa', 'sub', 'sbv', 'ttml'];
  const EXT_RANK = { vtt: 0, srt: 1, ass: 2, ssa: 3, ttml: 4, sub: 5, sbv: 6 };
  const LANG_PREF = ['zh-cn', 'zh-hans', 'zh', 'zh-tw', 'zh-hant', 'en'];

  function extOf(url) {
    const m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(String(url || ''));
    return m ? m[1].toLowerCase() : '';
  }

  function isSubtitleUrl(url) {
    const s = String(url || '');
    if (!/^https?:\/\//i.test(s)) return false;
    return SUB_EXTS.indexOf(extOf(s)) >= 0;
  }

  function normalizeTrack(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const url = String(raw.url || '').trim();
    if (!isSubtitleUrl(url)) return null;
    const lang = String(raw.lang || raw.srclang || '').toLowerCase().trim();
    return {
      url: url,
      lang: lang,
      label: String(raw.label || '').slice(0, 80),
      kind: String(raw.kind || 'subtitles').toLowerCase(),
      ext: extOf(url)
    };
  }

  function langScore(lang) {
    const idx = LANG_PREF.indexOf(String(lang || '').toLowerCase());
    return idx < 0 ? LANG_PREF.length : idx;
  }

  /** 从候选字幕里挑一条：优先中文、其次常见格式、最后按地址稳定排序。 */
  function pickBest(tracks) {
    const list = [];
    (Array.isArray(tracks) ? tracks : []).forEach(function (t) {
      const n = normalizeTrack(t);
      if (n) list.push(n);
    });
    if (!list.length) return null;
    list.sort(function (a, b) {
      const ls = langScore(a.lang) - langScore(b.lang);
      if (ls !== 0) return ls;
      const ea = EXT_RANK[a.ext] == null ? 99 : EXT_RANK[a.ext];
      const eb = EXT_RANK[b.ext] == null ? 99 : EXT_RANK[b.ext];
      if (ea !== eb) return ea - eb;
      return a.url < b.url ? -1 : (a.url > b.url ? 1 : 0);
    });
    return list[0];
  }

  function safePart(s, maxLen) {
    let out = String(s == null ? '' : s)
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (out.length > (maxLen || 60)) out = out.slice(0, maxLen || 60);
    return out || 'subtitle';
  }

  /** 生成字幕文件名：<视频名>.<语言>.<扩展名>。 */
  function fileNameFor(title, track) {
    const t = normalizeTrack(track);
    const ext = t ? t.ext : 'vtt';
    const lang = t && t.lang ? '.' + safePart(t.lang, 12) : '';
    return safePart(title, 60) + lang + '.' + ext;
  }

  return {
    SUB_EXTS: SUB_EXTS,
    extOf: extOf,
    isSubtitleUrl: isSubtitleUrl,
    normalizeTrack: normalizeTrack,
    pickBest: pickBest,
    fileNameFor: fileNameFor
  };
});
