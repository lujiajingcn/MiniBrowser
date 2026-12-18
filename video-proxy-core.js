'use strict';

/**
 * 「浏览器内核代理」的**纯逻辑**部分（不依赖 electron，可在 Node 中单测）。
 *
 * 【为什么需要内核代理】
 * 真机实测（2026-12-05，missav.ws → c.surrit.com/playlist.m3u8）：
 *   预检（Chromium 内核 + 原请求头）返回 200，ffmpeg 直接请求却 403。
 *   也就是说请求头已经齐了，站点认的是**连接特征**（TLS 指纹 / HTTP 版本 / 头顺序等），
 *   补头无效 —— 只能让 Chromium 网络栈去取数据，ffmpeg 只负责转封装。
 *
 * 做法：在主进程起一个只监听 127.0.0.1 的本地 HTTP 服务，把 ffmpeg 的请求
 * 翻译成上游地址后用 Electron `net.request`（与页面同一条网络栈、同样的头与 Cookie）
 * 取回再转发。ffmpeg 眼里它就是个普通 http 地址，HLS/DASH 的清单解析、分片拉取、
 * Range 续传全部照旧工作。
 *
 * 路径映射刻意**保留目录结构**：
 *   同源：   /path/to/playlist.m3u8?x=1
 *   跨源：   /__mb/https/other.host/path/to/seg.ts?x=1
 * 这样即使清单里漏改了某个相对引用，它也会落到本代理上，而不是绕过去直连被 403。
 */

const PROXY_PREFIX = '/__mb/';

/**
 * 目标 URL → 代理路径。
 *
 * @param {string} targetUrl  上游绝对地址
 * @param {string} entryOrigin 入口地址的 origin（如 https://c.surrit.com），同源时省略前缀
 * @returns {string} 代理路径（含 query）；非法 / 非 http(s) 返回 ''
 */
function proxyPathFor(targetUrl, entryOrigin) {
  let u;
  try {
    u = new URL(targetUrl);
  } catch (_) {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const tail = (u.pathname || '/') + (u.search || '');
  if (entryOrigin && u.origin === entryOrigin) return tail;
  return PROXY_PREFIX + u.protocol.slice(0, -1) + '/' + u.host + tail;
}

/**
 * 代理路径 → 上游绝对地址（proxyPathFor 的逆运算）。
 *
 * @param {string} proxyPath 形如 /a/b.m3u8?x=1 或 /__mb/https/host/a/b.ts
 * @param {string} entryOrigin 入口地址的 origin
 * @param {Set<string>} [allowedHosts] /__mb/ 跨源转发的允许主机白名单（小写 host[:port]）。
 *   由 video-proxy.js 按「入口清单重写时实际引用到的主机」填充。不传则不校验
 *   （保持纯函数可单测）；生产路径必须传——否则回环代理可被本机任意进程当作
 *   携带嗅探到的 Authorization/x-* 头、转发到任意外网主机的开放中继。
 * @returns {string} 上游地址；无法解析 / 不在白名单返回 ''
 */
function targetUrlFor(proxyPath, entryOrigin, allowedHosts) {
  if (typeof proxyPath !== 'string' || proxyPath.charAt(0) !== '/') return '';
  if (proxyPath.indexOf(PROXY_PREFIX) === 0) {
    const rest = proxyPath.slice(PROXY_PREFIX.length);
    const m = /^(https?)\/([^/]+)(\/.*)?$/.exec(rest);
    if (!m) return '';
    if (allowedHosts && typeof allowedHosts.has === 'function' &&
        !allowedHosts.has(String(m[2]).toLowerCase())) {
      return '';
    }
    return m[1] + '://' + m[2] + (m[3] || '/');
  }
  if (!entryOrigin) return '';
  return entryOrigin + proxyPath;
}

/**
 * 把清单里的一个引用改写成代理路径。
 * 相对引用先按**原始清单地址**解析成绝对地址，再映射 —— 不依赖代理路径的目录结构。
 */
function rewriteRef(ref, baseUrl, entryOrigin) {
  if (typeof ref !== 'string') return ref;
  const t = ref.trim();
  if (!t || /^(data:|blob:|about:|#)/i.test(t)) return ref;
  let abs;
  try {
    abs = new URL(t, baseUrl).toString();
  } catch (_) {
    return ref;
  }
  if (!/^https?:\/\//i.test(abs)) return ref;
  const p = proxyPathFor(abs, entryOrigin);
  return p || ref;
}

/**
 * 重写 HLS 清单：非注释行是 URI；注释行里只有 `URI="..."` 属性需要改
 * （EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA 等）。
 */
function rewriteM3u8(text, baseUrl, entryOrigin) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.charAt(0) === '#') {
        return line.replace(/URI="([^"]*)"/gi, (m, ref) => 'URI="' + rewriteRef(ref, baseUrl, entryOrigin) + '"');
      }
      return rewriteRef(t, baseUrl, entryOrigin);
    })
    .join('\n');
}

// MPD 里可能带地址的属性（SegmentTemplate / SegmentList / SegmentURL / BaseURL 等）
const MPD_URL_ATTR_RE = /(?<![-\w])(media|initialization|sourceURL|index|href)="([^"]*)"/gi;
const MPD_BASE_URL_RE = /(<BaseURL[^>]*>)([\s\S]*?)(<\/BaseURL>)/gi;

/**
 * 重写 DASH MPD：`<BaseURL>` 文本 + 几个带地址的属性。
 * 刻意**不**做全文 `http://` 替换：XML 命名空间（xmlns="http://www.w3.org/..."）不是要取的资源，
 * 改坏会让 ffmpeg 的 XML 解析出问题。
 */
function rewriteMpd(text, baseUrl, entryOrigin) {
  let out = String(text);
  out = out.replace(MPD_BASE_URL_RE, (m, open, inner, close) => {
    const t = String(inner).trim();
    if (!t) return m;
    return open + rewriteRef(t, baseUrl, entryOrigin) + close;
  });
  out = out.replace(MPD_URL_ATTR_RE, (m, attr, val) => attr + '="' + rewriteRef(val, baseUrl, entryOrigin) + '"');
  return out;
}

/** 判断响应是不是清单（看 Content-Type，其次看路径后缀）。返回 'm3u8' / 'mpd' / ''。 */
function playlistKind(url, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (/mpegurl/.test(ct)) return 'm3u8';
  if (/dash\+xml/.test(ct)) return 'mpd';
  const path = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  if (path.endsWith('.m3u8')) return 'm3u8';
  if (path.endsWith('.mpd')) return 'mpd';
  return '';
}

/** 按清单类型重写；不是清单则原样返回。 */
function rewritePlaylist(text, kind, baseUrl, entryOrigin) {
  if (kind === 'm3u8') return rewriteM3u8(text, baseUrl, entryOrigin);
  if (kind === 'mpd') return rewriteMpd(text, baseUrl, entryOrigin);
  return text;
}

/**
 * Chromium **不允许手工设置**的请求头（实测 2026-12-05）。
 *
 * `net.request` 里塞 `Sec-Fetch-Mode` 直接报 `net::ERR_INVALID_ARGUMENT`；
 * `Sec-Fetch-Site` / `Sec-Fetch-Dest` 虽然没报错，但它们本来就该由内核按请求来源生成，
 * 手工塞的值既不可靠也可能与真实情况矛盾 —— 一律丢掉。
 *
 * 另注：`Referer` 在 **https → http** 降级时会被内核按 referrer policy 拦掉
 * （`net::ERR_BLOCKED_BY_CLIENT`）。生产环境是 https→https 不受影响；
 * 本地 http 调试时要留意，别把它误判成站点拦截。
 */
const NET_UNSAFE_HEADER_RE = /^sec-fetch-/i;

/**
 * 计算「Chromium 内核允许发送」的 Referer。
 *
 * 实测（2026-12-05，net.request 探针）：
 *   - 跨源 + 完整路径 → `net::ERR_BLOCKED_BY_CLIENT`（请求根本发不出去）
 *   - 跨源 + 仅 origin → 200
 *   - 同源 + 完整路径 → 200
 *   - https Referer → http 目标（降级）→ 被拦
 * 这正是默认 referrer policy `strict-origin-when-cross-origin` 的行为。
 *
 * 浏览器跨源拉媒体时本来就只发 origin，所以嗅探到的 Referer 通常已经是 origin 形式；
 * 但同源 / `unsafe-url` 策略的站点会带完整路径 —— 不归一化的话，代理会被内核自己拦掉。
 *
 * @returns {string} 允许发送的值；不允许发送时返回 ''
 */
function safeReferer(referer, targetUrl) {
  if (!referer) return '';
  let r;
  let t;
  try {
    r = new URL(referer);
    t = new URL(targetUrl);
  } catch (_) {
    return '';
  }
  if (r.protocol === 'https:' && t.protocol === 'http:') return ''; // 降级：不能发
  if (r.origin === t.origin) return referer; // 同源：原样
  return r.origin + '/'; // 跨源：只发 origin
}

/**
 * 过滤掉不能交给 `net.request` 的头。
 *
 * @param {Array<{name: string, value: string}>} headers
 * @returns {Array<{name: string, value: string}>}
 */
function filterNetRequestHeaders(headers) {
  if (!Array.isArray(headers)) return [];
  return headers.filter((h) => h && h.name && !NET_UNSAFE_HEADER_RE.test(String(h.name).trim()));
}

module.exports = {
  PROXY_PREFIX,
  proxyPathFor,
  targetUrlFor,
  rewriteRef,
  rewriteM3u8,
  rewriteMpd,
  playlistKind,
  rewritePlaylist,
  NET_UNSAFE_HEADER_RE,
  filterNetRequestHeaders,
  safeReferer
};
