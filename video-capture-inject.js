'use strict';

/**
 * 注入到 <webview> **主世界** 的捕获脚本源码。
 *
 * 为什么必须注入主世界：webview-preload 运行在隔离世界（contextIsolation），
 * 拿不到页面脚本的 SourceBuffer.prototype / fetch / XHR，也就 hook 不到
 * hls.js / dash.js 实际喂给解码器的分片。主进程 executeJavaScript 默认在
 * 主世界执行，是唯一能触达这些对象的路径（与 element-eraser 同理）。
 *
 * 捕获策略（三者互补，靠签名去重）：
 *   1. SourceBuffer.appendBuffer —— 最可靠：拿到的就是播放器即将解码的字节，
 *      自带鉴权（请求早已完成），连带 token 的私有 CDN 分片也能拿到。
 *   2. fetch 响应克隆 —— 兜底非 MSE 的 fetch 播放器。
 *   3. XMLHttpRequest.response(arraybuffer) —— hls.js 默认走 XHR，这条最关键。
 *
 * 不改动播放器行为：appendBuffer 原样调用；fetch 只 clone 响应不消费；
 * XHR 只在 readyState=4 时读已有 response，不改 responseType。
 *
 * DRM 信号同时采集：mediaKeys / encrypted 事件 / EME API 调用次数。
 * 明文经历 EME 后不会出现在 JS 层，所以这些信号用于「分流到录屏」。
 */

const INJECT_SOURCE = String.raw`(function () {
  'use strict';
  var G = window.__mbCap;
  if (G && G._installed) return;
  G = window.__mbCap = {
    _installed: true,
    _on: false,
    _chunks: [],
    _seen: Object.create(null),
    _encrypted: 0,
    _emeCalls: 0,
    _maxChunks: 20000
  };

  function toB64(buf) {
    var bytes = new Uint8Array(buf);
    var out = '';
    var STEP = 0x8000;
    for (var i = 0; i < bytes.length; i += STEP) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
    }
    return btoa(out);
  }

  function signature(buf) {
    var b = new Uint8Array(buf);
    var a = '', z = '';
    var head = Math.min(16, b.length);
    for (var i = 0; i < head; i++) a += String.fromCharCode(b[i]);
    var tail = Math.min(16, b.length);
    for (var j = 0; j < tail; j++) z += String.fromCharCode(b[b.length - tail + j]);
    return b.length + ':' + a + ':' + z;
  }

  function push(buf, via, url) {
    if (!G._on || !buf || !buf.byteLength) return;
    try {
      var ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      var sig = signature(ab);
      if (G._seen[sig]) return;
      G._seen[sig] = 1;
      if (G._chunks.length >= G._maxChunks) return;
      G._chunks.push({ b: toB64(ab), t: via, u: String(url || '').slice(0, 500) });
    } catch (_) {}
  }

  // ---- 1) MSE appendBuffer ----
  try {
    var SB = window.SourceBuffer || window.WebKitSourceBuffer;
    if (SB && SB.prototype && SB.prototype.appendBuffer) {
      var origAppend = SB.prototype.appendBuffer;
      SB.prototype.appendBuffer = function (data) {
        push(data, 'mse', (window.location && window.location.href) || '');
        return origAppend.apply(this, arguments);
      };
    }
  } catch (_) {}

  // ---- 2) fetch 响应克隆 ----
  function isMediaUrl(u) {
    return /(\.m4s|\.ts|\.mp4|\.m3u8|\.mpd|segment|chunk|\.webm)([?#]|$)/i.test(u || '');
  }
  try {
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input) {
        var p = origFetch.apply(this, arguments);
        try {
          var u = typeof input === 'string' ? input : (input && input.url) || '';
          if (G._on && isMediaUrl(u) && p && typeof p.then === 'function') {
            p.then(function (resp) {
              try {
                if (resp && resp.clone && resp.arrayBuffer) {
                  resp.clone().arrayBuffer().then(function (buf) { push(buf, 'fetch', u); }).catch(function () {});
                }
              } catch (_) {}
            }).catch(function () {});
          }
        } catch (_) {}
        return p;
      };
    }
  } catch (_) {}

  // ---- 3) XHR（hls.js 默认路径）----
  try {
    var XP = XMLHttpRequest.prototype;
    var origOpen = XP.open;
    XP.open = function (method, url) {
      try { this.__mbUrl = String(url || ''); } catch (_) {}
      return origOpen.apply(this, arguments);
    };
    var origSend = XP.send;
    XP.send = function () {
      var self = this;
      var onRS = function () {
        try {
          if (self.readyState === 4) {
            var r = self.response;
            if (r && r.byteLength && isMediaUrl(self.__mbUrl)) push(r, 'xhr', self.__mbUrl);
          }
        } catch (_) {}
      };
      self.addEventListener('readystatechange', onRS);
      return origSend.apply(self, arguments);
    };
  } catch (_) {}

  // ---- DRM 信号 ----
  try {
    document.addEventListener('encrypted', function () { G._encrypted++; }, true);
  } catch (_) {}
  try {
    var nav = navigator;
    if (nav && nav.requestMediaKeySystemAccess) {
      var origR = nav.requestMediaKeySystemAccess;
      nav.requestMediaKeySystemAccess = function () { G._emeCalls++; return origR.apply(this, arguments); };
    }
  } catch (_) {}

  function drmSnapshot() {
    var mediaKeys = false;
    var systems = [];
    try {
      var vs = document.querySelectorAll('video');
      for (var i = 0; i < vs.length; i++) {
        if (vs[i].mediaKeys) mediaKeys = true;
      }
    } catch (_) {}
    return {
      mediaKeys: mediaKeys,
      encryptedEvent: G._encrypted > 0,
      emeCalls: G._emeCalls,
      srcScheme: ''
    };
  }

  G.start = function () {
    G._on = true;
    G._chunks = [];
    G._seen = Object.create(null);
    G._encrypted = 0;
    G._emeCalls = 0;
    return true;
  };

  G.stop = function () { G._on = false; return true; };

  G.pull = function () {
    var list = G._chunks;
    G._chunks = [];
    return {
      chunks: list,
      drm: drmSnapshot()
    };
  };

  G.status = function () {
    return {
      on: G._on,
      count: G._chunks.length,
      drm: drmSnapshot()
    };
  };

  return true;
})();`;

/** 返回要传给 executeJavaScript 的脚本源码。 */
function buildInjectScript() {
  return INJECT_SOURCE;
}

/**
 * 生成「启动捕获」表达式：先确保注入，再 start。
 * 返回的脚本作为一次 executeJavaScript 调用执行，保证幂等。
 */
function buildStartExpression() {
  return INJECT_SOURCE + '\n;window.__mbCap && window.__mbCap.start();';
}

/** 拉取分片表达式（返回可序列化的 {chunks, drm}）。 */
const PULL_EXPRESSION = 'window.__mbCap ? window.__mbCap.pull() : {chunks:[],drm:{}}';
const STATUS_EXPRESSION = 'window.__mbCap ? window.__mbCap.status() : {on:false,count:0,drm:{}}';
const STOP_EXPRESSION = 'window.__mbCap ? window.__mbCap.stop() : false';

module.exports = {
  INJECT_SOURCE,
  buildInjectScript,
  buildStartExpression,
  PULL_EXPRESSION,
  STATUS_EXPRESSION,
  STOP_EXPRESSION
};
