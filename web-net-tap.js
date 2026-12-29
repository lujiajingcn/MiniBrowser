'use strict';
/**
 * 网页端「网络层证据」旁路记录。
 *
 * 渲染层的 fetch hook 只能证明「页面调了 fetch」，分不出请求到底有没有出网、
 * 卡在连接 / 等响应头 / 等响应体哪一步。排查「消息已发出但几分钟零响应」时，
 * 以这份日志为准：before（已发起）→ response-start（响应头到了，带状态码）→
 * done（响应体读完）/ error（连接层失败）。挂起的请求只有 before，没有后两者。
 *
 * **只读旁路，不改任何请求。**
 *
 * 注意：**不要**在这挂 onBeforeSendHeaders / onHeadersReceived —— 这两个事件
 * 已被 video-sniff.js 占用，而 Electron 同一事件只保留最后一个监听器，
 * 再挂一次会把媒体嗅探顶掉。onBeforeRequest / onResponseStarted / onCompleted /
 * onErrorOccurred 目前没有别的监听者。
 *
 * 落盘格式：JSON Lines，一行一条，直接追加，进程退出不丢。
 */

const DEFAULT_FILTER_URLS = ['*://*.qianwen.com/*'];
const MAX_LOG_BYTES = 3 * 1024 * 1024;
const MAX_URL = 1200;

function defaultIsTarget(url) {
  return /^https?:\/\/([a-z0-9-]+\.)*qianwen\.com\//i.test(String(url || ''));
}

/** 只记有用的：目标的全部 POST（对话 / 安全 / 埋点），以及关键域名的全部请求。 */
function defaultInteresting(url, method) {
  return String(method || '').toUpperCase() === 'POST' || /chat2|pc-unet|sec\.qianwen/i.test(String(url || ''));
}

/**
 * @param {object} opts
 * @param {object} opts.session Electron session（通常是 session.defaultSession）
 * @param {object} opts.fs       node:fs
 * @param {object} opts.path     node:path
 * @param {string} opts.dir      日志目录
 * @param {string[]} [opts.filterUrls] webRequest 的 URL 过滤
 * @param {(url:string)=>boolean} [opts.isTarget] 是否属于要记录的目标站点
 * @param {(url:string, method:string)=>boolean} [opts.interesting] 该请求是否值得记录
 * @param {string} [opts.fileName] 日志文件名
 * @returns {{ok:boolean, file?:string, error?:string}}
 */
function installWebNetTap(opts) {
  const o = opts || {};
  const ses = o.session;
  const fs = o.fs;
  const path = o.path;
  if (!ses || !fs || !path || !o.dir) return { ok: false, error: '缺少 session/fs/path/dir' };
  let file = '';
  try {
    fs.mkdirSync(o.dir, { recursive: true });
    file = path.join(o.dir, o.fileName || 'web-net.log');
    try {
      // 简单轮转：超过 3MB 就清空，避免长期运行把磁盘写满。
      if (fs.statSync(file).size > MAX_LOG_BYTES) fs.writeFileSync(file, '', 'utf8');
    } catch (_) { /* 文件还不存在 */ }
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }

  const isTarget = typeof o.isTarget === 'function' ? o.isTarget : defaultIsTarget;
  const interesting = typeof o.interesting === 'function' ? o.interesting : defaultInteresting;
  const filt = { urls: Array.isArray(o.filterUrls) && o.filterUrls.length ? o.filterUrls : DEFAULT_FILTER_URLS };
  // 运行期轮转：上面的启动检查只在安装时跑一次，write() 原先无条件追加，
  // 长期运行 web-net.log 会无限增长（只有下次重启才清）。本地跟踪近似字节数，
  // 超阈值即清空——避免每行都 statSync 的开销。
  let logBytes = 0;
  try { logBytes = fs.statSync(file).size; } catch (_) { logBytes = 0; }
  const write = (rec) => {
    try {
      const line = JSON.stringify(rec) + '\n';
      fs.appendFileSync(file, line, 'utf8');
      logBytes += Buffer.byteLength(line, 'utf8');
      if (logBytes > MAX_LOG_BYTES) {
        fs.writeFileSync(file, '', 'utf8');
        logBytes = 0;
      }
    } catch (_) { /* 忽略 */ }
  };
  const brief = (details) => ({
    at: new Date().toISOString(),
    id: details.id,
    method: details.method,
    url: String(details.url || '').slice(0, MAX_URL)
  });
  const hit = (details) => {
    try { return isTarget(details.url) && interesting(details.url, details.method); } catch (_) { return false; }
  };

  // 记录逻辑抽成独立函数：adblock.js 接管 onBeforeRequest 后会回调它，
  // 这样两个模块共用同一个监听器，不会因为「后注册顶掉先注册」互相干掉。
  const handleBeforeRequest = (details) => {
    try {
      if (hit(details)) {
        const rec = Object.assign(brief(details), { phase: 'before', type: details.resourceType });
        // 上传体只记长度：日志里不需要整段用户问题。
        try {
          let n = 0;
          (details.uploadData || []).forEach((c) => { if (c && c.bytes) n += c.bytes.length; });
          if (n) rec.bodyLen = n;
        } catch (_) { /* 忽略 */ }
        write(rec);
      }
    } catch (_) { /* 忽略 */ }
  };

  // registerBeforeRequest:false 时不自己挂监听，由调用方（adblock.js）统一调度。
  if (o.registerBeforeRequest !== false) {
    ses.webRequest.onBeforeRequest(filt, (details, callback) => {
      handleBeforeRequest(details);
      callback({});
    });
  }

  // 响应头到达 = 服务端真的回话了（SSE 的响应体可能几十秒后才读完，
  // 所以 onCompleted 太晚；判断「挂起」看的是这个事件有没有出现）。
  // 注意：onResponseStarted / onCompleted / onErrorOccurred 的监听器**没有 callback 参数**，
  // 传了也是 undefined，调用它会抛错并让请求挂死（实测 loadURL 都过不去）。
  ses.webRequest.onResponseStarted(filt, (details) => {
    try {
      if (hit(details)) {
        write(Object.assign(brief(details), {
          phase: 'response-start',
          status: details.statusCode,
          fromCache: !!details.fromCache
        }));
      }
    } catch (_) { /* 忽略 */ }
  });

  ses.webRequest.onCompleted(filt, (details) => {
    try {
      if (hit(details)) {
        write(Object.assign(brief(details), {
          phase: 'done',
          status: details.statusCode,
          fromCache: !!details.fromCache
        }));
      }
    } catch (_) { /* 忽略 */ }
  });

  ses.webRequest.onErrorOccurred(filt, (details) => {
    try {
      if (hit(details)) write(Object.assign(brief(details), { phase: 'error', error: details.error }));
    } catch (_) { /* 忽略 */ }
  });

  return { ok: true, file: file, beforeRequest: handleBeforeRequest, filter: filt };
}

module.exports = { installWebNetTap };
