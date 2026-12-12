'use strict';

const { isVimeoConfigUrl } = require('./video-vimeo');

/**
 * 网络层媒体嗅探的**纯逻辑**部分（不依赖 electron，可在 Node 中直接单测）。
 *
 * 为什么要网络嗅探：MiniBrowser 原先只靠「扫 <video> 元素 + performance 时间线捞 .m3u8」
 * （见 webview-preload.js），这会漏掉四类源：
 *   1. 跨域 iframe 里的播放器（拿不到 DOM，也读不到它的 performance）
 *   2. DASH 的 .mpd（原先完全没有识别）
 *   3. 无扩展名的媒体地址（靠 Content-Type 才能认出来）
 *   4. 音视频分离的流（<video> 上只看得到视频轨）
 * Video DownloadHelper 的做法正是监听所有请求、按扩展名 + Content-Type 判定，本模块对齐该思路。
 *
 * electron 侧（webRequest 挂载、按 webContents 归集、IPC）在 video-sniff.js。
 */

// 扩展名 → 种类。刻意**不含** .ts / .m4s / .cmfv 等分片扩展名：
// 分片是某个清单的下游产物，抓到清单就够了，收进来只会把候选列表塞满噪声。
const MEDIA_EXT = {
  m3u8: 'hls',
  mpd: 'dash',
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mp4',
  webm: 'webm',
  flv: 'flv',
  mkv: 'mkv',
  ogv: 'other',
  mp3: 'audio',
  m4a: 'audio',
  aac: 'audio',
  wav: 'audio',
  flac: 'audio',
  ogg: 'audio',
  opus: 'audio'
};

// 分片 / 字幕 / 图片等：明确排除
const EXCLUDED_EXT = [
  'ts', 'm4s', 'cmfv', 'cmfa', 'cmft', 'm4f',
  'vtt', 'srt', 'ass', 'ssa',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'avif', 'ico', 'bmp',
  'html', 'htm', 'xml', 'json', 'js', 'mjs', 'css', 'map', 'wasm', 'txt'
];

// Content-Type（去掉参数后）→ 种类
const MIME_KIND = [
  [/^application\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)$/i, 'hls'],
  [/^application\/dash\+xml$/i, 'dash'],
  [/^video\/mp4$/i, 'mp4'],
  [/^video\/webm$/i, 'webm'],
  [/^video\/x-flv$/i, 'flv'],
  [/^video\/x-matroska$/i, 'mkv'],
  [/^video\//i, 'other'],
  [/^audio\//i, 'audio']
];

// 只关心这些资源类型。mainFrame/subFrame/script/stylesheet/image/font 等一律不看，
// 否则每条请求都要走一遍判定，白白拖慢浏览。
const SNIFFABLE_RESOURCE_TYPES = ['media', 'xhr', 'fetch', 'object', 'other'];

/** 单个 webContents 最多保留的候选数（防止长驻页面把内存吃满）。 */
const MAX_CANDIDATES_PER_CONTENTS = 200;

/** 去掉查询串与片段后取扩展名（小写，不含点）。 */
function extOf(url) {
  if (!url) return '';
  let path = String(url);
  const hash = path.indexOf('#');
  if (hash >= 0) path = path.slice(0, hash);
  const q = path.indexOf('?');
  if (q >= 0) path = path.slice(0, q);
  const slash = path.lastIndexOf('/');
  if (slash >= 0) path = path.slice(slash + 1);
  const dot = path.lastIndexOf('.');
  if (dot <= 0) return '';
  return path.slice(dot + 1).toLowerCase();
}

/** Content-Type 头 → 去参数的小写值。headers 可能是 Electron 的数组形式或普通对象。 */
function contentTypeOf(headers) {
  if (!headers) return '';
  let raw = '';
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i];
      if (h && String(h.name || '').toLowerCase() === 'content-type') {
        raw = h.value || '';
        break;
      }
    }
  } else if (typeof headers === 'object') {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-type') {
        const v = headers[k];
        raw = Array.isArray(v) ? v[0] || '' : v || '';
        break;
      }
    }
  }
  return String(raw).split(';')[0].trim().toLowerCase();
}

/** 从请求头里取某个头的值（大小写不敏感）。 */
function headerValue(headers, name) {
  if (!headers) return '';
  const want = String(name).toLowerCase();
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i];
      if (h && String(h.name || '').toLowerCase() === want) return h.value || '';
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === want) {
        const v = headers[k];
        return Array.isArray(v) ? v[0] || '' : v || '';
      }
    }
  }
  return '';
}

/**
 * 下载时值得**原样复现**的请求头白名单。
 *
 * 【为什么必须复现】真机实测（2026-12-05，missav.ws → c.surrit.com 的 playlist.m3u8）：
 * 浏览器能正常播放，ffmpeg 直接请求却 403。原因是下载器此前只发
 * UA + origin 形式的 Referer + session Cookie，而浏览器真实请求里的
 * `sec-fetch-*` / `accept` / 完整 Referer 全丢了 —— 渲染层那句
 * 「优先用嗅探到的原请求头」拿到的 extraHeaders 永远是 null（候选里根本没存）。
 *
 * 刻意不收 range / if-* / accept-encoding：前者会让 ffmpeg 只拿到半截或 304 空响应，
 * accept-encoding 会让 ffmpeg 拿到压缩字节流解不开。
 */
const REPLAY_HEADER_RE =
  /^(authorization|cookie|referer|origin|accept|accept-language|x-[a-z0-9-]+|sec-[a-z0-9-]+)$/i;

/** 单个候选最多保留多少个头 / 单个头最长多少字符（防止异常响应把内存吃满）。 */
const MAX_REPLAY_HEADERS = 24;
const MAX_REPLAY_HEADER_LEN = 2048;

/**
 * 从请求头里挑出可复现的那几个，规整成 [{name, value}]。
 *
 * @param {Array|object} headers Electron 的 requestHeaders（数组）或普通对象
 * @returns {Array<{name: string, value: string}>}
 */
function pickRequestHeaders(headers) {
  if (!headers) return [];
  const out = [];
  const push = (name, value) => {
    if (out.length >= MAX_REPLAY_HEADERS) return;
    const n = String(name || '');
    if (!REPLAY_HEADER_RE.test(n)) return;
    const v = String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').slice(0, MAX_REPLAY_HEADER_LEN);
    if (!v) return;
    out.push({ name: n, value: v });
  };
  if (Array.isArray(headers)) {
    headers.forEach((h) => h && push(h.name, h.value));
  } else if (typeof headers === 'object') {
    Object.keys(headers).forEach((k) => {
      const v = headers[k];
      push(k, Array.isArray(v) ? v[0] : v);
    });
  }
  return out;
}

/** 该资源类型是否值得判定。 */
function isSniffableResourceType(resourceType) {
  return SNIFFABLE_RESOURCE_TYPES.indexOf(String(resourceType || '')) >= 0;
}

/**
 * 判定一个请求是否是「可下载的媒体源」，返回种类或 null。
 *
 * 优先级：扩展名 > Content-Type。
 * 扩展名命中即认定（.m3u8 / .mpd / .mp4 …）；扩展名认不出来才看 Content-Type，
 * 这样既能抓到「无扩展名但 Content-Type 是 video/mp4」的地址，也不会把
 * `Content-Type: text/html` 的错误页当成视频。
 *
 * @param {string} url
 * @param {string} contentType 已去参数的小写 Content-Type（可为空）
 * @returns {string|null} 'hls' | 'dash' | 'mp4' | 'webm' | 'flv' | 'mkv' | 'audio' | 'other' | null
 */
function classifyMedia(url, contentType) {
  if (!url || !/^https?:/i.test(url)) return null; // blob: / data: / chrome-extension: 都不是可下载地址
  const ext = extOf(url);
  if (ext && EXCLUDED_EXT.indexOf(ext) >= 0) return null;
  if (ext && MEDIA_EXT[ext]) return MEDIA_EXT[ext];
  // 兜底：Content-Type 判定。显式排除 html/json/text，避免把接口响应当媒体
  const ct = String(contentType || '').toLowerCase();
  if (!ct) return null;
  if (/^(text\/|application\/(json|javascript|x-www-form-urlencoded|xml))/.test(ct)) return null;
  for (let i = 0; i < MIME_KIND.length; i++) {
    if (MIME_KIND[i][0].test(ct)) return MIME_KIND[i][1];
  }
  return null;
}

/**
 * 过滤掉不该收的请求（资源类型、协议、方法）。
 * @returns {boolean}
 */
function shouldSniff(details) {
  if (!details || !details.url) return false;
  if (!isSniffableResourceType(details.resourceType)) return false;
  const method = String(details.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  return /^https?:/i.test(details.url);
}

/**
 * 由一次请求/响应构造候选描述。无法判定为媒体时返回 null。
 *
 * @param {object} details webRequest 的 details（可来自 onBeforeSendHeaders 或 onHeadersReceived）
 * @param {object} [extra] { contentType, contentLength }
 */
function buildCandidate(details, extra) {
  if (!shouldSniff(details)) return null;
  const e = extra || {};
  // Vimeo 的 config 接口本身不是媒体（无扩展名 + application/json，会被 classifyMedia
  // 排除），但它的 JSON 里带着官方签名的完整直链——从播放器的分片请求反推完整文件
  // 是走不通的（pathsig 绑定了 range 值），所以必须把 config 单独记为候选。
  if (isVimeoConfigUrl(details.url)) {
    return {
      url: details.url,
      kind: 'vimeo-config',
      contentType: e.contentType || '',
      contentLength: e.contentLength || 0,
      referer: details.referrer || headerValue(details.requestHeaders, 'referer') || '',
      ua: headerValue(details.requestHeaders, 'user-agent') || '',
      // 浏览器真实发出的头：下载时原样复现，防盗链站点（实测 missav.ws）靠它放行
      headers: pickRequestHeaders(details.requestHeaders),
      method: String(details.method || 'GET').toUpperCase()
    };
  }
  const kind = classifyMedia(details.url, e.contentType || '');
  if (!kind) return null;
  return {
    url: details.url,
    kind,
    contentType: e.contentType || '',
    contentLength: e.contentLength || 0,
    referer: details.referrer || headerValue(details.requestHeaders, 'referer') || '',
    ua: headerValue(details.requestHeaders, 'user-agent') || '',
    headers: pickRequestHeaders(details.requestHeaders),
    method: String(details.method || 'GET').toUpperCase()
  };
}

/**
 * 合并新旧候选：同一 URL 只保留一条，但用新信息补全旧记录
 * （响应头里的 Content-Type / 长度要晚于请求头到达）。
 * @returns {object} 合并后的候选
 */
function mergeCandidate(old, fresh) {
  if (!old) return Object.assign({}, fresh);
  const merged = Object.assign({}, old);
  for (const k of Object.keys(fresh)) {
    const v = fresh[k];
    // 空数组同样算「没有信息」：onHeadersReceived 阶段补录时请求头可能已不在，
    // 若让 [] 覆盖掉 onBeforeSendHeaders 阶段存下的 headers，复现能力就没了。
    if (Array.isArray(v) && !v.length) continue;
    if (v !== '' && v !== 0 && v != null) merged[k] = v;
  }
  return merged;
}

/** 候选是否已装满（用于调用方提前丢弃，保护内存）。 */
function isFull(count) {
  return count >= MAX_CANDIDATES_PER_CONTENTS;
}

module.exports = {
  MEDIA_EXT,
  EXCLUDED_EXT,
  SNIFFABLE_RESOURCE_TYPES,
  MAX_CANDIDATES_PER_CONTENTS,
  extOf,
  contentTypeOf,
  headerValue,
  pickRequestHeaders,
  REPLAY_HEADER_RE,
  isSniffableResourceType,
  classifyMedia,
  shouldSniff,
  buildCandidate,
  mergeCandidate,
  isFull
};
