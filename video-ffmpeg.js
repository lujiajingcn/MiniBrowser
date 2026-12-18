'use strict';

/**
 * 视频下载（ffmpeg 调用）纯逻辑：不依赖 electron，可在 Node 中直接单测。
 * video-download.js 负责 electron / 子进程 / IPC 的部分，并引用本模块的纯函数。
 */

// 文件名安全化：去掉 Windows / 大多数文件系统不允许的字符，截断到合理长度
function safeBaseName(title, fallback) {
  let base = (title || '').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80);
  if (!base) base = fallback || 'video';
  return base;
}

// 从 session.resolveProxy 的结果里提取代理地址：
// 形如 "PROXY host:port" 时返回 "host:port"，其它（DIRECT / 空）返回 ''
function parseProxyResult(resolved) {
  if (!resolved) return '';
  const m = /^\s*PROXY\s+(.+)$/i.exec(resolved);
  return m ? m[1].trim() : '';
}

// 给代理补上 http:// 前缀（ffmpeg -http_proxy 需要完整 scheme）
function withScheme(proxy) {
  return /^https?:\/\//i.test(proxy) ? proxy : 'http://' + proxy;
}

// 提取 URL 的「源」（scheme://host[:port]）。非法 / 空值返回 ''（调用方据此跳过 Referer/Origin）。
function originOf(u) {
  if (!u) return '';
  try {
    const o = new URL(u).origin;
    return o && o !== 'null' ? o : '';
  } catch (_) {
    return '';
  }
}

/**
 * 由 descriptor 构造「请求头部分」：UA + 需要额外发送的头。
 * 抽出来是为了让单流下载（buildFfmpegArgs）与分轨下载（buildTrackArgs）共用同一套鉴权逻辑。
 *
 * 两种模式：
 *   1. **有嗅探到的原请求头**（descriptor.extraHeaders，来自 video-sniff-core.pickRequestHeaders）：
 *      Referer / Origin / Cookie 一律用浏览器真实发出的值，**不凭空虚构**。
 *      真机实测（2026-12-05 missav.ws → c.surrit.com/playlist.m3u8）：只发 UA + origin 形式
 *      Referer 时 ffmpeg 直接 403，复现真实头才放行。
 *   2. 没有原请求头（DOM 上报的 <video> 源）：退回 origin 形式的 Referer + Origin，
 *      与浏览器 strict-origin-when-cross-origin 的默认行为一致（该策略下 CDN 实测放行）。
 *
 * @returns {{ua: string, headers: string[]}}
 */
function buildRequestHeaders(descriptor) {
  const d = descriptor || {};
  const ua = d.ua || 'Mozilla/5.0';
  const headers = [];

  // 规整 extraHeaders（数组 [{name,value}] 或对象两种形态都收）
  const extra = [];
  if (Array.isArray(d.extraHeaders)) {
    d.extraHeaders.forEach((h) => {
      if (h && h.name && h.value != null) extra.push({ name: String(h.name), value: String(h.value) });
    });
  } else if (d.extraHeaders && typeof d.extraHeaders === 'object') {
    Object.keys(d.extraHeaders).forEach((k) => extra.push({ name: k, value: String(d.extraHeaders[k]) }));
  }
  const pickExtra = (name) => {
    const want = name.toLowerCase();
    const hit = extra.find((h) => h.name.toLowerCase() === want);
    return hit ? hit.value.replace(/[\r\n]+/g, ' ').trim() : '';
  };
  const hasSniffed = extra.length > 0;

  // 允许透传的头：鉴权相关 + 浏览器特征头。
  // 刻意不透传 Accept-Encoding（ffmpeg 自己处理压缩，乱传会拿到 gzip 字节流导致解不开），
  // 也不透传 Range / If-* （会让 ffmpeg 只拿到半截或 304 空响应）。
  // referer / origin / cookie 单独处理（它们要覆盖下面兜底构造的值）。
  const allow = /^(authorization|x-[a-z0-9-]+|sec-[a-z0-9-]+|accept-language|accept)$/i;

  const refExtra = pickExtra('referer');
  const originExtra = pickExtra('origin');
  const cookieExtra = pickExtra('cookie');

  if (refExtra) {
    headers.push('Referer: ' + refExtra);
  } else {
    const origin = originOf(d.referer || d.pageUrl || '');
    if (origin) headers.push('Referer: ' + origin + '/');
  }

  if (originExtra) {
    headers.push('Origin: ' + originExtra);
  } else if (!hasSniffed) {
    // 有嗅探头时浏览器没发 Origin 就别编一个 —— 多余的 Origin 反而可能触发 CORS 拒绝。
    const origin = originOf(d.referer || d.pageUrl || '');
    if (origin) headers.push('Origin: ' + origin);
  }

  // Cookie：登录态 / 会员视频站的关键。浏览器发请求时必然带上，而 ffmpeg 是独立进程，
  // 不给就是「浏览器里能播、ffmpeg 403」。优先用嗅探到的原值（与浏览器完全一致），
  // 否则用主进程从 session.cookies 取到的该域 Cookie。
  const cookie = cookieExtra || (d.cookie ? String(d.cookie).replace(/[\r\n]+/g, ' ') : '');
  if (cookie) headers.push('Cookie: ' + cookie);

  extra.forEach((h) => {
    if (!allow.test(h.name)) return;
    const v = h.value.replace(/[\r\n]+/g, ' ').trim();
    if (!v) return;
    headers.push(h.name + ': ' + v);
  });

  return { ua, headers };
}

/**
 * 把 URL 里的 `range` 查询参数改写成「从 0 到文件末尾」（Vimeo 实测）。
 *
 * Vimeo 播放器请求 progressive MP4 时会把字节范围写进 URL：
 *   ...mp4?pathsig=...&r=dXM%3D&range=2426-7075
 * 嗅探器抓到的正是这个「片段 URL」。下载器刻意不透传 HTTP Range 头
 * （避免只拿到半截），但 URL 里的 query 参数依然生效 —— CDN 只返回那
 * 4650 字节的中间片段，ffmpeg 读不到 ftyp/moov，报
 * `error reading header` / `Invalid data found when processing input`。
 * 真机二次实测：删掉 range → 403（CDN 要求该参数存在）。所以既不删、也不用小片段值，
 * 而是保留参数形式，把区间放大到整段；签名参数 pathsig/r 原样保留。
 *
 * 只处理标准 URL（带 scheme）；blob: / data: 等原样返回。
 */
const FULL_RANGE_END = '2147483647'; // 2GB，足够覆盖绝大多数视频且不溢出
function normalizeRangeQuery(url) {
  if (typeof url !== 'string' || !url || !/^https?:\/\//i.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const qIdx = beforeHash.indexOf('?');
  if (qIdx < 0) return url;
  const parts = beforeHash.slice(qIdx + 1).split('&');
  let changed = false;
  const rewritten = parts.map((part) => {
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch (_) {
      /* 用原始 key 判断 */
    }
    if (eq >= 0 && /^range$/i.test(key)) {
      changed = true;
      return rawKey + '=0-' + FULL_RANGE_END;
    }
    return part;
  });
  // 【关键】不能用 new URL + searchParams.set + toString()：URLSearchParams 会
  // 重新序列化所有参数，把签名里的 `~` 编成 `%7E`，Vimeo 的 pathsig 会因此对不上。
  // 只在原始字符串上替换 range 的值，其它参数保持逐字节不变。
  if (!changed) return url;
  return beforeHash.slice(0, qIdx) + '?' + rewritten.join('&') + hash;
}

/**
 * 构造「输入侧」参数：`-y` + UA / 请求头 / 代理 / 输入侧 -ss + `-i <url>`。
 *
 * 【顺序很重要】-user_agent / -headers / -http_proxy 等「输入选项」一律放在 -i <url> 之前；
 * 放到 -i 之后会被 ffmpeg 当作输出文件的选项而**静默丢弃**（不报错，但请求里没有这些头），
 * 导致带防盗链校验的站点 403。
 * -ss 同样是输入侧选项：放在 -i 之前 = 输入 seek（快、精确到关键帧），放在 -i 之后 = 输出 seek
 * （会把 -ss 秒之前的内容也写进输出，等于没跳过）。暂停恢复正是靠它把断点之后的内容
 * 单独写进一个分段文件，再由 concat 拼回去。
 */
function buildInputArgs(url, descriptor, proxy, opts) {
  const { ua, headers } = buildRequestHeaders(descriptor);
  // 另：UA 用 -user_agent 而非写进 -headers —— 后者不会覆盖默认 UA，会发出两个 User-Agent 头。
  const args = ['-y'];
  args.push('-user_agent', ua);
  if (headers.length) args.push('-headers', headers.join('\r\n'));
  if (proxy) args.push('-http_proxy', withScheme(proxy));
  if (opts && typeof opts.startSeconds === 'number' && opts.startSeconds > 0) {
    args.push('-ss', formatSeekTime(opts.startSeconds));
  }
  // 去掉 ffmpeg 自带的 Range 头（实测它对 HLS 清单也会发 `Range: bytes=0-`，而浏览器
  // 用 XHR 拉 m3u8 不带 Range）。个别 CDN 见到 Range 直接 403 —— 只在「补齐请求头仍被拒、
  // 且浏览器内核能正常取到」时由 video-download.js 触发重试，正常路径不用。
  // 代价：失去输入侧 seek 能力（moov 在文件尾的 MP4 会读不到索引），所以不做默认行为。
  if (opts && opts.noRange) args.push('-seekable', '0');
  args.push('-i', normalizeRangeQuery(url));
  return args;
}

/**
 * 构造 ffmpeg 参数：所有视频统一产出 MP4（默认 -c copy 无损且快）。
 *
 * @param {string} url       视频源地址（直链 mp4 或 HLS 的 .m3u8）
 * @param {string} outPath   输出 .mp4 路径
 * @param {object} descriptor 可选：{ referer, pageUrl, ua, cookie, extraHeaders } 用于构造请求头
 *   referer / pageUrl 会被归一化为 origin（scheme://host[:port]）后作为 Referer + Origin 发送；
 *   cookie 是主进程从 session 里取到的该域 Cookie（登录态站点没有它就是 403）；
 *   extraHeaders 是嗅探到的原请求头（数组 [{name,value}] 或对象），用于复现特殊校验头。
 * @param {string} proxy     可选：已解析的代理 host:port
 * @param {object} options   可选：
 *   reencode=false（默认）：-c copy 直接转封装，无损、秒级完成；
 *   reencode=true：源编码无法塞进 MP4（典型是 webm 的 VP9/Opus）时，重编码为 H.264 + AAC。
 *   startSeconds > 0：在**输入侧**插入 `-ss`，从源时间轴的该秒数继续下载（暂停后恢复）。
 * @returns {string[]} ffmpeg 参数数组
 */
function buildFfmpegArgs(url, outPath, descriptor, proxy, options) {
  const opts = options || {};
  const args = buildInputArgs(url, descriptor, proxy, opts);

  if (opts.reencode) {
    // 兜底路径：无法 -c copy 进 MP4 的源重编码为 MP4 兼容编码。
    // 这条路径的唯一目标是「必定产出 MP4」，因此：
    //  - 视频/音频重编码为 H.264 + AAC；
    //  - MP4 容器放不下的附加流（字幕 subrip/ass、数据流）用 -sn -dn 直接丢弃——
    //    否则一条字幕轨道就会让整次下载失败（这正是 -c copy 最常见的失败原因）。
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '192k');
    args.push('-sn', '-dn');
  } else {
    args.push('-c', 'copy');
    // aac_adtstoasc 只在 HLS/TS 里的 ADTS-AAC 需要；对直链 mp4/webm 施加会因音频不是
    // AAC 而报错（这正是 webm 转 MP4 失败的常见原因之一），故仅对 HLS 添加。
    // 判定同时看 URL 与 descriptor.kind：选了 master playlist 的变体后，地址可能带 token
    // 而不带 .m3u8 字样，只看 URL 会漏掉这条 bsf。
    const isHls = /m3u8/i.test(url || '') || (descriptor && descriptor.kind === 'hls');
    if (isHls) args.push('-bsf:a', 'aac_adtstoasc');
    // Opus / VP9 等封装进 MP4 属「实验性」，需要放开 strict 校验
    args.push('-strict', '-2');
  }
  // faststart：把 moov 移到文件头，边下边播体验更好（对 -c copy 只是重写索引，开销很小）
  args.push('-movflags', '+faststart', outPath);
  return args;
}

/**
 * 构造「只取一条流」的 ffmpeg 参数 —— DASH 分轨下载用。
 *
 * DASH 的高码率视频普遍音视频分离（视频一条 Representation、音频另一条），
 * 因此要分别下两条轨道再合成。`-map 0:<idx>` 里的 idx 来自 ffprobe 对 MPD 的枚举
 * （见 video-dash.js），按 Representation ID 精确匹配，避免「下到的不是用户选的那一档」。
 *
 * @param {string} url       MPD 地址
 * @param {string} outPath   该轨道的输出路径（.mp4 / .m4a）
 * @param {object} descriptor 同 buildFfmpegArgs
 * @param {string} proxy
 * @param {object} options
 *   mapSpec：必填，`0:<流索引>`（ffprobe 枚举得到）；缺省时按 trackKind 退化为 0:v:0 / 0:a:0
 *   trackKind：'video' | 'audio'，决定重编码时用哪套编码器
 *   reencode：是否重编码（默认 -c copy）
 *   startSeconds：输入侧 -ss（暂停后恢复）
 * @returns {string[]}
 */
function buildTrackArgs(url, outPath, descriptor, proxy, options) {
  const opts = options || {};
  const kind = opts.trackKind === 'audio' ? 'audio' : 'video';
  const args = buildInputArgs(url, descriptor, proxy, opts);
  const spec = opts.mapSpec || (kind === 'audio' ? '0:a:0' : '0:v:0');
  args.push('-map', spec);
  if (opts.reencode) {
    if (kind === 'audio') args.push('-c:a', 'aac', '-b:a', '192k');
    else args.push('-c:v', 'libx264', '-preset', 'veryfast');
  } else {
    args.push('-c', 'copy');
  }
  // 单条轨道里不会有字幕/数据流，但保留 -sn -dn 以防某条 Representation 里夹带
  args.push('-sn', '-dn', '-strict', '-2', '-movflags', '+faststart', outPath);
  return args;
}

/**
 * 构造「把视频轨与音频轨合成成品」的 ffmpeg 参数（mux 阶段）。
 *
 * 两条轨道都是本地文件，纯封装操作：默认 `-c copy` 不重编码（无损、秒级完成）。
 *
 * @param {string} videoPath 视频轨文件（必填）
 * @param {string} audioPath 音频轨文件；为空表示该视频没有音轨，直接把视频轨当成品
 * @param {string} outPath   成品路径
 * @param {object} [options] { reencode }
 * @returns {string[]}
 */
function buildMuxArgs(videoPath, audioPath, outPath, options) {
  const opts = options || {};
  if (!videoPath) throw new Error('缺少视频轨');
  const args = ['-y', '-i', String(videoPath)];
  if (audioPath) args.push('-i', String(audioPath));
  args.push('-map', '0:v:0');
  if (audioPath) args.push('-map', '1:a:0');
  if (opts.reencode) {
    args.push('-c:v', 'libx264', '-preset', 'veryfast');
    if (audioPath) args.push('-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-c', 'copy');
  }
  args.push('-sn', '-dn', '-strict', '-2', '-movflags', '+faststart', String(outPath));
  return args;
}

/**
 * 秒数 → ffmpeg `-ss` 接受的时间串。
 * 固定输出 `HH:MM:SS.mmm`（不带符号），负数/非法值归零。
 * 保留毫秒是为了让分段断点尽量贴近真实进度——只到秒会让每段最多多下/少下 1 秒。
 */
function formatSeekTime(seconds) {
  const total = Number(seconds);
  const s = isFinite(total) && total > 0 ? total : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s - h * 3600 - m * 60;
  return (
    String(h).padStart(2, '0') +
    ':' +
    String(m).padStart(2, '0') +
    ':' +
    sec.toFixed(3).padStart(6, '0')
  );
}

/**
 * 暂停 → 恢复时要写入的分段起点（秒）。
 *
 * ffmpeg 的输入侧 `-ss` 只能 seek 到**关键帧及之前**，所以「已经下到第 N 秒」并不等于
 * 「可以从第 N 秒无损接上」——关键帧可能落在 N 秒前几秒的位置。直接用 N 秒作为断点，
 * 两个分段交界处会缺一截画面。
 *
 * 这里统一**回退 SEEK_OVERLAP 秒**做下一段的起点：宁可让相邻两段在交界处重叠一点
 * （concat 后表现为画面短暂重复，无感），也不要出现内容缺失（有感且不可修复）。
 */
const SEEK_OVERLAP = 3;

function resumePointFrom(downloadedSeconds) {
  const s = Number(downloadedSeconds);
  if (!isFinite(s) || s <= 0) return 0;
  return Math.max(0, s - SEEK_OVERLAP);
}

/**
 * 构造「把若干分段拼成一个成品」的 ffmpeg 参数。
 *
 * 【为什么用 concat filter 而不是 concat demuxer】
 * demuxer + `-c copy` 在本项目实测有两个绕不过去的问题：
 *  1) `inpoint` 只在**读到下一条 file 指令时**才结算，最后一段的 inpoint 无处落地
 *     ——分段表最后一项永远裁不掉（实测 60s 的源拼出 85s）；
 *  2) 拼接处反复报 "non monotonically increasing dts"。
 * 补 `duration` 收尾也解决不了（实测同样无效）。
 *
 * filter 必须解码，因此拼接统一重编码为 H.264 + AAC。这个代价只落在**被暂停/失败过
 * 的任务**上——一次跑到底的下载只有一段，走单段改名路径，完全不经过这里。
 *
 * 各分段头部的重叠（见 resumePointFrom）用 trim/atrim 精确裁掉，
 * 保证成品时长与源一致（不裁会一段段虚长）。
 *
 * @param {Array<string|{path:string, trimHead?:number}>} parts 分段（按播放顺序）
 * @param {string} outPath 成品路径
 * @param {object} options  可选：{ reencode:boolean } —— 分段是重编码产物时拼接也需重编码
 * @returns {{args: string[], listFile: string}}
 *   listFile 恒为空串（不再需要清单文件）；保留该字段仅为调用方接口稳定。
 */
function buildConcatArgs(parts, outPath, options) {
  const opts = options || {};
  const list = (parts || []).filter(Boolean);
  if (!list.length) throw new Error('没有可拼接的分段');

  const asEntry = (p) =>
    typeof p === 'string' ? { path: p, trimHead: 0 } : { path: p.path, trimHead: p.trimHead || 0 };

  // 静音视频（监控录制、无声 HLS）没有音轨。concat filter 硬编码 [i:a] 时
  // ffmpeg 会报 "Stream specifier ':a' matches no streams"，已下好的分段全部作废。
  // 调用方用 ffprobe 探测每段；全部无音轨时改走纯视频 concat。
  const audioModes = Array.isArray(opts.audioModes) ? opts.audioModes : null;
  const videoOnly = !!audioModes && audioModes.length > 0 && audioModes.every((m) => m === false);
  // DASH 分轨下载时，音频轨自己的分段要单独拼：只有音频流，不能走上面的 v/a 双流 concat。
  const audioOnly = !!opts.audioOnly && !videoOnly;

  const args = ['-y'];
  list.forEach((p) => args.push('-i', String(asEntry(p).path)));

  // 每段：裁掉开头与上一段重叠的那截，再把时间戳归零（filter 要求从 0 开始）
  const chains = [];
  const labels = [];
  list.forEach((raw, i) => {
    const e = asEntry(raw);
    const v = 'v' + i;
    const a = 'a' + i;
    const trim = i === 0 ? 0 : e.trimHead;
    const head = trim > 0 ? 'trim=start=' + trim.toFixed(3) + ',' : 'trim=start=0,';
    const ahead = trim > 0 ? 'atrim=start=' + trim.toFixed(3) + ',' : 'atrim=start=0,';
    if (!audioOnly) chains.push('[' + i + ':v]' + head + 'setpts=PTS-STARTPTS[' + v + ']');
    if (!videoOnly) chains.push('[' + i + ':a]' + ahead + 'asetpts=PTS-STARTPTS[' + a + ']');
    if (audioOnly) labels.push('[' + a + ']');
    else if (videoOnly) labels.push('[' + v + ']');
    else labels.push('[' + v + '][' + a + ']');
  });
  if (audioOnly) {
    chains.push(labels.join('') + 'concat=n=' + list.length + ':v=0:a=1[a]');
    args.push('-filter_complex', chains.join(';'), '-map', '[a]');
  } else if (videoOnly) {
    chains.push(labels.join('') + 'concat=n=' + list.length + ':v=1:a=0[v]');
    args.push('-filter_complex', chains.join(';'), '-map', '[v]');
  } else {
    chains.push(labels.join('') + 'concat=n=' + list.length + ':v=1:a=1[v][a]');
    args.push('-filter_complex', chains.join(';'), '-map', '[v]', '-map', '[a]');
  }

  // filter 必须解码，所以无论分段原本是 -c copy 还是重编码产物，拼接统一重编码为
  // H.264 + AAC（opts.reencode 因此不再影响参数，保留仅为接口兼容）。
  if (!audioOnly) args.push('-c:v', 'libx264', '-preset', 'veryfast');
  if (audioOnly) args.push('-c:a', 'aac', '-b:a', '192k');
  else if (videoOnly) args.push('-an');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  args.push('-sn', '-dn', '-movflags', '+faststart', outPath);
  return { args, listFile: '' };
}

/**
 * 把一段下载改成「边下边切段」：输出走 segment muxer，按固定时长产出完整 MP4 分段。
 *
 * 【为什么必须切段】
 * 单文件直写时 ffmpeg 的 moov 到收尾才落盘；中途暂停（SIGTERM）得到的半成品
 * 没有 moov，既不能播放也不能拼接，只能丢弃 → 用户看到「暂停后从头重下」。
 * segment muxer 每写完一段就正常收尾并写 moov，暂停时只需丢掉最后那段未写完的
 * 半成品，之前所有段都有效，恢复后从断点续下即可，不再从头。
 *
 * 【三个参数缺一不可】
 *  - `-reset_timestamps 1`：每段 PTS 从 0 计时。不加则每段继承全局时间戳，concat
 *    拼回时时长一段段累加（实测 60s 源拼出 340s）。
 *  - `-segment_format mp4`：显式指定容器，不靠扩展名推断。
 *  - `-segment_list <file> -segment_list_type m3u8`：清单**只登记写完的完整段**
 *    （实测 kill 时最后那个 48 字节半成品不在清单里）。暂停/失败后按清单重建
 *    分段表，即可精确知道哪些段有效、覆盖到源时间轴第几秒。
 *
 * @param {string[]} args buildFfmpegArgs / buildTrackArgs 的参数数组（含 -i，不含最终输出路径）
 * @param {object} options
 *   segmentSeconds：每段时长（秒），默认 8；
 *   segmentPattern：输出模板（必填，含 %03d），如 `C:\...\name.seg-%03d.mp4`；
 *   segmentList：m3u8 清单路径（必填）；
 *   segmentStartNumber：本轮首段编号（续下时避免覆盖旧段）
 * @returns {string[]} 改造后的参数数组
 */
function withSegmentArgs(args, options) {
  const opts = options || {};
  const pattern = String(opts.segmentPattern || '');
  const list = String(opts.segmentList || '');
  if (!pattern || !list) throw new Error('分片模式需要 segmentPattern 与 segmentList');
  const seconds = Number(opts.segmentSeconds) > 0 ? Number(opts.segmentSeconds) : 8;
  args.push('-f', 'segment', '-segment_format', 'mp4', '-segment_time', String(seconds),
    '-reset_timestamps', '1', '-segment_list', list, '-segment_list_type', 'm3u8');
  if (Number(opts.segmentStartNumber) > 0) {
    args.push('-segment_start_number', String(Number(opts.segmentStartNumber)));
  }
  args.push(pattern);
  return args;
}

/**
 * 无损拼接分片：concat demuxer + `-c copy`。
 *
 * 【为什么这次可以无损】
 * 分片用 `-reset_timestamps 1` 产出，每段 PTS 从 0 开始、段间无重叠；旧注释里
 * concat demuxer 的 dts / inpoint 问题出现在「每段继承全局时间戳、段首带重叠」的
 * 老式分段上。新分片无重叠，实测 60s 源切成 12 段再拼回仍是 60.16s、解码 OK
 * —— 因此正常下载无需重编码。
 *
 * @param {Array<{path:string}>|string[]} parts 分段（按播放顺序）
 * @param {string} outPath 成品路径
 * @returns {{args: string[], listFile: string, content: string}}
 *   listFile 为拼接清单路径，content 为要写入的清单内容，调用方负责落盘与清理。
 */
/**
 * concat 清单里的路径规范化：反斜杠转正斜杠，单引号按 shell 风格转义成 '\''
 * （闭引号 + 反斜杠转义引号 + 重新开引号）。
 *
 * 【为什么必须转义】concat demuxer 以单引号定界文件名，且**不**认引号内的反斜杠
 * 转义、也不支持双引号（两种写法都实测失败）。路径里的单引号来自真实场景：
 * 英文标题的撇号（safeBaseName 不过滤 '）、Windows 用户名（如 O'Brien）。
 * 不转义时清单行在撇号处被截断，分段全部下载完成后合并必失败、且重试永远失败。
 * 实测（ffmpeg 8.x）：file 'it'\''s part1.mp4' 可正确打开含撇号的文件。
 */
function escapeConcatPath(p) {
  return String(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function buildConcatCopyArgs(parts, outPath) {
  const list = (parts || []).filter(Boolean).map((p) => (typeof p === 'string' ? p : p.path));
  if (!list.length) throw new Error('没有可拼接的分段');
  const listFile = String(outPath) + '.concat-list.txt';
  const content = list.map((p) => "file '" + escapeConcatPath(p) + "'").join('\n');
  const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-c', 'copy', '-movflags', '+faststart', String(outPath)];
  return { args, listFile, content };
}

/**
 * ffmpeg 可执行文件的候选路径（纯函数，便于单测）。
 * 只返回「除 PATH 兜底以外」的常见安装位置，末尾固定带 'ffmpeg' 作为 PATH 兜底。
 * @param {string} platform process.platform
 * @returns {string[]} 按优先级排列的候选路径
 */
function ffmpegCandidates(platform) {
  const list = [];
  if (platform === 'win32') {
    list.push(
      'D:\\ffmpeg\\ffmpeg.exe',
      'D:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ffmpeg\\ffmpeg.exe',
      'C:\\ffmpeg\\bin\\ffmpeg.exe'
    );
  } else {
    list.push('/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg', '/snap/bin/ffmpeg');
  }
  list.push('ffmpeg'); // 交给 PATH 解析（找不到会在 spawn 时给出明确错误）
  return list;
}

module.exports = {
  safeBaseName,
  escapeConcatPath,
  parseProxyResult,
  withScheme,
  originOf,
  normalizeRangeQuery,
  buildRequestHeaders,
  buildInputArgs,
  buildFfmpegArgs,
  buildTrackArgs,
  buildMuxArgs,
  buildConcatArgs,
  buildConcatCopyArgs,
  withSegmentArgs,
  formatSeekTime,
  resumePointFrom,
  SEEK_OVERLAP,
  ffmpegCandidates
};
