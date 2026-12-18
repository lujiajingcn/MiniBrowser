'use strict';

/**
 * 「浏览器内核代理」：让 ffmpeg 的请求经由 Chromium 网络栈取回。
 *
 * 背景见 video-proxy-core.js 顶部说明 —— 站点按 TLS/HTTP 指纹拦截时，补请求头无效，
 * 只有换一条网络栈才拿得到数据。
 *
 * 设计：
 *  - 只监听 127.0.0.1 的随机端口，不对外暴露；
 *  - 上游请求用 Electron `net.request` + defaultSession：与页面同一条网络栈、同样的
 *    TLS 指纹与 HTTP 版本，且自动带上该域 Cookie；
 *  - 请求头用嗅探到的原请求头（buildRequestHeaders），但**不手写 Cookie**
 *    （session 会自己带，手写容易出现两个 Cookie 头）；
 *  - ffmpeg 发来的 `Range` 原样透传（MP4 的 moov 在文件尾时必须能 seek）；
 *  - 清单（m3u8 / mpd）在转发前重写其中的地址，保证后续分片也走代理；
 *  - 单个清单缓冲上限 4MB，超了就原样流式转发（不重写）。
 */

const http = require('node:http');
const { net, session } = require('electron');
const core = require('./video-proxy-core');
const { buildRequestHeaders } = require('./video-ffmpeg');

/** 清单缓冲上限：master playlist 通常几 KB，4MB 足够且能挡住误抓的大文件。 */
const PLAYLIST_MAX_BYTES = 4 * 1024 * 1024;

// 逐跳头 / 会干扰上游的头：不转发给上游
const DROP_FROM_UPSTREAM = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'cookie',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  'referer',
  'origin'
]);

// 需要回传给 ffmpeg 的响应头
const PASS_BACK = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

/**
 * 启动一个内核代理。
 *
 * @param {object} options
 * @param {string} options.entryUrl   下载入口地址（决定同源 origin 与默认 UA）
 * @param {object} [options.descriptor] 下载描述符（提供嗅探到的原请求头）
 * @returns {Promise<{port:number, origin:string, urlFor:(target:string)=>string, close:()=>Promise<void>}>}
 */
function startKernelProxy(options) {
  const opts = options || {};
  const entryUrl = opts.entryUrl;
  if (!entryUrl) throw new Error('缺少入口地址');
  let entryOrigin = '';
  try {
    entryOrigin = new URL(entryUrl).origin;
  } catch (_) {
    throw new Error('入口地址非法：' + entryUrl);
  }
  const replay = buildRequestHeaders(opts.descriptor || {});
  // sec-fetch-* 不能手工设置（内核会报 ERR_INVALID_ARGUMENT），交给内核自己生成
  const replayHeaders = core.filterNetRequestHeaders(
    replay.headers.map((line) => {
      const i = String(line).indexOf(':');
      return i > 0
        ? { name: String(line).slice(0, i).trim(), value: String(line).slice(i + 1).trim() }
        : null;
    }).filter(Boolean)
  );
  // /__mb/ 跨源转发白名单：初始只有入口主机；此后每份被重写的清单里实际出现的
  // 跨源主机都会登记进来（见 handle 的扫描）。targetUrlFor 只放行白名单内主机的
  // /__mb/ 请求——否则这个回环代理就是「携带嗅探到的鉴权头转发到任意外网主机」
  // 的开放中继，本机任意进程探到端口即可借它外带凭据。
  let entryHost = '';
  try {
    entryHost = new URL(entryOrigin).hostname.toLowerCase();
  } catch (_) { /* entryOrigin 已校验过，兜底而已 */ }
  const allowedHosts = new Set(entryHost ? [entryHost] : []);

  const server = http.createServer((req, res) => {
    handle(req, res, entryOrigin, replay, replayHeaders, allowedHosts).catch((e) => {
      const why = String((e && (e.message || e.code)) || e).slice(0, 200);
      try {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('kernel proxy error: ' + why);
      } catch (_) {
        /* 客户端已断开 */
      }
    });
  });
  // 本地回环上的连接，keep-alive 复用没有意义，关掉让 ffmpeg 每次新建（也避免半开连接堆积）
  server.keepAliveTimeout = 1000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const proxyOrigin = 'http://127.0.0.1:' + port;
      resolve({
        port,
        origin: proxyOrigin,
        /** 上游地址 → 交给 ffmpeg 的本地地址 */
        urlFor(target) {
          const p = core.proxyPathFor(target, entryOrigin);
          return p ? proxyOrigin + p : '';
        },
        close() {
          return new Promise((r) => {
            try {
              server.closeAllConnections && server.closeAllConnections();
            } catch (_) {
              /* Node 版本较旧没有该方法 */
            }
            server.close(() => r());
          });
        }
      });
    });
  });
}

async function handle(req, res, entryOrigin, replay, replayHeaders, allowedHosts) {
  // allowedHosts 之外的 /__mb/ 目标一律拒绝（targetUrlFor 返回 '' → 400）：
  // 防止本代理被当作携带鉴权头转发到任意外网主机的开放中继。
  const target = core.targetUrlFor(req.url, entryOrigin, allowedHosts);
  if (!target) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('bad proxy path');
    return;
  }

  // 1) 请求头：ffmpeg 发来的只保留 Range，其余用浏览器那套
  const headers = {};
  Object.keys(req.headers || {}).forEach((k) => {
    const lower = k.toLowerCase();
    if (DROP_FROM_UPSTREAM.has(lower)) return;
    const v = req.headers[k];
    if (v == null || v === '') return;
    headers[k] = Array.isArray(v) ? v[0] : v;
  });
  replayHeaders.forEach((h) => {
    const lower = h.name.toLowerCase();
    if (DROP_FROM_UPSTREAM.has(lower)) return; // cookie 交给 session；referer / origin 走下面的显式处理
    headers[h.name] = h.value;
  });
  headers['User-Agent'] = replay.ua;
  // 显式复现 Referer / Origin（它们在 DROP 名单里，避免被 ffmpeg 的同名头污染）
  replayHeaders.forEach((h) => {
    const lower = h.name.toLowerCase();
    if (lower !== 'referer' && lower !== 'origin') return;
    if (lower === 'referer') {
      // 跨源只允许发 origin 形式，否则内核直接 ERR_BLOCKED_BY_CLIENT（见 safeReferer）
      const safe = core.safeReferer(h.value, target);
      if (safe) headers[h.name] = safe;
      return;
    }
    headers[h.name] = h.value;
  });
  // Range 必须最后覆盖：ffmpeg 的续传 / seek 全靠它
  if (req.headers && req.headers.range) headers.Range = req.headers.range;
  // 标记：便于服务端日志与诊断脚本识别「这是内核代理发的」
  headers['X-MB-Kernel'] = '1';

  const upstream = net.request({
    url: target,
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    session: session.defaultSession,
    headers
  });

  let aborted = false;
  const abortUpstream = () => {
    if (aborted) return;
    aborted = true;
    try {
      upstream.abort();
    } catch (_) {
      /* ignore */
    }
  };
  // ffmpeg 被杀（暂停 / 取消）时它会断开连接：必须跟着 abort，否则上游连接与内存都会泄漏
  res.on('close', abortUpstream);

  upstream.on('error', (e) => {
    // 把原因带进响应体：本地回环地址，只有本机 ffmpeg 看得到，不存在外泄面；
    // 没有它，代理失败就只剩一个 502，无从判断是头非法、地址不可达还是被拦截。
    const why = String((e && (e.message || e.code || e.errno)) || e).slice(0, 200);
    if (process.env.MB_PROXY_DEBUG) {
      console.log('[kernel-proxy] upstream error: ' + why);
      console.log('[kernel-proxy] target: ' + target);
      console.log('[kernel-proxy] headers: ' + JSON.stringify(headers));
    }
    try {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('upstream error: ' + why);
    } catch (_) {
      /* 客户端已断开 */
    }
  });

  upstream.on('response', (up) => {
    const status = up.statusCode;
    const outHeaders = {};
    PASS_BACK.forEach((k) => {
      const v = up.headers ? up.headers[k] : undefined;
      if (v != null && v !== '') outHeaders[k] = Array.isArray(v) ? v[0] : v;
    });

    const kind = core.playlistKind(target, outHeaders['content-type'] || '');
    if (!kind || req.method === 'HEAD') {
      res.writeHead(status, outHeaders);
      up.on('data', (chunk) => {
        if (!res.writableEnded) res.write(chunk);
      });
      up.on('end', () => res.end());
      up.on('error', () => res.end());
      return;
    }

    // 清单：缓冲后重写地址（去掉 content-length，改用 chunked）
    const chunks = [];
    let size = 0;
    let overflow = false;
    up.on('data', (chunk) => {
      if (overflow) {
        if (!res.writableEnded) res.write(chunk);
        return;
      }
      size += chunk.length;
      if (size > PLAYLIST_MAX_BYTES) {
        // 超出上限：不再重写，直接把已缓冲的和后续的一起流出去
        overflow = true;
        delete outHeaders['content-length'];
        res.writeHead(status, outHeaders);
        chunks.forEach((c) => res.write(c));
        chunks.length = 0;
        res.write(chunk);
        return;
      }
      chunks.push(chunk);
    });
    up.on('end', () => {
      if (overflow) {
        res.end();
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const rewritten = core.rewritePlaylist(text, kind, target, entryOrigin);
      // 把重写后的清单里实际出现的跨源主机登记进白名单。时序上必然早于 ffmpeg
      // 对这些地址发起的分片请求（清单返回后它们才可见），不会误伤正常下载流；
      // 白名单外主机的 /__mb/ 请求会被 targetUrlFor 拒绝。
      // 注意 /__mb/ 路径格式是 /__mb/<protocol无冒号>/<host>/<path>（proxyPathFor
      // 用 u.protocol.slice(0,-1) 去掉了冒号），正则不能带冒号。
      let hm;
      const hostRe = /\/__mb\/https?\/([^/'"\s\\]+)/gi;
      while ((hm = hostRe.exec(rewritten))) allowedHosts.add(hm[1].toLowerCase());
      const body = Buffer.from(rewritten, 'utf8');
      delete outHeaders['content-length'];
      outHeaders['content-type'] = kind === 'm3u8' ? 'application/vnd.apple.mpegurl' : 'application/dash+xml';
      res.writeHead(status, outHeaders);
      res.end(body);
    });
    up.on('error', () => res.end());
  });

  upstream.end();
}

module.exports = { startKernelProxy };
