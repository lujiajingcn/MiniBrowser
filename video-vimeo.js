'use strict';

/**
 * Vimeo 播放器 config 接口的解析（纯逻辑，不依赖 electron，可在 Node 中单测）。
 *
 * 【为什么必须走这条路】
 * 真机三次实测（2026-12-04，vimeo.com/1234190827）证明**无法从播放器的分片请求
 * URL 反推完整文件**：
 *   1. 原样带 range=2426-7075 → 206，但只有 4650 字节中间片段，无 ftyp/moov →
 *      `error reading header` / `Invalid data found when processing input`
 *   2. 删掉 range          → 403 Forbidden
 *   3. 放大 range=0-2147483647 → 403 Forbidden（pathsig 绑定了具体的 range 值）
 * 也就是说签名覆盖了 range，改它必失效。
 *
 * 而播放器启动时会请求
 *   https://player.vimeo.com/video/<id>/config
 * 这个 JSON 里带**官方签名的完整地址**：
 *   request.files.progressive[]  直链 MP4（首选）
 *   request.files.hls.cdns.<cdn>.url   HLS master 清单
 *   request.files.dash.cdns.<cdn>.url  DASH MPD
 *
 * 【真机结构（2026-12-04 实测反馈）】
 * 该视频的 config 顶层键为 cdn_url / vimeo_api_url / request / player_url / video /
 * user / view / vimeo_url，files 里**只有 dash 和 hls、没有 progressive**。
 * 第一版只认 `hls.cdn_url` / `dash.cdn_url`（旧结构），于是报「没有 progressive/hls/dash」。
 * 新版实际用的是 `cdns` 映射 + `default_cdn`：
 *   "hls": { "cdns": { "akfire": { "url": "https://.../master.m3u8?pathsig=..." } },
 *            "default_cdn": "akfire" }
 * 因此本模块对自适应流节点做**多形态兼容**（cdn_url / url / link / cdns 映射 /
 * 数组 / 节点本身就是 name→data 映射），并保留旧结构。
 *
 * 该 config 地址没有扩展名、Content-Type 是 application/json，会被 video-sniff-core 的
 * classifyMedia 显式排除，所以嗅探层要单独识别（见 buildCandidate）。
 */

const VIMEO_CONFIG_RE = /^https?:\/\/player\.vimeo\.com\/video\/\d+\/config\b/i;

/** 是否 Vimeo 播放器的 config 接口。 */
function isVimeoConfigUrl(url) {
  return typeof url === 'string' && VIMEO_CONFIG_RE.test(url);
}

/** 从 quality 字符串（如 "1080p"）或数值里取高度，用于排序。 */
function heightOf(item) {
  if (!item) return 0;
  const n = Number(item.height);
  if (Number.isFinite(n) && n > 0) return n;
  const m = /(\d{3,4})\s*p/i.exec(String(item.quality || ''));
  return m ? Number(m[1]) : 0;
}

function isHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u);
}

// 可能直接存放清单地址的字段名（各版本 Vimeo / 不同 CDN 节点命名不一）
const URL_FIELDS = ['url', 'cdn_url', 'link', 'manifest_url'];

/**
 * 从一个「自适应流节点」（files.hls / files.dash）里收集所有清单 URL。
 *
 * 兼容形态：
 *   "https://.../master.m3u8"                       字符串
 *   { cdn_url: "..." } / { url: "..." } / { link }  旧版单字段
 *   { cdns: { akfire: { url }, fastly: { url } }, default_cdn: "akfire" }  新版映射
 *   { akfire: { url }, fastly: { url } }            节点本身就是映射
 *   [ { url }, { url } ]                            数组
 *
 * @returns {Array<{url: string, name: string}>} 已去重；default_cdn 排在最前
 */
function collectManifestUrls(node) {
  const out = [];
  const push = (url, name) => {
    if (!isHttpUrl(url)) return;
    if (out.some((x) => x.url === url)) return;
    out.push({ url, name: name || '' });
  };
  const fromData = (data, name) => {
    if (isHttpUrl(data)) {
      push(data, name);
      return;
    }
    if (data && typeof data === 'object') {
      URL_FIELDS.forEach((k) => push(data[k], name));
    }
  };

  if (!node) return out;
  if (isHttpUrl(node)) {
    push(node, '');
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((n) => fromData(n, ''));
    return out;
  }
  if (typeof node !== 'object') return out;

  // 1) 节点自身的直挂字段
  URL_FIELDS.forEach((k) => push(node[k], ''));

  // 2) cdns 映射：default_cdn 优先，其余按原顺序兜底
  const cdns = node.cdns;
  if (cdns && typeof cdns === 'object' && !Array.isArray(cdns)) {
    const names = Object.keys(cdns);
    const def = node.default_cdn || cdns.default_cdn;
    const ordered =
      def && names.indexOf(def) >= 0 ? [def].concat(names.filter((n) => n !== def)) : names;
    ordered.forEach((n) => fromData(cdns[n], n));
  }

  // 3) 节点本身就是 name→data 映射（没有 url/cdn_url/cdns 这些已知字段时）
  if (!out.length) {
    const keys = Object.keys(node);
    const looksLikeMap =
      keys.length > 0 &&
      keys.every((k) => isHttpUrl(node[k]) || (node[k] && typeof node[k] === 'object'));
    if (looksLikeMap) keys.forEach((k) => fromData(node[k], k));
  }

  return out;
}

/**
 * 归一化 files.progressive：数组原样；对象映射（quality → {url} / quality → url）转成数组。
 */
function progressiveItems(files) {
  const p = files && files.progressive;
  if (!p) return [];
  if (Array.isArray(p)) return p;
  if (typeof p !== 'object') return [];
  return Object.keys(p)
    .map((k) => {
      const v = p[k];
      if (isHttpUrl(v)) return { url: v, quality: k };
      if (v && typeof v === 'object') return Object.assign({ quality: k }, v);
      return null;
    })
    .filter(Boolean);
}

/** 取 config 里的 files 对象（新版 request.files；旧版 / 部分嵌入在顶层 files）。 */
function filesOf(json) {
  const cands = [
    json && json.request && json.request.files,
    json && json.files,
    json && json.video && json.video.files
  ];
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    if (c && typeof c === 'object') return c;
  }
  return {};
}

// 优先级：直链 MP4（单文件、最稳）> HLS（单趟 ffmpeg）> DASH（需分轨再合成）
const KIND_PRIO = { mp4: 0, hls: 1, dash: 2 };

/**
 * 从 config JSON 里提取可下载的源。
 *
 * @param {object} json 已解析的 config
 * @returns {{sources: Array<object>, note: string}}
 *   sources 每项：{ url, kind, quality, height, width, label }
 *   note 为空表示成功；非空说明没找到源的原因（用于报错文案）
 */
function extractVimeoSources(json) {
  if (!json || typeof json !== 'object') {
    return { sources: [], note: 'config 不是 JSON 对象' };
  }
  const files = filesOf(json);
  const out = [];
  const seen = new Set();
  const push = (s) => {
    if (!s || !s.url || seen.has(s.url)) return;
    seen.add(s.url);
    out.push(s);
  };

  // progressive：直链 MP4，ffmpeg 可直接下载（首选）
  progressiveItems(files).forEach((p) => {
    if (!p || typeof p !== 'object') return;
    const url = URL_FIELDS.map((k) => p[k]).find(isHttpUrl);
    if (!url) return;
    const height = heightOf(p);
    const quality = p.quality || (height ? height + 'p' : '');
    push({
      url,
      kind: 'mp4',
      quality,
      height,
      width: Number(p.width) || 0,
      label: quality ? 'Vimeo 直链 · ' + quality : 'Vimeo 直链'
    });
  });

  // HLS / DASH：清单地址是完整的（带官方签名），直链不可用时的兜底
  [
    { node: files.hls, kind: 'hls', quality: 'HLS', name: 'Vimeo HLS 流' },
    { node: files.dash, kind: 'dash', quality: 'DASH', name: 'Vimeo DASH 流' }
  ].forEach((spec) => {
    collectManifestUrls(spec.node).forEach((m) => {
      push({
        url: m.url,
        kind: spec.kind,
        quality: spec.quality,
        height: 0,
        width: 0,
        label: spec.name + (m.name ? '（' + m.name + '）' : '')
      });
    });
  });

  // 先按类型优先级（直链 > HLS > DASH），同类型内清晰度高的排前面
  out.sort((a, b) => {
    const pa = KIND_PRIO[a.kind] == null ? 9 : KIND_PRIO[a.kind];
    const pb = KIND_PRIO[b.kind] == null ? 9 : KIND_PRIO[b.kind];
    if (pa !== pb) return pa - pb;
    return (b.height || 0) - (a.height || 0);
  });

  if (!out.length) {
    const topKeys = Object.keys(json).slice(0, 8).join(', ');
    const fileKeys =
      files && typeof files === 'object' ? Object.keys(files).slice(0, 10).join(', ') : '(无 files)';
    // 再往下一层：hls / dash 节点自己的键名，方便下次真机反馈时直接定位
    const shape = (n) => {
      if (!n || typeof n !== 'object') return String(n);
      const keys = Object.keys(n).slice(0, 8).join('/');
      const cdns = n.cdns && typeof n.cdns === 'object' ? '；cdns: ' + Object.keys(n.cdns).slice(0, 6).join('/') : '';
      return keys + cdns;
    };
    const detail = [];
    if (files && files.hls) detail.push('hls 键: ' + shape(files.hls));
    if (files && files.dash) detail.push('dash 键: ' + shape(files.dash));
    return {
      sources: [],
      note:
        'config 里没有可用的 progressive / hls / dash（顶层键：' +
        topKeys +
        '；files 键：' +
        fileKeys +
        (detail.length ? '；' + detail.join('；') : '') +
        '）'
    };
  }
  return { sources: out, note: '' };
}

module.exports = {
  VIMEO_CONFIG_RE,
  isVimeoConfigUrl,
  heightOf,
  collectManifestUrls,
  progressiveItems,
  filesOf,
  extractVimeoSources
};
