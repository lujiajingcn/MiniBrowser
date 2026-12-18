'use strict';

/**
 * 视频下载（独立模块，便于生产入口与诊断脚本复用同一份实现）。
 *
 * 设计要点：
 *  - 所有视频统一经 ffmpeg 拉取并封装为 MP4（HLS 用 -c copy 转封装，无损且快；
 *    直链 mp4/webm 等也走 ffmpeg，保证最终产物是 .mp4）。
 *  - ffmpeg 不存在时（未装 ffmpeg-static / 系统无 ffmpeg）给出明确提示，不崩溃。
 *  - 代理：从 session 解析目标地址的代理（用户机器走代理时，ffmpeg 直接拉会失败），
 *    把代理注入 ffmpeg 的环境变量与 -http_proxy 参数。
 *  - 事件复用现有下载面板通道 'mb-download'，并打上 kind:'video' 以便渲染层区分。
 *
 * 【两种任务形态】
 *  1) 单流（mode='single'）：HLS / 直链。只有一条轨道，行为与重构前完全一致。
 *  2) 分轨（mode='dash'）：DASH 的高码率视频普遍音视频分离，一个 .mpd 里有若干视频
 *     Representation 与音频 Representation。这里先用 ffprobe 枚举 MPD 的流，按用户所选
 *     Representation 精确选中（tags.id = Representation id），**分别下载视频轨与音频轨**，
 *     最后用 ffmpeg 把两条本地轨道 mux 成成品。
 *     每条轨道各自保留分段与断点，因此暂停 / 恢复 / 重试对分轨任务同样有效。
 *
 * 【暂停 / 恢复 / 重试的实现方式：边下边分片】
 * ffmpeg 是我们自己 spawn 的子进程：Windows 上没有 SIGSTOP，也没有从外部注入 Range 的
 * 办法，所以「暂停」只能杀进程。旧实现单文件直写，被 kill 的半成品没有 moov（收尾才写），
 * 只能丢弃 → 用户暂停后再恢复就从头重下。
 *
 * 现在改为**让 ffmpeg 自己边下边切段**（segment muxer，见 video-ffmpeg.withSegmentArgs）：
 *   - 每 MB_SEGMENT_SECONDS（默认 8s）切出一个独立完整 MP4 段，每段自带 moov；
 *   - `-reset_timestamps 1` 让每段 PTS 从 0 计时，段间无重叠，可 concat -c copy 无损拼接；
 *   - `-segment_list *.m3u8` 清单**只登记写完的段**（实测 kill 时未写完的段不进清单），
 *     暂停/失败后按清单重建分段表 → 已下完的段全部保留，只丢最后那段半成品。
 *
 * 语义：
 *   暂停 = 清单重建分段表 + 断点停在最后完整段末尾（通常是整段边界，误差 <0.2s）
 *   恢复 = 从 partsEndSeconds 输入侧 -ss 续下（该秒是分片关键帧边界，无缝衔接）；
 *          实测 -ss 在 dash demuxer 上同样可用
 *   完成 = concat -c copy 全部分段 → 最终 .mp4（分轨任务还要再 mux 一次）
 *
 * 代价：暂停点所在的那一段（最多 8s）要重下一次。分段粒度由 MB_SEGMENT_SECONDS 调节。
 * 一次跑到底的下载也会切成多段，但拼接是 -c copy 无损、秒级完成，几乎无额外开销。
 *
 * 任务状态（rec.state）：
 *   progressing 下载中 / paused 已暂停 / completed 完成 / interrupted 失败 / cancelled 已取消
 * 失败时**已完成的分段保留**，用户点「重试」从断点继续，不从头再来。
 */

const { app, BrowserWindow, session, shell, ipcMain, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { getSetting } = require('./settings-store');
const { uniquePath } = require('./downloads');
const vimeo = require('./video-vimeo');
const kernelProxy = require('./video-proxy');
const proxyCore = require('./video-proxy-core');
const {
  safeBaseName,
  parseProxyResult,
  withScheme,
  buildRequestHeaders,
  buildFfmpegArgs,
  buildTrackArgs,
  buildMuxArgs,
  buildConcatArgs,
  buildConcatCopyArgs,
  withSegmentArgs,
  resumePointFrom,
  ffmpegCandidates
} = require('./video-ffmpeg');
const dash = require('./video-dash');

// 分片时长（秒）：暂停最多重下这么多秒的内容。8s 是体积（段数）与重下代价的平衡点。
// 可用 MB_SEGMENT_SECONDS 覆盖，便于测试用更小粒度。
const SEGMENT_SECONDS = (() => {
  const v = parseInt(process.env.MB_SEGMENT_SECONDS || '', 10);
  return v > 0 && v <= 120 ? v : 8;
})();

/**
 * 去掉 buildFfmpegArgs / buildTrackArgs 末尾的 `[-movflags, +faststart, outPath]`。
 * 分片模式把 outPath 换成 segment 模板，且 movflags 由 withSegmentArgs 统一处理，
 * 不去掉会让模板被当成普通输出文件、只产出一个文件而不分片。
 */
function trimOutputTail(args) {
  const i = args.indexOf('-movflags');
  if (i >= 0 && args[i + 1] === '+faststart') args.splice(i, 2);
  if (args.length && !/^-/.test(args[args.length - 1])) args.pop();
  return args;
}

/**
 * id -> 任务记录。完成/取消后不立即删除：面板上的「打开 / 打开文件夹」还要用，
 * 且失败态要留着分段供「重试」。进程退出时随 ipcMain 生命周期一起回收。
 */
const active = new Map();

/**
 * 解析 ffmpeg 可执行文件路径，优先级：
 *   ① 设置项 ffmpegPath（userData/settings.json，可由用户自定义）
 *   ② 环境变量 MB_FFMPEG
 *   ③ ffmpeg-static（随 npm 安装，随应用分发）
 *   ④ 常见安装目录（Windows 含 D:\ffmpeg\ffmpeg.exe；类 Unix 含 /usr/local/bin 等）
 *   ⑤ 兜底 'ffmpeg'，交给 PATH 解析
 * 找不到时返回 'ffmpeg'，由 spawn 抛 ENOENT 并在下载面板给出明确提示（不崩溃）。
 */
function findFfmpeg() {
  const isFile = (p) => {
    try {
      return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
    } catch (_) {
      return false;
    }
  };

  const list = [];
  // ① 显式配置（设置项）
  try {
    const configured = getSetting('ffmpegPath');
    if (configured) list.push(configured);
  } catch (_) {
    /* settings 不可用时忽略 */
  }
  // ② 环境变量
  if (process.env && process.env.MB_FFMPEG) list.push(process.env.MB_FFMPEG);
  // ③ 随应用分发的 ffmpeg-static
  try {
    const p = require('ffmpeg-static');
    if (p) list.push(p);
  } catch (_) {
    /* 未安装 ffmpeg-static */
  }
  // ④⑤ 常见安装目录 + PATH 兜底
  ffmpegCandidates(process.platform).forEach((p) => list.push(p));

  for (let i = 0; i < list.length; i++) {
    if (list[i] !== 'ffmpeg' && isFile(list[i])) return list[i];
  }
  return 'ffmpeg';
}

/** ffprobe 通常与 ffmpeg 同目录；找不到就退回 PATH 里的 'ffprobe'。 */
function findFfprobe() {
  const ffmpeg = findFfmpeg();
  if (ffmpeg && ffmpeg !== 'ffmpeg' && /ffmpeg(\.exe)?$/i.test(ffmpeg)) {
    const p = ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    try {
      if (fs.existsSync(p)) return p;
    } catch (_) {
      /* ignore */
    }
  }
  if (process.env && process.env.MB_FFPROBE) return process.env.MB_FFPROBE;
  return 'ffprobe';
}

function downloadDir() {
  return getSetting('downloadDir') || app.getPath('downloads');
}

function send(win, payload) {
  if (win && win.webContents && !win.isDestroyed()) {
    win.webContents.send('mb-download', payload);
  }
}

/**
 * 读取 segment muxer 写出的 m3u8 清单，返回已完成的完整分段。
 *
 * 【为什么清单是可信的】实测：ffmpeg 写完一段才把 `#EXTINF` + 文件名追加进清单；
 * 被 SIGTERM 打断时最后那个半成品（几十字节、无 moov）**不会**出现在清单里。
 * 因此暂停/失败后按清单重建分段表 = 只保留有效段，天然不丢已下完的内容。
 *
 * @param {string} listPath m3u8 清单路径
 * @returns {{parts: Array<{path:string,dur:number}>, coveredSeconds:number}}
 *   parts 按段序号排序；coveredSeconds = 各段 EXTINF 之和（源时间轴覆盖到几秒）。
 */
function readSegmentList(listPath) {
  const out = { parts: [], coveredSeconds: 0 };
  let txt;
  try {
    txt = fs.readFileSync(listPath, 'utf8');
  } catch (_) {
    return out;
  }
  const lines = txt.split(/\r?\n/);
  let pendingDur = 0;
  const dir = path.dirname(listPath);
  lines.forEach((line) => {
    const s = String(line).trim();
    const em = /^#EXTINF:([0-9.]+)/.exec(s);
    if (em) {
      pendingDur = parseFloat(em[1]) || 0;
      return;
    }
    if (!s || s.charAt(0) === '#') return;
    const seg = path.isAbsolute(s) ? s : path.join(dir, s);
    out.parts.push({ path: seg, dur: pendingDur });
    out.coveredSeconds += pendingDur;
    pendingDur = 0;
  });
  return out;
}

/**
 * 清理分片文件：只删「不在清单里」的半成品段，保留清单登记的完整段。
 * keepSet 为清单内段的绝对路径集合；不传则全删（彻底失败/取消时用）。
 */
function unlinkSegments(listPath, segDir, prefix, keepSet) {
  try {
    if (listPath && fs.existsSync(listPath)) fs.unlinkSync(listPath);
  } catch (_) { /* ignore */ }
  try {
    if (!segDir || !fs.existsSync(segDir)) return;
    fs.readdirSync(segDir).forEach((name) => {
      if (prefix && name.indexOf(prefix) !== 0) return;
      if (!/\.mp4$/i.test(name)) return;
      const full = path.join(segDir, name);
      if (keepSet && keepSet.has(full)) return;
      unlinkQuiet(full);
    });
  } catch (_) { /* ignore */ }
}

/**
 * 按 m3u8 清单重建本轮已完成的分段表，并清掉清单外的半成品。
 * 暂停 / 失败 / 成功三个分支都走这里——清单是"哪些段有效"的唯一真相源。
 *
 * @returns {{count:number, coveredSeconds:number}} 本轮新增的完整段数与覆盖秒数
 */
function rebuildPartsFromList(track) {
  const listPath = track.segListPath;
  const read = readSegmentList(listPath);
  // 清单里的段 → 追加进 track.parts（trimHead=0：分片带 reset_timestamps，段间无重叠）
  read.parts.forEach((p) => {
    if (!fs.existsSync(p.path)) return;
    track.parts.push({ path: p.path, trimHead: 0 });
  });
  // 本轮覆盖到源时间轴的绝对秒数
  if (read.parts.length) {
    const covered = track.partStartSeconds + read.coveredSeconds;
    track.partsEndSeconds = Math.max(track.partsEndSeconds || 0, Math.round(covered * 100) / 100);
    track.downloadedSeconds = Math.max(track.downloadedSeconds || 0, track.partsEndSeconds);
  }
  // 清掉清单外残留的半成品段（如 kill 瞬间写到一半的 seg-002.mp4）。
  // keepSet 必须包含**所有历史轮次**已登记的段——清单每轮覆盖写，只含本轮段；
  // 若只留本轮段，恢复时会把上一轮下好的段全删掉（踩过这个坑）。
  const keepSet = new Set(track.parts.map((p) => p.path));
  unlinkSegments(listPath, track.segDir, track.segPrefix, keepSet);
  return { count: read.parts.length, coveredSeconds: read.coveredSeconds };
}

/**
 * 取某个地址在该 session 下的 Cookie，拼成 `name=value; name=value` 形式。
 *
 * 【为什么必须给 ffmpeg 带 Cookie】ffmpeg 是独立进程，不共享浏览器的 Cookie jar。
 * 登录态 / 会员视频站会校验 Cookie，缺了就是「浏览器里能播、ffmpeg 403」。
 * 用 session.cookies.get({url}) 而不是让渲染层传，避免把 Cookie 暴露给网页侧。
 */
async function cookieHeaderFor(url) {
  try {
    const list = await session.defaultSession.cookies.get({ url });
    if (!list || !list.length) return '';
    return list
      .filter((c) => c && c.name)
      .map((c) => c.name + '=' + c.value)
      .join('; ');
  } catch (_) {
    return '';
  }
}

/**
 * 用 Electron 的 net 模块拉一个 JSON（走当前 session，自带 Cookie）。
 *
 * 【为什么不用 ffmpeg 直接下 config】config 是 JSON 不是媒体；ffmpeg 会报
 * Invalid data。需要的是「带登录态地读一份 JSON」，net.request 正好干这个。
 */
function fetchJson(url, descriptor) {
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    try {
      req = net.request({ url, session: session.defaultSession });
      const d = descriptor || {};
      const ua = d.ua || 'Mozilla/5.0';
      try {
        req.setHeader('User-Agent', ua);
        if (d.referer || d.pageUrl) req.setHeader('Referer', d.referer || d.pageUrl);
        req.setHeader('Accept', 'application/json, text/plain, */*');
      } catch (_) {
        /* 个别头不允许设置，忽略即可 */
      }
      let body = '';
      let statusCode = 0;
      req.on('response', (res) => {
        statusCode = res.statusCode;
        res.on('data', (chunk) => {
          // config 一般几十 KB；超长就放弃，避免异常响应把内存吃满
          if (body.length < 8 * 1024 * 1024) body += chunk.toString();
        });
        res.on('end', () => {
          if (statusCode !== 200) {
            finish({ ok: false, error: 'config 接口返回 HTTP ' + statusCode });
            return;
          }
          try {
            finish({ ok: true, json: JSON.parse(body) });
          } catch (e) {
            finish({ ok: false, error: 'config 不是合法 JSON：' + (e && e.message) });
          }
        });
      });
      req.on('error', (e) => {
        finish({ ok: false, error: '拉取 config 失败：' + ((e && e.message) || e) });
      });
      // 超时护栏：config 服务器接受连接但不响应（限速/honeypot）时，没有它
      // 这个 promise 永不 resolve——且此路径发生在 active.set 之前（下载面板
      // 连条目都不会出现），用户点下载后毫无反应、永无报错。
      timer = setTimeout(() => {
        try { req.abort(); } catch (_) { /* ignore */ }
        finish({ ok: false, error: '拉取 config 超时（服务器未响应）' });
      }, 20000);
      req.end();
    } catch (e) {
      finish({ ok: false, error: '拉取 config 失败：' + ((e && e.message) || e) });
    }
  });
}

/**
 * 预检：用**浏览器内核**（与页面同一条网络栈、同样的头）探一次该地址，只看状态码。
 *
 * 【为什么需要】403 有三种完全不同的成因，光看 ffmpeg 的 stderr 分不出来：
 *   - 内核也 403      → 地址已过期 / 需要页面内的动态令牌（重新播放再点下载）
 *   - 内核 200 而 ffmpeg 403 → 站点按 TLS/HTTP 指纹或连接特征拦截，补请求头无效，
 *                        只能改用内核下载（net.request → 管道喂 ffmpeg）
 *   - 内核网络错误    → 代理 / DNS 问题
 * 拿到状态码就立刻 abort，不读 body，几乎不耗流量。
 *
 * @returns {Promise<{status: number, error: string}>}
 */
function preflightStatus(url, descriptor) {
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    timer = setTimeout(() => {
      try {
        if (req) req.abort();
      } catch (_) {
        /* ignore */
      }
      finish({ status: 0, error: '预检超时' });
    }, 8000);
    try {
      const { ua, headers } = buildRequestHeaders(descriptor || {});
      // sec-fetch-* 不能手工交给 net.request（实测 ERR_INVALID_ARGUMENT），丢掉让内核自己生成
      const safe = proxyCore.filterNetRequestHeaders(
        headers
          .map((line) => {
            const i = String(line).indexOf(':');
            return i > 0
              ? { name: String(line).slice(0, i).trim(), value: String(line).slice(i + 1).trim() }
              : null;
          })
          .filter(Boolean)
      );
      const h = { 'User-Agent': ua };
      safe.forEach((x) => {
        if (x.name.toLowerCase() === 'referer') {
          // 跨源只允许发 origin 形式，否则内核直接 ERR_BLOCKED_BY_CLIENT（见 safeReferer）
          const ref = proxyCore.safeReferer(x.value, url);
          if (ref) h[x.name] = ref;
          return;
        }
        h[x.name] = x.value;
      });
      req = net.request({ url, method: 'GET', session: session.defaultSession, headers: h });
      req.on('response', (res) => {
        const status = res.statusCode;
        try {
          req.abort();
        } catch (_) {
          /* ignore */
        }
        finish({ status, error: '' });
      });
      req.on('error', (e) => finish({ status: 0, error: (e && e.message) || String(e) }));
      req.end();
    } catch (e) {
      finish({ status: 0, error: (e && e.message) || String(e) });
    }
  });
}

/**
 * 把预检结果翻译成一句可判断的提示（失败时附到错误文案里）。
 */
function preflightHint(pre, stderrTail) {
  if (!pre) return '';
  const denied = /\b(401|403|forbidden|denied|unauthor\w*)\b/i.test(stderrTail || '');
  if (pre.status >= 200 && pre.status < 300) {
    return denied
      ? ' · 预检：浏览器内核请求该地址返回 ' + pre.status +
          '，ffmpeg 却被拒 ⇒ 站点按 TLS/HTTP 指纹或连接特征拦截（补请求头无效，需改用内核下载）'
      : '';
  }
  if (pre.status === 401 || pre.status === 403) {
    return ' · 预检：浏览器内核请求同样返回 ' + pre.status + ' ⇒ 地址已过期或需要页面内的动态令牌（重新播放后再点下载）';
  }
  if (pre.status) return ' · 预检：浏览器内核请求返回 ' + pre.status;
  return pre.error ? ' · 预检失败：' + pre.error : '';
}

/**
 * 新建一条轨道的下载状态。
 *
 * 轨道（track）是「一条独立下载的流」：单流任务只有 1 条（key='main'），
 * DASH 分轨任务有视频轨 + 音频轨。每条轨道各自维护分段与断点，
 * 这样暂停 / 恢复 / 重试只需要作用于「当前正在跑的那条轨道」。
 */
function makeTrack(o) {
  const opt = o || {};
  return {
    key: opt.key || 'main',
    // 'main' = 单流（走 buildFfmpegArgs）；'video' / 'audio' = 分轨（走 buildTrackArgs）
    kind: opt.kind || 'main',
    label: opt.label || '',
    // -map 用的流说明符（分轨任务用，single 恒为 ''）
    mapSpec: opt.mapSpec || '',
    // 该轨道的最终文件路径。单流任务 = 成品路径（零额外拷贝）；
    // 分轨任务 = 临时轨道文件，mux 之后删除。
    savePath: opt.savePath || '',
    // 音频轨是「可选」的：下不到就跳过，只保留视频（并在完成事件里说明）
    optional: !!opt.optional,
    parts: [],
    // 当前正在写的分段序号（0 起）
    partIndex: 0,
    // 上一段累计下载到的秒数，作为下一段的 -ss 起点
    downloadedSeconds: 0,
    // 已完成的分段覆盖到源时间轴的末尾秒数。暂停/失败时断点要回退到这里
    // （当前段的半成品已被丢弃，那部分内容并不存在）。
    partsEndSeconds: 0,
    // 当前分段的绝对起始秒数（用于把分段内进度换算成整体进度）
    partStartSeconds: 0,
    // 本段开头与上一段末尾重叠的秒数（拼接时用 inpoint 裁掉）
    partTrimHead: 0,
    // 边下边分片：每轮 runTrack 的 m3u8 清单路径与分片前缀。
    // 清单只登记写完的完整段，暂停/失败后据此重建 parts。
    segListPath: '',
    segPrefix: '',
    segDir: '',
    // 该轨道已探到的总时长（秒），0 = 未知
    duration: 0,
    // 是否已经尝试过「转封装 → 重编码」降级（降级只在第一次失败时做一次）
    triedReencode: false,
    currentPath: '',
    done: false
  };
}

/** 当前是否已有可用的分段（用于判断能否续传）。 */
function hasParts(track) {
  return !!(track && track.parts && track.parts.length);
}

/** 当前正在跑的轨道。 */
function currentTrack(rec) {
  if (!rec || !rec.tracks || !rec.tracks.length) return null;
  return rec.tracks[Math.min(rec.trackIndex, rec.tracks.length - 1)] || null;
}

/**
 * 整体进度百分比：已完成轨道按满额算，当前轨道按已下载秒数折算。
 * 单流任务只有 1 条轨道且未完成，公式退化为 downloadedSeconds / duration，与重构前一致。
 */
function overallPct(rec, track) {
  const tracks = (rec && rec.tracks) || [];
  const total = tracks.length || 1;
  let doneCount = 0;
  tracks.forEach((t) => {
    if (t.done) doneCount++;
  });
  const dur = (track && track.duration) || 0;
  const frac = dur > 0 ? Math.min(1, Math.max(0, (track.downloadedSeconds || 0) / dur)) : 0;
  return Math.min(100, Math.round(((doneCount + frac) / total) * 100));
}

/** 已完成轨道数 + 当前轨道，用于在界面上显示「正在下载音频轨」这类说明。 */
function trackNote(rec, track) {
  if (!rec || rec.mode !== 'dash' || !track) return '';
  if (rec.phase === 'mux') return '正在合并音视频';
  return '正在下载' + (track.label || (track.kind === 'audio' ? '音频轨' : '视频轨'));
}

async function startVideoDownload(event, descriptor) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const url = descriptor && descriptor.url;
  if (!url) return { ok: false, error: '缺少视频地址' };

  // ---- Vimeo：先把 config 换成带官方签名的完整直链，再走正常下载 ----
  // 播放器的分片请求 URL 不能用：pathsig 绑定了 range 值，删掉或放大都 403。
  // config 的 request.files.progressive 才是自带匹配签名、且不带 range 的完整直链。
  if (descriptor && descriptor.kind === 'vimeo-config') {
    const r = await fetchJson(url, descriptor);
    if (!r.ok) return { ok: false, error: r.error };
    const parsed = vimeo.extractVimeoSources(r.json);
    if (!parsed.sources.length) return { ok: false, error: 'Vimeo ' + parsed.note };
    // 已按「直链 > HLS > DASH，清晰度高的优先」排好，取第一档
    const best = parsed.sources[0];
    // 清单（m3u8 / mpd）是由播放器 iframe 发出的，真实请求的 Referer 是 player.vimeo.com；
    // 用页面地址（vimeo.com/xxx）也能过，但与真实行为一致更稳。
    let playerOrigin = '';
    try {
      playerOrigin = new URL(url).origin;
    } catch (_) {
      /* 非法地址就不覆盖 referer */
    }
    return startVideoDownload(
      event,
      Object.assign({}, descriptor, {
        url: best.url,
        kind: best.kind,
        // 自适应流没有具体清晰度（由 ffmpeg / ffprobe 选最高档），不写进文件名
        quality: best.kind === 'mp4' ? best.quality || descriptor.quality || '' : '',
        referer: playerOrigin || descriptor.referer || descriptor.pageUrl || '',
        dash: null,
        dashEncrypted: false
      })
    );
  }

  const isDash = !!(descriptor && descriptor.kind === 'dash');
  if (isDash && descriptor.dashEncrypted) {
    return { ok: false, error: '该 DASH 流带加密（DRM），无法下载' };
  }

  const dir = downloadDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    /* ignore */
  }
  // 选了具体清晰度时把档位写进文件名，避免同一视频下多份文件分不清
  const quality = descriptor && descriptor.quality ? String(descriptor.quality) : '';
  const baseTitle = (descriptor && descriptor.title) || '';
  const outName = safeBaseName(baseTitle + (quality ? ' [' + quality + ']' : ''), 'video') + '.mp4';
  const savePath = uniquePath(dir, outName);

  const id = 'vid-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  active.set(id, {
    id,
    win,
    url,
    savePath,
    descriptor,
    proxy: '',
    state: 'progressing',
    mode: isDash ? 'dash' : 'single',
    tracks: [],
    trackIndex: 0,
    // 'download' 逐轨下载；'mux' 两条轨道都好了，正在合成成品
    phase: 'download',
    child: null,
    // 合并阶段（concat）也会用到 child，用阶段标记区分
    merging: false,
    muxing: false,
    duration: 0,
    pendingPause: false,
    stoppedByUser: false,
    settled: false
  });

  send(win, {
    type: 'added',
    id,
    filename: path.basename(savePath),
    savePath,
    url,
    totalBytes: 0,
    kind: 'video'
  });

  // 解析代理（用户机器走代理时 ffmpeg 直连会失败）
  let proxy = '';
  try {
    const resolved = await session.defaultSession.resolveProxy(url);
    proxy = parseProxyResult(resolved);
  } catch (_) {
    /* 解析失败则不使用代理 */
  }
  // 取该域 Cookie（登录态站点必需）。与 resolveProxy 一样是异步的，
  // 期间用户可能已取消，因此下面统一再检查一次记录是否还在。
  const cookie = await cookieHeaderFor(url);
  // await resolveProxy 期间用户可能已经取消（此时 rec.child 还是 null，
  // cancelDownload 杀不到进程）。取消后绝不能再启动 ffmpeg，否则下载死灰复燃。
  const rec = active.get(id);
  if (!rec) return { ok: true, id, canceled: true };
  rec.proxy = proxy;
  // 把 Cookie 并入 descriptor（runTrack 用 rec.descriptor 构造请求头）
  rec.descriptor = Object.assign({}, descriptor, { cookie: descriptor.cookie || cookie });

  // 预检：只拿状态码，用于失败时区分「头不够 / 地址过期 / 指纹拦截」。
  // await 期间用户可能已取消，因此之后要重新确认记录还在。
  const pre = await preflightStatus(url, rec.descriptor);
  const afterPre = active.get(id);
  if (!afterPre) return { ok: true, id, canceled: true };
  afterPre.preflight = pre;

  if (!isDash) {
    rec.tracks = [makeTrack({ key: 'main', kind: 'main', savePath })];
    runTrack(id);
    return { ok: true, id };
  }

  // ---- DASH：先枚举 MPD 的流，才能按用户所选 Representation 精确选流 ----
  // added 事件已发出（渲染层条目已存在）：此后任何异常/失败路径都必须给面板收尾
  // （发 done），否则条目永远停在「下载中」——暂停/取消找不到记录，「清空」也删不掉。
  let streams = null;
  let videoStream = null;
  let audioStream = null;
  try {
    const want = (descriptor && descriptor.dash) || {};
    streams = await probeStreams(url, rec.descriptor, proxy);
    const cur = active.get(id);
    if (!cur) return { ok: true, id, canceled: true };
    if (streams && streams.length) {
      const pick = dash.pickDashStreams(streams, want);
      videoStream = pick.video;
      audioStream = pick.audio;
      if (pick.videoFallback) {
        send(win, {
          type: 'updated',
          id,
          pct: 0,
          state: 'progressing',
          kind: 'video',
          note: '未找到所选清晰度，已改用最接近的一档'
        });
      }
    }
  } catch (e) {
    finishError(id, (e && e.message) || String(e));
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const again = active.get(id);
  if (!again) return { ok: true, id, canceled: true };
  if (!videoStream && streams && streams.length) {
    closeKernelProxy(again);
    active.delete(id);
    // 确定性失败路径（纯音频 MPD）：补发 done，僵尸条目的直接成因就是这里只删了记录。
    send(win, {
      type: 'done',
      id,
      state: 'interrupted',
      kind: 'video',
      error: 'MPD 里没有可下载的视频流'
    });
    return { ok: false, error: 'MPD 里没有可下载的视频流' };
  }

  const ext = path.extname(savePath) || '.mp4';
  const base = savePath.slice(0, savePath.length - ext.length);
  if (audioStream || !streams) {
    // 有音频轨（或探测失败、只能盲试）→ 两条轨道分别下临时文件，最后 mux
    again.tracks = [
      makeTrack({
        key: 'video',
        kind: 'video',
        label: '视频轨',
        mapSpec: dash.mapSpecOf(videoStream, 'video'),
        savePath: uniquePath(dir, path.basename(base) + '.track-v.mp4')
      })
    ];
    if (audioStream || !streams) {
      again.tracks.push(
        makeTrack({
          key: 'audio',
          kind: 'audio',
          label: '音频轨',
          mapSpec: dash.mapSpecOf(audioStream, 'audio'),
          savePath: uniquePath(dir, path.basename(base) + '.track-a.mp4'),
          optional: true
        })
      );
    }
  } else {
    // 只有视频轨：直接写成品路径，省掉一次 mux 拷贝
    again.tracks = [
      makeTrack({
        key: 'video',
        kind: 'video',
        label: '视频轨',
        mapSpec: dash.mapSpecOf(videoStream, 'video'),
        savePath
      })
    ];
  }

  runTrack(id);
  return { ok: true, id };
}

/**
 * 用 ffprobe 枚举 MPD 的流（带 UA / Cookie / 代理，与下载时一致）。
 *
 * @returns {Promise<Array|null>} 失败返回 null —— 调用方退化为「ffmpeg 自动选流」。
 */
function probeStreams(url, descriptor, proxy) {
  return new Promise((resolve) => {
    const { ua, headers } = buildRequestHeaders(descriptor || {});
    const args = ['-v', 'error', '-show_streams', '-of', 'json', '-user_agent', ua];
    if (headers.length) args.push('-headers', headers.join('\r\n'));
    if (proxy) args.push('-http_proxy', withScheme(proxy));
    args.push(url);

    let child;
    try {
      child = spawn(findFfprobe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (_) {
      resolve(null);
      return;
    }
    let out = '';
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch (_) {
        /* ignore */
      }
      finish(null);
    }, 20000);
    child.stdout.on('data', (b) => {
      out += b.toString();
      if (out.length > 4 * 1024 * 1024) {
        clearTimeout(timer);
        try {
          child.kill('SIGTERM');
        } catch (_) {
          /* ignore */
        }
        finish(null);
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish(null);
        return;
      }
      const list = dash.parseProbeStreams(out);
      finish(list.length ? list : null);
    });
  });
}

/**
 * 探测分段是否含音轨（静音源没有音轨，concat filter 硬编码 [i:a] 会失败）。
 * ffprobe 通常与 ffmpeg 同目录；探测失败按「有音轨」处理，保持原有行为不误伤。
 */
function hasAudioStream(file) {
  try {
    const r = require('node:child_process').spawnSync(findFfprobe(),
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index',
        '-of', 'csv=p=0', String(file)],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return r.status === 0 && !!(r.stdout || '').trim();
  } catch (_) {
    return true;
  }
}

/** 删除单个分段文件（忽略失败）。 */
function unlinkQuiet(p) {
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {
    /* ignore */
  }
}

/**
 * 删除某条轨道的全部分段（取消 / 彻底失败时用；重试时**不**删）。
 *
 * @param {object} rec 轨道记录（单流任务传 rec 本身，见 makeTrack 的字段说明）
 * @param {string} [keep] 需要保留、不删除的路径。
 *   【为什么必须有这个参数】一次跑到底的下载只有一个分段，而这个分段是**直接写在成品
 *   路径 savePath 上的**（见 runTrack：没有分段时 outPath = track.savePath，省一次拷贝）。
 *   完成时若无脑清掉所有分段，就会把刚下好的成品一起删掉 —— 用户看到「下载完成」，
 *   但下载目录里什么都没有。实测复现：diag-video-sniff 里任务报 completed，目录为空。
 *   因此完成时必须传 keep=成品路径。
 */
function clearParts(rec, keep) {
  if (!rec || !rec.parts) return;
  rec.parts.forEach((p) => {
    if (!p) return; // 分段表里出现 null / undefined 不该让收尾流程抛错
    const file = typeof p === 'string' ? p : p.path;
    if (!file) return;
    if (keep && file === keep) return;
    unlinkQuiet(file);
  });
  rec.parts = [];
}

/** 启动（或继续）下载当前轨道。 */
function runTrack(id, opts) {
  const rec = active.get(id);
  if (!rec) return; // 已被取消 / 已清理
  const track = currentTrack(rec);
  if (!track) return;
  const options = opts || {};
  const ffmpeg = findFfmpeg();

  // 续传起点：分片是按关键帧切段的，最后一个完整段的结束点本身就是关键帧边界。
  // 从 partsEndSeconds 直接用 -ss 续下即可无缝衔接——实测误差 <0.2s。
  // 不再回退 SEEK_OVERLAP：那样会让相邻段重叠，导致 concat -c copy 无法无损拼接
  // （老式单文件分段没有关键帧边界保证，才需要靠回退 + filter 裁剪）。
  const startSeconds = hasParts(track) ? (track.partsEndSeconds || 0) : 0;
  track.partStartSeconds = startSeconds;
  track.partTrimHead = 0; // 分片续下无重叠，拼接不需要裁剪头部

  // 【边下边分片】不再等单个 ffmpeg 进程写完整文件——那样中途暂停只会得到没有
  // moov 的半成品、被迫从头重下。改为让 ffmpeg 自己按固定时长切出完整小段：
  //   - 输出模板 savePath.seg-%03d.mp4（与成品同目录）
  //   - 清单 savePath.seg.m3u8 只登记写完的段，暂停后据此重建 parts
  // currentPath 仍指向本轮"活跃输出"，供原有 unlinkQuiet 兜底清理使用。
  const ext = path.extname(track.savePath) || '.mp4';
  const base = track.savePath.slice(0, track.savePath.length - ext.length);
  const segPrefix = base + '.seg-';
  const segPattern = segPrefix + '%03d' + ext;
  // 清单按轮次编号：每轮独立文件，避免新一轮失败时读到上一轮的旧清单导致段重复登记。
  const segListPath = base + '.seg-' + track.partIndex + '.m3u8';
  track.segPrefix = segPrefix;
  track.segListPath = segListPath;
  track.segDir = path.dirname(track.savePath);
  const outPath = segPattern; // 实际产出的是 seg-000.mp4 / seg-001.mp4 …
  track.currentPath = segPattern;

  const reencode = !!options.reencode || track.triedReencode;
  const noRange = !!options.noRange || track.triedNoRange;
  // 内核代理一旦建好就**一直用它**（暂停 / 恢复 / 重试都走同一条路），
  // 否则续传时又会被 403 打回原形。
  const viaProxy = !!(rec.kernelProxy && rec.kernelProxyUrl);
  const inputUrl = viaProxy ? rec.kernelProxyUrl : rec.url;
  const inputDesc = viaProxy ? { kind: rec.descriptor && rec.descriptor.kind } : rec.descriptor;
  // 本地回环地址不能再挂 -http_proxy，否则 ffmpeg 会把请求发给外部代理
  const inputProxy = viaProxy ? '' : rec.proxy;
  // 续下时分段编号从已完成段数继续，避免覆盖上一轮的 seg-000.mp4
  const segStartNumber = track.parts.length;
  const segOpts = {
    segmentPattern: segPattern,
    segmentList: segListPath,
    segmentSeconds: SEGMENT_SECONDS,
    segmentStartNumber: segStartNumber
  };
  let args =
    track.kind === 'main'
      ? buildFfmpegArgs(inputUrl, outPath, inputDesc, inputProxy, { reencode, startSeconds, noRange })
      : buildTrackArgs(inputUrl, outPath, inputDesc, inputProxy, {
          reencode,
          startSeconds,
          noRange,
          trackKind: track.kind,
          mapSpec: track.mapSpec
        });
  // buildFfmpegArgs / buildTrackArgs 末尾追加了 +faststart 与 outPath（模板）；
  // 去掉这两项，再交给 withSegmentArgs 统一收尾，避免输出路径重复。
  trimOutputTail(args);
  args = withSegmentArgs(args, segOpts);

  const env = Object.assign({}, process.env);
  if (rec.proxy) {
    const ph = withScheme(rec.proxy);
    env.HTTP_PROXY = ph;
    env.HTTPS_PROXY = ph;
    env.http_proxy = ph;
    env.https_proxy = ph;
  }

  let child;
  try {
    child = spawn(ffmpeg, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    finishError(id, '无法启动 ffmpeg：' + (e && e.message), false);
    return;
  }
  rec.child = child;
  // 重入保护：一次 runTrack 内 'error' 与 'close' 可能都触发，只结算一次
  rec.settled = false;
  // 本段是否因「暂停」而被主动杀掉——暂停不是失败，分段要保留供下次拼接
  rec.stoppedByUser = false;

  // spawn 返回的进程若可执行文件不存在，会触发 'error' 而非 'close'
  child.on('error', (err) => {
    if (rec.settled) return;
    rec.settled = true;
    const msg =
      /ENOENT/.test((err && err.code) || '') || /ffmpeg/.test(String(err && err.message))
        ? '未找到 ffmpeg（可安装 ffmpeg-static、把 ffmpeg.exe 放到 D:\\ffmpeg、加入 PATH，或用环境变量 MB_FFMPEG 指定完整路径）'
        : '启动 ffmpeg 失败：' + (err && err.message);
    // ENOENT = ffmpeg 不存在，重试也没用 → 连分段一起清
    finishError(id, msg, !(err && err.code === 'ENOENT'));
  });

  // stderr 过去只用来解析进度，ffmpeg 真正的失败原因（403 / Invalid data / TLS 等）
  // 被整段丢掉，面板上只剩「ffmpeg 退出码 1」，既没法自查也没法报障。
  // 这里按行保留一份有界缓冲区，失败时提取关键行附到错误文案里。
  // 同一 track 重编码重试会复用它，因此两次尝试的错误都能留下。
  let duration = 0;
  child.stderr.on('data', (buf) => {
    const txt = buf.toString();
    track.stderrTail = ((track.stderrTail || '') + txt).slice(-64 * 1024);
    const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(txt);
    if (dm) {
      duration = +dm[1] * 3600 + +dm[2] * 60 + parseFloat(dm[3]);
      if (duration > 0) {
        track.duration = duration;
        if (duration > (rec.duration || 0)) rec.duration = duration;
      }
    }
    const tm = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(txt);
    if (tm) {
      const t = +tm[1] * 3600 + +tm[2] * 60 + parseFloat(tm[3]);
      // 分段内的 t 是**相对本段起点**的时间，换算成源时间轴上的绝对秒数
      const absolute = track.partStartSeconds + t;
      if (absolute > track.downloadedSeconds) track.downloadedSeconds = absolute;
      const total = track.duration || duration;
      if (total > 0) {
        send(rec.win, {
          type: 'updated',
          id,
          pct: overallPct(rec, track),
          state: 'progressing',
          receivedBytes: 0,
          totalBytes: 0,
          kind: 'video',
          note: trackNote(rec, track)
        });
      }
    }
  });

  child.on('close', (code) => {
    if (rec.settled) return;
    rec.settled = true;
    rec.child = null;
    const cur = active.get(id);
    if (!cur) return; // 用户已取消：cancel 分支已删除记录
    // 不能按 stoppedByUser 提前 return：暂停时它也置 true，会让下面的
    // pendingPause 结算分支永远走不到（半成品不删、断点不回退）。
    if (cur.state === 'cancelled') return;

    // 【分片模式】清单是"哪些段有效"的唯一真相源：按它重建 parts，
    // 并清掉清单外残留的半成品（被 kill 时写到一半、无 moov 的那一段）。
    // 已下完的段全部保留 → 恢复时从最后一段末尾续下，不再从头。
    const rebuilt = rebuildPartsFromList(track);
    const exists = rebuilt.count > 0;

    // 【暂停路径】本轮被用户主动中断：有效段已由清单重建，断点停在最后完整段末尾。
    if (cur.pendingPause) {
      cur.pendingPause = false;
      track.partIndex = track.parts.length;
      // 断点 = 最后一个已完成分段覆盖到的位置；没有分段则从头开始
      track.downloadedSeconds = hasParts(track) ? track.partsEndSeconds : 0;
      send(cur.win, {
        type: 'updated',
        id,
        pct: overallPct(cur, track),
        state: 'paused',
        paused: true,
        kind: 'video'
      });
      cur.state = 'paused';
      return;
    }

    if (code === 0 && exists) {
      // 正常跑完：本轮所有完整段已登记，交给 concat 收尾
      track.partIndex = track.parts.length;
      track.downloadedSeconds = Math.max(track.downloadedSeconds || 0, track.partsEndSeconds);
      concatTrackParts(id, track);
      return;
    }

    // 失败：有效段已保留（供「重试」续传），只清掉清单外半成品（rebuild 已做）。
    track.partIndex = track.parts.length;
    track.downloadedSeconds = hasParts(track) ? track.partsEndSeconds : 0;
    // 收尾文案在 retryReencode 里拼（可能跨多次尝试），退出码要留在轨道上
    track.lastExitCode = code;

    // 403/401 且浏览器内核能取到（预检 2xx）⇒ 多半是 ffmpeg 自带的 `Range: bytes=0-`
    // 被 CDN 拒绝（浏览器用 XHR 拉 m3u8 不带 Range）。去掉 Range 再试一次。
    // 必须排在「重编码重试」之前：403 跟编码无关，先试这个更可能一击命中。
    const denied = /\b(401|403|forbidden|denied)\b/i.test(track.stderrTail || '');
    const preOk = !!(cur.preflight && cur.preflight.status >= 200 && cur.preflight.status < 300);
    if (denied && preOk && !track.triedNoRange) {
      track.triedNoRange = true;
      send(cur.win, {
        type: 'updated',
        id,
        pct: overallPct(cur, track),
        state: 'progressing',
        kind: 'video',
        note: '补齐请求头仍被拒，改用「不带 Range」重试'
      });
      runTrack(id, { noRange: true });
      return;
    }

    // 还是 403/401，而浏览器内核能取到 ⇒ 站点按 TLS/HTTP 指纹或连接特征拦截，补头已无解。
    // 升级为「内核代理」：起一个本地回环服务，用 Chromium 网络栈取流再喂给 ffmpeg。
    if (denied && preOk && !track.triedKernel) {
      track.triedKernel = true;
      send(cur.win, {
        type: 'updated',
        id,
        pct: overallPct(cur, track),
        state: 'progressing',
        kind: 'video',
        note: '站点按连接特征拦截，改用浏览器内核取流'
      });
      ensureKernelProxy(cur).then((ok) => {
        if (ok) runTrack(id, { viaProxy: true });
        else retryReencode(id, track);
      });
      return;
    }

    retryReencode(id, track);
  });
}

/**
 * 确保该任务有一个内核代理（已建则复用）。
 * @returns {Promise<boolean>} 是否可用
 */
async function ensureKernelProxy(rec) {
  if (rec.kernelProxy && rec.kernelProxyUrl) return true;
  try {
    const p = await kernelProxy.startKernelProxy({
      entryUrl: rec.url,
      descriptor: rec.descriptor
    });
    rec.kernelProxy = p;
    rec.kernelProxyUrl = p.urlFor(rec.url);
    return !!rec.kernelProxyUrl;
  } catch (_) {
    return false;
  }
}

/** 关闭内核代理（任务进入终态时调用，避免本地端口与上游连接泄漏）。 */
function closeKernelProxy(rec) {
  if (!rec || !rec.kernelProxy) return;
  try {
    rec.kernelProxy.close();
  } catch (_) {
    /* ignore */
  }
  rec.kernelProxy = null;
  rec.kernelProxyUrl = '';
}

/**
 * 下载失败后的收尾：先降级为「重编码」重试一次（应对无法 -c copy 进 MP4 的源），
 * 仍失败则记为 interrupted（保留已完成分段，用户可点「重试」续传）。
 */
function retryReencode(id, track) {
  const cur = active.get(id);
  if (!cur) return;

  if (!track.triedReencode) {
    track.triedReencode = true;
    // 重编码产出的分段是 H.264/AAC，与之前 -c copy 的分段编码不同，混拼必失败。
    // 因此降级时清掉旧段、从 0 重新下（这种情况罕见：源编码无法塞进 MP4 时才会发生）。
    const hadParts = hasParts(track);
    clearParts(track);
    unlinkSegments(track.segListPath, track.segDir, track.segPrefix);
    track.partsEndSeconds = 0;
    track.downloadedSeconds = 0;
    track.partIndex = 0;
    send(cur.win, {
      type: 'updated',
      id,
      pct: 0,
      state: 'progressing',
      kind: 'video',
      note: hadParts ? '直接转封装失败，正在转码重试（编码不兼容，需重新下载）' : '直接转封装失败，正在转码重试'
    });
    runTrack(id, { reencode: true });
    return;
  }

  // 重编码也失败：可选轨道（音频轨）直接跳过，保住已下好的视频轨
  if (track.optional && cur.mode === 'dash') {
    skipTrack(cur, track, '音频轨下载失败，已只保留视频');
    return;
  }

  // 记为 interrupted，**保留已完成分段**，用户可点「重试」从断点继续
  const detail = ffmpegErrorDetail(track.stderrTail);
  send(cur.win, {
    type: 'done',
    id,
    state: 'interrupted',
    kind: 'video',
    error:
      'ffmpeg 退出码 ' + track.lastExitCode +
      // 能拿到退出码就说明 ffmpeg 已启动，「未安装」这句是误导
      (hasParts(track) ? '（已下载的分段已保留，可点重试继续）' : '（地址可能已过期，或需要登录态/签名）') +
      (detail ? ' · 详情：' + detail : '') +
      preflightHint(cur.preflight, track.stderrTail) +
      (cur.kernelProxyUrl ? ' · 已尝试浏览器内核取流' : '')
  });
  cur.state = 'interrupted';
}

/**
 * 跳过一条可选轨道（音频轨下不到时）：清掉它的分段与临时文件，继续后面的阶段。
 */
function skipTrack(rec, track, note) {
  clearParts(track);
  cleanTrackSegArtifacts(track);
  unlinkQuiet(track.currentPath);
  unlinkQuiet(track.savePath);
  track.done = true;
  track.skipped = true;
  if (note) rec.skipNote = note;
  advance(rec.id);
}

/**
 * 把某条轨道已下载的全部分段拼成该轨道的最终文件。
 * 只有 1 个分段时直接改名（省掉一次无意义的 concat 拷贝）。
 */
function concatTrackParts(id, track) {
  const rec = active.get(id);
  if (!rec) return;

  if (track.parts.length === 1) {
    const only = track.parts[0].path;
    try {
      if (only !== track.savePath) fs.renameSync(only, track.savePath);
    } catch (e) {
      // 轨道文件都落不了盘，分段留着也没用（而且会变成下载目录里的垃圾）
      finishError(id, '重命名成品失败：' + (e && e.message), false);
      return;
    }
    track.done = true;
    advance(id);
    return;
  }

  const ffmpeg = findFfmpeg();
  let built;
  let useCopy = false;
  try {
    // 边下边分片产出的各段带 `-reset_timestamps 1`，段间无重叠，可直接
    // concat demuxer + -c copy 无损拼接（实测 60s 源切 12 段拼回 60.16s、解码 OK）。
    // 只有"曾经走过重编码降级"的轨道才需要重编码 concat（其分段编码不一致）。
    useCopy = !track.triedReencode;
    if (useCopy) {
      built = buildConcatCopyArgs(track.parts, track.savePath);
    } else {
      const opts = { reencode: true };
      if (track.kind === 'audio') opts.audioOnly = true;
      else if (track.kind === 'video') opts.audioModes = track.parts.map(() => false);
      else opts.audioModes = track.parts.map((p) => hasAudioStream(p.path));
      built = buildConcatArgs(track.parts, track.savePath, opts);
    }
  } catch (e) {
    // 轨道文件都落不了盘，分段留着也没用（而且会变成下载目录里的垃圾）
    finishError(id, '拼接参数构造失败：' + (e && e.message), false);
    return;
  }
  // 无损拼接需要把分段清单写到磁盘（concat demuxer 从文件读清单）
  if (useCopy && built.content) {
    try {
      fs.writeFileSync(built.listFile, built.content, 'utf8');
    } catch (e) {
      finishError(id, '写拼接清单失败：' + (e && e.message), false);
      return;
    }
  }

  send(rec.win, {
    type: 'updated',
    id,
    pct: overallPct(rec, track),
    state: 'progressing',
    kind: 'video',
    note: '正在合并分段'
  });

  const env = Object.assign({}, process.env);
  let child;
  try {
    // concat filter：分段作为多个 -i 输入，无需清单文件/stdin
    child = spawn(ffmpeg, built.args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    finishError(id, '无法启动 ffmpeg 合并分段：' + (e && e.message), false);
    return;
  }
  rec.child = child;
  rec.merging = true;

  let settled = false;
  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    rec.merging = false;
    if (!active.has(id) || rec.state === 'cancelled') return; // 取消时 kill 也算一次 error
    finishError(id, '合并分段失败：' + (err && err.message));
  });
  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    rec.merging = false;
    if (!active.has(id) || rec.state === 'cancelled') return; // 取消后的终止码不能当失败
    rec.child = null;
    const okSize = (() => {
      try {
        return fs.existsSync(track.savePath) && fs.statSync(track.savePath).size > 0;
      } catch (_) {
        return false;
      }
    })();
    if (code === 0 && okSize) {
      // 成品已生成：清理拼接清单与全部分片（此时 savePath 不在 parts 里，安全）
      if (useCopy && built.listFile) unlinkQuiet(built.listFile);
      clearParts(track);
      track.partsEndSeconds = track.duration || 0;
      track.done = true;
      advance(id);
      return;
    }
    if (useCopy && built.listFile) unlinkQuiet(built.listFile);
    unlinkQuiet(track.savePath);
    finishError(id, '合并分段失败（ffmpeg 退出码 ' + code + '），已下载的分段仍保留，可点重试');
  });
}

/**
 * 当前轨道完成后推进：下一条轨道 → 或进入 mux → 或收尾完成。
 */
function advance(id) {
  const rec = active.get(id);
  if (!rec) return;
  const next = rec.trackIndex + 1;
  if (next < rec.tracks.length) {
    rec.trackIndex = next;
    const track = currentTrack(rec);
    send(rec.win, {
      type: 'updated',
      id,
      pct: overallPct(rec, track),
      state: 'progressing',
      kind: 'video',
      note: trackNote(rec, track)
    });
    runTrack(id);
    return;
  }

  // 全部轨道就绪。分轨任务且确实有音频轨 → mux；否则直接收尾。
  const video = rec.tracks.find((t) => t.kind === 'video' || t.kind === 'main');
  const audio = rec.tracks.find((t) => t.kind === 'audio' && !t.skipped);
  const needMux = rec.mode === 'dash' && video && audio && video.savePath !== rec.savePath;
  if (!needMux) {
    // 只有视频轨时，它的最终路径就是成品路径（见 startVideoDownload 的分支）
    if (video && video.savePath !== rec.savePath) {
      try {
        fs.renameSync(video.savePath, rec.savePath);
        video.savePath = rec.savePath;
      } catch (e) {
        finishError(id, '重命名成品失败：' + (e && e.message), false);
        return;
      }
    }
    completeDownload(id);
    return;
  }
  muxTracks(id, video, audio);
}

/**
 * mux 阶段：把视频轨与音频轨（都是本地文件）用 -c copy 合成成品。
 * 失败时两条轨道都保留，用户点「重试」只需重跑这一步，不用重新下载。
 */
function muxTracks(id, video, audio) {
  const rec = active.get(id);
  if (!rec) return;
  rec.phase = 'mux';
  send(rec.win, {
    type: 'updated',
    id,
    pct: 99,
    state: 'progressing',
    kind: 'video',
    note: '正在合并音视频'
  });

  let args;
  try {
    args = buildMuxArgs(video.savePath, audio.savePath, rec.savePath, {
      reencode: video.triedReencode || audio.triedReencode
    });
  } catch (e) {
    finishError(id, '合成参数构造失败：' + (e && e.message), false);
    return;
  }

  let child;
  try {
    child = spawn(findFfmpeg(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    finishError(id, '无法启动 ffmpeg 合成音视频：' + (e && e.message), false);
    return;
  }
  rec.child = child;
  rec.muxing = true;
  let settled = false;
  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    rec.muxing = false;
    if (!active.has(id) || rec.state === 'cancelled') return;
    finishError(id, '合成音视频失败：' + (err && err.message));
  });
  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    rec.muxing = false;
    rec.child = null;
    if (!active.has(id) || rec.state === 'cancelled') return;
    const okSize = (() => {
      try {
        return fs.existsSync(rec.savePath) && fs.statSync(rec.savePath).size > 0;
      } catch (_) {
        return false;
      }
    })();
    if (code === 0 && okSize) {
      completeDownload(id);
      return;
    }
    unlinkQuiet(rec.savePath);
    finishError(id, '合成音视频失败（ffmpeg 退出码 ' + code + '），两条轨道仍保留，可点重试');
  });
}

/** 清理某条轨道残留的分片清单与半成品段（完成/取消/跳过时用）。 */
function cleanTrackSegArtifacts(track) {
  if (!track || !track.segDir || !track.segPrefix) return;
  const base = path.basename(track.segPrefix).replace(/-$/, ''); // name.seg
  try {
    fs.readdirSync(track.segDir).forEach((name) => {
      if (/\.seg-\d+\.m3u8$/i.test(name) && name.indexOf(base) === 0) {
        unlinkQuiet(path.join(track.segDir, name));
      }
    });
  } catch (_) { /* ignore */ }
  // 兜底扫一遍同前缀的残留分片（正常已由 clearParts 按 parts 表删除）
  unlinkSegments('', track.segDir, path.basename(track.segPrefix), new Set());
}

/** 收尾成功：清分段与临时轨道文件、发 done。 */
function completeDownload(id) {
  const rec = active.get(id);
  if (!rec) return;
  const tracks = rec.tracks || [];
  tracks.forEach((t) => {
    // 单段直写的成品路径必须保留（详见 clearParts 的说明）
    clearParts(t, t.savePath === rec.savePath ? rec.savePath : undefined);
    cleanTrackSegArtifacts(t);
    // 分轨任务的临时轨道文件（.track-v / .track-a）用完即删
    if (t.savePath && t.savePath !== rec.savePath) unlinkQuiet(t.savePath);
  });
  rec.state = 'completed';
  closeKernelProxy(rec);
  send(rec.win, {
    type: 'done',
    id,
    state: 'completed',
    kind: 'video',
    savePath: rec.savePath,
    note: rec.skipNote || ''
  });
}

/**
 * 从 ffmpeg stderr 中提取可读的失败原因。
 *
 * stderr 里绝大多数是 banner 与逐帧进度，直接整段塞进面板会刷屏；这里只挑
 * 真正说明「为什么失败」的行（HTTP 4xx/5xx、Invalid data、TLS、权限等），
 * 去重后取最后 3 行。两次尝试（直连 + 重编码）的 stderr 会累积在同一缓冲区，
 * 所以最终文案能同时交代两条路径的结果。
 */
function ffmpegErrorDetail(text) {
  if (!text) return '';
  const key =
    /\b(?:error|invalid|failed|failure|forbidden|denied|unauthor\w*|refused|reset|timeout|timed out|unable|server returned|connection|ssl|tls|certificate|protocol|no such file|permission|http\s+\d{3})\b/i;
  const noise = /^(?:frame=|built with|configuration:|ffmpeg version|libav|libsw)/i;
  const picked = [];
  String(text)
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((line) => {
      if (noise.test(line) || !key.test(line)) return;
      const clean = line.length > 160 ? line.slice(-160) : line;
      if (picked[picked.length - 1] !== clean) picked.push(clean);
    });
  return picked.slice(-3).join(' | ').slice(0, 300);
}

/**
 * 硬失败：标记 interrupted。
 *
 * @param {boolean} [keepParts=true]
 *   是否保留已完成分段。默认保留——用户点「重试」能从断点继续，不必从头再下一遍。
 *   只有「找不到 ffmpeg / 无法启动进程」这类重试也没用的场景才传 false 连分段一起清掉。
 */
function finishError(id, message, keepParts) {
  const rec = active.get(id);
  if (!rec) return;
  const keep = keepParts !== false;
  if (!keep) {
    (rec.tracks || []).forEach((t) => {
      clearParts(t);
      unlinkQuiet(t.currentPath);
      unlinkQuiet(t.savePath);
    });
    unlinkQuiet(rec.savePath);
  }
  rec.state = 'interrupted';
  send(rec.win, {
    type: 'done',
    id,
    state: 'interrupted',
    kind: 'video',
    error: keep ? message : message + '（重试同样会失败，请先修好 ffmpeg）'
  });
}

function setupVideoDownloads() {
  ipcMain.handle('mb-download-video', (event, descriptor) => startVideoDownload(event, descriptor));

  ipcMain.on('mb-video-action', (event, payload) => {
    const id = payload && payload.id;
    const action = payload && payload.action;
    const rec = active.get(id);
    if (!rec) return;
    try {
      if (action === 'pause') {
        pauseDownload(id);
      } else if (action === 'resume') {
        resumeDownload(id);
      } else if (action === 'retry') {
        retryDownload(id);
      } else if (action === 'cancel') {
        cancelDownload(id);
      } else if (action === 'open') {
        if (rec.savePath) shell.openPath(rec.savePath);
      } else if (action === 'folder') {
        if (rec.savePath) shell.showItemInFolder(rec.savePath);
      }
    } catch (_) {
      /* ignore */
    }
  });

  // 退出时收尾活跃下载：Node 子进程不随父进程自动终止（Windows 尤其如此），
  // ffmpeg 会变孤儿进程继续拉流、写半成品分段，而内存 active 表丢失后下次启动
  // 也无从对账。这里先杀全部子进程，并扣住退出流程等它们死透（文件句柄释放），
  // 再删文件——杀掉立刻删在 Windows 上会因句柄占用 unlink 必失败，白留孤儿
  // （与 cancelDownload 的先后约束同理）。暂停中的任务同样清理：重启后本就不
  // 支持断点续传，留下的分段只是垃圾。
  let quitConfirmed = false;
  app.on('before-quit', (e) => {
    if (quitConfirmed) return;
    const recs = Array.from(active.values());
    if (!recs.length) return;
    const kids = recs.filter((r) => r.child).map((r) => r.child);
    const cleanupAll = () => {
      for (const r of Array.from(active.values())) {
        try { closeKernelProxy(r); } catch (_) { /* ignore */ }
        try { cleanupRecFiles(r); } catch (_) { /* ignore */ }
      }
      active.clear();
    };
    if (!kids.length) {
      // 没有进程要等（全部处于暂停/等待态）：直接清文件后放行退出。
      cleanupAll();
      return;
    }
    e.preventDefault();
    let left = kids.length;
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupAll();
      quitConfirmed = true;
      app.quit(); // 二次进入 before-quit：quitConfirmed 已置位，正常放行
    };
    timer = setTimeout(finish, 2500); // 兜底：SIGTERM 被吞等极端情况，不能无限扣住退出
    for (const kid of kids) {
      kid.once('close', () => {
        if (--left <= 0) finish();
      });
    }
    for (const kid of kids) {
      try {
        kid.kill('SIGTERM');
      } catch (_) {
        if (--left <= 0) finish();
      }
    }
  });
}

/**
 * 暂停：杀掉当前 ffmpeg 分段进程，把已写出的内容留作分段。
 * 合并阶段（merging / muxing）不接受暂停——那时已经是本地文件操作，几秒内就结束，
 * 点了反而语义混乱。
 */
function pauseDownload(id) {
  const rec = active.get(id);
  if (!rec) return;
  if (rec.merging || rec.muxing) {
    send(rec.win, {
      type: 'updated',
      id,
      state: 'progressing',
      kind: 'video',
      note: rec.muxing ? '正在合并音视频，请稍候' : '正在合并分段，请稍候'
    });
    return;
  }
  if (rec.state !== 'progressing' || !rec.child) return;

  rec.pendingPause = true;
  rec.stoppedByUser = true;
  rec.state = 'paused';
  if (rec.child) rec.child.kill('SIGTERM');
}

/**
 * 恢复 / 重试：从当前轨道的断点继续（输入侧 -ss），下出新的一段，最后统一 concat。
 *
 * 两个入口共用一段实现，区别只在允许的起始状态：
 *  - resume 来自 paused；
 *  - retry 来自 interrupted（失败），并额外把「已试过重编码」标记复位——
 *    网络抖动导致的失败不该被永久锁死在重编码路径上。
 *
 * 若一个分段都没成功（暂停得太早），等价于从头开始。
 */
function continueDownload(id, fromState) {
  const rec = active.get(id);
  if (!rec) return;
  if (rec.state !== fromState) return;

  const track = currentTrack(rec);
  if (fromState === 'interrupted' && track && hasParts(track)) {
    track.triedReencode = false;
  }

  rec.pendingPause = false;
  rec.stoppedByUser = false;
  rec.state = 'progressing';
  if (track) track.partIndex = track.parts.length;

  send(rec.win, {
    type: 'updated',
    id,
    pct: overallPct(rec, track),
    state: 'progressing',
    paused: false,
    kind: 'video',
    note: trackNote(rec, track)
  });

  // mux 阶段失败后的重试：两条轨道都在，直接重跑合成，不必重新下载
  if (rec.phase === 'mux') {
    const video = rec.tracks.find((t) => t.kind === 'video' || t.kind === 'main');
    const audio = rec.tracks.find((t) => t.kind === 'audio' && !t.skipped);
    if (video && audio) {
      muxTracks(id, video, audio);
      return;
    }
  }
  runTrack(id);
}

function resumeDownload(id) {
  continueDownload(id, 'paused');
}

function retryDownload(id) {
  continueDownload(id, 'interrupted');
}

/**
 * 清掉一条记录的全部分片/清单/半成品文件。
 * 【时机约束】必须等 ffmpeg 子进程退出后才能调：Windows 上进程持有分段打开句柄时
 * unlinkSync 必失败（EPERM），而 unlinkQuiet 会静默吞掉——先删后杀每次取消都留孤儿
 * .seg 文件，且记录已删、再无人清理。
 */
function cleanupRecFiles(rec) {
  (rec.tracks || []).forEach((t) => {
    clearParts(t);
    cleanTrackSegArtifacts(t);
    unlinkQuiet(t.currentPath);
    unlinkQuiet(t.savePath);
  });
  unlinkQuiet(rec.savePath);
}

function cancelDownload(id) {
  const rec = active.get(id);
  if (!rec) return;
  // 必须先从 active 移除：ffmpeg 的 close 回调会把「记录还在」当作失败，
  // 首次失败还会触发重编码重试 —— 点取消反而重新下载一遍。
  active.delete(id);
  closeKernelProxy(rec);
  rec.state = 'cancelled';
  send(rec.win, { type: 'done', id, state: 'cancelled', kind: 'video' });
  if (rec.child) {
    // 先杀进程、等 close 之后再删文件（见 cleanupRecFiles 的时机约束）。
    // kill 是异步的——挂一次性 close 回调做清理；2 秒兜底（SIGTERM 被吞等极端情况）。
    let cleaned = false;
    let timer = null;
    const fin = () => {
      if (cleaned) return;
      cleaned = true;
      if (timer) clearTimeout(timer);
      try { cleanupRecFiles(rec); } catch (_) { /* ignore */ }
    };
    rec.child.once('close', fin);
    timer = setTimeout(fin, 2000);
    try {
      rec.child.kill('SIGTERM');
    } catch (_) {
      fin();
    }
  } else {
    try { cleanupRecFiles(rec); } catch (_) { /* ignore */ }
  }
}

module.exports = {
  setupVideoDownloads,
  startVideoDownload,
  // 仅供单测：分段清理的「保留成品」语义是踩过坑的（见 clearParts 说明），
  // 以及分片清单重建（暂停不丢进度的核心），都是模块内部函数，导出成
  // _internals 供测试直接驱动。
  _internals: { clearParts, makeTrack, overallPct, readSegmentList, SEGMENT_SECONDS }
};
