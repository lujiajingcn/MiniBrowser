'use strict';

/**
 * 网络层媒体嗅探（electron 侧）。
 *
 * 思路对齐 Video DownloadHelper：不看页面 DOM，而是**监听浏览器发出的每一个请求**，
 * 按「扩展名 + Content-Type」把媒体源挑出来。这样跨域 iframe、DASH .mpd、
 * 无扩展名的媒体地址、音视频分离的流都能抓到 —— 这些都是原先「扫 <video> 元素」
 * 方案的死角。
 *
 * 纯逻辑（判定 / 去重 / 合并）在 video-sniff-core.js，本文件只负责：
 *   1. 挂 session.webRequest 的两个钩子（请求头 + 响应头）
 *   2. 按 webContents 归集候选
 *   3. 拉取并解析 m3u8 / MPD 清单，展开清晰度变体
 *   4. 通过 IPC 把结果交给渲染层
 *
 * 【为什么不用 onBeforeRequest】它拿不到请求头（UA / Referer），而 ffmpeg 复现请求时
 * 这两个头往往是防盗链的关键。onBeforeSendHeaders 能拿到。
 *
 * 【隐私边界】只记录媒体候选的 URL 与几个必要请求头，不记录页面内容，也不外发。
 */

const { app, session, webContents, ipcMain, BrowserWindow, net } = require('electron');
const core = require('./video-sniff-core');
const manifest = require('./video-manifest');

/** webContentsId -> Map<url, candidate> */
const stores = new Map();

/** 清单拉取上限：一次列表请求最多解析多少个清单（防止极端页面卡住 UI）。 */
const MAX_MANIFESTS_PER_QUERY = 6;
/** 单个清单的拉取超时（毫秒）。 */
const MANIFEST_TIMEOUT_MS = 8000;
/** 清单文本上限：master playlist 通常几 KB，2 MB 足够且能挡住误抓的大文件。 */
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;

let pushTimer = null;

function storeOf(id) {
  const key = Number(id);
  if (!key) return null;
  let m = stores.get(key);
  if (!m) {
    m = new Map();
    stores.set(key, m);
  }
  return m;
}

/** 记一条候选。已存在则合并（补全 Content-Type / 长度等后到的信息）。 */
function record(details, extra) {
  const id = details && details.webContentsId;
  if (!id) return; // 主窗口/无归属的请求不归集
  const fresh = core.buildCandidate(details, extra);
  if (!fresh) return;
  const m = storeOf(id);
  if (!m) return;
  const old = m.get(fresh.url);
  if (!old && core.isFull(m.size)) return; // 满了就只更新已有项，不再新增
  const merged = core.mergeCandidate(old, fresh);
  merged.count = (old && old.count) || 1;
  merged.firstSeen = (old && old.firstSeen) || Date.now();
  merged.lastSeen = Date.now();
  m.set(fresh.url, merged);
  schedulePush(id);
}

/** 清空某个 webContents 的候选（主框架导航 / 销毁时调用）。 */
function clearFor(id) {
  const key = Number(id);
  if (!stores.has(key)) return;
  stores.delete(key);
  schedulePush(key);
}

/** 候选变化后通知宿主窗口（防抖，避免每个分片请求都触发一次 IPC）。 */
function schedulePush(webContentsId) {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (win.isDestroyed() || !win.webContents) continue;
        const summary = [];
        for (const [id, m] of stores) {
          summary.push({ webContentsId: id, count: m.size });
        }
        win.webContents.send('mb-video-sniff-updated', { summary });
      } catch (_) {
        /* 窗口正在销毁：忽略 */
      }
    }
  }, 500);
}

// ------------------------------------------------------------ 清单拉取与解析

/**
 * 用 Chromium 网络栈拉文本（走默认 session，**自动带上该域的 Cookie**，
 * 这一点是「直接用 Node fetch」做不到的，也是登录态站点清单能拉到的前提）。
 */
function fetchText(url, referer, ua, extraHeaders) {
  return new Promise((resolve, reject) => {
    let req;
    let done = false;
    const finish = (err, text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(text);
    };
    const timer = setTimeout(() => {
      try {
        if (req) req.abort();
      } catch (_) {
        /* ignore */
      }
      finish(new Error('拉取清单超时'));
    }, MANIFEST_TIMEOUT_MS);

    try {
      const headers = {};
      // 先放嗅探到的原请求头（浏览器真实发出的那套），再让 referer / ua 覆盖同名项。
      // 跳过 cookie：走 session 的 net.request 会自己带上该域 Cookie，手动再塞一个容易重复。
      (extraHeaders || []).forEach((h) => {
        if (!h || !h.name || !h.value) return;
        if (String(h.name).toLowerCase() === 'cookie') return;
        headers[h.name] = h.value;
      });
      if (referer) headers.Referer = referer;
      if (ua) headers['User-Agent'] = ua;
      req = net.request({ url, method: 'GET', session: session.defaultSession, headers });
    } catch (e) {
      finish(e);
      return;
    }

    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        // 与「清单过大」分支同理需要 abort：finish 已清掉超时定时器，未消费的
        // 响应与底层连接只能悬置等网络栈回收——每次拉 403/404 清单（防盗链
        // 站点常态）就悬置一条。
        try { req.abort(); } catch (_) { /* ignore */ }
        finish(new Error('HTTP ' + res.statusCode));
        return;
      }
      let text = '';
      let size = 0;
      res.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > MANIFEST_MAX_BYTES) {
          try {
            req.abort();
          } catch (_) {
            /* ignore */
          }
          finish(new Error('清单过大'));
          return;
        }
        text += chunk.toString('utf8');
      });
      res.on('end', () => finish(null, text));
      res.on('error', (e) => finish(e));
    });
    req.on('error', (e) => finish(e));
    try {
      req.end();
    } catch (e) {
      finish(e);
    }
  });
}

/**
 * 给一个候选补上清单信息：
 *   hls  -> { manifest:{type,duration,encrypted,isLive,segmentCount}, variants:[...] }
 *   dash -> { manifest:{type,duration,isLive,encrypted}, representations:[...] }
 * 失败只记 manifestError，绝不让整个列表请求失败。
 */
async function resolveManifest(cand) {
  if (cand.manifest || cand.manifestError) return cand;
  if (cand.kind !== 'hls' && cand.kind !== 'dash') return cand;
  let text = '';
  try {
    text = await fetchText(cand.url, cand.referer, cand.ua, cand.headers);
  } catch (e) {
    cand.manifestError = (e && e.message) || String(e);
    return cand;
  }
  try {
    if (cand.kind === 'hls') {
      const m = manifest.parseM3u8(text, cand.url);
      if (m.type === 'unknown') {
        cand.manifestError = '不是有效的 m3u8 清单';
      } else {
        cand.manifest = {
          type: m.type,
          duration: m.duration,
          encrypted: m.encrypted,
          isLive: m.isLive,
          segmentCount: m.segmentCount,
          initMap: m.initMap
        };
        cand.variants = m.variants;
      }
    } else {
      const m = manifest.parseMpd(text, cand.url);
      if (m.type === 'unknown') {
        cand.manifestError = '不是有效的 MPD 清单';
      } else {
        cand.manifest = {
          type: 'dash',
          duration: m.duration,
          encrypted: m.encrypted,
          isLive: m.isLive
        };
        cand.representations = m.representations;
      }
    }
  } catch (e) {
    cand.manifestError = '解析清单失败：' + ((e && e.message) || String(e));
  }
  return cand;
}

/** 列出某个 webContents 的候选；顺带解析其中还没解析过的清单（限量）。 */
async function listFor(id) {
  const m = stores.get(Number(id));
  if (!m) return { ok: true, candidates: [] };
  const list = Array.from(m.values());
  // 清单优先：master playlist 才能给出清晰度列表
  const pending = list
    .filter((c) => (c.kind === 'hls' || c.kind === 'dash') && !c.manifest && !c.manifestError)
    .slice(0, MAX_MANIFESTS_PER_QUERY);
  for (const c of pending) {
    await resolveManifest(c);
  }
  return { ok: true, candidates: list.map(publicCandidate) };
}

/** 交给渲染层的形态（去掉内部计数，保留下载需要的头信息）。 */
function publicCandidate(c) {
  const out = {
    url: c.url,
    kind: c.kind,
    contentType: c.contentType || '',
    contentLength: c.contentLength || 0,
    referer: c.referer || '',
    ua: c.ua || '',
    // 浏览器真实发出的请求头：下载 / 拉清单时原样复现（防盗链站点靠它放行）
    extraHeaders: Array.isArray(c.headers) && c.headers.length ? c.headers : null,
    lastSeen: c.lastSeen || 0,
    sizeText: manifest.formatBytes(c.contentLength),
    durationText: c.manifest ? manifest.formatDuration(c.manifest.duration) : ''
  };
  if (c.manifest) out.manifest = c.manifest;
  if (c.manifestError) out.manifestError = c.manifestError;
  // 标签在主进程算好，渲染层只负责显示（避免把格式化逻辑复制一份到 renderer）
  if (Array.isArray(c.variants)) {
    out.variants = c.variants.map((v) => Object.assign({}, v, { label: manifest.labelOfVariant(v) }));
  }
  if (Array.isArray(c.representations)) {
    out.representations = c.representations.map((r) =>
      Object.assign({}, r, { label: manifest.labelOfVariant(r) })
    );
  }
  return out;
}

// ------------------------------------------------------------ 挂载

function setupVideoSniff() {
  const ses = session.defaultSession;

  // 请求头阶段：拿 UA / Referer（ffmpeg 复现请求时要用），并按扩展名先收一轮。
  // 注意必须调用 callback，且原样返回 requestHeaders —— 只观察，不改流量。
  ses.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    try {
      record(details, {});
    } catch (_) {
      /* 嗅探失败绝不能影响正常浏览 */
    }
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });

  // 响应头阶段：补 Content-Type（识别无扩展名的媒体）与 Content-Length（显示大小）。
  ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
    try {
      const contentType = core.contentTypeOf(details.responseHeaders);
      const len = parseInt(core.headerValue(details.responseHeaders, 'content-length') || '0', 10);
      record(details, { contentType, contentLength: isFinite(len) && len > 0 ? len : 0 });
    } catch (_) {
      /* 同上 */
    }
    callback({ cancel: false, responseHeaders: details.responseHeaders });
  });

  ipcMain.handle('mb-video-sniff-list', (event, webContentsId) => listFor(webContentsId));
  ipcMain.handle('mb-video-sniff-clear', (event, webContentsId) => {
    clearFor(webContentsId);
    return { ok: true };
  });

  // 导航到新页面时旧候选就失效了；webContents 销毁时回收内存。
  const attach = (contents) => {
    try {
      contents.on('did-start-navigation', (event, url, isInPlace, isMainFrame) => {
        if (isMainFrame) clearFor(contents.id);
      });
      contents.on('destroyed', () => clearFor(contents.id));
    } catch (_) {
      /* ignore */
    }
  };
  app.on('web-contents-created', (event, contents) => attach(contents));
  webContents.getAllWebContents().forEach(attach);
}

module.exports = { setupVideoSniff, listFor, clearFor };
