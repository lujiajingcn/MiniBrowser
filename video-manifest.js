'use strict';

/**
 * 媒体清单（m3u8 / MPD）解析纯逻辑 —— 不依赖 electron / DOM，可在 Node 中直接单测。
 *
 * 为什么需要它：Video DownloadHelper 这类下载器的核心能力之一是「把 master playlist
 * 展开成清晰度列表让用户选」。MiniBrowser 之前把 .m3u8 原样丢给 ffmpeg，
 * 用户下到的可能是 360p，而且完全不知道有哪些档位可选。
 *
 * 本模块只做「文本 → 结构化描述」，不发网络请求、不碰文件系统：
 *   parseM3u8(text, baseUrl) -> { type:'master'|'media'|'unknown', variants, duration, ... }
 *   parseMpd(text, baseUrl)  -> { type:'dash', representations, duration, ... }
 *
 * URL 一律用 baseUrl 解析成绝对地址（清单里的 URI 常是相对路径）。
 */

// ---------------------------------------------------------------- 通用工具

/**
 * 解析 HLS 属性串：`BANDWIDTH=1234,RESOLUTION=1920x1080,CODECS="avc1.4d401f,mp4a.40.2"`。
 * 必须正确处理带引号且内含逗号的值（CODECS 就是典型），否则会把 `mp4a.40.2"` 当成新属性。
 * @returns {Object<string,string>}
 */
function parseAttrs(s) {
  const out = {};
  const re = /([A-Za-z0-9_-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const key = m[1].toUpperCase();
    const val = m[3] !== undefined ? m[3] : (m[4] || '').trim();
    out[key] = val;
  }
  return out;
}

/** 相对地址 → 绝对地址；解析失败原样返回（与 video-detect.normalizeUrl 同语义）。 */
function resolveUrl(raw, base) {
  if (!raw) return '';
  try {
    return new URL(raw, base || undefined).href;
  } catch (_) {
    return String(raw);
  }
}

/** "1920x1080" → {width:1920,height:1080}；非法值返回 null。 */
function parseResolution(s) {
  if (!s) return null;
  const m = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(String(s));
  if (!m) return null;
  const w = parseInt(m[1], 10);
  const h = parseInt(m[2], 10);
  if (!w || !h) return null;
  return { width: w, height: h };
}

/** ISO-8601 时长（MPD 的 mediaPresentationDuration 用）→ 秒。解析失败返回 0。 */
function parseIsoDuration(s) {
  if (!s) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    String(s).trim()
  );
  if (!m) return 0;
  const y = parseFloat(m[1] || '0');
  const mo = parseFloat(m[2] || '0');
  const d = parseFloat(m[3] || '0');
  const h = parseFloat(m[4] || '0');
  const mi = parseFloat(m[5] || '0');
  const sec = parseFloat(m[6] || '0');
  // 年/月按 365 / 30 天粗算——MPD 里几乎不会出现，只为不返回 0 误导调用方
  return y * 365 * 86400 + mo * 30 * 86400 + d * 86400 + h * 3600 + mi * 60 + sec;
}

// ---------------------------------------------------------------- m3u8

/**
 * 解析 m3u8 文本。
 *
 * master playlist（多清晰度）：
 *   variants = [{ url, bandwidth, width, height, frameRate, codecs, audioGroup, audioUrl }]
 * media playlist（单一清晰度的分片表）：
 *   duration / segmentCount / encrypted / keyMethods / isLive / initMap
 *
 * @param {string} text   清单原文
 * @param {string} baseUrl 清单自身地址（用于把相对 URI 解析成绝对地址）
 */
function parseM3u8(text, baseUrl) {
  const out = {
    type: 'unknown',
    variants: [],
    duration: 0,
    segmentCount: 0,
    targetDuration: 0,
    encrypted: false,
    keyMethods: [],
    isLive: true,
    initMap: ''
  };
  if (!text || typeof text !== 'string') return out;
  if (!/#EXTM3U/.test(text)) return out; // 不是 HLS 清单（例如误抓到的 HTML 错误页）

  out.type = /#EXT-X-STREAM-INF/.test(text) ? 'master' : 'media';

  const lines = text.split(/\r?\n/);
  // #EXT-X-MEDIA 声明的独立音轨组：GROUP-ID -> 绝对地址
  const audioGroups = Object.create(null);
  let pending = null; // 上一条 #EXT-X-STREAM-INF 的属性，等它后面的 URI 行
  let duration = 0;
  let segments = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }
    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      // 只含 I 帧（用于预览/缩略图），不是可下载的完整流，直接跳过
      pending = null;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice('#EXT-X-MEDIA:'.length));
      if (String(a.TYPE || '').toUpperCase() === 'AUDIO' && a.URI) {
        audioGroups[a['GROUP-ID'] || ''] = resolveUrl(a.URI, baseUrl);
      }
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      const method = String(a.METHOD || '').toUpperCase();
      if (method && method !== 'NONE') {
        out.encrypted = true;
        out.keyMethods.push({ method, uri: resolveUrl(a.URI || '', baseUrl) });
      }
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice('#EXT-X-MAP:'.length));
      if (a.URI) out.initMap = resolveUrl(a.URI, baseUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const v = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (isFinite(v) && v > 0) out.targetDuration = v;
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) {
      out.isLive = false;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const m = /^#EXTINF:\s*([\d.]+)/.exec(line);
      if (m) {
        const d = parseFloat(m[1]);
        if (isFinite(d) && d > 0) duration += d;
      }
      segments++;
      continue;
    }
    if (line.charAt(0) === '#') continue; // 其它注释/标签

    // 走到这里说明是 URI 行
    if (pending) {
      const res = parseResolution(pending.RESOLUTION);
      const bandwidth = parseInt(pending.BANDWIDTH || pending['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
      const fr = parseFloat(pending['FRAME-RATE'] || '0');
      const group = pending.AUDIO || '';
      out.variants.push({
        url: resolveUrl(line, baseUrl),
        bandwidth,
        width: res ? res.width : 0,
        height: res ? res.height : 0,
        frameRate: isFinite(fr) && fr > 0 ? fr : 0,
        codecs: pending.CODECS || '',
        audioGroup: group,
        audioUrl: audioGroups[group] || ''
      });
      pending = null;
    }
  }

  if (out.type === 'media') {
    out.duration = Math.round(duration * 1000) / 1000;
    out.segmentCount = segments;
  } else {
    // master 的时长无法从自身得到（各变体时长在各自的 media playlist 里）
    out.duration = 0;
    out.variants = sortVariants(out.variants);
  }
  return out;
}

// ---------------------------------------------------------------- MPD

/**
 * 解析 DASH MPD 文本（够用即可：目的是识别「最高分辨率 / 音视频是否分离 / 是否加密」）。
 *
 * 注意：DASH 的 Representation 往往不是可直接下载的单文件（靠 SegmentTemplate 拼分片），
 * 因此这里把 url 标为 urlIsDirect=false，调用方应把**整个 .mpd** 交给 ffmpeg，
 * 由 ffmpeg 自己挑流；本解析结果只用于展示档位信息。
 *
 * @returns {{type:'dash'|'unknown', representations:Array, duration:number, isLive:boolean, encrypted:boolean}}
 */
function parseMpd(text, baseUrl) {
  const out = {
    type: 'unknown',
    representations: [],
    duration: 0,
    isLive: false,
    encrypted: false
  };
  if (!text || typeof text !== 'string') return out;
  // 必须取 <MPD ...> 这个开标签本身：文本开头常有 <?xml ...?> 声明，
  // 用 indexOf('>') 会停在 XML 声明上，拿不到 mediaPresentationDuration。
  const mpdTag = /<MPD\b([^>]*)>/i.exec(text);
  if (!mpdTag) return out;
  out.type = 'dash';
  const mpdAttrs = parseAttrs(mpdTag[1] || '');
  out.duration = parseIsoDuration(mpdAttrs.MEDIAPRESENTATIONDURATION);
  out.isLive = String(mpdAttrs.TYPE || '').toLowerCase() === 'dynamic';
  out.encrypted = /<ContentProtection[\s>]/i.test(text);

  // BaseURL 是**分层**的：MPD > Period > AdaptationSet > Representation，内层覆盖外层。
  // 关键：取某一层的 BaseURL 时必须只看该层自己的片段 —— 若在整个块里搜第一个 <BaseURL>，
  // 会把内层（Representation）的相对地址当成外层基准，再解析内层就变成 audio/audio/… 了。
  const periodIdx = text.search(/<Period\b/i);
  const mpdHead = periodIdx >= 0 ? text.slice(0, periodIdx) : text;
  const mpdBase = firstTagText(mpdHead, 'BaseURL');
  const rootBase = mpdBase ? resolveUrl(mpdBase, baseUrl) : baseUrl;

  const asRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let asMatch;
  while ((asMatch = asRe.exec(text)) !== null) {
    const asAttrs = parseAttrs(asMatch[1] || '');
    const asBody = asMatch[2] || '';
    // 只看第一个 <Representation> 之前的部分，才是 AdaptationSet 自己的内容
    const repIdx = asBody.search(/<Representation\b/i);
    const asHead = repIdx >= 0 ? asBody.slice(0, repIdx) : asBody;
    const asBaseTag = firstTagText(asHead, 'BaseURL');
    const asBase = asBaseTag ? resolveUrl(asBaseTag, rootBase) : rootBase;
    const asMime = asAttrs.MIMETYPE || '';
    const asContentType = (asAttrs.CONTENTTYPE || '').toLowerCase();

    const repRe = /<Representation\b([^>]*?)(\/>|>([\s\S]*?)<\/Representation>)/gi;
    let repMatch;
    while ((repMatch = repRe.exec(asBody)) !== null) {
      const rAttrs = parseAttrs(repMatch[1] || '');
      const rBody = repMatch[3] || '';
      const mime = rAttrs.MIMETYPE || asMime;
      const kind = classifyRepresentation(mime, asContentType, rAttrs.WIDTH, rAttrs.HEIGHT);
      const repBaseTag = firstTagText(rBody, 'BaseURL');
      const url = repBaseTag ? resolveUrl(repBaseTag, asBase) : asBase;
      // 有 SegmentTemplate / SegmentList 说明分片要自己拼，不是单文件直链
      const segmented = /<Segment(Template|List)\b/i.test(rBody) || /<Segment(Template|List)\b/i.test(asBody);
      out.representations.push({
        id: rAttrs.ID || '',
        url,
        urlIsDirect: !segmented && !!repBaseTag,
        width: parseInt(rAttrs.WIDTH || '0', 10) || 0,
        height: parseInt(rAttrs.HEIGHT || '0', 10) || 0,
        bandwidth: parseInt(rAttrs.BANDWIDTH || '0', 10) || 0,
        frameRate: rAttrs.FRAMERATE || '',
        codecs: rAttrs.CODECS || '',
        mimeType: mime,
        kind
      });
    }
  }

  out.representations = sortVariants(out.representations);
  return out;
}

/** 取第一个 <Tag>text</Tag> 的文本（去空白）；没有返回 ''。 */
function firstTagText(src, tag) {
  const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const m = re.exec(src || '');
  return m ? String(m[1] || '').trim() : '';
}

/** 判定 Representation 是视频还是音频（优先 mime，其次 AdaptationSet 的 contentType，最后看宽高）。 */
function classifyRepresentation(mime, contentType, width, height) {
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (contentType === 'video' || contentType === 'audio') return contentType;
  return parseInt(width || '0', 10) > 0 || parseInt(height || '0', 10) > 0 ? 'video' : 'audio';
}

// ---------------------------------------------------------------- 排序与展示

/**
 * 按「清晰度优先、码率其次」降序排序：height 大的在前，同分辨率取带宽大的。
 * 带宽与分辨率都没有的排在最后（保持稳定，不至于把未知项顶到最前）。
 */
function sortVariants(list) {
  return (list || []).slice().sort((a, b) => {
    const ah = a.height || 0;
    const bh = b.height || 0;
    if (ah !== bh) return bh - ah;
    const ab = a.bandwidth || 0;
    const bb = b.bandwidth || 0;
    if (ab !== bb) return bb - ab;
    return 0;
  });
}

/** 码率（bps）→ 人类可读串：2400000 -> "2.4 Mbps"；0/未知返回 ''。 */
function formatBandwidth(bps) {
  const n = Number(bps);
  if (!isFinite(n) || n <= 0) return '';
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1) + ' Mbps';
  return Math.round(n / 1000) + ' Kbps';
}

/** 秒 → "1:02:03" / "2:03"；0/未知返回 ''。 */
function formatDuration(seconds) {
  const n = Number(seconds);
  if (!isFinite(n) || n <= 0) return '';
  const total = Math.round(n);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (v) => String(v).padStart(2, '0');
  return h > 0 ? h + ':' + two(m) + ':' + two(s) : m + ':' + two(s);
}

/**
 * 给一个变体生成展示标签，用在下载选择面板与文件名里。
 * 例：{height:1080, bandwidth:2400000} -> "1080p · 2.4 Mbps"
 *     {height:0, bandwidth:800000}    -> "800 Kbps"
 *     {}                              -> ''（调用方据此不显示标签）
 */
function labelOfVariant(v) {
  if (!v) return '';
  const parts = [];
  if (v.height > 0) parts.push(v.height + 'p');
  const bw = formatBandwidth(v.bandwidth);
  if (bw) parts.push(bw);
  return parts.join(' · ');
}

/** 字节数 → "12.3 MB"；0/未知返回 ''。 */
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (i === 0 ? String(Math.round(v)) : v.toFixed(1)) + ' ' + units[i];
}

module.exports = {
  parseAttrs,
  resolveUrl,
  parseResolution,
  parseIsoDuration,
  parseM3u8,
  parseMpd,
  sortVariants,
  formatBandwidth,
  formatDuration,
  formatBytes,
  labelOfVariant
};
