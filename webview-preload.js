'use strict';

const { ipcRenderer } = require('electron');
// >>> BEGIN INLINED video-detect.js (由 tools/inline-video-detect.js 生成，请勿手改) >>>
// 本段由 tools/inline-video-detect.js 从 video-detect.js 自动生成。
// 理由见该脚本注释：<webview> 的 preload 沙箱无法 require 外部模块，
// 不内联会导致整个 preload 加载失败、页内能力全部失效。
// 请修改 video-detect.js 后重新运行 node tools/inline-video-detect.js
//
// 注意：这里刻意**不套 IIFE** —— 内联的函数与 const det 需要对外可见，
// 供下方 webview-preload 的其余代码使用。
/**
 * 视频探测纯逻辑（不依赖 electron / DOM，可在 Node 中直接单测）。
 * webview-preload.js 在浏览器（预加载）环境里引用本模块做实际的 DOM 提取，
 * 同时 Node 单测直接 require 本模块验证分类 / 去重 / 合并逻辑，避免「测副本」。
 */

// 依据 URL 判断视频类型：
//  - m3u8  -> 'hls'（HLS 流，需经 ffmpeg 转封装）
//  - .mp4/.m4v -> 'mp4'
//  - 其它（webm、blob、空） -> 'other'
function classifyVideoUrl(url) {
  if (!url) return 'other';
  if (/m3u8/i.test(url)) return 'hls';
  if (/\.(mp4|m4v)(\?|$)/i.test(url)) return 'mp4';
  return 'other';
}

// 把相对地址解析为绝对地址；解析失败原样返回（兼容 data:/blob: 等）。
function normalizeUrl(raw, base) {
  if (!raw) return raw;
  try {
    return new URL(raw, base || undefined).href;
  } catch (_) {
    return raw;
  }
}

/**
 * 从「视频元素的平面描述」收集可下载源。
 * @param {object} videoLike 形如 { src, currentSrc, sources:[url...] }
 *   - src:        <video src="..."> 直接属性
 *   - currentSrc: 实际播放源（直链时等于 src；经 MediaSource 播放时为 blob:）
 *   - sources:    <source> 子元素的 src 列表
 * @param {string[]} capturedM3u8 页面级捕获到的 .m3u8（HLS 经 MediaSource 时 video 本身无直链）
 * @param {string} baseHref 用于解析相对地址的基准（location.href）
 * @returns {Array<{url:string, kind:string}>} 去重后的源列表，按出现顺序
 */
function collectVideoSources(videoLike, capturedM3u8, baseHref) {
  const sources = [];
  const seen = new Set();
  const add = (raw, forceKind) => {
    if (!raw) return;
    const abs = normalizeUrl(raw, baseHref);
    if (seen.has(abs)) return;
    seen.add(abs);
    sources.push({ url: abs, kind: forceKind || classifyVideoUrl(abs) });
  };

  const cur = (videoLike && (videoLike.currentSrc || videoLike.src)) || '';
  // 跳过 blob:（MediaSource 播放时才有，不是真实可下载地址；真实源靠 capturedM3u8）
  if (cur && !/^blob:/i.test(cur)) add(cur);

  if (videoLike && Array.isArray(videoLike.sources)) {
    for (let i = 0; i < videoLike.sources.length; i++) {
      if (videoLike.sources[i]) add(videoLike.sources[i]);
    }
  }

  if (Array.isArray(capturedM3u8)) {
    for (let i = 0; i < capturedM3u8.length; i++) add(capturedM3u8[i], 'hls');
  }
  return sources;
}

// 在事件路径（composedPath / 数组）中定位第一个 <video> 元素。
function findVideoInPath(path) {
  if (!path || !path.length) return null;
  for (let i = 0; i < path.length; i++) {
    const el = path[i];
    if (el && el.nodeType === 1 && el.tagName === 'VIDEO') return el;
  }
  return null;
}

// 视频可见区域的最小边长（px）：小于它的 <video>（埋点像素、1x1 探测节点）不参与命中，
// 避免右键时被这些隐形节点抢走。
const MIN_VIDEO_EDGE = 32;

/**
 * 依据「光标点 + 各视频的几何信息」挑选右键命中的视频（纯逻辑，便于单测）。
 *
 * 为什么需要它：真实播放器普遍会在 <video> 上盖一层（封面 poster、渐变遮罩、自绘控制条、
 * 弹幕层），右键命中的是覆盖层，事件的 composedPath 里根本没有 VIDEO，于是「右键视频下载」
 * 会静默失效。这里改为按坐标做几何判定，穿透覆盖层。
 *
 * @param {Array<object>} videos 每个元素形如
 *   { rect:{left,top,right,bottom}, visible?:boolean, paused?:boolean, readyState?:number }
 *   rect 为 null / 尺寸过小 / visible === false 的会被剔除。
 * @param {number} x 光标横坐标（视口坐标，与 getBoundingClientRect 同一坐标系）
 * @param {number} y 光标纵坐标
 * @returns {number} 命中项在入参数组中的下标；无命中返回 -1
 *
 * 排序优先级：① 正在播放（!paused 且 readyState>=2）优先 → ② 面积更小者优先
 * （更可能是「真正的播放器」而非铺满页面的背景视频） → ③ DOM 靠后者优先（通常层级更高）。
 */
function pickVideoAtPoint(videos, x, y) {
  if (!Array.isArray(videos) || !videos.length) return -1;
  let best = -1;
  let bestRank = null;
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i];
    if (!v || !v.rect || v.visible === false) continue;
    const r = v.rect;
    const w = (r.right - r.left) || 0;
    const h = (r.bottom - r.top) || 0;
    if (w < MIN_VIDEO_EDGE || h < MIN_VIDEO_EDGE) continue;
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const playing = v.paused === false && (v.readyState == null || v.readyState >= 2);
    const rank = [playing ? 0 : 1, w * h, -i];
    if (bestRank === null || lessRank(rank, bestRank)) {
      bestRank = rank;
      best = i;
    }
  }
  return best;
}

// 字典序比较：rank 结构固定为 [是否非播放, 面积, -DOM序]
function lessRank(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/**
 * 是否应把「页面级捕获到的 .m3u8」附加到该视频作为下载候选。
 * 返回 true 表示「自身没有可用直链源」，需要靠页面级 HLS 兜底：
 *  - currentSrc/src 为空（尚未加载，离线测试常见）：保守地附加；
 *  - currentSrc 为 blob:（HLS 经 MediaSource 播放，真实地址在 capturedM3u8 里）：附加；
 * 返回 false 表示「自身已有直链源」（如已加载的 mp4）：不再误挂整页的 HLS 源。
 */
function shouldAttachPageM3u8(currentSrc, src) {
  const cur = currentSrc || src;
  return !(cur && !/^blob:/i.test(cur));
}

// ---------- 智能标题（纯逻辑）：把「视频元素周围的文字」变成可用的文件名 ----------
//
// 背景：下载文件名原先取页面标题，而不少站点的页面标题就是网站名（甚至干脆没有），
// 于是同一站点下的所有视频都存成同一个名字 —— 这正是用户反馈的问题。
//
// 这里把「标题候选」抽象成一串纯数据 { text, source, score }：
//   - 采集（需要 DOM）由 webview-preload.js 负责；
//   - 清洗 / 去品牌化 / 择优（本模块）不依赖 DOM，可在 Node 里直接单测。

// 候选文本长度上限：超过这个长度多半是简介、章节列表这类正文，不是标题
const TITLE_TEXT_MAX = 160;

// 最终标题长度上限（再长由主进程 safeBaseName 截断到 80）
const TITLE_MAX_LEN = 120;

// 常见导航/操作词：作为标题候选没有区分度，直接丢弃
const TITLE_BLOCK_WORDS = [
  '首页', '登录', '注册', '登入', '退出', '搜索', '更多', '视频', '下载', '上传',
  '播放', '暂停', '全屏', '弹幕', '评论', '点赞', '投币', '收藏', '分享', '举报',
  'home', 'login', 'sign in', 'sign up', 'register', 'logout', 'search', 'more',
  'video', 'download', 'upload', 'play', 'pause', 'fullscreen', 'comments',
  // 播放器控件 / UI 标签：真实站点实测，微博视频页的播放器容器 title 就是「视频播放器」，
  // 当成标题会存出「视频播放器.mp4」，毫无信息量。
  '视频播放器', '播放器', '正在加载', '加载完成', '静音', '当前时间', '时长',
  '媒体流类型', '全屏播放', 'player', 'video player', 'loading', 'mute', 'muted',
  'play', 'pause', 'fullscreen', 'media stream type', 'duration'
];

// 各来源的权重：越大越优先。DOM 侧会在此基础上按「离视频的远近」再微调。
const TITLE_SCORE = {
  elementAttr: 100,  // <video> 自身的 title / aria-label / data-*
  heading: 90,       // 视频**之前**最近的标题元素（h1~h6）
  // 视频附近的描述/正文文本（取首句）：社交站点（微博等）没有真正的标题元素，
  // 视频的说明文字就在旁边。它比「class 带 name 的元素」更贴近视频本身
  // （微博视频页那种其实是「下一个视频」的作者名），所以排在 classTitle 之上。
  desc: 58,
  // 「作者名 + 时间」这类署名栏里的短标题：真实站点实测微博博文页的 <h3> 是博主昵称，
  // 不是视频标题，权重压到描述之下。
  headingByline: 45,
  // 视频**之后**的标题元素：多半是别的区块的标题（真实站点实测：
  // Wikimedia 文件页播放器下方的 <h2>Captions</h2> 会被误当成视频名），
  // 因此权重压到 og:title / class 标题之下，只在实在没别的线索时才用。
  headingAfter: 42,
  metaOg: 78,        // og:title / twitter:title / <meta name="title">
  // 容器自身的 title / aria-label：多数是 tooltip（「视频播放器」这类），权重压低
  containerAttr: 50,
  classTitle: 56,    // class 名里带 title/name 的元素
  docTitle: 30,      // 页面标题（剥掉站点后缀后）
  host: 5            // 域名（最终兜底）
};

/**
 * 归一化标题文本：去控制字符与零宽字符、折叠空白、去掉末尾的时长标记。
 */
function normalizeTitleText(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw);
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  s = s.replace(/\u3000/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // 末尾时长（12:34 / 01:02:03）：视频页标题里很常见的噪声
  const noDur = s.replace(/\s*\d{1,2}:\d{2}(?::\d{2})?$/, '').trim();
  if (noDur.length >= 2) s = noDur;
  return s;
}

/**
 * 由 host 推出站点短名：www.bilibili.com → bilibili
 */
function siteKeyFromHost(host) {
  if (!host) return '';
  let h = String(host).toLowerCase().trim();
  h = h.split('/')[0].split(':')[0].split('?')[0].split('#')[0];
  h = h.replace(/^www\d?\./, '');
  const parts = h.split('.').filter(Boolean);
  if (!parts.length) return '';
  if (parts.length <= 2) return parts[0];
  const last2 = parts.slice(-2).join('.');
  if (/^(co|com|net|org|gov|edu|ac|ltd|group)\.[a-z]{2,}$/.test(last2)) return parts.slice(-3).join('.');
  return last2;
}

/**
 * 站点名的可比形式：'www.youtube.com' → ['www.youtube.com', 'youtube.com', 'youtube']
 */
function siteTextKeys(name) {
  const keys = [];
  const n = normalizeTitleText(name).toLowerCase();
  if (!n) return keys;
  keys.push(n);
  const noWww = n.replace(/^www\d?\./, '');
  if (noWww && noWww !== n) keys.push(noWww);
  const bare = noWww.replace(/\.[a-z]{2,}(?:\.[a-z]{2,})?$/, '');
  if (bare && bare !== noWww && bare.length >= 3) keys.push(bare);
  return keys;
}

/**
 * 文本是否只是网站名（没有区分度，不适合当文件名）
 */
function isSiteOnlyText(text, siteNames) {
  const t = normalizeTitleText(text).toLowerCase();
  if (!t) return true;
  const names = Array.isArray(siteNames) ? siteNames : [siteNames];
  for (let i = 0; i < names.length; i++) {
    const keys = siteTextKeys(names[i]);
    for (let j = 0; j < keys.length; j++) {
      if (t === keys[j]) return true;
    }
  }
  return false;
}

/**
 * 剥掉标题末尾的站点名：「视频标题 - YouTube」→「视频标题」
 */
function stripSiteSuffix(text, siteNames) {
  let s = normalizeTitleText(text);
  if (!s) return '';
  const names = Array.isArray(siteNames) ? siteNames : [siteNames];
  // '_'（无空格）也要认：B 站的 og:title 是「标题_哔哩哔哩_bilibili」这种写法。
  // 只剥离**已知**站点名，所以不会误伤正常的「Foo_bar」式标题。
  const seps = [' - ', ' | ', ' – ', ' — ', ' _ ', '_', ' · ', '－'];
  for (let i = 0; i < names.length; i++) {
    const keys = siteTextKeys(names[i]);
    for (let j = 0; j < keys.length; j++) {
      const k = keys[j];
      if (!k || k.length < 2) continue;
      for (let m = 0; m < seps.length; m++) {
        const suffix = seps[m] + k;
        // lower 每次重算：剥掉一次后 s 已经变了，用旧的 lower 比会误判
        const lower = s.toLowerCase();
        if (s.length > suffix.length && lower.slice(-suffix.length) === suffix.toLowerCase()) {
          s = s.slice(0, s.length - suffix.length).trim();
        }
      }
    }
  }
  return s;
}

/**
 * 是否是导航/操作词（对区分视频没有帮助）
 */
function isTitleBlockWord(text) {
  const t = normalizeTitleText(text).toLowerCase();
  if (!t) return true;
  for (let i = 0; i < TITLE_BLOCK_WORDS.length; i++) {
    if (t === TITLE_BLOCK_WORDS[i]) return true;
  }
  return false;
}

/**
 * 文本是否像「类名 / 标识符」而不是人话标题。
 *
 * 【真实站点实测】微博首页的视频：video.js 的字幕设置面板里有一个
 * <select>，它的 <option> 文字（White/Black/Red/Green/Blue/Yellow/Magenta）
 * 拼在一起就成了「ColorWhiteBlackRedGreenBlueYellowMagenta」，
 * 被当成「描述文案」取了进去，下载出来的文件名是这串类名。
 *
 * 判据：无空格、长度够长、纯字母且含内部大写（CamelCase 拼接）。
 * 正常的英文标题都有空格（「How to cook steak」），单个大写词
 * （Internationalization）不含内部大写，不会被误伤。
 */
function looksLikeIdentifier(text) {
  const t = normalizeTitleText(text);
  if (!t) return true;
  if (/[\s\u3000]/.test(t)) return false;      // 有空白 → 是句子
  if (t.length < 16) return false;                 // 太短，不可能是类名
  if (!/^[A-Za-z]+$/.test(t)) return false;        // 含数字/符号 → 不是纯类名
  return /[a-z][A-Z]/.test(t);                     // 内部大写 → CamelCase 拼接
}

// 汇总「站点名」的各种叫法：host、去 www、去后缀、以及页面自报的 og:site_name
function collectSiteNames(opts) {
  const o = opts || {};
  const names = [];
  const push = (v) => {
    if (v) names.push(String(v));
  };
  push(o.host);
  if (o.host) push(String(o.host).replace(/^www\d?\./i, ''));
  push(siteKeyFromHost(o.host || ''));
  if (Array.isArray(o.siteNames)) o.siteNames.forEach(push);
  return names;
}

// 相对时间（刚刚 / 3 分钟前 / 2 hours ago …）：出现在文字开头说明这是
// 「发布于 xx」这类元数据，不是标题。
const TITLE_REL_TIME_HEAD = /^(刚刚|刚才|今天|昨天|前天|\d+\s*(秒|分钟|分|小时|天|周|个?月|年)前|ago\b|just now|\d+\s*(seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b)/i;

// 容器里任意位置出现相对时间 → 该容器是「署名/时间栏」的上下文
const TITLE_REL_TIME_ANY = /(刚刚|\d+\s*(秒|分钟|分|小时|天|周|个?月|年)前|just now|\d+\s*(seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?)\s+ago\b)/i;

/**
 * 文字是否以相对时间开头（是则属于「发布于 xx」这类元数据，不是标题）。
 */
function isRelativeTimeText(text) {
  const t = normalizeTitleText(text);
  if (!t) return false;
  return TITLE_REL_TIME_HEAD.test(t);
}

/**
 * 文字里是否含相对时间（用于判断某个容器是不是「作者 + 时间」的署名栏）。
 */
function containsRelativeTime(text) {
  const t = normalizeTitleText(text);
  if (!t) return false;
  return TITLE_REL_TIME_ANY.test(t);
}

/**
 * 从一段描述文字里取「像标题」的部分：优先首句，其次按逗号切，最多 max 字。
 */
function titleFromDescription(text, max) {
  let t = normalizeTitleText(text);
  if (!t) return '';
  const lim = max || 40;
  // 正文后面常跟着「作者名 + 链接」（真实站点实测微博视频页：
  // 「小猫会用手探主人鼻息 http://t.cn/AXQODGCR 都是猫狗5」），链接之前的才是标题
  const link = t.match(/^([^\s]{1,120}?)\s*(https?:\/\/|www\.)\S+/i);
  if (link && link[1]) t = link[1].trim();
  const sent = t.match(/^[\s\S]{0,200}?[。！？!?；;…]/);
  if (sent) t = sent[0].replace(/[。！？!?；;…\s]+$/, '');
  if (t.length > lim) {
    // 贪婪匹配：取窗口内**最后一个**逗号/顿号，保留尽可能多的正文。
    // （惰性匹配会取第一个逗号，「当你意识到，人生本来…」会被砍成「当你意识到」。）
    const part = t.slice(0, lim).match(/^[\s\S]*[，,、]/);
    t = (part ? part[0] : t.slice(0, lim)).replace(/[，,、\s]+$/, '');
  }
  return t.slice(0, lim);
}

/**
 * 从候选标题里挑出最适合当文件名的一个。
 * @param {Array<{text:string, source?:string, score?:number}>} candidates
 * @param {{host?:string, siteNames?:string[], fallback?:string, maxLen?:number}} opts
 * @returns {{text:string, source:string}}
 */
function pickSmartTitle(candidates, opts) {
  const o = opts || {};
  const maxLen = o.maxLen || TITLE_MAX_LEN;
  const siteNames = collectSiteNames(o);
  const list = Array.isArray(candidates) ? candidates : [];
  let best = null;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    let text = normalizeTitleText(c.text);
    if (!text || text.length > TITLE_TEXT_MAX) continue;
    text = stripSiteSuffix(text, siteNames);
    if (!text) continue;
    if (isSiteOnlyText(text, siteNames)) continue;
    if (isTitleBlockWord(text)) continue;
    if (looksLikeIdentifier(text)) continue;
    const score = typeof c.score === 'number' ? c.score : 0;
    if (!best || score > best.score) best = { text: text, source: c.source || '', score: score };
  }
  if (best) {
    // 页面级标题（og:title / <title>）常常就是「周边标题 + 站点后缀」：
    //   og:title = "File:Big Buck Bunny medium.ogv - Wikimedia Commons"
    //   h1      = "File:Big Buck Bunny medium.ogv"
    // 这种情况下要的是**更具体**的那个（h1），而不是带后缀的页面标题。
    // 判据取「页面标题以周边标题开头」——足够紧，不会被无关的巧合子串误伤。
    if (best.source === 'metaOg' || best.source === 'docTitle') {
      for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h || h.source !== 'heading') continue;
        const ht = normalizeTitleText(h.text);
        if (ht.length < 2) continue;
        const bt = best.text.toLowerCase();
        const ct = ht.toLowerCase();
        const trimmed = bt.replace(/^[\s\-_|–—·・]+/, '');
        if (trimmed.indexOf(ct) === 0) {
          best = { text: ht, source: 'heading', score: best.score };
          break;
        }
      }
    }
    return { text: best.text.slice(0, maxLen), source: best.source };
  }

  // 全军覆没：退回文档标题（剥掉站点后缀）→ 域名
  const fb = normalizeTitleText(o.fallback || '');
  if (fb) {
    const t = stripSiteSuffix(fb, siteNames);
    if (t && !isSiteOnlyText(t, siteNames) && !isTitleBlockWord(t)) {
      return { text: t.slice(0, maxLen), source: 'fallback' };
    }
  }
  const host = normalizeTitleText(o.host || '');
  if (host) return { text: host.slice(0, maxLen), source: 'host' };
  return { text: '', source: '' };
}


const det = { classifyVideoUrl, normalizeUrl, collectVideoSources, findVideoInPath, shouldAttachPageM3u8, pickVideoAtPoint, MIN_VIDEO_EDGE, normalizeTitleText, siteKeyFromHost, siteTextKeys, isSiteOnlyText, stripSiteSuffix, isTitleBlockWord, looksLikeIdentifier, pickSmartTitle, isRelativeTimeText, containsRelativeTime, titleFromDescription, TITLE_TEXT_MAX, TITLE_MAX_LEN, TITLE_BLOCK_WORDS, TITLE_SCORE };
// <<< END INLINED video-detect.js <<<
// >>> BEGIN INLINED point-read-core.js (由 tools/inline-point-read.js 生成，请勿手改) >>>
// 本段由 tools/inline-point-read.js 从 point-read-core.js 自动生成。
// 理由见该脚本注释：<webview> 的 preload 沙箱无法 require 外部模块，
// 不内联会导致整个 preload 加载失败、页内能力全部失效。
// 请修改 point-read-core.js 后重新运行 node tools/inline-point-read.js
//
// 注意：这里刻意**不套 IIFE** —— 内联的函数与 const pr 需要对外可见，
// 供下方 webview-preload 的其余代码使用。
/**
 * 点读取词规则（纯逻辑，不依赖 Electron / DOM，可在 Node 里直接单测）。
 *
 * 【移植来源】AudioBook 客户端
 *   AudioBookPlayer/app/src/main/java/com/audiobook/audiobookplayer/DictionaryManager.kt
 *   的 pointReadWordRangeAt / pointReadWordAt / isEnglishWord / stripWord，
 *   规则逐条对齐（各函数注释里标注了对照关系）。
 *
 * 【为什么点读要有一套自己的取词规则】
 * 「划词查词」（MiniBrowser 已有，见 dictionary-ui.js）拿到的选区**已经是一个词**，
 * 只需剥掉首尾标点；而「点读」拿到的是**单击落点** —— 落点可能落在词中间
 * （点 hello 的 e），也可能落在空白 / 标点 / 汉字上，必须自己确定词的边界。
 * 输入形态不同，判定口径也不同，分开写才不会互相污染。
 *
 * 【与 AudioBook 的一处刻意偏差】
 * AudioBook 不限词长；这里超过 MAX_WORD_LEN（64，与 dictionary.js 查词上限一致）
 * 直接判定为不命中 —— 超长「词」在 ECDICT 里必然查不到，放行只会让用户
 * 白等一次查词。
 *
 * 【本文件会被内联进 webview-preload.js】
 * <webview> 的 preload 跑在完全沙箱化的 guest 进程里，require 不了任何外部模块，
 * 不内联会导致**整个 preload 加载失败**、页内能力全部失效。
 * 真源仍是本文件（Node 单测直接 require 它），由 tools/inline-point-read.js
 * 同步进 webview-preload.js 的内联块。
 */

/** 查词词长上限：与 dictionary.js 的 MAX_WORD_LEN 一致。 */
const MAX_WORD_LEN = 64;

/**
 * CJK / 假名 / 韩文的码位区间。
 * 与 AudioBook DictionaryManager.isCjkOrKana **完全同口径** ——
 * 「能否点读」与「能否查词」两处判定一旦分叉，就会出现
 * 「点读认得但查不到」或「查得到但点不中」的错位。
 */
function isCjkCode(code) {
  return (code >= 0x2e80 && code <= 0x9fff) ||
         (code >= 0xac00 && code <= 0xd7af) ||
         (code >= 0xf900 && code <= 0xfaff);
}

/** 是不是 CJK / 假名 / 韩文。 */
function isCjk(ch) {
  if (!ch) return false;
  return isCjkCode(ch.codePointAt(0));
}

/**
 * 是不是「英文字母」：Unicode 字母 **且** 不是 CJK。
 * 对应 AudioBook 的「落点本身必须是 Char.isLetter 且不是 CJK」。
 */
function isEnglishLetter(ch) {
  if (!ch) return false;
  if (isCjk(ch)) return false;
  return /\p{L}/u.test(ch);
}

/**
 * 字母或数字。
 *
 * 【数字要不要并入词内】要 —— COVID19 / COVID-19 要能整体取到，
 * 查询侧再由 stripWord 归一（连字符、撇号都被剔掉）命中词条。
 * 注意这里包含 CJK 字母：与 AudioBook 的 Char.isLetterOrDigit 同口径，
 * 「你好hello」会被扩成「你好hello」，随后被 isEnglishWord 判掉。
 */
function isAlnum(ch) {
  if (!ch) return false;
  return /[\p{L}\p{N}]/u.test(ch);
}

/**
 * 词内允许出现的「连接符」—— 只在**词的内部**才继续扩展。
 *
 * 只有当连字符 / 撇号两侧都是字母数字时才算一个词的一部分：
 *  - take-off / don't / it's  ⇒ 整个是一个词（ECDICT 里是真词条）
 *  - word — word（破折号两侧有空格）、引号"、句尾 .  ⇒ 不是
 *
 * 判定「两侧有字母」是关键：不带这个条件，hello-world 连字符两侧都有字母会被
 * 当成一整个词，而 he--ll 这种畸形串会被切碎。
 */
function isInnerJoiner(text, i) {
  if (i <= 0 || i >= text.length - 1) return false;
  const c = text[i];
  if (c !== '-' && c !== '\u2019' && c !== '\u2018' && c !== "'") return false;
  return isAlnum(text[i - 1]) && isAlnum(text[i + 1]);
}

/**
 * strip-word：只保留字母数字并转小写。
 * 与 MiniBrowser dictionary.js 的 stripWord、AudioBook DictionaryManager.stripWord
 * 三方同口径（查词侧靠它把 take-off / Take Off / TAKEOFF 归一到同一个键）。
 */
function stripWord(text) {
  return String(text || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * 是不是「可查的英文词」：
 *  - 含 CJK 字符 → 不是英文词（点读不命中）
 *  - stripWord 后为空（纯符号 / 标点）→ 不是
 */
function isEnglishWord(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return false;
  for (const ch of s) {
    if (isCjk(ch)) return false;
  }
  return stripWord(s).length > 0;
}

/**
 * 点读取词（区间版）：返回命中词在 text 里的 **[start, end) 半开区间**；不命中返回 null。
 *
 * 与 AudioBook pointReadWordRangeAt 同规则（它返回闭区间，这里用半开区间，
 * 方便直接喂给 DOM Range 的 setStart/setEnd）：
 *  1. 落点必须是**字母且非 CJK** —— 点中文、点标点、点空白一律不命中；
 *  2. 向两侧扩展：字母数字继续扩，词内连接符（take-off / don't）整体并入；
 *  3. 扩出来的词必须通过 isEnglishWord（纯符号 / 含 CJK 一律不命中）。
 *
 * 【为什么落点不在词上就返回 null，而不是「找右边最近的词」】
 * 那会让用户点句号弹出上一个词、或点中文字却查到英文 —— 定位错觉比「没反应」
 * 更糟。调用方拿到 null 应当什么都不做，不要自己找替补词。
 *
 * @param {string} text 词所在的文本（一般是某个文本节点的内容）
 * @param {number} offset 落点在该文本中的字符下标
 * @returns {{start:number,end:number}|null}
 */
function pointReadWordRangeAt(text, offset) {
  const s = String(text == null ? '' : text);
  if (!s.length) return null;
  const off = Number(offset);
  if (!Number.isFinite(off) || off < 0 || off >= s.length) return null;
  const idx = Math.floor(off);
  // 落点本身必须是字母且非 CJK
  if (!isEnglishLetter(s[idx])) return null;

  let start = idx;
  while (start > 0) {
    if (isInnerJoiner(s, start - 1)) {
      start -= 2;
      continue;
    }
    if (!isAlnum(s[start - 1])) break;
    start--;
  }

  let end = idx + 1;
  while (end < s.length) {
    if (isInnerJoiner(s, end)) {
      end += 2;
      continue;
    }
    if (!isAlnum(s[end])) break;
    end++;
  }

  const word = s.slice(start, end);
  if (!word || word.length > MAX_WORD_LEN) return null;
  if (!isEnglishWord(word)) return null;
  return { start, end };
}

/**
 * 点读取词（只要词，不要位置）。区间版见 pointReadWordRangeAt。
 * @returns {string|null}
 */
function pointReadWordAt(text, offset) {
  const r = pointReadWordRangeAt(text, offset);
  if (!r) return null;
  return String(text).slice(r.start, r.end);
}


const pr = { MAX_WORD_LEN, isCjkCode, isCjk, isEnglishLetter, isAlnum, isInnerJoiner, stripWord, isEnglishWord, pointReadWordRangeAt };
// <<< END INLINED point-read-core.js <<<

// >>> BEGIN INLINED annotation-dom.js (由 tools/inline-annotation-dom.js 生成，请勿手改) >>>
// 本段由 tools/inline-annotation-dom.js 从 annotation-dom.js 自动生成。
// 理由见该脚本注释：guest preload 沙箱无法 require 外部模块。
// 请修改 annotation-dom.js 后重新运行 node tools/inline-annotation-dom.js
//
// 注意：这里刻意不套 IIFE —— 内联的函数需要对外可见，
// 供下方 webview-preload 的标注消息处理器调用。
/**
 * 文档标注的 DOM 引擎（真源，纯 DOM 逻辑，不依赖 Electron / Node）。
 *
 * 【为什么单独成文件】
 * webview-preload.js 运行在完全沙箱化的 guest 渲染进程里，无法 require 任何
 * 外部模块（见 tools/inline-video-detect.js 的注释）。因此本文件是**唯一真源**，
 * 由 tools/inline-annotation-dom.js 内联进 webview-preload.js；Node 单测直接
 * require 本文件验证纯逻辑部分，避免「测的是副本」。
 *
 * 【锚点设计：全文字符偏移 + 前后文兜底】
 * 锚点 = { start, end, prefix, suffix, scrollY, heading }
 *  - start/end 是 root.textContent 里的字符位置（整数），不是 XPath。
 *    原因：XPath 对 DOM 结构变化极敏感（一个 <span> 插入就让后面全错位），
 *    而字符偏移只关心文字本身，包裹 span 不改变 textContent，天然免疫。
 *  - prefix/suffix 是选中文字前后各 40 字。若偏移处取出的文字与保存的 text
 *    不符（文档被改动/重新排版），用 prefix+suffix 在全文里搜索重新定位。
 *  - scrollY/heading 供书签跳转用。
 *
 * 【渲染】用 <span class="mb-anno ..."> 包裹文本节点片段，不用 CSS Highlight
 * API —— 后者无法挂 data-anno-id，批注点击/跳转/删除都做不到。
 * 包裹会把文本节点 splitText，所以移除时必须 normalize()，否则下次偏移错位。
 */

const AN_STYLE_ID = 'mb-annotation-style';
const AN_SPAN_ATTR = 'data-anno-id';
const AN_PREFIX_LEN = 40;
const AN_MAX_TEXT_LEN = 200000;
// 文档内常驻「问答标记」：会话里有原文锚点的提问在正文对应位置的可点击高亮。
// 与标注 span 互不清理（各自只认自己的属性），可同时叠加在同一段文字上。
const QA_MARK_ATTR = 'data-qa-mark';
const QA_MARK_CLASS = 'mb-qa-mark';

const AN_STYLE_CSS = [
  '.mb-anno { border-radius: 2px; }',
  '.mb-anno-highlight { background-color: rgba(255, 214, 10, 0.45); box-shadow: 0 0 0 1px rgba(255, 214, 10, 0.35); }',
  '.mb-anno-underline { background-color: transparent; border-bottom: 2px solid #e5484d; }',
  '.mb-anno-comment { background-color: rgba(59, 130, 246, 0.25); border-bottom: 2px dotted #3b82f6; cursor: help; }',
  '.mb-anno-bookmark { background-color: rgba(139, 92, 246, 0.22); border-left: 3px solid #8b5cf6; padding-left: 2px; }',
  '.mb-anno-flash { animation: mb-anno-flash 1.2s ease-out; }',
  '@keyframes mb-anno-flash { 0% { background-color: rgba(255, 120, 0, 0.75); } 100% { background-color: transparent; } }',
  // 问答标记配色取紫色，与黄色高亮/红色下划线/蓝色批注/紫色书签都能区分（虚线可点）。
  '.mb-qa-mark { background-color: rgba(124, 58, 237, 0.12); border-bottom: 2px dotted rgba(124, 58, 237, 0.85); border-radius: 2px; cursor: pointer; }',
  '.mb-qa-mark:hover { background-color: rgba(124, 58, 237, 0.24); }',
  '.mb-qa-mark.mb-qa-flash { animation: mb-qa-flash 1.1s ease-out; }',
  '@keyframes mb-qa-flash { 0% { background-color: rgba(124, 58, 237, 0.55); } 100% { background-color: rgba(124, 58, 237, 0.12); } }'
].join('\n');

/** 取 root 的纯文本（与 TreeWalker 遍历顺序一致，保证偏移可比）。 */
function anTextOf(root) {
  if (!root) return '';
  try {
    return root.textContent || '';
  } catch (_) {
    return '';
  }
}

/**
 * 计算 DOM 边界点（node + offset）在 root.textContent 中的全局字符位置。
 *
 * 用 Range 计算而不是只遍历文本节点：鼠标划词/整行选择时，Range 的边界可能落在
 * **元素节点**上（例如 pdf.js 文本层整行 span，nodeType=1，offset 是子节点索引）。
 * 旧实现只匹配文本节点，这类选区会直接返回 -1，表现为「划词没有菜单」。
 */
function anOffsetOf(root, node, offset) {
  if (!root || !node) return -1;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.createRange) return -1;
  try {
    const max = node.nodeType === 3
      ? (node.nodeValue || '').length
      : (node.childNodes ? node.childNodes.length : 0);
    const range = doc.createRange();
    range.setStart(root, 0);
    range.setEnd(node, Math.max(0, Math.min(Number(offset) || 0, max)));
    return range.toString().length;
  } catch (_) {
    return -1;
  }
}

/**
 * 把当前 window.getSelection() 序列化成锚点。
 * @returns {null|{start:number,end:number,text:string,prefix:string,suffix:string,scrollY:number,heading:string,page:number}}
 */
function anSerializeSelection(root) {
  const doc = (root && root.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.getSelection) return null;
  const sel = doc.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  // 文本必须与偏移取自同一个 Range：sel.toString() 会把所有 range 拼起来
  // （Ctrl+拖选多段选择），而 start/end 只序列化 getRangeAt(0)——两者混用
  // 会让保存的文本与锚点永远对不上，标注存进文件却永远渲染/跳转失败。
  const text = String(range.toString() || '').slice(0, AN_MAX_TEXT_LEN);
  if (!text.trim()) return null;

  const start = anOffsetOf(root, range.startContainer, range.startOffset);
  const end = anOffsetOf(root, range.endContainer, range.endOffset);
  if (start < 0 || end < 0 || end <= start) return null;

  const full = anTextOf(root);
  return {
    start,
    end,
    text,
    prefix: full.slice(Math.max(0, start - AN_PREFIX_LEN), start),
    suffix: full.slice(end, end + AN_PREFIX_LEN),
    scrollY: (typeof window !== 'undefined' && window.scrollY) || 0,
    heading: anHeadingNear(root, range.startContainer),
    // PDF 自建阅读器：选区所在页（.page[data-page-number]）；网页/转换文档通常为 0。
    page: anPageNear(root, range.startContainer)
  };
}

/** 选区起点所在的页码（PDF 文本层每页包在 .page[data-page-number] 里），取不到返回 0。 */
function anPageNear(root, node) {
  let el = node && node.nodeType === 3 ? node.parentElement : node;
  let guard = 0;
  while (el && root && el !== root && guard++ < 80) {
    try {
      if (el.getAttribute && Number(el.getAttribute('data-page-number')) > 0 &&
          el.classList && el.classList.contains('page')) {
        return Number(el.getAttribute('data-page-number')) || 0;
      }
    } catch (_) { /* ignore */ }
    el = el.parentElement;
  }
  return 0;
}

/** 取选区附近最近的标题文字，供书签/标注列表显示位置。 */
function anHeadingNear(root, node) {
  if (!node) return '';
  let el = node.nodeType === 3 ? node.parentElement : node;
  let guard = 0;
  while (el && root && el !== root && guard++ < 40) {
    if (/^H[1-6]$/i.test(el.tagName || '')) {
      return String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    }
    el = el.parentElement;
  }
  return '';
}

/**
 * 用前后文兜底重新定位：全文搜索 prefix+text 或 text+suffix，返回 [start,end]。
 * 返回 null 表示找不到（文档被大幅改动）。
 */
function anLocateByContext(root, anchor) {
  if (!anchor) return null;
  const full = anTextOf(root);
  const text = String(anchor.text || '');
  const prefix = String(anchor.prefix || '');
  const suffix = String(anchor.suffix || '');
  if (!text) return null;

  // 优先 prefix + text（更靠前、歧义少），再 text + suffix，最后裸 text。
  // offset = text 在 needle 里的起始位置：prefix 开头的候选是 prefix.length，
  // text 开头的候选是 0。（旧实现对所有候选一律加 prefix.length，导致
  // prefix 非空时 text 开头的候选校验必失败——重定位路径是死代码。）
  const candidates = [];
  if (prefix && suffix) candidates.push({ needle: prefix + text + suffix, offset: prefix.length });
  if (prefix) candidates.push({ needle: prefix + text, offset: prefix.length });
  if (suffix) candidates.push({ needle: text + suffix, offset: 0 });
  candidates.push({ needle: text, offset: 0 });

  for (const c of candidates) {
    const at = full.indexOf(c.needle);
    if (at < 0) continue;
    const textAt = at + c.offset;
    if (full.slice(textAt, textAt + text.length) === text) {
      return [textAt, textAt + text.length];
    }
  }
  return null;
}

/**
 * 校验偏移处文字是否与保存的 text 一致；不一致则用前后文重定位。
 * textHint：标注的正文在 item.text 上（不在 anchor 里），由调用方显式传入；
 * 也兼容 anchor 自带 text 的旧调用方式。
 */
function anResolveOffsets(root, anchor, textHint) {
  if (!anchor || !Number.isFinite(anchor.start) || !Number.isFinite(anchor.end)) return null;
  const want = String(textHint || (anchor && anchor.text) || '');
  const full = anTextOf(root);
  const got = full.slice(anchor.start, anchor.end);
  // 允许末尾少量差异（例如导出/重排导致的空白变化），但主体必须一致
  if (want && got.replace(/\s+/g, '') === want.replace(/\s+/g, '')) {
    return [anchor.start, anchor.end];
  }
  if (!want) return null;
  return anLocateByContext(root, {
    text: want,
    prefix: anchor.prefix,
    suffix: anchor.suffix
  });
}

/**
 * 保守校验视点书签的前后文是否仍紧贴保存偏移（不依赖句子正文）。
 * 供 anchorText 字段之前保存的旧书签使用：start 正前方的 prefix 与 end 后
 * 紧邻的 suffix 与保存内容一致（空白归一化后比较）时，保存的位置仍可信。
 * 语义是保守的：前后文区域有任何内容移位/插入（含空白）都会判不可信，
 * 由调用方退回 heading / 裸偏移兜底路径——不会比旧行为更差。
 */
function anHasIntactContext(root, anchor) {
  if (!anchor || !Number.isFinite(anchor.start)) return false;
  const full = anTextOf(root);
  const start = Number(anchor.start);
  const end = Number.isFinite(anchor.end) ? Number(anchor.end) : start;
  const prefix = String(anchor.prefix || '');
  const suffix = String(anchor.suffix || '');
  if (!prefix && !suffix) return false;
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  if (prefix && norm(full.slice(Math.max(0, start - prefix.length), start)) !== norm(prefix)) {
    return false;
  }
  if (suffix && norm(full.slice(end, end + suffix.length)) !== norm(suffix)) {
    return false;
  }
  return true;
}

/** 由 [start,end) 构造 Range（跨文本节点）。失败返回 null。 */
function anRangeFromOffsets(root, start, end) {
  if (!root || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.createRange) return null;
  let sNode = null, sOff = 0, eNode = null, eOff = 0, total = 0, done = false;
  try {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const len = (n.nodeValue || '').length;
      if (!sNode && start >= total && start <= total + len) {
        sNode = n;
        sOff = start - total;
        if (sOff === len && len > 0) {
          // 落在节点末尾，挪到下一个文本节点的开头（若有）
          const next = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
          let seen = false;
          while (next.nextNode()) {
            if (seen) { sNode = next.currentNode; sOff = 0; break; }
            if (next.currentNode === n) seen = true;
          }
        }
      }
      if (eNode === null && end >= total && end <= total + len) {
        eNode = n;
        eOff = end - total;
        done = true;
        break;
      }
      total += len;
    }
  } catch (_) {
    return null;
  }
  if (!done || !sNode || !eNode) return null;
  try {
    const range = doc.createRange();
    range.setStart(sNode, Math.min(sOff, sNode.nodeValue.length));
    range.setEnd(eNode, Math.min(eOff, eNode.nodeValue.length));
    return range;
  } catch (_) {
    return null;
  }
}

/** 注入标注样式（幂等）。 */
function anEnsureStyle(doc) {
  if (!doc || !doc.head) return;
  if (doc.getElementById(AN_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = AN_STYLE_ID;
  style.textContent = AN_STYLE_CSS;
  doc.head.appendChild(style);
}

/**
 * 解析一条标注实际标记的文字范围 [start,end)。
 *
 * 【真源】页面渲染（anWrapAnnotation）与 PDF 写回坐标采集（anCollectRectHints）
 * 必须共用这套逻辑。此前两条路径各写一份：页面把视点书签标成 1 个字，写回
 * 却用 anResolveOffsets(anchor, heading) 把整段标题当选区，浏览器里看到的
 * 范围自然与 MiniBrowser 不一致。
 */
function anResolveAnnoOffsets(root, anno) {
  if (!anno) return null;
  const full = anTextOf(root);
  let offsets;
  if (anno.type === 'bookmark') {
    // 书签零宽锚点的解析优先级：
    // 1) 选区书签（新格式）：item.text 就是选中原文——先按保存偏移做文本
    //    校验，不一致（文档重排/文本层差异导致偏移漂移）时用前后文重定位。
    // 2) 视点书签（text 是 heading 或「书签」占位）：anchorText 校验 +
    //    前后文重定位；旧格式用 prefix/suffix 是否仍紧贴保存偏移判断。
    // 3) 兜底：heading 首次出现，再退到保存时的裸偏移。
    const heading = String((anno.anchor && anno.anchor.heading) || '');
    const text = String(anno.text || '');
    let p = -1;
    if (text && text !== '书签' && text !== heading &&
        anno.anchor && Number.isFinite(anno.anchor.start) &&
        Number.isFinite(anno.anchor.end) && anno.anchor.end > anno.anchor.start) {
      const r = anResolveOffsets(root, anno.anchor, text);
      if (r && r[1] > r[0]) offsets = [r[0], r[1]];
    }
    if (!offsets) {
      if (text && text !== '书签' && text !== heading &&
          anno.anchor && Number.isFinite(anno.anchor.start)) {
        const r = anResolveOffsets(root, anno.anchor, text);
        if (r) p = r[0];
      }
      if (p < 0 && anno.anchor && Number.isFinite(anno.anchor.start)) {
        const at = String(anno.anchor.anchorText || '');
        if (at) {
          const r = anResolveOffsets(root, anno.anchor, at);
          if (r) p = r[0];
        }
        if (p < 0 && anHasIntactContext(root, anno.anchor)) {
          p = Number(anno.anchor.start) || 0;
        }
      }
      if (p < 0 && heading) {
        const at = full.indexOf(heading);
        if (at >= 0) p = at;
      }
      if (p < 0) p = Number(anno.anchor && anno.anchor.start) || 0;
      offsets = [p, p];
    }
  } else {
    offsets = anResolveOffsets(root, anno.anchor, anno.text);
  }
  if (!offsets) return null;
  // 视点书签是零宽锚点：取锚点处一个字符作标记（紫色左边框），
  // 让它可见、可点击跳转。页面渲染与 PDF 写回共用这一范围。
  if (anno.type === 'bookmark' && offsets[0] === offsets[1]) {
    offsets = [offsets[0], Math.min(offsets[0] + 1, full.length)];
  }
  return offsets;
}

/**
 * 按文本偏移范围 [start,end) 给正文包一层 span（逐文本节点包裹，跨节点安全）。
 * 标注与问答标记共用：调用方给出 className / data 属性 / title。
 */
function anWrapRange(root, offsets, className, attrs, title) {
  if (!root || !offsets || offsets[1] <= offsets[0]) return [];
  const range = anRangeFromOffsets(root, offsets[0], offsets[1]);
  if (!range) return [];

  const doc = root.ownerDocument;
  const spans = [];
  try {
    // 收集与 Range 相交的文本节点（先收集再改，避免遍历中节点被 split）
    const nodes = [];
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      try {
        if (range.intersectsNode(n)) nodes.push(n);
      } catch (_) { /* ignore */ }
    }
    for (const n of nodes) {
      const len = (n.nodeValue || '').length;
      let s = 0, e = len;
      try {
        if (n === range.startContainer) s = range.startOffset;
        if (n === range.endContainer) e = range.endOffset;
      } catch (_) { /* ignore */ }
      if (e <= s || !n.parentNode) continue;
      const r = doc.createRange();
      r.setStart(n, s);
      r.setEnd(n, e);
      const span = doc.createElement('span');
      span.className = className;
      if (attrs) {
        for (const k of Object.keys(attrs)) {
          if (attrs[k] !== undefined && attrs[k] !== null) span.setAttribute(k, String(attrs[k]));
        }
      }
      if (title) span.title = title;
      r.surroundContents(span);
      spans.push(span);
    }
  } catch (_) {
    // 单条失败不影响其它标注；调用方按 spans.length 判断
  }
  anEnsureStyle(doc);
  return spans;
}

/** 包裹一条标注；成功返回 span 数组（可能跨多个文本节点）。 */
function anWrapAnnotation(root, anno) {
  if (!anno || !anno.id) return [];
  const offsets = anResolveAnnoOffsets(root, anno);
  const attrs = {};
  attrs[AN_SPAN_ATTR] = String(anno.id);
  const title = (anno.type === 'comment' && anno.note) ? String(anno.note) : '';
  return anWrapRange(root, offsets, 'mb-anno mb-anno-' + String(anno.type || 'highlight'), attrs, title);
}

/** 移除一条标注的包裹，并 normalize 合并文本节点（保证偏移锚点继续有效）。 */
function anUnwrapAnnotation(root, id) {
  if (!root || !id) return 0;
  const doc = root.ownerDocument || root;
  let removed = 0;
  try {
    const spans = Array.prototype.slice.call(
      doc.querySelectorAll('[' + AN_SPAN_ATTR + '="' + String(id).replace(/"/g, '\\"') + '"]')
    );
    for (const span of spans) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) parent.insertBefore(span.firstChild, span);
      parent.removeChild(span);
      removed++;
    }
    if (removed) root.normalize();
  } catch (_) { /* ignore */ }
  return removed;
}

/** 清空所有标注包裹（重载文档时先清后铺，避免重复叠加）。 */
function anClearAll(root) {
  if (!root) return 0;
  const doc = root.ownerDocument || root;
  let removed = 0;
  try {
    const spans = Array.prototype.slice.call(doc.querySelectorAll('[' + AN_SPAN_ATTR + ']'));
    for (const span of spans) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) parent.insertBefore(span.firstChild, span);
      parent.removeChild(span);
      removed++;
    }
    if (removed) root.normalize();
  } catch (_) { /* ignore */ }
  return removed;
}

/**
 * 记录当前选区的文本偏移（不是 DOM 节点引用）。
 * 铺标注会 normalize + surroundContents 重排文本节点，节点引用会失效；
 * 文本偏移不受影响，可在重排后按偏移重建 Range。
 */
function anSelectionOffsets(root) {
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.getSelection) return null;
  try {
    const sel = doc.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    const start = anOffsetOf(root, r.startContainer, r.startOffset);
    const end = anOffsetOf(root, r.endContainer, r.endOffset);
    if (start < 0 || end <= start) return null;
    return { start, end };
  } catch (_) {
    return null;
  }
}

/** 按文本偏移恢复选区；恢复失败时静默，不影响标注本身。 */
function anRestoreSelection(root, offsets) {
  if (!offsets) return;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.getSelection) return;
  try {
    const range = anRangeFromOffsets(root, offsets.start, offsets.end);
    if (!range) return;
    const sel = doc.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (_) { /* ignore */ }
}

/** 应用一批标注：先清空旧包裹，再逐条铺上。返回成功/失败数。 */
function anApplyAnnotations(root, items, selAnchor) {
  if (!root) return { applied: 0, failed: 0, total: 0 };
  // 铺标注会重排 DOM（normalize + surroundContents），当前选区的节点引用随之
  // 失效/坍缩——用户选中文字点「书签」后选区缩到锚点处那 1 个字符就是这个问题。
  // 恢复选区优先用宿主传来的 selAnchor（mouseup 时缓存的完整选区）：点宿主工具栏
  // 按钮会让 guest 失焦、getSelection() 已坍缩，现读的偏移是坏的。selAnchor 只在
  // 本轮保存触发的 apply 里带；loadAndApply 那类 apply 不带，退回读当前选区兜底。
  const savedSelection = (selAnchor && Number.isFinite(selAnchor.start) &&
    Number.isFinite(selAnchor.end) && selAnchor.end > selAnchor.start)
    ? { start: selAnchor.start, end: selAnchor.end }
    : anSelectionOffsets(root);
  anClearAll(root);
  let applied = 0, failed = 0;
  const list = Array.isArray(items) ? items : [];
  // 按 start 从后往前包裹，避免前面插入的 span 影响后面 Range 的节点引用
  const sorted = list.slice().sort((a, b) => {
    const sa = a && a.anchor ? a.anchor.start : 0;
    const sb = b && b.anchor ? b.anchor.start : 0;
    return (Number(sb) || 0) - (Number(sa) || 0);
  });
  for (const anno of sorted) {
    const spans = anWrapAnnotation(root, anno);
    if (spans.length) applied++;
    else failed++;
  }
  anRestoreSelection(root, savedSelection);
  return { applied, failed, total: list.length };
}

/** 滚动到某条标注并短暂高亮闪烁。 */
function anScrollTo(root, id) {
  if (!root || !id) return false;
  const doc = root.ownerDocument || root;
  try {
    const spans = doc.querySelectorAll('[' + AN_SPAN_ATTR + '="' + String(id).replace(/"/g, '\\"') + '"]');
    if (!spans.length) return false;
    const first = spans[0];
    if (first.scrollIntoView) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    for (const s of spans) {
      s.classList.add('mb-anno-flash');
      setTimeout(() => { try { s.classList.remove('mb-anno-flash'); } catch (_) {} }, 1300);
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 按锚点定位原文：滚动到该段文字并短暂高亮闪烁（智能体问答的「定位原文」用）。
 * 复用标注同一套偏移校验 + 前后文重定位；临时包裹的 span 结束后移除，不落盘。
 * 返回 { ok, page?, error? }。
 */
function anLocateAnchor(root, anchor, opts) {
  if (!root || !anchor || typeof anchor !== 'object') return { ok: false, error: '缺少原文位置信息' };
  const start = Number(anchor.start);
  const end = Number(anchor.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, error: '原文位置信息无效' };
  }
  const text = String(anchor.text || anchor.quote || '');
  const full = anTextOf(root);
  // 1) 先用保存偏移校验原文；不一致时用前后文重定位（与标注同一口径）。
  let pos = null;
  if (text) {
    pos = anResolveOffsets(root, { start, end, prefix: anchor.prefix, suffix: anchor.suffix }, text);
  }
  if (!pos && !text && end <= full.length) pos = [start, end];
  if (!pos || pos[1] <= pos[0]) return { ok: false, error: '文档内容已变化，未找到这段原文' };
  const range = anRangeFromOffsets(root, pos[0], pos[1]);
  if (!range) return { ok: false, error: '无法恢复原文位置' };
  const id = (opts && opts.id) || ('mb-qa-locate-' + Date.now());
  let spans = [];
  try {
    spans = anWrapAnnotation(root, {
      id,
      type: 'highlight',
      text,
      anchor: { start: pos[0], end: pos[1], prefix: anchor.prefix || '', suffix: anchor.suffix || '' }
    });
  } catch (_) { spans = []; }
  if (!spans.length) return { ok: false, error: '无法在原文档中标记这段文字' };
  try { anEnsureStyle(root.ownerDocument); } catch (_) { /* ignore */ }
  let scrolled = false;
  try { scrolled = anScrollTo(root, id); } catch (_) { scrolled = false; }
  setTimeout(() => {
    try { anUnwrapAnnotation(root, id); } catch (_) { /* ignore */ }
  }, 1800);
  return { ok: scrolled, page: Number(anchor.page) || 0, error: scrolled ? '' : '滚动到原文失败' };
}

/**
 * 解析问答标记的原文范围：与标注共享「偏移校验 + 前后文重定位」。
 * 锚点来自会话文件（cleanAskAnchor），字段不全或偏移被写坏时直接走前后文搜索。
 */
function anResolveQaOffsets(root, anchor) {
  if (!root || !anchor || typeof anchor !== 'object') return null;
  const text = String(anchor.text || anchor.quote || '');
  const prefix = String(anchor.prefix || '');
  const suffix = String(anchor.suffix || '');
  const start = Number(anchor.start);
  const end = Number(anchor.end);
  if (text && Number.isFinite(start) && Number.isFinite(end)) {
    const r = anResolveOffsets(root, { start, end, prefix, suffix }, text);
    if (r) return r;
  }
  if (text) return anLocateByContext(root, { text, prefix, suffix });
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    const full = anTextOf(root);
    if (end <= full.length) return [start, end];
  }
  return null;
}

/** 清掉所有问答标记包裹（保留标注 span，反之亦然）。 */
function anClearQaMarks(root) {
  if (!root) return 0;
  const doc = root.ownerDocument || root;
  let removed = 0;
  try {
    const spans = Array.prototype.slice.call(doc.querySelectorAll('[' + QA_MARK_ATTR + ']'));
    for (const span of spans) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) parent.insertBefore(span.firstChild, span);
      parent.removeChild(span);
      removed++;
    }
    if (removed) root.normalize();
  } catch (_) { /* ignore */ }
  return removed;
}

/**
 * 在正文里铺「问答标记」：把会话里带原文锚点的提问标成可点击的常驻高亮。
 * markers: [{ key, sessionId, index, question, anchor }]（主进程 listQaMarkers 产出）。
 * 与标注共用同一套文本偏移基准、各自只清理自己的 span，所以可以同时叠加。
 */
function anApplyQaMarks(root, markers) {
  if (!root) return { applied: 0, failed: 0, total: 0 };
  // 重铺会拆/包文本节点，先记下当前选区（偏移）再恢复，避免用户选中的文字被清掉。
  const savedSelection = anSelectionOffsets(root);
  anClearQaMarks(root);
  const list = Array.isArray(markers) ? markers : [];
  const sorted = list.slice().sort((a, b) => {
    const sa = a && a.anchor ? Number(a.anchor.start) || 0 : 0;
    const sb = b && b.anchor ? Number(b.anchor.start) || 0 : 0;
    return sb - sa;
  });
  let applied = 0, failed = 0;
  for (const mk of sorted) {
    if (!mk || !mk.key || !mk.anchor) { failed++; continue; }
    const offsets = anResolveQaOffsets(root, mk.anchor);
    if (!offsets || offsets[1] <= offsets[0]) { failed++; continue; }
    const question = String(mk.question || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const title = '来自一次智能体问答' + (question ? '：' + question : '') +
      '（点击定位到这条问答）';
    const attrs = {};
    attrs[QA_MARK_ATTR] = String(mk.key);
    attrs['data-qa-session'] = String(mk.sessionId || '');
    attrs['data-qa-index'] = String(Number(mk.index) || 0);
    const spans = anWrapRange(root, offsets, QA_MARK_CLASS, attrs, title);
    if (spans.length) applied++;
    else failed++;
  }
  try { anEnsureStyle(root.ownerDocument); } catch (_) { /* ignore */ }
  anRestoreSelection(root, savedSelection);
  return { applied, failed, total: list.length };
}

/** 滚动到某条问答标记并闪烁（反查/诊断用）。 */
function anScrollToQaMark(root, key) {
  if (!root || !key) return false;
  const doc = root.ownerDocument || root;
  try {
    const spans = doc.querySelectorAll(
      '[' + QA_MARK_ATTR + '="' + String(key).replace(/"/g, '\\"') + '"]'
    );
    if (!spans.length) return false;
    const first = spans[0];
    if (first.scrollIntoView) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    for (const s of spans) {
      s.classList.add('mb-qa-flash');
      setTimeout(() => { try { s.classList.remove('mb-qa-flash'); } catch (_) { /* ignore */ } }, 1100);
    }
    return true;
  } catch (_) {
    return false;
  }
}

/** 生成书签锚点：记录当前滚动位置、可见区首个标题、以及视口顶部文字片段。 */
function anCaptureBookmark(root) {
  if (!root) return null;
  const full = anTextOf(root);
  const scrollY = (typeof window !== 'undefined' && window.scrollY) || 0;
  const doc = root.ownerDocument;
  let heading = '';
  try {
    const hs = doc.querySelectorAll('h1,h2,h3,h4,h5,h6');
    for (const h of hs) {
      const r = h.getBoundingClientRect();
      if (r.top < 200) heading = String(h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    }
  } catch (_) { /* ignore */ }

  // PDF 文本层没有 h1-h6：用「视口顶部附近的第一段正文」做锚点，
  // 否则书签会全部锚到文档开头。
  let start = 0;
  let anchorText = '';
  try {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    let total = 0;
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const txt = n.nodeValue || '';
      const parent = n.parentElement;
      const r = parent && parent.getBoundingClientRect
        ? parent.getBoundingClientRect() : null;
      const visible = r && r.bottom > 8 && r.top < 140;
      const lead = txt.search(/\S/);
      if (visible && lead >= 0) {
        // 跨文档大容器（Chromium 内置 .txt 阅读器把全文渲染成单个 <pre>）：
        // 无论滚到哪里它的 rect 都满足顶部带条件，第一个文本节点永远「可见」
        // → 视点书签恒锚文件开头。容器高于 2 倍视口时改按滚动比例估算正文
        // 偏移（纯文本文档线性映射足够准），再吸附到下一个非空白字符；
        // 估算失败（越过文末）则退回常规路径，保守不劣化。
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
        if (r && vh > 0 && r.height > vh * 2 && full.length > 0) {
          const maxScroll = Math.max(1,
            ((doc.documentElement && doc.documentElement.scrollHeight) || 0) - vh);
          const frac = Math.min(1, Math.max(0, scrollY / maxScroll));
          let est = Math.floor(full.length * frac);
          while (est < full.length && !/\S/.test(full.charAt(est))) est++;
          if (est < full.length) {
            start = est;
            anchorText = full.slice(est, est + 40).trim();
            break;
          }
        }
        start = total + lead;
        anchorText = txt.trim().slice(0, 40);
        break;
      }
      total += txt.length;
    }
  } catch (_) { /* ignore */ }

  return {
    start,
    end: start + (anchorText ? anchorText.length : 0),
    text: heading || anchorText || '书签',
    // 捕获时的句子正文（前 40 字）：解析时用它做偏移校验与前后文重定位。
    // text 在有 heading 时是 heading，句子正文本身会丢——带目录的文档里
    // indexOf(heading) 会命中目录条目而非正文章节。
    anchorText: String(anchorText || ''),
    prefix: full.slice(Math.max(0, start - AN_PREFIX_LEN), start),
    suffix: full.slice(start + (anchorText ? anchorText.length : 0),
      start + (anchorText ? anchorText.length : 0) + AN_PREFIX_LEN),
    scrollY,
    heading,
    probe: full.slice(0, 120)
  };
}

/** 纯逻辑：校验一个锚点对象是否基本合法（供单测用）。 */
function anValidAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return false;
  if (!Number.isFinite(anchor.start) || !Number.isFinite(anchor.end)) return false;
  return anchor.end >= anchor.start && typeof anchor.text === 'string';
}

/** 把 root.textContent 的字符偏移转成 DOM 边界点（TreeWalker 顺序与 anOffsetOf 一致）。 */
function anPointAt(root, offset) {
  const doc = root && (root.ownerDocument || (typeof document !== 'undefined' ? document : null));
  if (!doc || !doc.createTreeWalker || typeof NodeFilter === 'undefined') return null;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
  let n;
  let acc = 0;
  const at = Math.max(0, Number(offset) || 0);
  while ((n = walker.nextNode()) !== null) {
    const len = (n.nodeValue || '').length;
    if (acc + len >= at) return { node: n, offset: Math.max(0, Math.min(len, at - acc)) };
    acc += len;
  }
  return null;
}

/**
 * 为「写回原 PDF」采集每条标注在 PDF 页面上的四边形坐标。
 *
 * 只依赖 DOM：文本层 span 的 clientRect 相对所属 .page 的偏移，除以
 * --scale-factor 即 PDF 用户空间坐标；y 轴翻转（PDF 原点在左下）。
 * 返回 [{ id, page, quads: [[x1,y2,x2,y2,x1,y1,x2,y1], ...] }]，
 * 不在 PDF 自建阅读器里时返回 []。
 */
function anCollectRectHints(root, items) {
  const doc = root && (root.ownerDocument || (typeof document !== 'undefined' ? document : null));
  if (!doc || !doc.createRange || !root.querySelectorAll) return [];
  const pages = Array.from(root.querySelectorAll('.page[data-page-number]'));
  if (!pages.length) return [];
  const out = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    if (!item || !item.id) continue;
    if (!String(item.text || '')) continue;
    // 必须与 anWrapAnnotation 共用解析逻辑，否则「看到的范围」≠「写入的范围」
    const pos = anResolveAnnoOffsets(root, item);
    if (!pos || pos[1] <= pos[0]) continue;
    const a = anPointAt(root, pos[0]);
    const b = anPointAt(root, pos[1]);
    if (!a || !b) continue;
    let range;
    try {
      range = doc.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
    } catch (_) {
      continue;
    }
    let host = a.node.nodeType === 3 ? a.node.parentElement : a.node;
    const pageEl = host && host.closest ? host.closest('.page[data-page-number]') : null;
    if (!pageEl) continue;
    const pageNo = Number(pageEl.getAttribute('data-page-number')) || 1;
    const pageRect = pageEl.getBoundingClientRect();
    if (!pageRect.width || !pageRect.height) continue;
    const textLayer = pageEl.querySelector('.textLayer');
    let scale = 1;
    try { scale = Number(textLayer && textLayer.style.getPropertyValue('--scale-factor')) || 1; } catch (_) { /* ignore */ }
    if (!(scale > 0)) scale = 1;
    const pageH = pageRect.height / scale;
    const quads = [];
    const rects = range.getClientRects ? Array.from(range.getClientRects()) : [];
    for (const r of rects) {
      if (!r || r.width < 0.5 || r.height < 0.5) continue;
      const x1 = (r.left - pageRect.left) / scale;
      const x2 = (r.right - pageRect.left) / scale;
      const yTop = pageH - (r.top - pageRect.top) / scale;
      const yBot = pageH - (r.bottom - pageRect.top) / scale;
      // QuadPoints 顺序：左上、右上、左下、右下
      quads.push([x1, yTop, x2, yTop, x1, yBot, x2, yBot]);
    }
    if (quads.length) out.push({ id: item.id, page: pageNo, quads });
  }
  return out;
}


const anDom = { AN_STYLE_ID, AN_SPAN_ATTR, AN_PREFIX_LEN, AN_STYLE_CSS, QA_MARK_ATTR, QA_MARK_CLASS, anTextOf, anOffsetOf, anSerializeSelection, anHeadingNear, anPageNear, anLocateByContext, anResolveOffsets, anHasIntactContext, anRangeFromOffsets, anEnsureStyle, anWrapRange, anWrapAnnotation, anUnwrapAnnotation, anClearAll, anApplyAnnotations, anScrollTo, anLocateAnchor, anCaptureBookmark, anValidAnchor, anResolveQaOffsets, anApplyQaMarks, anClearQaMarks, anScrollToQaMark, anPointAt, anCollectRectHints, anResolveAnnoOffsets };
// <<< END INLINED annotation-dom.js <<<
// >>> BEGIN INLINED wordbook-float-core.js (由 tools/inline-wordbook-float.js 生成，请勿手改) >>>
// 本段由 tools/inline-wordbook-float.js 从 wordbook-float-core.js 自动生成。
// 理由见该脚本注释：<webview> 的 preload 沙箱无法 require 外部模块，
// 不内联会导致整个 preload 加载失败、页内能力全部失效。
// 请修改 wordbook-float-core.js 后重新运行 node tools/inline-wordbook-float.js
//
// 注意：这里刻意**不套 IIFE** —— 内联的函数与 const wbf 需要对外可见，
// 供下方 webview-preload 的悬浮释义段使用。
/**
 * 单词本悬浮释义的匹配规则（纯逻辑，不依赖 Electron / DOM，可在 Node 里直接单测）。
 *
 * 【这个模块做什么】
 * 宿主工具栏「悬浮释义」开关打开后，guest 要把单词本里收藏过的单词在正文中的
 * 每一处出现都标出来、并在附近悬浮它的音标与释义。本文件负责其中的两步纯逻辑：
 *   1. wbfBuildDict   —— 把单词本条目规范化成「归一词 → 条目」映射（去重、释义优先）；
 *   2. wbfFindMatches —— 扫描一段文本，返回其中所有收藏词的命中区间。
 * DOM 包裹、浮卡渲染、视口可见性判定在 webview-preload.js 的悬浮释义段。
 *
 * 【分词规则：与 point-read-core 的一处刻意偏差】
 * 点读取词（pointReadWordRangeAt）从落点向两侧扩展，CJK 也参与扩展、含 CJK 的
 * 词一律判不命中 —— 因为点读要弹词典卡，宁可不出也不能出错词。
 * 悬浮释义的目标不同：它只是给正文里已有的词做注释。学习者的文档里中英混排
 * 非常常见（「这个scenario很重要」），紧贴中文的英文单词恰恰是最需要悬浮释义的。
 * 所以这里把 CJK 及一切非拉丁字母字符都当作词边界，token 只由拉丁字母/数字
 * （含拉丁扩展变音）与词内连接符（连字符/撇号）构成。
 *
 * 【归一词口径与 wordbook.js 一致】
 * wbfNormKey 与 wordbook.js 的 normalizeWord、point-read-core.js 的 stripWord
 * 同口径：只保留 Unicode 字母数字并转小写。收藏时存的词（"don't"）与文本里的
 * 词（"Don't"）都归一成 "dont"，才能对上。test-wordbook-float.js 里钉死了这条。
 *
 * 【本文件会被内联进 webview-preload.js】
 * <webview> 的 preload 跑在完全沙箱化的 guest 进程里，require 不了任何外部模块，
 * 不内联会导致**整个 preload 加载失败**、页内能力全部失效。
 * 真源仍是本文件（Node 单测直接 require 它），由 tools/inline-wordbook-float.js
 * 同步进 webview-preload.js 的内联块。
 */

/** 词长上限：与 dictionary.js / point-read-core.js 的 MAX_WORD_LEN 一致。 */
const WBF_MAX_WORD_LEN = 64;

/** 单篇文档最多包裹的标记数：防止极高频词（如 the）铺出几千个 span 拖垮页面。 */
const WBF_MAX_MATCHES = 2000;

/** 单次扫描的字符预算：超长文档（>800 万字符）只扫前段，保证开关即时响应。 */
const WBF_MAX_SCAN_CHARS = 8000000;

/**
 * token 正则：拉丁字母/数字串（含拉丁扩展变音），词内允许连字符/撇号连接。
 *
 * - Latin Extended-A/B 变音区（café / naïve / résumé）：
 *   离线 ECDICT 词头全是 ASCII，但 AI 翻译兜底收藏可能产生带变音的词；
 * - CJK、假名、韩文、标点、空白都不在字符类里 → 天然是词边界，
 *   「这个scenario很重要」能取出 scenario；
 * - 连接符只在两侧都是字母数字时才把两段连起来（与 point-read-core 的
 *   isInnerJoiner 同理）：take-off / don't 是一个词，word - word 是两个词。
 */
const WBF_TOKEN_RE = /[A-Za-z0-9\u00C0-\u024F]+(?:['\u2019\u2018-][A-Za-z0-9\u00C0-\u024F]+)*/g;

/** 归一词：与 wordbook.js normalizeWord / point-read-core stripWord 同口径。 */
function wbfNormKey(word) {
  return String(word == null ? '' : word).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * 把单词本条目规范化成匹配词典：key=归一词 → { word, phonetic, translation }。
 * - 跳过无效条目（没有单词 / 归一后为空 / 超过词长上限）；
 * - 同一个词有多条收藏（从不同文档、不同位置收藏过）时合并成一条：
 *   释义优先取有释义的那条、音标补缺 —— 悬浮卡内容以最丰富者为准。
 *
 * @param {Array<{word:string, phonetic?:string, translation?:string}>} items
 * @returns {Map<string, {word:string, phonetic:string, translation:string}>}
 */
function wbfBuildDict(items) {
  const map = new Map();
  const list = Array.isArray(items) ? items : [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const word = String(it.word == null ? '' : it.word).trim();
    if (!word) continue;
    const key = wbfNormKey(word);
    if (!key || key.length > WBF_MAX_WORD_LEN) continue;
    const phonetic = String(it.phonetic == null ? '' : it.phonetic).trim();
    const translation = String(it.translation == null ? '' : it.translation).trim();
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { word: word, phonetic: phonetic, translation: translation });
      continue;
    }
    // 同词多条：有释义/音标的条目补进已有记录，空值不覆盖非空值
    if (!prev.translation && translation) prev.translation = translation;
    if (!prev.phonetic && phonetic) prev.phonetic = phonetic;
  }
  return map;
}

/**
 * 找出一段文本里所有收藏词的出现位置（不重叠、按文本顺序）。
 *
 * @param {string} text 单个文本节点的文本
 * @param {Map<string, {word:string, phonetic:string, translation:string}>} dict wbfBuildDict 的产物
 * @returns {Array<{start:number, end:number, key:string}>} 半开区间，可直接喂给 DOM Range
 */
function wbfFindMatches(text, dict) {
  const s = String(text == null ? '' : text);
  const out = [];
  if (!s || !dict || typeof dict.get !== 'function' || !dict.size) return out;
  WBF_TOKEN_RE.lastIndex = 0; // /g 正则是模块级共享的，用前复位
  let m;
  while ((m = WBF_TOKEN_RE.exec(s)) !== null) {
    const token = m[0];
    const key = wbfNormKey(token);
    if (!key || key.length > WBF_MAX_WORD_LEN) continue;
    if (!dict.has(key)) continue;
    out.push({ start: m.index, end: m.index + token.length, key: key });
    if (out.length >= WBF_MAX_MATCHES) break;
  }
  return out;
}

/**
 * 计算右侧释义栏（文档右侧空白处的竖排卡片列）的几何位置。
 *
 * 卡片列总是右对齐贴着视口右缘（扣掉滚动条宽度后的 clientWidth）：
 *  - 正文右边界到视口右缘之间的留白够宽（>= minWidth + 两侧 margin）时，
 *    栏宽取留白宽度、封顶 maxWidth —— 卡片完全落在右侧空白处，不盖正文；
 *  - 留白不够（放大阅读、窄窗口、正文铺满整宽）时退化为贴右缘的窄浮栏
 *    （宽 min(260, maxWidth)），宁可略压到正文边缘也不让卡片甩到中间；
 *  - 顶部 topInset / 底部 bottomInset 避开 PDF 工具栏与宿主右下角状态胶囊。
 *
 * @param {{viewportWidth:number, viewportHeight:number, contentRight:number,
 *   topInset?:number, bottomInset?:number, margin?:number, minWidth?:number,
 *   maxWidth?:number, gap?:number}} opts
 * @returns {{x:number, width:number, top:number, bottom:number, gap:number, inMargin:boolean}}
 */
function wbfPlanColumn(opts) {
  const o = opts || {};
  const vw = Math.max(0, Number(o.viewportWidth) || 0);
  const vh = Math.max(0, Number(o.viewportHeight) || 0);
  const margin = o.margin == null ? 8 : Math.max(0, Number(o.margin) || 0);
  const minWidth = o.minWidth == null ? 160 : Math.max(40, Number(o.minWidth) || 0);
  const maxWidth = o.maxWidth == null ? 300 : Math.max(minWidth, Number(o.maxWidth) || 0);
  const gap = o.gap == null ? 6 : Math.max(0, Number(o.gap) || 0);
  const top = Math.max(0, Number(o.topInset) || 0);
  const bottom = Math.max(top, vh - Math.max(0, Number(o.bottomInset) || 0));
  let contentRight = Number(o.contentRight);
  if (!Number.isFinite(contentRight) || contentRight <= 0) contentRight = vw;
  contentRight = Math.min(contentRight, vw);
  const blank = vw - contentRight;
  let width = 0;
  let inMargin = false;
  if (blank >= minWidth + margin * 2) {
    width = Math.min(maxWidth, Math.floor(blank - margin * 2));
    inMargin = true;
  } else {
    // 右侧没有足够留白：贴右缘的浮栏，宽度尽量小以减少遮挡
    width = Math.min(maxWidth, Math.floor(vw - margin * 2), 260);
  }
  width = Math.max(1, width);
  const x = Math.max(margin, vw - margin - width);
  return { x: x, width: width, top: top, bottom: bottom, gap: gap, inMargin: inMargin };
}

/**
 * 把释义卡排进右侧竖栏：按对应单词的纵向锚点排序，逐张向下摆放，
 * 锚点太密放不下时顺延到上一张下方 + gap —— 卡片之间永不重叠。
 * 同一个词（key 相同）只保留最靠上的一处，避免同一屏出现多张重复卡；
 * 超出底边的卡片丢弃（调用方据此隐藏，不硬挤成重叠）。
 *
 * @param {Array<{key:string, anchorY:number, height:number}>} cards
 * @param {{top:number, bottom:number, gap?:number}} opts
 * @returns {{placed:Array<{key:string, y:number, height:number}>, dropped:number}}
 */
function wbfStackCards(cards, opts) {
  const o = opts || {};
  const top = Number(o.top) || 0;
  const bottom = Number.isFinite(Number(o.bottom)) ? Number(o.bottom) : Infinity;
  const gap = o.gap == null ? 6 : Math.max(0, Number(o.gap) || 0);
  const list = Array.isArray(cards) ? cards.filter((c) => c && typeof c === 'object') : [];
  const sorted = list.slice().sort((a, b) => {
    const ay = Number.isFinite(Number(a.anchorY)) ? Number(a.anchorY) : top;
    const by = Number.isFinite(Number(b.anchorY)) ? Number(b.anchorY) : top;
    return ay - by;
  });
  const placed = [];
  const seen = new Set();
  let cursor = top;
  let dropped = 0;
  for (const c of sorted) {
    const key = String(c.key == null ? '' : c.key);
    if (!key || seen.has(key)) { dropped++; continue; }
    seen.add(key);
    const h = Math.max(0, Number(c.height) || 0);
    const anchor = Number.isFinite(Number(c.anchorY)) ? Number(c.anchorY) : top;
    let y = Math.max(top, Math.min(anchor, bottom - h));
    y = Math.max(y, cursor);
    if (y + h > bottom + 0.5) { dropped++; continue; }
    placed.push({ key: key, y: Math.round(y), height: h });
    cursor = y + h + gap;
  }
  return { placed: placed, dropped: dropped };
}

const wbf = { WBF_MAX_WORD_LEN, WBF_MAX_MATCHES, WBF_MAX_SCAN_CHARS, wbfNormKey, wbfBuildDict, wbfFindMatches, wbfPlanColumn };
// <<< END INLINED wordbook-float-core.js <<<

// ===========================================================================
// 纯函数段：右键手势采样判定（mbGesture*）与字幕地址归一化/去重（mbSubtitle*）
// 为什么单独成段：不依赖 DOM / electron（只用标准 JS），将来可直接抽出去做 Node 单测；
// 统一前缀避免与上方内联段（video-detect / annotation-dom 等）的标识符重名。
// ===========================================================================
const MB_GESTURE_SAMPLE_MIN_DIST = 12; // px：离上一个采样点超过这个距离才记新点
const MB_GESTURE_MAX_POINTS = 200; // 上限：防止长时间拖动时点数组无限膨胀
const MB_GESTURE_MIN_LENGTH = 30; // px：轨迹总长低于该值……
const MB_GESTURE_MIN_DISPLACEMENT = 12; // px：……且起止位移也很小（原地抖动）→ 不算手势

// 两点（[x,y]）间欧氏距离；非法输入按 0 处理
function mbGestureDist(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  const dx = Number(b[0]) - Number(a[0]);
  const dy = Number(b[1]) - Number(a[1]);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  return Math.sqrt(dx * dx + dy * dy);
}

// 轨迹总长度（相邻采样点距离之和）
function mbGesturePathLength(points) {
  const pts = Array.isArray(points) ? points : [];
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += mbGestureDist(pts[i - 1], pts[i]);
  return len;
}

// 起止点位移
function mbGestureDisplacement(points) {
  const pts = Array.isArray(points) ? points : [];
  if (pts.length < 2) return 0;
  return mbGestureDist(pts[0], pts[pts.length - 1]);
}

/**
 * 按距离阈值追加采样点。返回新数组，不修改入参（纯函数）。
 * minDist=0 表示只在坐标有变化时追加（用于 mouseup 补终点）；超过 maxPoints 后不再追加。
 */
function mbGestureNext(points, x, y, minDist, maxPoints) {
  const src = Array.isArray(points) ? points : [];
  const md = Number.isFinite(Number(minDist)) ? Math.max(0, Number(minDist)) : MB_GESTURE_SAMPLE_MIN_DIST;
  const cap = Number.isFinite(Number(maxPoints)) && Number(maxPoints) > 0
    ? Math.floor(Number(maxPoints))
    : MB_GESTURE_MAX_POINTS;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { added: false, points: src };
  if (src.length >= cap) return { added: false, points: src };
  const pt = [px, py];
  const last = src[src.length - 1];
  if (last) {
    const d = mbGestureDist(last, pt);
    if (md > 0 ? d < md : d === 0) return { added: false, points: src };
  }
  return { added: true, points: src.concat([pt]) };
}

/**
 * 手势判定：轨迹总长度 < 30px 且起止位移 < 12px 视为「普通右键 / 原地抖动」，不算手势，
 * 这样原有右键菜单完全不受影响；其余情况都算手势。
 */
function mbGestureVerdict(points) {
  const pts = Array.isArray(points) ? points : [];
  const length = mbGesturePathLength(pts);
  const displacement = mbGestureDisplacement(pts);
  const isGesture = !(length < MB_GESTURE_MIN_LENGTH && displacement < MB_GESTURE_MIN_DISPLACEMENT);
  return { isGesture, length, displacement, points: pts };
}

// ---------- 字幕纯逻辑 ----------
const MB_SUBTITLE_FORMATS = ['srt', 'vtt', 'ass', 'ssa', 'sub', 'lrc'];

// 取 URL 路径部分的字幕扩展名（小写）；忽略查询串与 hash，不是字幕扩展名返回空串
function mbSubtitleFormatOf(url) {
  const s = String(url == null ? '' : url).split('#')[0].split('?')[0];
  const m = /\.([a-z0-9]+)$/i.exec(s);
  const ext = m ? m[1].toLowerCase() : '';
  return MB_SUBTITLE_FORMATS.indexOf(ext) >= 0 ? ext : '';
}

// 相对地址按 baseUrl 解析成绝对地址；解析失败时原样返回（去掉首尾空白）
function mbSubtitleResolveUrl(raw, baseUrl) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  try {
    if (baseUrl) return new URL(s, String(baseUrl)).href;
    return new URL(s).href;
  } catch (_) {
    return s;
  }
}

// 字幕条目的稳定去重 key：source + '|' + url + '|' + label
function mbSubtitleKey(item) {
  if (!item) return '';
  return String(item.source || '') + '|' + String(item.url || '') + '|' + String(item.label || '');
}

/**
 * 归一化单条字幕信息 → { url, label, lang, kind, format, source }；无效返回 null。
 * source 只认 'track' | 'textTrack' | 'network'：
 *  - textTrack 拿不到地址，url / format 留空（只上报「存在」）；
 *  - network 只接受命中字幕扩展名的地址；
 *  - track 来自 <track src>，扩展名不认识也保留（format 为空），因为元素本身就是字幕声明。
 */
function mbSubtitleNormalizeItem(raw, baseUrl) {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw.source === 'textTrack' ? 'textTrack'
    : (raw.source === 'network' ? 'network' : 'track');
  const url = source === 'textTrack' ? '' : mbSubtitleResolveUrl(raw.url, baseUrl).slice(0, 2048);
  if (source !== 'textTrack' && !url) return null;
  const format = source === 'textTrack' ? '' : mbSubtitleFormatOf(url);
  if (source === 'network' && !format) return null;
  const label = String(raw.label == null ? '' : raw.label).replace(/\s+/g, ' ').trim().slice(0, 200);
  const lang = String(raw.lang == null ? '' : raw.lang).trim().toLowerCase().slice(0, 35);
  const kindRaw = String(raw.kind == null ? '' : raw.kind).trim().toLowerCase().slice(0, 32);
  const kind = kindRaw || (source === 'track' ? 'subtitles' : '');
  return { url: url, label: label, lang: lang, kind: kind, format: format, source: source };
}

// 按稳定 key 去重（保留首次出现顺序）
function mbSubtitleDedup(items) {
  const list = Array.isArray(items) ? items : [];
  const seen = new Map();
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it) continue;
    const k = mbSubtitleKey(it);
    if (!seen.has(k)) seen.set(k, it);
  }
  return Array.from(seen.values());
}

// 生成快照：去重后的列表 + 排序后的 key 串（与顺序无关，只反映集合是否变化）
function mbSubtitleSnapshotOf(items) {
  const tracks = mbSubtitleDedup(items);
  const keys = tracks.map(mbSubtitleKey).sort();
  return { tracks: tracks, snapshot: keys.join('\u0001') };
}

// 对比上次快照与本次条目：changed 为 true 才需要上报，避免刷屏
function mbSubtitleDiff(prevSnapshot, items) {
  const next = mbSubtitleSnapshotOf(items);
  return {
    changed: next.snapshot !== String(prevSnapshot == null ? '' : prevSnapshot),
    tracks: next.tracks,
    snapshot: next.snapshot
  };
}


/**
 * webview 内部注入脚本（最小权限）。
 * 行为：页面内「可导航链接」的左键 / 中键 / Ctrl+左键点击，一律在新建标签页打开；
 * 但左键点击若已被页面脚本接管（preventDefault：登录弹窗、下拉菜单、SPA 跳转等），
 * 则尊重页面行为，不拦截；同页锚点、javascript:、mailto: 等保持原生行为。
 * 额外能力：探测页面内 <video>，右键提供「下载视频」，并把视频源（含 HLS 的 .m3u8）
 * 上报给外壳，由主进程下载为 MP4。
 *
 * 【实现注意】
 * 1) 判定元素时不用 `el instanceof HTMLAnchorElement` / `HTMLVideoElement`。webview 以
 *    contextIsolation=true 运行，预加载处于「隔离世界」，跨世界的构造函数身份比较依赖
 *    Electron/Chromium 的具体实现（实测 31.7.7 可用，但该写法本身脆弱、不同版本或沙箱
 *    配置下不可靠）。这里统一改用 nodeType + tagName 字符串判定，不依赖构造函数身份。
 * 2) 不在这里改写 `window.open`。contextIsolation 下预加载的 window 与页面 window 不同，
 *    改写它并不能拦截页面发起的弹窗。页面 window.open / target="_blank" 统一由主进程
 *    setWindowOpenHandler 接管并转发为「新标签打开」（见 main.js），这里不再重复处理。
 * 3) 右键下载视频不能只认「事件路径上有没有 VIDEO」：播放器普遍在 <video> 上盖了封面 /
 *    遮罩 / 自绘控制条，右键命中的是覆盖层。故未在路径中命中时，回退到按坐标的几何判定
 *    （videoAtPoint），穿透覆盖层找到光标所在的 <video>。
 * 4) 还需穿透**同源 iframe**：很多站点的播放器跑在 iframe 里（本站 allappy.com 即如此），
 *    而 contextmenu 不会跨 frame 冒泡——只挂主文档的话，探测与右键都会静默失效。
 *    这里对同源 iframe 递归收集文档（accessibleDocuments），把监听器装进子文档，
 *    并把视频扫描与 performance 的 m3u8 捕获一并延伸过去。跨域 iframe 无法访问，
 *    维持既有边界（不为此放宽主进程的 nodeIntegrationInSubFrames）。
 */

// 跨世界安全地定位事件路径上的第一个可用链接元素。
function findAnchor(path) {
  if (!path) return null;
  for (let i = 0; i < path.length; i++) {
    const el = path[i];
    if (!el || el.nodeType !== 1) continue; // 只要元素节点
    if (el.tagName === 'A' && hrefOfAnchor(el)) return el;
  }
  return null;
}

// 从一个 <a> 元素里取出可用的绝对 http(s) 链接。
// 知乎等信息流卡片常见三种形态，单靠 a.href 会漏掉后两种：
//   1) <a href="/question/123">…</a>          —— 标准 href
//   2) <a href="javascript:;" data-href="…"> —— href 占位，真实地址在 data-*
//   3) <a data-url="…">…</a>                  —— 无 href，靠 JS 事件跳转
// 这里按顺序尝试，并用 shouldOpenNewTab 过滤掉锚点/非 web 协议。
function hrefOfAnchor(a) {
  if (!a || a.nodeType !== 1 || a.tagName !== 'A') return '';
  let attrs;
  try {
    attrs = ['href', 'data-href', 'data-url', 'data-link', 'data-target-url']
      .map((n) => a.getAttribute && a.getAttribute(n));
  } catch (_) {
    attrs = [];
  }
  for (const raw of attrs) {
    if (!raw) continue;
    const s = String(raw).trim();
    if (!s || s === '#' || /^(javascript:|about:|tel:|mailto:)/i.test(s)) continue;
    try {
      const u = new URL(s, location.href);
      if (!/^https?:$/i.test(u.protocol)) continue;
      if (!shouldOpenNewTab(u.href)) continue;
      return u.href;
    } catch (_) {
      /* 非法 href，试下一个属性 */
    }
  }
  return '';
}

// 判断一个 href 是否应在「新标签页」打开
function shouldOpenNewTab(href) {
  if (!href) return false;
  let u;
  try {
    u = new URL(href, location.href);
  } catch (_) {
    return false;
  }
  // 仅允许 web 类协议走新标签
  if (!/^(https?:|about:|file:)$/i.test(u.protocol)) return false;
  // 同页锚点（仅 hash 不同）不新开标签，保留页面内滚动
  if (
    u.host === location.host &&
    u.pathname === location.pathname &&
    u.search === location.search &&
    u.hash !== location.hash
  ) {
    return false;
  }
  return true;
}

// 点击链接后会由宿主新建 webview 打开，这不是浏览器原生导航，宿主不知道来源页；
// 不补 Referer 的话，新标签的首个请求是「裸导航」——微博图片 CDN（wx*.sinaimg.cn）
// 会把「像浏览器但没有 Referer」的请求判成盗链，直接返回 403 Forbidden（nginx），
// 而 Edge 原生点击自带 Referer 所以正常。
// 按页面声明（rel=noreferrer / referrerpolicy / <meta name="referrer">）
// 算出这次点击该带的 Referer；返回空串表示不带。
// 默认策略与 Chromium 一致（strict-origin-when-cross-origin）：跨域只给 origin。
function linkReferrer(a, targetUrl) {
  try {
    const rel = String((a && a.getAttribute && a.getAttribute('rel')) || '').toLowerCase();
    if (/(^|\s)noreferrer(\s|$)/.test(rel)) return '';
    let policy = String((a && a.getAttribute && a.getAttribute('referrerpolicy')) || '').toLowerCase();
    if (!policy) {
      const meta = document.querySelector('meta[name="referrer"]');
      policy = meta ? String(meta.getAttribute('content') || '').toLowerCase() : '';
    }
    if (!policy) policy = 'strict-origin-when-cross-origin';
    if (policy === 'no-referrer') return '';

    const page = new URL(location.href);
    // 只对 http(s) 页面给 Referer；file:// 等页面的 origin 是 "null"，传过去没有意义。
    if (!/^https?:$/.test(page.protocol)) return '';
    const u = targetUrl ? new URL(targetUrl, location.href) : null;
    const same = !!(u && page.protocol === u.protocol && page.host === u.host);
    const downgrade = page.protocol === 'https:' && !!(u && u.protocol === 'http:'); // https → http
    switch (policy) {
      case 'same-origin':
        return same ? page.href : '';
      case 'strict-origin':
        return downgrade ? '' : page.origin;
      case 'strict-origin-when-cross-origin':
        return downgrade ? '' : (same ? page.href : page.origin);
      case 'origin':
        return page.origin;
      case 'origin-when-cross-origin':
        return same ? page.href : page.origin;
      case 'no-referrer-when-downgrade':
        return downgrade ? '' : page.href;
      case 'unsafe-url':
        return page.href;
      default:
        return downgrade ? '' : (same ? page.href : page.origin);
    }
  } catch (_) {
    return '';
  }
}

function emitNewWindow(url, details = {}) {
  if (!url) return;
  ipcRenderer.sendToHost('mb-new-window', {
    url,
    referrer: details.referrer || '',
    details
  });
}

// 从当前选区反查其所在链接的 URL。
// 与 findAnchor(e.composedPath()) 的区别：findAnchor 看的是「右键落点」所在的 <a>；
// 用户拖选一段文字时落点未必在链接上（比如从标题文字中间拖到末尾），
// 而「选中文字的 URL」要看选区自身落在哪个 <a> 里。
// 取 range 的起止节点与公共祖先，逐个向上找最近且带 href 的 <a>。
function findAnchorInSelection(sel) {
  if (!sel || typeof sel.getRangeAt !== 'function' || sel.rangeCount === 0) return null;
  let range;
  try {
    range = sel.getRangeAt(0);
  } catch (_) {
    return null;
  }
  if (sel.isCollapsed) return null;
  const nodes = [range.startContainer, range.endContainer, range.commonAncestorContainer];
  // 第一优先：从选区起止节点 / 公共祖先向上找带可用链接的 <a>
  for (const node of nodes) {
    if (!node) continue;
    let el = node.nodeType === 1 ? node : node.parentElement;
    while (el) {
      if (el.tagName === 'A' && hrefOfAnchor(el)) return el;
      el = el.parentElement;
    }
  }
  // 兜底：很多信息流卡片是「整卡可点」或标题用 JS 跳转——选区文字所在元素下
  // 没有可用 <a>，但同一内容卡片里有指向原文的链接。按「锚文本与选区文字重叠」
  // 优先匹配，避免误取到导航/头像等无关链接。
  let selText = '';
  try {
    selText = sel.toString().replace(/\s+/g, ' ').trim();
  } catch (_) {
    /* ignore */
  }
  let box = range.commonAncestorContainer;
  box = box && box.nodeType === 1 ? box : box && box.parentElement;
  let hops = 0;
  // 绝不遍历到 body/html：否则会把整页第一个链接误当成这段文字的来源。
  while (box && hops < 5 && box !== document.body && box !== document.documentElement) {
    if (typeof box.querySelectorAll === 'function') {
      const anchors = [];
      const all = box.querySelectorAll('a');
      for (const a of all) {
        if (hrefOfAnchor(a)) anchors.push(a);
      }
      // 优先：锚文本与选区互相包含 / 共享足够长的子串（>= 8 字）
      if (selText) {
        for (const a of anchors) {
          const aText = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (aText && (aText.indexOf(selText) >= 0 || selText.indexOf(aText) >= 0)) return a;
          if (aText.length >= 8 && selText.length >= 8 && selText.indexOf(aText.slice(0, 8)) >= 0) return a;
        }
        // 次选：内容卡片里恰好只有一个有效链接（常见于空文本覆盖层 <a>），
        // 视为该卡片的来源；多链接时不猜，避免误取导航/头像链接。
        if (anchors.length === 1) return anchors[0];
      }
    }
    box = box.parentElement;
    hops++;
  }
  return null;
}

// 选中文字所在链接的绝对 URL（无则空串）。
function selectionLinkUrl(sel) {
  const a = findAnchorInSelection(sel);
  if (!a) return '';
  return hrefOfAnchor(a);
}

// 判断橡皮擦是否正在页面主世界工作。
// 橡皮擦开启时会在 <html> 上挂 data-mb-eraser="1"（见 element-eraser.js）。
// 这是主世界 ↔ 隔离世界之间最简单可靠的通信方式：不用跨世界直接调用函数，
// 只看 DOM 属性，任何一方都能随时读到。
function isEraserActive() {
  try {
    const el = document.documentElement;
    return !!(el && el.getAttribute('data-mb-eraser') === '1');
  } catch (_) {
    return false;
  }
}

// 1. 左键点击未被页面脚本接管的可导航链接 → 新标签
//
// 【为什么挂在 window 冒泡阶段、且必须检查 e.defaultPrevented】
// 有的站点把 <a> 当按钮用：点击由页面脚本处理（打开登录弹窗 / 展开菜单 / SPA 路由），
// 锚上的 href 只是占位（例如链家首页登录按钮是未渲染的模板 "<%=data.loginUrl%>"）。
// 若在捕获阶段就 preventDefault + stopPropagation，页面脚本永远收不到这次点击，
// 外壳会拿占位 href 去新标签里打开，站点只回一个 400。
// 冒泡到 window 时页面自己的处理器（元素 / body / document 上的）都已执行完：
//  - 页面调用了 preventDefault（或 return false）→ 说明它接管了这次点击，本处理器让路；
//  - 页面 stopPropagation 且未 preventDefault → 事件到不了这里，按原生行为在当页导航；
//  - 无人处理 → 仍按外壳习惯在新标签打开。
window.addEventListener(
  'click',
  (e) => {
    if (e.button !== 0) return; // 只处理左键
    // 橡皮擦工作期间让路：此时点击是「删除这个元素」而不是「打开这个链接」。
    if (isEraserActive()) return;
    // 页面脚本已经处理了这次点击（登录弹窗、下拉菜单、SPA 跳转……），尊重页面行为。
    if (e.defaultPrevented) return;
    const a = findAnchor(e.composedPath());
    if (!a) return;
    const href = a.href;
    if (!href || !shouldOpenNewTab(href)) return;
    e.preventDefault();
    emitNewWindow(href, { via: 'click', target: a.getAttribute('target'), referrer: linkReferrer(a, href) });
  },
  false
);

// 2. 中键点击链接 → 新标签（浏览器习惯，且阻止默认的「特殊粘贴」行为）
document.addEventListener(
  'mousedown',
  (e) => {
    if (e.button !== 1) return;
    const a = findAnchor(e.composedPath());
    if (!a) return;
    const href = a.href;
    if (!href || !shouldOpenNewTab(href)) return;
    e.preventDefault();
    e.stopPropagation();
    emitNewWindow(href, { via: 'mousedown-middle', referrer: linkReferrer(a, href) });
  },
  true
);

// 3. Ctrl/⌘ + 左键 也走新标签（与普通浏览器一致）
document.addEventListener(
  'click',
  (e) => {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    // 橡皮擦工作期间让路（理由同第1 项）
    if (isEraserActive()) return;
    const a = findAnchor(e.composedPath());
    if (!a) return;
    const href = a.href;
    if (!href || !shouldOpenNewTab(href)) return;
    e.preventDefault();
    e.stopPropagation();
    emitNewWindow(href, { via: 'ctrl-click', referrer: linkReferrer(a, href) });
  },
  true
);

// 4. 右键菜单：视频优先提供「下载」；否则把链接信息/坐标发送给外壳渲染。
//    注意：本处理器会被挂到「每个可访问文档」上（含同源 iframe），因为 contextmenu
//    不会跨 frame 冒泡——播放器在 iframe 内时，主文档上的监听器根本收不到事件。
function onContextMenu(e) {
  try {
    // 右键拖动被判定为手势后，紧随其后的那一次 contextmenu 要吞掉（一次性标志 + 时间戳 + 坐标校验）；
    // 普通右键（没拖出手势）不会 arm 这个标志，仍走原来的右键菜单分支。
    if (mbGestureTakeContextMenuSuppress(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    onContextMenuInner(e);
  } catch (err) {
    // 【为什么要包 try/catch】
    // 这个处理器里任何一个环节抛异常（页面结构异常、某个 DOM API 在特定
    // 状态下抛错……），后果是**整个右键菜单静默失效**：
    // 既不会发 mb-video-context-menu，也不会发 mb-context-menu，
    // 用户右键后什么反应都没有，且完全没有线索可查。
    // 这里把错误回传给宿主（宿主会记日志），便于定位；
    // 同时不调用 preventDefault，让浏览器退回原生右键菜单，用户至少还有东西可用。
    try {
      ipcRenderer.sendToHost('mb-page-handler-error', {
        handler: 'onContextMenu',
        message: err && err.message ? err.message : String(err),
        stack: err && err.stack ? String(err.stack) : '',
      });
    } catch (_) {
      /* ignore */
    }
  }
}

function onContextMenuInner(e) {
  // 事件发生在哪个文档（本处理器会被挂到主文档与各同源 iframe 文档上）
  const evtDoc =
    e.currentTarget && e.currentTarget.nodeType === 9
      ? e.currentTarget
      : (e.target && e.target.ownerDocument) || document;
  // 优先取事件路径上的 <video>；未命中则按坐标做几何回退——真实播放器几乎都在
  // <video> 上盖了一层（封面 poster / 渐变遮罩 / 自绘控制条 / 弹幕层），此时
  // composedPath 里没有 VIDEO，只靠路径判定会静默失效（右键毫无反应）。
  const videoEl =
    det.findVideoInPath(e.composedPath()) || videoAtPoint(e.clientX, e.clientY, evtDoc);
  if (videoEl) {
    const sources = sourcesOfVideoElement(videoEl);
    ipcRenderer.sendToHost('mb-video-context-menu', {
      x: e.clientX,
      y: e.clientY,
      // 坐标换算用（宿主菜单要按宿主坐标系定位）
      dpr: window.devicePixelRatio || 1,
      sources,
      playing: videoEl.paused === false, // 用于提示「正在播放」，不影响下载源选择
      // 标题取「视频元素周围的文字」，而不是页面标题（页面标题常常只是网站名）
      title: smartVideoTitle(videoEl),
      pageUrl: docBaseUrl(videoEl.ownerDocument)
    });
    e.preventDefault();
    return;
  }
  const a = findAnchor(e.composedPath());
  let link = null;
  if (a) {
    const url = hrefOfAnchor(a);
    if (url) {
      link = { url, text: (a.textContent || '').trim().slice(0, 80) };
    }
  }
  let selection = '';
  let selectionUrl = '';
  try {
    const sel = window.getSelection && window.getSelection();
    // 选中文字要用于「收藏为 JSON」，不能再截到 200 字；上限与主进程 MAX_TEXT_LEN 对齐。
    selection = sel ? sel.toString().slice(0, 200000) : '';
    // 选中文字所在链接（如信息流里的文章标题），供智能体上下文标注来源。
    selectionUrl = selectionLinkUrl(sel);
  } catch (_) {
    selection = '';
    selectionUrl = '';
  }
  // 本地文档选区：带上文本锚点，供「在智能体中解释」问答事后定位回原文。
  // 普通网页不序列化（锚点离开页面即失效，也避免大页面右键时多一次全文扫描）。
  let anchor = null;
  if (selection && String(selection).trim()) {
    try {
      const localDoc = /^mb-view:$/i.test(location.protocol) || /^file:$/i.test(location.protocol);
      if (localDoc) anchor = anDom.anSerializeSelection(document.body) || anPendingAnchor || null;
    } catch (_) { anchor = anPendingAnchor || null; }
  }
  ipcRenderer.sendToHost('mb-context-menu', {
    x: e.clientX,
    y: e.clientY,
    // guest 的 CSS 像素 ≠ 宿主像素（页面被 setZoomLevel 放大过时）
    // 宿主靠这个 dpr 把坐标换算回宿主坐标系，见 guest-coords.js。
    dpr: window.devicePixelRatio || 1,
    link,
    selection,
    selectionUrl,
    anchor,
    // 页面来源信息随右键一起带给外壳，收藏时写进 JSON 便于日后辨认出处
    pageUrl: (typeof location !== 'undefined' && location.href) || '',
    pageTitle: (typeof document !== 'undefined' && document.title) || ''
  });
  e.preventDefault();
}

// ---------- 智能标题：从视频元素周围的文字提炼下载文件名 ----------
//
// 需求：下载文件名原先取页面标题，而不少站点的页面标题就是网站名（甚至干脆没有），
// 于是同一站点下的所有视频都存成同一个名字（文件名看不出是哪个视频）。
// 这里改为采集「视频元素周边文字」作为标题候选，由 det.pickSmartTitle 统一清洗与
// 择优 —— 择优规则是纯逻辑（video-detect.js），可在 Node 里单测；本文件只负责
// 「把候选找出来」。
//
// 采集顺序（越靠前越具体，权重由 det.TITLE_SCORE 给出）：
//   ① <video> 自身的 title / aria-label / data-*
//   ② 沿祖先向上找：容器内的标题元素（h1~h6）、容器自身 title、class 带 title 的元素
//   ③ 同源 iframe 里的播放器：标题常在父页面，顺带看一眼
//   ④ 页面级 meta（og:title / twitter:title）
//   ⑤ 页面标题 → ⑥ 域名（最终兜底）

// <video> 自身可能带的标题属性
const TITLE_OWN_ATTRS = ['title', 'data-title', 'data-video-title', 'data-name', 'aria-label'];

// 页面级 meta：按优先级排列
const TITLE_META_NAMES = ['og:title', 'twitter:title', 'title'];

// 取元素属性文本（安全包装：跨世界 DOM 访问可能抛错）
function attrTextOf(el, name) {
  if (!el) return '';
  try {
    return det.normalizeTitleText(el.getAttribute(name) || '');
  } catch (_) {
    return '';
  }
}

// 元素的原始文字（不做时长剔除等清洗）：判断「是否以相对时间开头」必须用原文
function rawTextOf(el) {
  if (!el) return '';
  try {
    return det.normalizeTitleText(el.textContent || '');
  } catch (_) {
    return '';
  }
}

// 元素父容器的文字（判断是否处于「作者 + 时间」的署名栏）
function parentTextOf(el) {
  if (!el) return '';
  try {
    const p = el.parentElement;
    return p ? det.normalizeTitleText(p.textContent || '') : '';
  } catch (_) {
    return '';
  }
}

// 播放器自己的 UI 文字（控件、菜单、弹窗）永远不是标题：
// 微博的 vjs-control-text / wbpv-menu-* 全是这类，抽出来是「播放视频」「当前时间」
// 这种毫无信息量的东西。videoRoot = 播放器根元素（video 的父节点）。
function isInsidePlayer(el, videoRoot) {
  if (!el || !videoRoot) return false;
  try {
    return videoRoot.contains(el);
  } catch (_) {
    return false;
  }
}

// 视频附近的描述/正文文本：社交站点（微博等）没有真正的标题元素，
// 视频的说明文字就在播放器旁边。返回「像标题」的部分（首句，最多 40 字）。
function descriptionCandidate(container, videoRoot, videoEl) {
  let nodes = null;
  try {
    nodes = container.querySelectorAll(
      '[class*="desc"], [class*="caption"], [class*="summary"], [class*="intro"], [class*="abstract"], [class*="content"], [class*="text"]'
    );
  } catch (_) {
    return '';
  }
  if (!nodes || !nodes.length) return '';
  let best = '';
  let bestEl = null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.nodeType !== 1) continue;
    // 注意：这里**不能**排除播放器内部的元素 —— 微博视频页的文案就显示在
    // 播放器浮层里。播放器的控件文字靠下面的 class 规则排除（control/menu/dialog…）。
    let cls = '';
    try {
      cls = (typeof n.className === 'string' ? n.className : '') + ' ' + (n.id || '');
    } catch (_) {
      cls = '';
    }
    // 排除播放器控件 / 按钮 / 图标等 UI 元素
    // （微博的 vjs-control-text 就是这类，否则会抽出「正在加载 视频播放器。」）
    if (/control|btn|button|label|icon|menu|toolbar|player|count|time|meta|tag|dialog|modal|tip|tooltip|hint|alert|toast/i.test(cls)) continue;
    // 隐藏的面板里的文字不是标题（见 elVisible 注释里的真实案例）
    if (!elVisible(n)) continue;
    // 不在视频所在那一列的（侧栏等）不算标题
    if (!horizontallyAligned(n, videoEl)) continue;
    const t = rawTextOf(n);
    const len = t.length;
    if (len < 20 || len > 400) continue;
    if (!bestEl || len > best.length) {
      best = t;
      bestEl = n;
    }
  }
  if (!best) return null;
  return { text: det.titleFromDescription(best, 40), el: bestEl };
}

// 取元素文本并剔除噪声（<time> / 时长 / 徽标）
function cleanTextOf(el, max) {
  if (!el) return '';
  let node = el;
  try {
    // 克隆一份再剔除噪声，避免改动页面真实 DOM
    node = el.cloneNode(true);
    const junk = node.querySelectorAll('time, [class*="time" i], [class*="duration" i], [class*="badge" i]');
    for (let i = 0; i < junk.length; i++) {
      const j = junk[i];
      if (j && j.parentNode) j.parentNode.removeChild(j);
    }
  } catch (_) {
    node = el;
  }
  let t = '';
  try {
    t = node.textContent || '';
  } catch (_) {
    t = '';
  }
  return det.normalizeTitleText(t).slice(0, max || 120);
}

// 元素是否位于站点框架区（导航/页眉/页脚/侧栏）——那里的文字不是视频标题
function inSiteChrome(el) {
  let node = el;
  let depth = 0;
  while (node && node.nodeType === 1 && depth < 12) {
    const tag = node.tagName;
    if (tag === 'NAV' || tag === 'HEADER' || tag === 'FOOTER' || tag === 'ASIDE') return true;
    node = node.parentElement;
    depth++;
  }
  return false;
}

// 元素是否「看得见」：隐藏的播放器面板里的文字不能当标题。
// 真实站点实测（微博首页）：video.js 的字幕设置弹窗里有一个 <select>，
// 它的 <option> 文字（White/Black/Red/Green/Blue/Yellow/Magenta）拼起来是
// 「ColorWhiteBlackRedGreenBlueYellowMagenta」——那串类名就是这么变成文件名的。
// display:none 的元素宽高都是 0，先用矩形快速筛掉。
function elVisible(el) {
  if (!el) return false;
  try {
    if (el.isConnected === false) return false;
    const r = el.getBoundingClientRect();
    if (!r || (r.width <= 0 && r.height <= 0)) return false;
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    if (view && typeof view.getComputedStyle === 'function') {
      const cs = view.getComputedStyle(el);
      if (cs) {
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
        if (parseFloat(cs.opacity || '1') === 0) return false;
      }
    }
    return true;
  } catch (_) {
    return true; // 判断不了时保守放行
  }
}

// 候选元素与视频的「最近公共祖先」离视频有多远（层数）。
// 数值越小说明这个候选离视频越近、越可能是视频自己的标题。
// 真实站点实测（微博首页信息流）：
//   本帖正文 → 8；旁边帖子的正文 → 13。用它给候选打分，
//   本帖的正文自然赢过别的帖子的正文。
function caDepthFromVideo(el, videoEl) {
  if (!el || !videoEl) return 40;
  const chain = [];
  let n = el;
  let guard = 0;
  while (n && n.nodeType === 1 && guard++ < 60) {
    chain.push(n);
    n = n.parentElement;
  }
  let d = 0;
  n = videoEl;
  guard = 0;
  while (n && n.nodeType === 1 && guard++ < 60) {
    if (chain.indexOf(n) >= 0) return d;
    n = n.parentElement;
    d++;
  }
  return 40;
}

// 视频是不是「挂在页面根上的悬浮播放器」（微博右下角那个迷你播放器）。
// 判据：往上走 4 层就到了 BODY —— 说明这个视频挂在页面根上，
// 周围没有任何「属于它的文字」，取到的只会是同页别处的标题
// （微博左侧导航的 <h3>自定义分组</h3>）。这种直接用页面级标题。
//
// 注意不能用 position:fixed 来判：微博移动页的视频也放在 fixed 的
// 浮层里（.mwb-layer），那样会把正常页面里的视频也误判掉。
function isFloatingPageVideo(videoEl) {
  let node = videoEl;
  let guard = 0;
  while (node && node.nodeType === 1 && guard++ < 5) {
    const tag = node.tagName;
    if (tag === 'BODY' || tag === 'HTML') return true;
    node = node.parentElement;
  }
  return false;
}

// 候选元素与视频是否「横向对齐」：完全不在视频所在那一列里（侧栏）的文字不是标题。
//
// 【真实站点实测】微博首页左侧导航里的 <h3>自定义分组</h3>：
// 它在文档顺序上排在视频前面，于是被当成了视频的标题，下载出「自定义分组.mp4」。
// 但它在左栏，视频在中间的内容栏，两者横向完全不重叠 —— 这就是判据。
//
// 判据要留一点容差：宽的标题元素（比如 Wikimedia 文件页横跨内容区的 h1）
// 本身就能覆盖视频所在的列；但容差不能大（40px 会把只差 24px 的两列
// 当成同一列），实测 8px 足够。
function horizontallyAligned(el, videoEl) {
  if (!el || !videoEl) return true;
  try {
    const a = el.getBoundingClientRect();
    const b = videoEl.getBoundingClientRect();
    if (!a || !b) return true;
    // 视频还没布局出来（信息流里的懒加载视频）就判不了，放行
    if (b.width <= 0 || b.height <= 0) return true;
    const tol = 8;
    return a.left <= b.right + tol && a.right + tol >= b.left;
  } catch (_) {
    return true;
  }
}

// 候选元素是否与视频「同块」：它的祖先里必须有一个（6 层以内）包含这个视频。
//
// 【为什么需要】微博首页左侧导航里有个 <h3>自定义分组</h3>，它在文档顺序上排在
// 视频前面，于是被当成了视频的标题（实测下载出「自定义分组.mp4」）。
// 但它跟视频根本不在同一个区块里 —— 它的祖先没有一个包含视频。
// 反例（不能误伤）：
//   Wikimedia 文件页 h1 → 2 层祖先就包含视频；
//   B 站视频页 h1 → 4 层祖先包含视频。
function sameBlockWithVideo(el, videoEl) {
  if (!el || !videoEl) return false;
  let node = el;
  let level = 0;
  while (node && node.nodeType === 1 && level < 6) {
    try {
      if (node.contains && node.contains(videoEl)) return true;
    } catch (_) {
      /* ignore */
    }
    node = node.parentElement;
    level++;
  }
  return false;
}

// 容器内离视频最近的标题元素（h1~h6）。
// 返回 { el, relation }：relation = 'before'（在视频之前）/ 'after'（在视频之后）。
// 「之后」的标题多半属于别的区块（真实站点实测：Wikimedia 文件页播放器下方的
// <h2>Captions</h2> 是字幕区标题，不是视频名），所以要区分开、权重压低。
function nearestHeadingEl(container, videoEl) {
  if (!container || !videoEl) return null;
  let heads = null;
  try {
    heads = container.querySelectorAll('h1,h2,h3,h4,h5,h6');
  } catch (_) {
    return null;
  }
  if (!heads || !heads.length) return null;
  let before = null;
  let after = null;
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    if (!h || h.nodeType !== 1) continue;
    let pos = 0;
    try {
      pos = h.compareDocumentPosition(videoEl);
    } catch (_) {
      pos = 0;
    }
    // DOCUMENT_POSITION_FOLLOWING(4)：video 在 h 之后 → h 在视频之前
    // DOCUMENT_POSITION_PRECEDING(2)：video 在 h 之前 → h 在视频之后
    if (pos & 4) before = h;
    else if (pos & 2 && !after) after = h;
  }
  if (before) return { el: before, relation: 'before' };
  if (after) return { el: after, relation: 'after' };
  return null;
}

// 容器内 class 名带 title/name 的元素里的文字（取最内层那个）
function classTitleText(container, videoEl, videoRoot) {
  let nodes = null;
  try {
    nodes = container.querySelectorAll(
      '[class*="title"], [class*="Title"], [class*="name"], [class*="Name"], [class*="heading"], [class*="subject"]'
    );
  } catch (_) {
    return '';
  }
  if (!nodes || !nodes.length) return '';
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.nodeType !== 1) continue;
    if (isInsidePlayer(n, videoRoot)) continue;
    if (!elVisible(n)) continue;
    if (!sameBlockWithVideo(n, videoEl)) continue;
    let cls = '';
    try {
      cls = (typeof n.className === 'string' ? n.className : '') + ' ' + (n.id || '');
    } catch (_) {
      cls = '';
    }
    // 排除「下一个视频 / 推荐视频 / 相关推荐」这类**别的视频**的标题元素
    // （真实站点实测微博视频页的 wbpv-next-video-name 是「下一个视频」的作者名）
    if (/next|prev|recommend|related|others|similar|more/i.test(cls)) continue;
    try {
      if (videoEl && n.contains(videoEl)) continue; // 这个元素把视频包住了
    } catch (_) {
      /* ignore */
    }
    let inner = null;
    try {
      inner = n.querySelector('[class*="title"], [class*="Title"], [class*="name"], [class*="Name"]');
    } catch (_) {
      inner = null;
    }
    if (inner) continue; // 外层容器，往里找更内层的
    const t = cleanTextOf(n, 100);
    if (t && t.length >= 2) return { text: t, el: n };
  }
  return null;
}

// 取 meta 的 content
function metaContentOf(doc, names) {
  if (!doc) return '';
  const list = Array.isArray(names) ? names : [names];
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    let el = null;
    try {
      el = doc.querySelector('meta[property="' + n + '"], meta[name="' + n + '"]');
    } catch (_) {
      el = null;
    }
    if (!el) continue;
    const c = det.normalizeTitleText(el.getAttribute('content') || '');
    if (c) return c;
  }
  return '';
}

// 文档的 host
function docHost(doc) {
  try {
    return doc && doc.location ? String(doc.location.host || '') : '';
  } catch (_) {
    return '';
  }
}

// 页面自报的站点名（og:site_name），用于识别「这个候选只是网站名」
function siteNameOf(doc) {
  return metaContentOf(doc, ['og:site_name']).slice(0, 40);
}

// 采集视频元素周边的标题候选
function videoTitleCandidates(videoEl) {
  const cands = [];
  if (!videoEl || videoEl.nodeType !== 1) return cands;
  const doc = videoEl.ownerDocument;
  if (!doc) return cands;

  // ① <video> 自身的标题属性
  for (let i = 0; i < TITLE_OWN_ATTRS.length; i++) {
    const t = attrTextOf(videoEl, TITLE_OWN_ATTRS[i]);
    if (t) cands.push({ text: t, source: 'elementAttr', score: det.TITLE_SCORE.elementAttr });
  }

  // ② 沿祖先向上找「周边文字」：越近的权重越高
  // 深度上限 12：真实站点里 <h1> 往往在好几层之外
  // （Wikimedia 文件页：video → span → div#file → div#mw-content-text →
  //   div#bodyContent → div#content 才够到 h1），8 层不够。
  // 播放器根元素：它内部的文字都是播放器 UI（控件、菜单、弹窗），不是标题
  const videoRoot = videoEl.parentElement || null;
  let node = videoEl.parentElement;
  let depth = 1;
  while (node && depth <= 12) {
    if (node.tagName === 'HTML') break;
    if (!inSiteChrome(node)) {
      const ca = attrTextOf(node, 'title') || attrTextOf(node, 'aria-label');
      if (ca) {
        cands.push({
          text: ca,
          source: 'containerAttr',
          score: det.TITLE_SCORE.containerAttr - depth * 2
        });
      }
      const h = nearestHeadingEl(node, videoEl);
      // 必须与视频同块：否则会取到别的区块的标题（微博左侧导航的 <h3>自定义分组</h3>）
      if (h && sameBlockWithVideo(h.el, videoEl) && horizontallyAligned(h.el, videoEl)) {
        const raw = rawTextOf(h.el);
        const ht = cleanTextOf(h.el, 120);
        // 「1分钟前 来自 华为Mate XT 非凡大师」这类是发布元数据，不是标题 → 直接丢
        if (ht && !det.isRelativeTimeText(raw)) {
          let score;
          // 距离用「最近公共祖先离视频有多远」：同一个区块里的标题才拿得到高分，
          // 别的区块（微博左侧导航、信息流里别的帖子）的标题分数自然低下去
          const hDist = Math.max(depth, caDepthFromVideo(h.el, videoEl));
          if (h.relation === 'before') {
            score = det.TITLE_SCORE.heading - hDist * 3;
            // 短标题 + 父容器里有相对时间 → 是「作者名 + 时间」的署名栏，不是视频名
            // （真实站点实测：微博博文页的 <h3> 是博主昵称）
            if (ht.length <= 6 && det.containsRelativeTime(parentTextOf(h.el))) {
              score = det.TITLE_SCORE.headingByline;
            }
          } else {
            score = det.TITLE_SCORE.headingAfter - hDist * 2;
          }
          cands.push({ text: ht, source: 'heading', score: score });
        }
      }
      // 描述/正文文本：社交站点的视频说明就在播放器旁边
      if (depth <= 10) {
        const dt = descriptionCandidate(node, videoRoot, videoEl);
        if (dt) {
          cands.push({
            text: dt.text,
            source: 'desc',
            score: det.TITLE_SCORE.desc - Math.max(depth, caDepthFromVideo(dt.el, videoEl))
          });
        }
      }
      // class 带 title/name 的元素：只看最近两层，避免抓到页面别处的标题
      if (depth <= 6) {
        const ct = classTitleText(node, videoEl, videoRoot);
        if (ct) {
          cands.push({
            text: ct.text,
            source: 'classTitle',
            score: det.TITLE_SCORE.classTitle - Math.max(depth, caDepthFromVideo(ct.el, videoEl)) * 2
          });
        }
      }
    }
    node = node.parentElement;
    depth++;
  }

  // ③ 同源 iframe 里的播放器：标题常在父页面（iframe 外面）
  parentDocTitleCandidates(videoEl, cands);

  // ④ 页面级 meta（og:title 等）
  const meta = metaContentOf(doc, TITLE_META_NAMES);
  if (meta) cands.push({ text: meta, source: 'metaOg', score: det.TITLE_SCORE.metaOg });

  // ⑤ 页面标题（站点后缀会在择优时剥掉）
  const dt = det.normalizeTitleText(doc.title || '');
  if (dt) cands.push({ text: dt, source: 'docTitle', score: det.TITLE_SCORE.docTitle });

  // ⑥ 域名（最终兜底）
  const host = docHost(doc);
  if (host) cands.push({ text: host, source: 'host', score: det.TITLE_SCORE.host });

  return cands;
}

// 同源 iframe 里的播放器：标题常在父页面，父页面同样可访问时顺带看一眼
function parentDocTitleCandidates(videoEl, cands) {
  const doc = videoEl && videoEl.ownerDocument;
  if (!doc) return;
  let frame = null;
  try {
    const win = doc.defaultView;
    frame = win && win.frameElement ? win.frameElement : null;
  } catch (_) {
    frame = null;
  }
  if (!frame || frame.nodeType !== 1) return;
  let pdoc = null;
  try {
    pdoc = frame.ownerDocument;
  } catch (_) {
    pdoc = null;
  }
  if (!pdoc) return;
  const h = nearestHeadingEl(pdoc.body || pdoc.documentElement, frame);
  if (h && h.el) {
    // nearestHeadingEl 现在返回 { el, relation }，这里要用 h.el（拿错会得到 "[object Object]"）
    const ht = cleanTextOf(h.el, 120);
    if (ht) cands.push({ text: ht, source: 'heading', score: det.TITLE_SCORE.heading - 26 });
  }
  const meta = metaContentOf(pdoc, TITLE_META_NAMES);
  if (meta) cands.push({ text: meta, source: 'metaOg', score: det.TITLE_SCORE.metaOg - 12 });
}

// 视频的最终标题：周边文字优先，页面标题 / 域名兜底。
// 缓存一下：同一页面的扫描每 2 秒一次，不缓存会反复遍历 DOM。
const videoTitleCache = new WeakMap();

function smartVideoTitle(videoEl) {
  const doc = videoEl && videoEl.ownerDocument;
  if (!doc) return 'video';
  const host = docHost(doc);
  const cacheKey = det.normalizeTitleText(doc.title || '') + '|' + (doc.location ? doc.location.href : '');
  const now = Date.now();
  const hit = videoTitleCache.get(videoEl);
  if (hit && hit.key === cacheKey && now - hit.ts < 15000) return hit.text;

  const picked = det.pickSmartTitle(videoTitleCandidates(videoEl), {
    host: host,
    siteNames: [siteNameOf(doc)],
    fallback: doc.title || ''
  });
  const text = picked.text || 'video';
  try {
    videoTitleCache.set(videoEl, { key: cacheKey, ts: now, text: text });
  } catch (_) {
    /* ignore */
  }
  return text;
}

// 页面级标题（og:title 优先，剥掉站点后缀）。
// 跨域 iframe 里的视频 DOM 探测不到，只能靠它给下载文件命名。
let lastSentPageTitle = '';

function pageSmartTitle() {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc) return '';
  const host = docHost(doc);
  const cands = [];
  const meta = metaContentOf(doc, TITLE_META_NAMES);
  if (meta) cands.push({ text: meta, source: 'metaOg', score: det.TITLE_SCORE.metaOg });
  const dt = det.normalizeTitleText(doc.title || '');
  if (dt) cands.push({ text: dt, source: 'docTitle', score: det.TITLE_SCORE.docTitle });
  if (host) cands.push({ text: host, source: 'host', score: det.TITLE_SCORE.host });
  const picked = det.pickSmartTitle(cands, {
    host: host,
    siteNames: [siteNameOf(doc)],
    fallback: doc.title || ''
  });
  return picked.text || '';
}

// ---------- 可访问文档集合：主文档 + 同源 iframe（递归）+ open shadow root 内的 iframe ----------
// 为什么需要它：右键事件不会跨 frame 冒泡。若播放器位于 iframe 内（本站即如此），
// 主文档上挂的 contextmenu 监听器永远不会被触发，视频探测与「右键下载」双双静默失效。
// 同源 iframe 的 document 可以直接访问，于是把监听器与扫描一并延伸到子文档。
// 跨域 iframe 受同源策略保护无法访问，维持既有能力边界（不为它放宽 nodeIntegrationInSubFrames）。
const listenedDocs = new WeakSet();
const DOC_WALK_MAX = 200; // 防御异常页面（帧中帧爆炸）导致的一次扫描开销失控

function accessibleDocuments() {
  const docs = [];
  const seenWin = new Set();
  const visit = (win) => {
    if (!win || seenWin.has(win) || docs.length >= DOC_WALK_MAX) return;
    seenWin.add(win);
    let doc = null;
    try {
      doc = win.document; // 跨域 frame 访问这里会抛错，直接跳过
    } catch (_) {
      return;
    }
    if (!doc || docs.indexOf(doc) >= 0) return;
    docs.push(doc);
    // 常规子框架
    let frames = null;
    try {
      frames = doc.querySelectorAll('iframe, frame');
    } catch (_) {
      frames = null;
    }
    if (frames) {
      for (let i = 0; i < frames.length; i++) {
        let cw = null;
        try {
          cw = frames[i].contentWindow;
        } catch (_) {
          cw = null;
        }
        if (cw) visit(cw);
      }
    }
    // open shadow root 里的子框架（自定义播放器元素常见）
    let all = null;
    try {
      all = doc.querySelectorAll('*');
    } catch (_) {
      all = null;
    }
    if (!all) return;
    for (let i = 0; i < all.length; i++) {
      const sr = all[i] && all[i].shadowRoot;
      if (!sr) continue;
      let fs = null;
      try {
        fs = sr.querySelectorAll('iframe, frame');
      } catch (_) {
        fs = null;
      }
      if (!fs) continue;
      for (let j = 0; j < fs.length; j++) {
        let cw = null;
        try {
          cw = fs[j].contentWindow;
        } catch (_) {
          cw = null;
        }
        if (cw) visit(cw);
      }
    }
  };
  try {
    visit(window);
  } catch (_) {
    /* ignore */
  }
  return docs;
}

// 文档所属 URL（当作该文档内视频源的 baseUrl / Referer 来源）
function docBaseUrl(doc) {
  try {
    if (doc && doc.location && doc.location.href) return doc.location.href;
  } catch (_) {
    /* 跨域/已卸载 */
  }
  try {
    return location.href;
  } catch (_) {
    return '';
  }
}

// ===========================================================================
// 鼠标手势采样（右键按住拖动；guest → 宿主 mb-gesture）
// 为什么不在这里 preventDefault mousedown：普通右键点击、页面自己的右键行为不能受影响；
// 只有松开时判定「确实拖出了轨迹」才上报，并只吞掉紧随其后的那一次 contextmenu。
// ===========================================================================
let mbGestureActive = null; // 进行中的右键拖动：{ points: [[x,y], ...] }；null = 未采样
let mbGestureCtxSuppress = null; // 一次性 contextmenu 抑制：{ until, x, y }

function onGestureCancel() {
  // 页面滚动 / 输入框失焦(blur) / 指针离开文档 时丢掉进行中的轨迹：
  // 否则 mouseup 收不到会留下「卡住」的手势状态，下一次右键直接误判。
  mbGestureActive = null;
}

function mbGestureArmContextMenuSuppress(x, y) {
  // 600ms 时间窗 + 松开点坐标校验，确保只命中「这次拖动松手后立刻冒出来的」那一个 contextmenu
  mbGestureCtxSuppress = { until: Date.now() + 600, x: Number(x), y: Number(y) };
}

function mbGestureTakeContextMenuSuppress(e) {
  const s = mbGestureCtxSuppress;
  if (!s) return false;
  mbGestureCtxSuppress = null; // 一次性：无论是否命中都清掉，绝不连带吞掉后续正常菜单
  if (Date.now() > s.until) return false;
  const ex = Number(e && e.clientX);
  const ey = Number(e && e.clientY);
  // 坐标也要落在松开点附近：万一这次 contextmenu 是随后另一次正常右键产生的，不能误吞
  if (Number.isFinite(ex) && Number.isFinite(ey) && (Math.abs(ex - s.x) > 16 || Math.abs(ey - s.y) > 16)) {
    return false;
  }
  return true;
}

// 输入框 / 文本域 / contenteditable 内是编辑操作，右键拖动作手势会抢走文本操作，直接跳过
function mbGestureInEditable(e) {
  try {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (!n || n.nodeType !== 1) continue;
      const tag = n.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
      if (n.isContentEditable) return true;
      const ce = n.getAttribute && n.getAttribute('contenteditable');
      if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== 'false') return true;
      if (tag === 'BODY' || tag === 'HTML') break;
    }
  } catch (_) {
    /* ignore */
  }
  return false;
}

function onGestureMouseDown(e) {
  try {
    if (!e || e.button !== 2) return;
    mbGestureActive = null; // 新的右键按下总是重置旧状态，防止上次 mouseup 丢失
    if (mbGestureInEditable(e)) return;
    mbGestureActive = { points: [[Number(e.clientX), Number(e.clientY)]] };
  } catch (_) {
    mbGestureActive = null;
  }
}

function onGestureMouseMove(e) {
  const g = mbGestureActive;
  if (!g) return;
  try {
    // 右键已松开却没收到 mouseup（典型：在窗口外松手）：buttons 里右键位没了 → 直接作废
    if (typeof e.buttons === 'number' && (e.buttons & 2) === 0) {
      mbGestureActive = null;
      return;
    }
    const r = mbGestureNext(g.points, e.clientX, e.clientY, MB_GESTURE_SAMPLE_MIN_DIST, MB_GESTURE_MAX_POINTS);
    if (r.added) g.points = r.points;
  } catch (_) {
    mbGestureActive = null;
  }
}

function onGestureMouseUp(e) {
  if (!e || e.button !== 2) return;
  const g = mbGestureActive;
  mbGestureActive = null;
  if (!g) return;
  try {
    let pts = g.points;
    const last = mbGestureNext(pts, e.clientX, e.clientY, 0, MB_GESTURE_MAX_POINTS); // 补上松手点
    if (last.added) pts = last.points;
    const v = mbGestureVerdict(pts);
    if (!v.isGesture) return; // 位移太小 → 当作普通右键：不上报，也不抑制 contextmenu
    mbGestureArmContextMenuSuppress(e.clientX, e.clientY);
    ipcRenderer.sendToHost('mb-gesture', { points: v.points, trigger: 'right' });
  } catch (_) {
    /* 失败静默：不能影响页面与原有右键菜单 */
  }
}

// ===========================================================================
// 字幕地址探测（guest → 宿主 mb-subtitles-found）
// 三处来源：DOM <track>、<video>/<audio> 的 textTracks、performance 资源条目。
// 只读 performance 条目，绝不 hook fetch / XHR（改写站点网络 API 会破坏播放器行为）。
// ===========================================================================
const MB_SUBTITLE_NETWORK_MAX = 300;
const mbSubtitleNetwork = new Set(); // 从 performance 条目里发现的字幕 URL
let mbSubtitlePerfObserver = null;
let mbSubtitleDomObserver = null;
let mbSubtitleReportTimer = null;
let mbSubtitleScanTimer = null;
let mbSubtitleSnapshot = ''; // 上次上报的稳定 key 快照

function mbSubtitleAddNetwork(url) {
  try {
    const s = String(url || '').trim();
    if (!s) return false;
    if (!mbSubtitleFormatOf(s)) return false; // 只收字幕扩展名，其余资源一律不看
    const resolved = mbSubtitleResolveUrl(s, location.href);
    if (!resolved || !mbSubtitleFormatOf(resolved)) return false;
    if (mbSubtitleNetwork.has(resolved)) return false;
    if (mbSubtitleNetwork.size >= MB_SUBTITLE_NETWORK_MAX) return false;
    mbSubtitleNetwork.add(resolved);
    return true;
  } catch (_) {
    return false;
  }
}

// 补扫所有可访问文档的 performance 资源条目：同源 iframe 里的字幕请求不会进顶层 PerformanceObserver
function mbSubtitleScanPerformance() {
  const docs = accessibleDocuments();
  for (let d = 0; d < docs.length; d++) {
    let entries = null;
    try {
      const win = docs[d].defaultView;
      if (!win || !win.performance || typeof win.performance.getEntriesByType !== 'function') continue;
      entries = win.performance.getEntriesByType('resource');
    } catch (_) {
      entries = null;
    }
    if (!entries) continue;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].name) mbSubtitleAddNetwork(entries[i].name);
    }
  }
}

function mbSubtitleCollectItems() {
  const items = [];
  const docs = accessibleDocuments();
  for (let d = 0; d < docs.length; d++) {
    const doc = docs[d];
    const base = docBaseUrl(doc);
    // 1) <track> 元素：能直接拿到地址与 srclang / label / kind
    let tracks = null;
    try {
      tracks = doc.querySelectorAll('track');
    } catch (_) {
      tracks = null;
    }
    if (tracks) {
      for (let i = 0; i < tracks.length; i++) {
        const el = tracks[i];
        let src = '';
        try {
          src = el.getAttribute('src') || el.src || '';
        } catch (_) {
          src = '';
        }
        if (!src) continue;
        const it = mbSubtitleNormalizeItem({
          url: src,
          label: (el.getAttribute && el.getAttribute('label')) || el.label || '',
          lang: (el.getAttribute && el.getAttribute('srclang')) || el.srclang || '',
          kind: (el.getAttribute && el.getAttribute('kind')) || el.kind || 'subtitles',
          source: 'track'
        }, base);
        if (it) items.push(it);
      }
    }
    // 2) textTracks：拿不到 URL，只上报「存在」（url / format 留空）
    let media = null;
    try {
      media = doc.querySelectorAll('video, audio');
    } catch (_) {
      media = null;
    }
    if (media) {
      for (let i = 0; i < media.length; i++) {
        let list = null;
        try {
          list = media[i].textTracks;
        } catch (_) {
          list = null;
        }
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
          const t = list[j];
          if (!t) continue;
          const it = mbSubtitleNormalizeItem({
            url: '',
            label: t.label || '',
            lang: t.language || '',
            kind: t.kind || '',
            source: 'textTrack'
          }, base);
          if (it) items.push(it);
        }
      }
    }
  }
  // 3) performance 里捕获到的字幕资源
  mbSubtitleNetwork.forEach((u) => {
    const it = mbSubtitleNormalizeItem({ url: u, source: 'network' }, location.href);
    if (it) items.push(it);
  });
  return items;
}

function mbSubtitleReportNow() {
  mbSubtitleReportTimer = null;
  try {
    const diff = mbSubtitleDiff(mbSubtitleSnapshot, mbSubtitleCollectItems());
    if (!diff.changed) return; // 集合没变化不上报，避免 MutationObserver 高频触发时刷屏
    mbSubtitleSnapshot = diff.snapshot;
    ipcRenderer.sendToHost('mb-subtitles-found', { tracks: diff.tracks, pageUrl: location.href });
  } catch (_) {
    /* 失败静默 */
  }
}

function mbSubtitleScheduleReport() {
  if (mbSubtitleReportTimer) return;
  mbSubtitleReportTimer = setTimeout(mbSubtitleReportNow, 400);
}

function mbSubtitleInstall() {
  // PerformanceObserver：只读 resource 条目，buffered 把注册前的请求也补进来
  try {
    if (typeof PerformanceObserver === 'function') {
      mbSubtitlePerfObserver = new PerformanceObserver((list) => {
        try {
          const entries = list && typeof list.getEntries === 'function' ? list.getEntries() : [];
          let added = false;
          for (let i = 0; i < entries.length; i++) {
            if (entries[i] && entries[i].name && mbSubtitleAddNetwork(entries[i].name)) added = true;
          }
          if (added) mbSubtitleScheduleReport();
        } catch (_) {
          /* ignore */
        }
      });
      try {
        mbSubtitlePerfObserver.observe({ type: 'resource', buffered: true });
      } catch (_) {
        mbSubtitlePerfObserver.observe({ entryTypes: ['resource'] });
      }
    }
  } catch (_) {
    mbSubtitlePerfObserver = null; // 老环境不支持时退化为定时补扫
  }
  // DOM 变化（track / video 增删、src 变化）→ 节流后重算
  try {
    if (typeof MutationObserver === 'function') {
      mbSubtitleDomObserver = new MutationObserver(() => mbSubtitleScheduleReport());
      const root = document.documentElement || document;
      if (root) mbSubtitleDomObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    }
  } catch (_) {
    mbSubtitleDomObserver = null;
  }
  mbSubtitleScanPerformance();
  mbSubtitleScheduleReport();
  // 前 60 秒低频补扫同源 iframe 的 performance 条目；之后停掉避免长期空转
  try {
    mbSubtitleScanTimer = setInterval(() => {
      try {
        const before = mbSubtitleNetwork.size;
        mbSubtitleScanPerformance();
        if (mbSubtitleNetwork.size !== before) mbSubtitleScheduleReport();
      } catch (_) {
        /* ignore */
      }
    }, 3000);
    setTimeout(() => {
      try {
        if (mbSubtitleScanTimer) clearInterval(mbSubtitleScanTimer);
      } catch (_) {
        /* ignore */
      }
      mbSubtitleScanTimer = null;
    }, 60000);
  } catch (_) {
    mbSubtitleScanTimer = null;
  }
}

// ===========================================================================
// 登录表单检测（C1：guest → 宿主，仅元数据）与凭据捕获（C2：guest → 主进程，含明文）
// 安全口径：明文密码只出现在 ipcRenderer.send('mb-password-capture') 这一跳，
// 宿主页面（sendToHost）永远收不到密码；这里不记录按键、不改表单、不 preventDefault。
// ===========================================================================
let mbLoginReported = false; // 本次页面生命周期内是否已上报
let mbLoginReportedHref = ''; // 上次上报时的 URL（SPA 路由切换后可再报一次）
let mbLoginCheckTimer = null;
let mbLoginObserver = null;
let mbLastLoginCapture = { pw: null, at: 0 }; // 用于 submit 与 Enter 兜底去重

function mbLoginIsVisible(el) {
  try {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const doc = el.ownerDocument;
    const win = doc && doc.defaultView;
    const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function mbLoginIsUsable(el) {
  try {
    if (!mbLoginIsVisible(el)) return false;
    if (el.disabled || el.readOnly) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function mbLoginPasswordInputs(root) {
  const out = [];
  try {
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    const list = root.querySelectorAll('input');
    for (let i = 0; i < list.length; i++) {
      let isPw = false;
      try {
        isPw = String(list[i].type || '').toLowerCase() === 'password';
      } catch (_) {
        isPw = false;
      }
      if (isPw) out.push(list[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return out;
}

function mbLoginHasVisiblePassword() {
  const docs = accessibleDocuments();
  for (let d = 0; d < docs.length; d++) {
    const list = mbLoginPasswordInputs(docs[d]);
    for (let i = 0; i < list.length; i++) {
      if (mbLoginIsVisible(list[i])) return true;
    }
  }
  return false;
}

function mbLoginPickPassword(root) {
  const list = mbLoginPasswordInputs(root);
  for (let i = 0; i < list.length; i++) {
    if (mbLoginIsUsable(list[i])) return list[i];
  }
  return null;
}

// 取同一表单内密码框之前最近的可见用户名输入框的值；取不到返回空串
function mbLoginUsernameFor(pw) {
  try {
    if (!pw) return '';
    const root = pw.form || pw.ownerDocument || document;
    if (!root || typeof root.querySelectorAll !== 'function') return '';
    const all = root.querySelectorAll('input');
    let bestAuto = '';
    let bestText = '';
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (!el || el === pw) continue;
      const t = String(el.type || '').toLowerCase();
      if (t === 'password' || t === 'hidden') continue;
      // 只取「密码框之前」的输入框（同表单内按文档顺序在密码框前面）
      let pos = 0;
      try {
        pos = pw.compareDocumentPosition(el);
      } catch (_) {
        pos = 0;
      }
      const preceding = (pos & 2) !== 0 && (pos & 4) === 0; // DOCUMENT_POSITION_PRECEDING=2 / FOLLOWING=4
      if (!preceding) continue;
      if (!mbLoginIsUsable(el)) continue;
      const ac = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
      const isAutoUser = /(^|\s)username(\s|$)/.test(ac);
      const isText = t === '' || t === 'text' || t === 'email' || t === 'tel';
      if (!isAutoUser && !isText) continue;
      const val = String(el.value == null ? '' : el.value);
      // 覆盖写：文档顺序里越靠后 = 离密码框越近，正好符合「之前最近的」
      if (isAutoUser) bestAuto = val;
      else bestText = val;
    }
    return bestAuto || bestText || '';
  } catch (_) {
    return '';
  }
}

function mbLoginSendCapture(pw, pass, username) {
  try {
    const pwd = String(pass == null ? '' : pass);
    if (!pwd) return false; // 密码为空不发送
    const origin = String(location.origin || '');
    if (!/^https?:\/\//i.test(origin)) return false; // 非 http(s) 页面（file: / about: 等）不发送
    mbLastLoginCapture = { pw: pw || null, at: Date.now() };
    ipcRenderer.send('mb-password-capture', {
      url: String(location.href || ''),
      origin: origin,
      username: String(username == null ? '' : username),
      password: pwd
    });
    return true;
  } catch (_) {
    return false;
  }
}

function mbLoginCheckForm() {
  try {
    const has = mbLoginHasVisiblePassword();
    const href = location.href;
    if (!has) {
      // 表单被移除：复位标志，等它重新出现还能再报一次
      mbLoginReported = false;
      mbLoginReportedHref = '';
      return;
    }
    // 同一页面上报过一次；SPA 路由切换（href 变了）重新上报
    if (mbLoginReported && mbLoginReportedHref === href) return;
    mbLoginReported = true;
    mbLoginReportedHref = href;
    ipcRenderer.sendToHost('mb-login-form-detected', { url: href, origin: location.origin });
  } catch (_) {
    /* 失败静默 */
  }
}

function mbLoginScheduleCheck() {
  if (mbLoginCheckTimer) return; // 节流：连续 DOM 变更时约每 800ms 才认真检测一次
  mbLoginCheckTimer = setTimeout(() => {
    mbLoginCheckTimer = null;
    mbLoginCheckForm();
  }, 800);
}

function mbLoginInstall() {
  mbLoginCheckForm();
  try {
    window.addEventListener('popstate', mbLoginScheduleCheck, true);
    window.addEventListener('hashchange', mbLoginScheduleCheck, true);
  } catch (_) {
    /* ignore */
  }
  try {
    if (typeof MutationObserver === 'function') {
      mbLoginObserver = new MutationObserver(() => mbLoginScheduleCheck());
      const root = document.documentElement || document;
      if (root) {
        // SPA 路由 DOM 重绘、弹窗显隐（class/style/hidden 变化）都要重新检测
        mbLoginObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'type', 'disabled']
        });
      }
    }
  } catch (_) {
    mbLoginObserver = null;
  }
  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mbLoginScheduleCheck, { once: true });
    }
  } catch (_) {
    /* ignore */
  }
}

// C2：表单 submit（捕获阶段）。只认 isTrusted 的用户提交，不 preventDefault、不改表单
function onLoginFormSubmit(e) {
  try {
    if (!e || e.isTrusted !== true) return; // 脚本合成 / requestSubmit 触发的提交不算
    const form = e.target;
    if (!form || form.nodeType !== 1 || String(form.tagName || '').toUpperCase() !== 'FORM') return;
    const pw = mbLoginPickPassword(form);
    if (!pw) return;
    const pass = String(pw.value == null ? '' : pw.value);
    if (!pass) return;
    mbLoginSendCapture(pw, pass, mbLoginUsernameFor(pw));
  } catch (_) {
    /* 失败静默：不能影响页面提交 */
  }
}

// C2 兜底：密码框上的 Enter。只识别 Enter 这一个键，不记录按键，也不拦默认提交行为
function onLoginPasswordEnter(e) {
  try {
    if (!e || e.isTrusted !== true) return;
    if (e.key !== 'Enter' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (String(t.tagName || '').toUpperCase() !== 'INPUT' || String(t.type || '').toLowerCase() !== 'password') return;
    // 在用户事件当下就把值抓出来：有些站点会在后续处理器里立刻清空密码框
    const pass = String(t.value == null ? '' : t.value);
    if (!pass) return;
    const username = mbLoginUsernameFor(t);
    setTimeout(() => {
      try {
        // Enter 通常会继续触发 form submit：若 submit 捕获已经发送过同一个密码框，跳过避免重复
        if (mbLastLoginCapture && mbLastLoginCapture.pw === t && Date.now() - mbLastLoginCapture.at < 600) return;
        mbLoginSendCapture(t, pass, username);
      } catch (_) {
        /* ignore */
      }
    }, 0);
  } catch (_) {
    /* ignore */
  }
}

// ---------- 新增 guest 能力的初始化与卸载清理 ----------
function mbGuestCaptureCleanup() {
  try { mbGestureActive = null; } catch (_) { /* ignore */ }
  try { if (mbLoginObserver) mbLoginObserver.disconnect(); } catch (_) { /* ignore */ }
  try { if (mbSubtitlePerfObserver) mbSubtitlePerfObserver.disconnect(); } catch (_) { /* ignore */ }
  try { if (mbSubtitleDomObserver) mbSubtitleDomObserver.disconnect(); } catch (_) { /* ignore */ }
  try { if (mbLoginCheckTimer) clearTimeout(mbLoginCheckTimer); } catch (_) { /* ignore */ }
  try { if (mbSubtitleReportTimer) clearTimeout(mbSubtitleReportTimer); } catch (_) { /* ignore */ }
  try { if (mbSubtitleScanTimer) clearInterval(mbSubtitleScanTimer); } catch (_) { /* ignore */ }
  mbLoginCheckTimer = null;
  mbSubtitleReportTimer = null;
  mbSubtitleScanTimer = null;
}

try {
  mbSubtitleInstall();
  mbLoginInstall();
  window.addEventListener('pagehide', mbGuestCaptureCleanup, true);
} catch (_) {
  /* 任何失败都不能影响页面与原有能力 */
}


// 6. Alt + 左键 → 拖动宿主窗口。
//    <webview> 是独立 guest 渲染进程，鼠标事件不会冒泡到外壳 document，
//    外壳自己听不到网页内的 mousedown，必须在这里检测后经 sendToHost 转出去。
//
//    【为什么要「移动后才判定为拖动」】
//    Alt+左键在网页里本身是有意义的原生操作（Chrome/Firefox 的
//    「Alt+左键 = 保存链接到本地」）。若按下就立刻上报并 preventDefault，
//    会把「点链接下载」这个正常功能一并废掉。
//    因此这里只记录起点，等鼠标真的移动超过阈值（DRAG_THRESHOLD）才认定为拖动；
//    纯点击（未移动）则完全不干预网页行为。
//    中途的位置更新交给主进程轮询屏幕坐标，本文件只上报 start / end 两个时刻。
const DRAG_THRESHOLD = 4; // px，超过即认为是拖动意图

let altDragPending = null; // { x, y } 已按下Alt+左键但尚未越过阈值
let altDragging = false; // 确实发出过 start，只有这时才需要发 end

function onAltDragMouseDown(e) {
  if (e.button !== 0 || !e.altKey) return;
  // 橡皮擦工作期间让路：Alt+左键此时是「删除这个元素」，
  // 不能同时被当成「拖动窗口」的起点，否则会出现「元素没删掉、窗口却在动」。
  if (isEraserActive()) return;
  altDragPending = { x: e.clientX, y: e.clientY };
}

function onAltDragMouseMove(e) {
  if (!altDragPending) return;
  const dx = e.clientX - altDragPending.x;
  const dy = e.clientY - altDragPending.y;
  if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
  // 越过阈值 → 认定为拖动窗口，拦下网页后续行为
  const start = altDragPending;
  altDragPending = null;
  altDragging = true;
  ipcRenderer.sendToHost('mb-window-drag', { action: 'start', x: start.x, y: start.y });
  e.preventDefault();
  e.stopPropagation();
}

function finishAltDrag() {
  if (!altDragging) return; // 纯点击、或已经结束过：不再发多余的 end
  altDragging = false;
  ipcRenderer.sendToHost('mb-window-drag', { action: 'end' });
}

function onAltDragMouseUp(e) {
  if (e.button !== 0) return;
  altDragPending = null;
  finishAltDrag();
}

// 7. 左键点击页面 → 通知外壳关闭右键菜单。
//    外壳在 renderer.js 里监听了 document 的 click 来实现「点菜单外关闭菜单」，
//    但 <webview> 是独立 guest 渲染进程，网页内的点击**不会冒泡到外壳 document**，
//    于是网页内容区点击时菜单不关闭（工具栏等外壳区域却是好的）。
//    这里检测左键点击后经 sendToHost 转发，由外壳统一关闭菜单。
//
//    注意只在「菜单已打开」时才上报（外壳侧也会再判一次，这里先省掉无效 IPC）：
//    无法从 guest 得知菜单状态，故每次左键都发，由外壳判断是否需要关闭。
//    用 mousedown 而非 click：菜单在 pointerdown 阶段就该消失，
//    等click 会等到 mouseup 之后，视觉上「点下去菜单还在、松手才消失」。
function onPagePointerDown(e) {
  // 只处理左键（其它按键不应关闭菜单）；触屏的 pointerdown 事件 button 为 0，同样适用
  if (e.button !== 0) return;
  ipcRenderer.sendToHost('mb-page-pointer-down', {});
}

function onAltDragKeyUp(e) {
  // Alt 先松开时也要结束拖动，否则窗口会黏着鼠标不放
  if (e.key === 'Alt') {
    altDragPending = null;
    finishAltDrag();
  }
}

// 把右键处理器装到某个文档上（幂等）
function ensureDocListener(doc) {
  if (!doc || listenedDocs.has(doc)) return;
  listenedDocs.add(doc);
  try {
    doc.addEventListener('contextmenu', onContextMenu, true);
    // Alt+拖动窗口：同样要覆盖同源 iframe（mousedown/mousemove 都不跨 frame冒泡）
    doc.addEventListener('mousedown', onAltDragMouseDown, true);
    doc.addEventListener('mousemove', onAltDragMouseMove, true);
    doc.addEventListener('mouseup', onAltDragMouseUp, true);
    doc.addEventListener('keyup', onAltDragKeyUp, true);
    // 点页面关闭右键菜单：mousedown 也要覆盖同源 iframe（与上面同理）
    doc.addEventListener('mousedown', onPagePointerDown, true);
    // 应用快捷键转发同样要覆盖同源 iframe（播放器常在 iframe 里）
    doc.addEventListener('keydown', onKeyDown, true);
    // 鼠标手势采样（右键按住拖动）：与 Alt+左键拖动窗口互不干扰（按键不同），
    // 这里只记录、不 preventDefault，普通右键仍由 onContextMenu 处理。
    doc.addEventListener('mousedown', onGestureMouseDown, true);
    doc.addEventListener('mousemove', onGestureMouseMove, true);
    doc.addEventListener('mouseup', onGestureMouseUp, true);
    doc.addEventListener('mouseleave', onGestureCancel, true);
    doc.addEventListener('scroll', onGestureCancel, true);
    // 登录表单：submit 捕获阶段 + 密码框 Enter 兜底（见 onLoginFormSubmit / onLoginPasswordEnter）
    doc.addEventListener('submit', onLoginFormSubmit, true);
    doc.addEventListener('keydown', onLoginPasswordEnter, true);
    // 失焦 / 页面隐藏时清掉可能卡住的手势状态（mouseup 丢失的兜底）
    try {
      const dwin = doc.defaultView;
      if (dwin) {
        dwin.addEventListener('blur', onGestureCancel);
        dwin.addEventListener('pagehide', onGestureCancel);
      }
    } catch (_) {
      /* ignore */
    }
  } catch (_) {
    /* ignore */
  }
}

// 5. 键盘：焦点在页面内时外壳收不到 keydown，需把应用快捷键转发给外壳。
//    Ctrl/Cmd+F 打开查找条；Esc 关闭查找条；
//    Ctrl/Cmd+T/W/O/Shift+T/±/0 由外壳的 handleAppShortcut 统一处理；
//    F12 / Ctrl+Shift+I 打开当前网页开发者工具，Ctrl+Shift+J 打开应用开发者工具。
//    注册在 ensureDocListener 里，才能覆盖同源 iframe（播放器常在 iframe 内）。
function onKeyDown(e) {
  const ctrl = e.ctrlKey || e.metaKey;
  const k = String(e.key || '').toLowerCase();
  if (ctrl && k === 'f') {
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.sendToHost('mb-find', { action: 'open' });
  } else if (e.key === 'F12' || (ctrl && e.shiftKey && (k === 'i' || k === 'j'))) {
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.sendToHost('mb-shortcut', { ctrl, shift: !!e.shiftKey, key: e.key });
  } else if (ctrl && (k === 't' || k === 'w' || k === 'o' || k === '0' ||
                      k === '=' || k === '+' || k === '-' || k === '_')) {
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.sendToHost('mb-shortcut', { ctrl: true, shift: !!e.shiftKey, key: e.key });
  } else if (e.key === 'Escape') {
    // 不 preventDefault：页面自身的 Esc 行为（关闭弹窗/退出全屏）要保留。
    // 页面橡皮擦激活时通知宿主同步按钮状态：本处理器在页面加载时就以捕获阶段
    // 注册，先于橡皮擦自己的 Esc 处理器（它随后会摘掉 data-mb-eraser 属性）触发，
    // 此刻 isEraserActive() 还读得到属性。不通知的话宿主 eraserActive 残留 →
    // 「按钮亮着但功能已关」，且下次导航会按残留状态把橡皮擦静默重新注入。
    if (isEraserActive()) {
      try { ipcRenderer.sendToHost('mb-eraser-esc', {}); } catch (_) { /* ignore */ }
    }
    ipcRenderer.sendToHost('mb-find', { action: 'close' });
  }
}

// ---------- 阅读模式状态回传（主世界 → 宿主）----------
// reader-mode.js 注入在页面主世界，退出可能由页面里的「退出阅读」按钮或 Esc 触发，
// 宿主完全不知情，工具栏的「阅读模式」按钮会一直停在选中态。
// 这里监听主世界派发的 mb-reader-state，再 sendToHost 转出去（与 mb-pdf-* 同一套形态）。
try {
  window.addEventListener('mb-reader-state', function (e) {
    try {
      const on = !!(e && e.detail && e.detail.on);
      ipcRenderer.sendToHost('mb-reader-state', { on: on });
    } catch (_) { /* ignore */ }
  });
} catch (_) { /* 监听注册失败不影响页面 */ }

// ---------- 站点专属功能：勾选状态回传（主世界 → 宿主）----------
// site-tools-ui.js 的页面内引擎在用户勾选/取消时派发 mb-site-tool，
// 宿主悬浮工具栏的「已选 N 条」必须立刻跟着变，不能等宿主的轮询。
// 同一页面可能有多个功能实例，所以要带上 featureId；这里只转发计数，不带任何页面内容。
try {
  window.addEventListener('mb-site-tool', function (e) {
    try {
      const d = (e && e.detail) || {};
      ipcRenderer.sendToHost('mb-site-tool', {
        featureId: String(d.featureId || ''),
        selected: Number(d.selected) || 0,
        total: Number(d.total) || 0
      });
    } catch (_) { /* ignore */ }
  });
} catch (_) { /* 监听注册失败不影响页面 */ }

// ---------- 视频探测 + 下载（页面内可播放视频 → 下载为 MP4）----------
// 右键点击 <video> 或在工具栏点「下载视频」时，把检测到的视频源（直链 / HLS 的 .m3u8）
// 上报给外壳，由主进程决定下载方式。
// HLS 流经由 MediaSource 播放时 video.currentSrc 是 blob:，无法直接使用，因此通过
// performance 资源计时捕获页面发出的 .m3u8 请求地址（hls.js 等库会先 XHR/fetch 拉取播放列表）。

const videoRegistry = new Set();
const capturedM3u8 = [];
let videoReportTimer = null;
let videoScanTimer = null;

// 把真实 <video> 元素转成平面描述，交给纯逻辑模块收集源（便于单测复用同一份实现）
/**
 * 取某个 <video> 元素的可下载源。
 *
 * 【为什么叫 sourcesOfVideoElement 而不是 collectVideoSources】
 * 内联的 video-detect.js 里已经有一个同名的 collectVideoSources(videoLike, m3u8, base)，
 * 而 JS 的**函数声明提升**会让后声明的同名函数覆盖先声明的 ——
 * 于是 `det.collectVideoSources` 实际指向了本函数，而本函数内部又调
 * `det.collectVideoSources(...)` → **无限递归** → RangeError:
 * Maximum call stack size exceeded。
 *
 * 后果：右键视频菜单**从来就没能工作过**（每次右键都栈溢出，
 * 既不发 mb-video-context-menu 也不发 mb-context-menu，用户右键毫无反应），
 * 且 scanVideos() 的每次扫描同样爆栈。
 * （该冲突自 2026-09-04 引入内联机制起就存在，2026-11-26 才被定位。）
 *
 * 所以这里必须用不同的名字。
 */
function sourcesOfVideoElement(videoEl) {
  const srcs = [];
  try {
    const srcEls = videoEl.querySelectorAll('source');
    for (let i = 0; i < srcEls.length; i++) {
      if (srcEls[i].src) srcs.push(srcEls[i].src);
    }
  } catch (_) {
    /* ignore */
  }
  const cur = videoEl.currentSrc || videoEl.src;
  // 仅当该 <video> 自身没有可用的直链源时（典型是 HLS 经 MediaSource 播放，currentSrc 为 blob:），
  // 才把页面级捕获到的 .m3u8 作为候选附上，避免给「本来就是 mp4」的视频误挂整页的 HLS 源。
  const hasDirect = !det.shouldAttachPageM3u8(videoEl.currentSrc, videoEl.src);
  const m3u8 = hasDirect ? [] : capturedM3u8;
  return det.collectVideoSources(
    { src: videoEl.src, currentSrc: videoEl.currentSrc, sources: srcs },
    m3u8,
    docBaseUrl(videoEl.ownerDocument) // 以视频所在文档（可能是 iframe）为基准解析相对地址
  );
}

// 收集所有可访问文档内的 <video>：含同源 iframe（递归）与 open shadow root 内的。
// 只使用 nodeType / tagName / 属性 / DOM API，不做跨世界构造函数身份比较（见文件顶部说明）。
function allVideoElements() {
  const out = [];
  const walk = (root) => {
    let nodes = null;
    try {
      nodes = root.querySelectorAll('video');
    } catch (_) {
      nodes = null;
    }
    if (nodes) {
      for (let i = 0; i < nodes.length; i++) out.push(nodes[i]);
    }
    let all = null;
    try {
      all = root.querySelectorAll('*');
    } catch (_) {
      return; // 该 root 不可查询（如已脱离文档）时停止下探
    }
    for (let i = 0; i < all.length; i++) {
      const sr = all[i] && all[i].shadowRoot;
      if (sr) walk(sr);
    }
  };
  const docs = accessibleDocuments();
  for (let d = 0; d < docs.length; d++) {
    try {
      walk(docs[d]);
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

// 视频是否「看得见」：尺寸过小或 display/visibility/opacity 隐藏的不参与命中
function videoVisible(v, rect) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  try {
    const view = (v.ownerDocument && v.ownerDocument.defaultView) || window;
    const cs = view.getComputedStyle(v);
    if (cs) {
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity || '1') === 0) return false;
    }
  } catch (_) {
    /* 拿不到计算样式时保守按可见处理 */
  }
  return true;
}

// 按坐标定位视频：穿透封面 / 遮罩 / 自绘控制条等覆盖层。
// 判定逻辑（排序优先级）抽到 video-detect.pickVideoAtPoint，便于 Node 单测复用同一份实现。
// doc 存在时只在「该文档内」的视频里挑：同一份 clientX/clientY 在不同 frame 的坐标系里
// 含义不同，不限定文档会让「主文档点击」误命中 iframe 内数值上重叠的 <video>。
function videoAtPoint(x, y, doc) {
  let els = allVideoElements();
  if (doc) els = els.filter((v) => v.ownerDocument === doc);
  const desc = [];
  for (let i = 0; i < els.length; i++) {
    const v = els[i];
    let rect = null;
    try {
      rect = v.getBoundingClientRect();
    } catch (_) {
      rect = null;
    }
    desc.push({
      rect: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null,
      visible: videoVisible(v, rect),
      paused: v.paused,
      readyState: v.readyState
    });
  }
  const idx = det.pickVideoAtPoint(desc, x, y);
  return idx >= 0 ? els[idx] : null;
}

function captureM3u8(url) {
  if (!url || /m3u8/i.test(url) === false) return;
  if (capturedM3u8.indexOf(url) < 0) {
    capturedM3u8.push(url);
    scheduleVideoReport();
  }
}

// 从「每个可访问文档」各自的 performance 时间线里捞 .m3u8。
// 关键：iframe 内的播放器发起的 m3u8 请求只记在该 iframe 自己的 performance 上，
// 只读顶层 window.performance 会完全漏掉（本站播放器即在 iframe 内）。
function scanPerformanceForM3u8() {
  const docs = accessibleDocuments();
  for (let d = 0; d < docs.length; d++) {
    let entries = null;
    try {
      const win = docs[d].defaultView;
      if (!win || !win.performance) continue;
      entries = win.performance.getEntriesByType('resource');
    } catch (_) {
      entries = null; // 某些环境不支持资源计时 / 跨域访问受限
    }
    if (!entries) continue;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].name) captureM3u8(entries[i].name);
    }
  }
}

function scanVideos() {
  const docs = accessibleDocuments();
  // 顺带把右键监听器补装到新出现的同源 iframe 文档上（页面可能后插入播放器 iframe）
  for (let d = 0; d < docs.length; d++) ensureDocListener(docs[d]);

  const nodes = allVideoElements();
  for (let i = 0; i < nodes.length; i++) {
    const v = nodes[i];
    if (!videoRegistry.has(v)) {
      videoRegistry.add(v);
      try {
        v.addEventListener('loadedmetadata', scheduleVideoReport, true);
        v.addEventListener('play', scheduleVideoReport, true);
      } catch (_) {
        /* ignore */
      }
    }
  }
  scheduleVideoReport();
}

function scheduleVideoReport() {
  if (videoReportTimer) return;
  videoReportTimer = setTimeout(() => {
    videoReportTimer = null;
    reportVideos();
  }, 300);
}

function reportVideos() {
  scanPerformanceForM3u8();
  const list = [];
  // Set 是强引用：页面动态删除 <video> 后元素仍留在表里，既无法 GC，
  // 又会把已不存在的源上报给「下载视频」列表。上报前清掉脱离 DOM 的元素。
  for (const v of videoRegistry) {
    if (!v.isConnected) videoRegistry.delete(v);
  }
  videoRegistry.forEach((v) => {
    const sources = sourcesOfVideoElement(v);
    if (sources.length) {
      list.push({ sources, title: smartVideoTitle(v), pageUrl: docBaseUrl(v.ownerDocument) });
    }
  });
  ipcRenderer.sendToHost('mb-videos-updated', list);
  // 页面级标题：跨域 iframe 里的视频 DOM 探测不到，只能靠它给下载文件命名，
  // 否则这类视频一律存成网站名。
  const pt = pageSmartTitle();
  if (pt !== lastSentPageTitle) {
    lastSentPageTitle = pt;
    ipcRenderer.sendToHost('mb-page-title', pt);
  }
}

// ---------- 橡皮擦（删除页面元素）----------
// 说明：橡皮擦**不需要** preload 参与。
// 宿主（renderer.js）把 element-eraser.js 注入页面**主世界**并挂载
// window.__mbEraserToggle / __mbEraserStart / __mbEraserStop，直接控制启停。
// 之所以不用 preload（隔离世界）实现：删除元素要操作页面真实 DOM，
// 而 <webview> 未提供 sendToGuest（宿主→guest 的直接通道），
// executeJavaScript 是唯一可靠路径，且它本身就作用于主世界。

// 页面结构变化即重新扫描；并对「延迟加载的播放器」做一段定时扫描
const videoObserver = new MutationObserver(() => scanVideos());
try {
  videoObserver.observe(document.documentElement, { childList: true, subtree: true });
} catch (_) {
  /* ignore */
}
ensureDocListener(document); // 主文档（同源 iframe 的监听器由 scanVideos 补装）
scanVideos();
scanPerformanceForM3u8();
videoScanTimer = setInterval(() => {
  scanVideos();
  scanPerformanceForM3u8();
}, 2000);
// 前 60 秒密集扫描后停止定时（视频源一般早已出现），避免长期空转
setTimeout(() => {
  if (videoScanTimer) {
    clearInterval(videoScanTimer);
    videoScanTimer = null;
  }
}, 60000);

// 外壳主动询问当前页面视频源（工具栏「下载视频」按钮触发）
ipcRenderer.on('mb-request-videos', () => reportVideos());

// ---------- 去粗体：穿透同源 iframe ----------
//
// 宿主的 insertCSS 是**浏览器侧** API，只作用于**主文档**，
// 同源 iframe 里的粗体它管不到（iframe 是独立的文档）。
// 这里由宿主通过 mb-debold-frames 下发开关，本 preload 遍历
// accessibleDocuments()（主文档 + 同源 iframe 递归 + shadow root 里的 iframe），
// 给每个**子文档**插入/移除一个 <style>。
//
// 主文档不在这里处理：宿主那边已用 insertCSS 处理过，
// 那是浏览器侧 API，**不依赖 preload 是否加载成功**，比这条 IPC 通道可靠。

const DEBOLD_FRAME_CSS = `
*, *::before, *::after {
  font-weight: normal !important;
}`;
const DEBOLD_STYLE_ID = 'mb-debold-style';

let deboldEnabled = false;
// 已绑定 load 监听的 frame，避免重复绑定
const deboldBoundFrames = new WeakSet();
// 延迟重试的定时器（iframe 加载完成时刻不可控）
let deboldRetryTimers = [];

/** 给某个文档创建（或复用）承载去粗体样式的 <style>。 */
function deboldStyleFor(doc) {
  let el = doc.getElementById(DEBOLD_STYLE_ID);
  if (!el) {
    el = doc.createElement('style');
    el.id = DEBOLD_STYLE_ID;
    (doc.head || doc.documentElement).appendChild(el);
  }
  return el;
}

/**
 * 给文档内的 iframe 绑定 load 监听。
 *
 * iframe 可能在样式注入**之后**才加载完成 —— 那时新文档里没有我们的
 * <style>，粗体又回来了。绑定 load 后在加载完成的瞬间补注入一次。
 */
function bindFrameLoads(doc) {
  let frames = null;
  try {
    frames = doc.querySelectorAll('iframe, frame');
  } catch (_) {
    return;
  }
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f || deboldBoundFrames.has(f)) continue;
    deboldBoundFrames.add(f);
    try {
      f.addEventListener('load', () => {
        if (deboldEnabled) injectDeboldNow();
      });
    } catch (_) {
      /* ignore */
    }
  }
}

/** 立即对所有可访问的**子文档**注入/移除去粗体样式。 */
function injectDeboldNow() {
  const docs = accessibleDocuments();
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    if (!doc || doc === document) continue; // 主文档交给宿主的 insertCSS
    try {
      if (deboldEnabled) {
        const el = deboldStyleFor(doc);
        if (el.textContent !== DEBOLD_FRAME_CSS) el.textContent = DEBOLD_FRAME_CSS;
        bindFrameLoads(doc);
      } else {
        const el = doc.getElementById(DEBOLD_STYLE_ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      }
    } catch (_) {
      /* 跨域 / 已销毁的文档，忽略 */
    }
  }
}

function clearDeboldRetries() {
  for (let i = 0; i < deboldRetryTimers.length; i++) clearTimeout(deboldRetryTimers[i]);
  deboldRetryTimers = [];
}

/**
 * 设置去粗体开关。
 * @param {boolean} on 是否开启
 */
function applyDeboldToFrames(on) {
  deboldEnabled = !!on;
  clearDeboldRetries();
  injectDeboldNow();
  if (!on) return;
  // iframe 的加载完成时刻不可控：宿主发出开关时，iframe 可能还在加载，
  // 此刻遍历到的只是它的初始空文档，真正的文档加载完成后并没有我们的 style。
  // load 监听只能覆盖「绑定之后才加载」的情况，而绑定时 iframe 可能已经加载完了
  // —— 所以再安排几次延迟重试兜住各种时序。
  const delays = [300, 1000, 2500];
  for (let i = 0; i < delays.length; i++) {
    deboldRetryTimers.push(setTimeout(() => {
      if (deboldEnabled) injectDeboldNow();
    }, delays[i]));
  }
}

// 宿主下发去粗体开关（工具栏「去粗体」按钮）
ipcRenderer.on('mb-debold-frames', (_e, payload) => {
  const on = !!(payload && payload.on);
  try {
    applyDeboldToFrames(on);
  } catch (_) {
    /* ignore */
  }
});

// ---------------------------------------------------------------------------
// 文档标注（高亮 / 下划线 / 批注 / 书签）
//
// guest 侧负责两件事：
//  1) 选区上报：鼠标松开时把锚点 + 坐标发给宿主，宿主据此弹浮动工具栏。
//     锚点先缓存在 anPendingAnchor —— 用户点宿主工具栏时 guest 选区可能已丢，
//     宿主可用 mb-anno-query 把缓存锚点取回。
//  2) 接受宿主的 apply / jump / clear 指令，用 anDom 在正文里包裹或定位 span。
//
// 注意：这里的 DOM 操作**只针对主文档**（document.body）。同源 iframe 里的
// 选区不参与标注 —— 标注是「文档伴读」能力，绑定的是整个文档而非某个子框架。
// ---------------------------------------------------------------------------
let anPendingAnchor = null;

function anOnMouseDown(e) {
  if (!e || e.button !== 0) return;
  anPendingAnchor = null;
  try { ipcRenderer.sendToHost('mb-anno-selection-clear', {}); } catch (_) { /* ignore */ }
}

function anOnMouseUp(e) {
  if (!e || e.button !== 0) return;
  // 延后一帧，等浏览器把选区状态稳定下来（右键/拖拽时会晚一拍）
  setTimeout(() => {
    try {
      const anchor = anDom.anSerializeSelection(document.body);
      if (!anchor || !anchor.text || !anchor.text.trim()) return;
      anPendingAnchor = anchor;
      ipcRenderer.sendToHost('mb-anno-selection', {
        anchor,
        x: e.clientX || 0,
        y: e.clientY || 0,
        // 坐标换算用：宿主据此把 guest CSS px 还原成宿主 px（见 guest-coords.js）
        dpr: window.devicePixelRatio || 1
      });
    } catch (_) { /* ignore */ }
  }, 0);
}

function anOnClick(e) {
  try {
    const el = e && e.target;
    if (!el || !el.closest) return;
    // 问答标记优先于标注：标记可能嵌在标注 span 内，点它要回到智能体问答，
    // 而不是弹批注气泡或跳转标注。
    const qa = el.closest('[' + anDom.QA_MARK_ATTR + ']');
    if (qa) {
      const sel = window.getSelection && window.getSelection();
      if (sel && !sel.isCollapsed && String(sel).trim()) return; // 正在划词，不当作点击
      try {
        qa.classList.add('mb-qa-flash');
        setTimeout(() => { try { qa.classList.remove('mb-qa-flash'); } catch (_) { /* ignore */ } }, 1100);
      } catch (_) { /* ignore */ }
      ipcRenderer.sendToHost('mb-qa-click', {
        key: qa.getAttribute(anDom.QA_MARK_ATTR) || '',
        sessionId: qa.getAttribute('data-qa-session') || '',
        index: Number(qa.getAttribute('data-qa-index')) || 0
      });
      return;
    }
    const span = el.closest('[' + anDom.AN_SPAN_ATTR + ']');
    if (!span) return;
    ipcRenderer.sendToHost('mb-anno-click', {
      id: span.getAttribute(anDom.AN_SPAN_ATTR) || '',
      note: span.title || ''
    });
  } catch (_) { /* ignore */ }
}

document.addEventListener('mousedown', anOnMouseDown, true);
document.addEventListener('mouseup', anOnMouseUp, true);
document.addEventListener('click', anOnClick, true);

// 宿主请求取回缓存锚点（工具栏按钮点击时用）
ipcRenderer.on('mb-anno-query', () => {
  try {
    ipcRenderer.sendToHost('mb-anno-anchor', { anchor: anPendingAnchor });
  } catch (_) { /* ignore */ }
});

// 自建 PDF 阅读器的文本层建好后，通知宿主可以铺标注
// （页面加载事件早于全部页文本层构建完成）。
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('mb-pdf-text-ready', () => {
    try { ipcRenderer.sendToHost('mb-anno-text-ready', {}); } catch (_) { /* ignore */ }
  });
  // 文本层逐页建好（阅读器内已节流 ≥1 秒）：宿主据此让问答标记不等全书建完先落地。
  window.addEventListener('mb-pdf-text-progress', () => {
    try { ipcRenderer.sendToHost('mb-anno-text-progress', {}); } catch (_) { /* ignore */ }
  });
}

// PDF 阅读器顶部工具栏：缩放/查找/打开文件按钮 → 宿主执行
// （宿主走与智能体 control_document 同一个调度器；翻页类按钮阅读器内部自理）。
// 工具栏就绪时也让宿主推一次当前缩放百分比，避免标签停留在默认值。
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('mb-pdf-toolbar-cmd', (e) => {
    const args = e && e.detail && e.detail.args ? e.detail.args : {};
    try { ipcRenderer.sendToHost('mb-pdf-toolbar-cmd', { args }); } catch (_) { /* ignore */ }
  });
  window.addEventListener('mb-pdf-toolbar-ready', () => {
    try { ipcRenderer.sendToHost('mb-pdf-toolbar-cmd', { args: { action: 'toolbar_ready' } }); } catch (_) { /* ignore */ }
  });
}

// 宿主推送缩放百分比 → 转成页面 DOM 事件，阅读器工具栏据此更新标签
ipcRenderer.on('mb-pdf-zoom-push', (_e, payload) => {
  try {
    window.dispatchEvent(new CustomEvent('mb-pdf-zoom', {
      detail: { percent: payload && payload.percent }
    }));
  } catch (_) { /* ignore */ }
});

// 宿主下发「适应宽度」保持态（标签/文档记住的状态）→ 转成页面 DOM 事件
ipcRenderer.on('mb-pdf-fit-push', (_e, payload) => {
  try {
    window.dispatchEvent(new CustomEvent('mb-pdf-fit', {
      detail: { fit: !!(payload && payload.fit) }
    }));
  } catch (_) { /* ignore */ }
});

// 宿主下发夜间阅读状态（PDF canvas 反色）→ 转成页面 DOM 事件
ipcRenderer.on('mb-pdf-dark-push', (_e, payload) => {
  try {
    window.dispatchEvent(new CustomEvent('mb-pdf-dark', {
      detail: { on: !!(payload && payload.on) }
    }));
  } catch (_) { /* ignore */ }
});

// 宿主下发整篇文档的标注列表 → 渲染
let lastAnnoItems = [];
ipcRenderer.on('mb-anno-apply', (_e, payload) => {
  try {
    const items = (payload && payload.items) || [];
    // 宿主在 mouseup 时缓存的完整选区锚点。点宿主工具栏按钮会让 guest 失焦、
    // getSelection() 坍缩到 1 字，所以恢复选区必须以宿主传来的锚点为准。
    const selAnchor = payload && payload.selAnchor;
    lastAnnoItems = items;
    const r = anDom.anApplyAnnotations(document.body, items, selAnchor);
    ipcRenderer.sendToHost('mb-anno-applied', r);
  } catch (err) {
    ipcRenderer.sendToHost('mb-anno-applied', {
      applied: 0, failed: 0, error: (err && err.message) || String(err)
    });
  }
});

// 宿主下发「文档内问答标记」：会话里带原文锚点的提问在正文对应位置铺常驻高亮。
// 与标注共用文本偏移基准，各自只清理自己的 span；宿主每次整批下发（先清再铺）。
ipcRenderer.on('mb-qa-apply', (_e, payload) => {
  try {
    const markers = (payload && payload.markers) || [];
    const r = anDom.anApplyQaMarks(document.body, markers);
    ipcRenderer.sendToHost('mb-qa-applied', r);
  } catch (err) {
    ipcRenderer.sendToHost('mb-qa-applied', {
      applied: 0, failed: 0, total: 0, error: (err && err.message) || String(err)
    });
  }
});

ipcRenderer.on('mb-qa-clear', () => {
  try { anDom.anClearQaMarks(document.body); } catch (_) { /* ignore */ }
});

// 宿主下发跳转请求
ipcRenderer.on('mb-anno-jump', (_e, payload) => {
  const id = payload && payload.id;
  let ok = false;
  try { ok = anDom.anScrollTo(document.body, id); } catch (_) { /* ignore */ }
  if (!ok) {
    // 兜底：滚到保存时记录的 scrollY——近似位置，总比原地不动让用户猜强。
    const it = lastAnnoItems.filter((x) => x && x.id === id)[0];
    const sy = it && it.anchor ? Number(it.anchor.scrollY) || 0 : 0;
    if (sy > 0) {
      try { window.scrollTo(0, sy); ok = true; } catch (_) { /* ignore */ }
    }
  }
  ipcRenderer.sendToHost('mb-anno-jumped', { id: id || '', ok });
});

// 宿主下发「按问答锚点定位原文」：滚动到该段文字并短暂高亮。
// PDF 文本层是后台逐页构建的，刚打开/重载时目标页可能还没建好 → 重试几次；
// 仍失败时退回保存时的 scrollY 近似滚动（至少到大致位置）。
ipcRenderer.on('mb-anno-jump-anchor', (_e, payload) => {
  const reqId = (payload && payload.reqId) || '';
  const anchor = (payload && payload.anchor) || null;
  const MAX_TRIES = 8;
  let tries = 0;
  const report = (obj) => {
    try { ipcRenderer.sendToHost('mb-anno-anchor-jumped', Object.assign({ reqId }, obj)); } catch (_) { /* ignore */ }
  };
  const attempt = () => {
    tries++;
    let r = null;
    try {
      r = anDom.anLocateAnchor(document.body, anchor, { id: 'mb-qa-locate-' + Date.now() });
    } catch (err) {
      r = { ok: false, error: (err && err.message) || String(err) };
    }
    if (r && r.ok) {
      report({ ok: true, page: r.page || 0 });
      return;
    }
    if (tries < MAX_TRIES) {
      setTimeout(attempt, 350);
      return;
    }
    try {
      const sy = Number(anchor && anchor.scrollY) || 0;
      if (sy > 0) {
        window.scrollTo(0, sy);
        report({ ok: true, page: Number(anchor && anchor.page) || 0, rough: true });
        return;
      }
    } catch (_) { /* ignore */ }
    report({ ok: false, error: (r && r.error) || '未能在文档中定位这段原文' });
  };
  attempt();
});

// 宿主下发清空请求（切换文档时）
ipcRenderer.on('mb-anno-clear', () => {
  try { anDom.anClearAll(document.body); } catch (_) { /* ignore */ }
});

// 宿主请求捕获书签锚点（滚动位置 + 最近标题），不需要选区
ipcRenderer.on('mb-anno-capture-bookmark', () => {
  let anchor = null;
  try { anchor = anDom.anCaptureBookmark(document.body); } catch (_) { /* ignore */ }
  ipcRenderer.sendToHost('mb-anno-bookmark-captured', { anchor });
});

// 宿主请求采集 PDF 标注坐标（写回原 PDF 用）。非自建 PDF 阅读器时返回空数组。
ipcRenderer.on('mb-anno-collect-rects', (_e, payload) => {
  const items = (payload && payload.items) || [];
  let hints = [];
  let error = '';
  try {
    hints = anDom.anCollectRectHints(document.body, items);
  } catch (err) {
    error = (err && err.message) || String(err);
  }
  ipcRenderer.sendToHost('mb-anno-rects', { reqId: (payload && payload.reqId) || '', hints, error });
});

// ---------------------------------------------------------------------------
// 阅读进度（guest 侧）
//
// 只负责滚动型文档（mb-view:// 转换出的 HTML、普通网页/文本）。
// 页码型（PDF）由宿主通过主进程 pdf-text.js 探测，guest 这里读不到阅读器状态。
// 上报走 ipcRenderer.sendToHost，宿主 UI 再落盘；恢复由宿主发 mb-progress-restore。
// ---------------------------------------------------------------------------
(function setupReadingProgressGuest() {
  let rpTimer = 0;
  let rpLastY = -1;
  let rpLastRatio = -1;

  function rpMetrics() {
    const doc = document.documentElement || document.body;
    const body = document.body;
    const scrollY = Math.max(0, Number(window.scrollY) || Number(doc && doc.scrollTop) || 0);
    const scrollHeight = Math.max(0, Number(doc && doc.scrollHeight) || Number(body && body.scrollHeight) || 0);
    const viewportHeight = Math.max(0, Number(window.innerHeight) || 0);
    const range = Math.max(0, scrollHeight - viewportHeight);
    const ratio = range > 0 ? Math.min(1, Math.max(0, scrollY / range)) : 0;

    let heading = '';
    try {
      const hs = document.querySelectorAll('h1,h2,h3,h4');
      let best = null;
      let bestTop = -Infinity;
      for (let i = 0; i < hs.length; i++) {
        const r = hs[i].getBoundingClientRect();
        if (r.top <= 80 && r.top > bestTop) { best = hs[i]; bestTop = r.top; }
      }
      if (best) heading = String(best.textContent || '').trim().slice(0, 300);
    } catch (_) { /* ignore */ }

    return {
      scrollY: Math.floor(scrollY),
      scrollHeight: Math.floor(scrollHeight),
      viewportHeight: Math.floor(viewportHeight),
      ratio,
      heading
    };
  }

  function rpReport(force) {
    const m = rpMetrics();
    // 页面刚加载完时位置是 0，不上报 —— 否则会在宿主恢复之前把上次进度覆盖成开头。
    // 用户主动滚回顶部会走 scroll 事件（非 force），那条照常记录。
    if (force && m.scrollY <= 8) return;
    // 没有滚动空间的页面不记录进度，避免 0/0 把已有进度覆盖掉
    if (!force && m.scrollHeight <= m.viewportHeight + 4) return;
    if (!force && Math.abs(m.scrollY - rpLastY) < 8 && Math.abs(m.ratio - rpLastRatio) < 0.005) return;
    rpLastY = m.scrollY;
    rpLastRatio = m.ratio;
    try { ipcRenderer.sendToHost('mb-progress-report', m); } catch (_) { /* ignore */ }
  }

  function rpOnScroll() {
    clearTimeout(rpTimer);
    rpTimer = setTimeout(() => rpReport(false), 600);
  }

  try { window.addEventListener('scroll', rpOnScroll, { passive: true }); } catch (_) { /* ignore */ }
  const kick = () => setTimeout(() => rpReport(true), 300);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', kick, { once: true });
  } else {
    kick();
  }

  // 宿主退出前主动查询当前滚动位置：滚动上报有 600ms 防抖，
  // 用户滚完立刻关窗口时可能还没发出，退出时按需取一次精确值。
  ipcRenderer.on('mb-progress-query', (_e, payload) => {
    try {
      const m = rpMetrics();
      m.reqId = (payload && payload.reqId) || '';
      ipcRenderer.sendToHost('mb-progress-metrics', m);
    } catch (_) { /* ignore */ }
  });

  // 宿主下发续读位置。文档刚加载完时高度可能还在变，分三次重试。
  ipcRenderer.on('mb-progress-restore', (_e, payload) => {
    const p = payload || {};
    let target = Math.floor(Number(p.scrollY) || 0);
    const vh = Number(p.viewportHeight) || 0;
    const sh = Number(p.scrollHeight) || 0;
    if (!target && sh > 0 && vh > 0) {
      target = Math.floor(Math.min(1, Math.max(0, Number(p.ratio) || 0)) * Math.max(0, sh - vh));
    }
    if (target <= 0) return;
    const attempt = (left) => {
      try {
        window.scrollTo(0, target);
        rpReport(false);
      } catch (_) { /* ignore */ }
      if (left > 0) setTimeout(() => attempt(left - 1), left === 3 ? 100 : 400);
    };
    attempt(3);
  });
})();


// -------------------------------------------------------------------
// 点读（Point Read）
//
// 宿主工具栏的「点读」开关打开后，单击本地文档正文里的**英文单词** →
// 取词 → 高亮 → 上报宿主（宿主弹词典卡并朗读该词）。
//
// 【与 AudioBook Android「点读」的行为对齐】
//  · 落点不在英文词上（中文 / 标点 / 空白）→ **什么都不做**。
//    「找右边最近的词」会制造定位错觉，比「点了没反应」更糟。
//  · 先点亮选中的词，再交给宿主查词 —— 即使词典没收录，用户也看到
//    「我点的是这几个字母」，否则弹窗之外没有任何痕迹，像点了没反应。
//  · 取词规则在 point-read-core.js（已内联在本文件上方，const pr），
//    与宿主侧查词口径同源，不会出现「点读认得但查不到」的错位。
//
// 【为什么取词必须发生在 guest 里】
// <webview> 是独立渲染进程，宿主拿不到页面的 DOM —— 落点落在哪个
// 文本节点、词的边界在哪，只有 guest 自己知道。
// -------------------------------------------------------------------
(function setupPointReadGuest() {
  const HL_NAME = 'mb-point-read';
  const STYLE_ID = 'mb-point-read-style';
  // 点读不介入的元素：PDF 阅读器工具栏 / 目录面板 / 表单控件
  const SKIP_SEL = '#mbPdfToolbar, #mbPdfOutline, #mbPdfHud, [role="toolbar"],' +
    ' input, textarea, select, button, option, [data-no-point-read]';

  let enabled = false;
  let hlRange = null;        // CSS Custom Highlight API 用的 Range
  let fallbackSpan = null;   // 内核不支持 Custom Highlight 时的兜底 <span>

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '::highlight(' + HL_NAME + '){background:rgba(255,196,0,.45);color:inherit}',
      '.mb-point-read-hit{background:rgba(255,196,0,.45);border-radius:2px}'
    ].join('');
    (document.head || document.documentElement).appendChild(st);
  }

  // ---------------- 取词 ----------------

  /** 落点处的文本节点与字符下标；取不到返回 null。 */
  function textNodeAt(x, y) {
    let node = null;
    let offset = 0;
    try {
      if (document.caretRangeFromPoint) {
        const r = document.caretRangeFromPoint(x, y);
        if (r) { node = r.startContainer; offset = r.startOffset; }
      } else if (document.caretPositionFromPoint) {
        const p = document.caretPositionFromPoint(x, y);
        if (p) { node = p.offsetNode; offset = p.offset; }
      }
    } catch (_) { /* 命中测试失败：按「没点到词」处理 */ }
    if (!node) return null;
    if (node.nodeType !== 3) {
      // 落在元素节点上（offset 是子节点下标）：取该位置的文本子节点
      const child = node.childNodes && node.childNodes[offset];
      if (!child || child.nodeType !== 3) return null;
      node = child;
      offset = 0;
    }
    if (!node.nodeValue) return null;
    return { node: node, offset: offset };
  }

  /** 元素里最后一个非空文本节点。 */
  function lastTextIn(el) {
    if (!el || el.nodeType !== 1) return null;
    for (let i = el.childNodes.length - 1; i >= 0; i--) {
      const c = el.childNodes[i];
      if (c.nodeType === 3 && c.nodeValue) return c;
      if (c.nodeType === 1) {
        const t = lastTextIn(c);
        if (t) return t;
      }
    }
    return null;
  }

  /** 元素里第一个非空文本节点。 */
  function firstTextIn(el) {
    if (!el || el.nodeType !== 1) return null;
    for (let i = 0; i < el.childNodes.length; i++) {
      const c = el.childNodes[i];
      if (c.nodeType === 3 && c.nodeValue) return c;
      if (c.nodeType === 1) {
        const t = firstTextIn(c);
        if (t) return t;
      }
    }
    return null;
  }

  /**
   * 前 / 后一个文本节点（先看同层兄弟，再往上找一层）。
   * 往上只找一层：再往上就是跨段落/跨页面了，词不可能跨过去。
   */
  function prevTextNode(node) {
    let cur = node;
    for (let hop = 0; cur && hop < 2; hop++) {
      let sib = cur.previousSibling;
      while (sib) {
        if (sib.nodeType === 3 && sib.nodeValue) return sib;
        const t = lastTextIn(sib);
        if (t) return t;
        sib = sib.previousSibling;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  function nextTextNode(node) {
    let cur = node;
    for (let hop = 0; cur && hop < 2; hop++) {
      let sib = cur.nextSibling;
      while (sib) {
        if (sib.nodeType === 3 && sib.nodeValue) return sib;
        const t = firstTextIn(sib);
        if (t) return t;
        sib = sib.nextSibling;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  /**
   * 两个字符在版面上是否紧邻（中间没有空格间隙）。
   *
   * 【为什么用版面而不是纯文本判断】一个词可能被切成两半放在两个节点里
   * （PDF 文本层按 span 切、HTML 里 <b>hel</b>lo）。这时必须接起来，
   * 否则点了半截词永远没反应。但两个**本来分开**的词（hello | world）
   * 版面上中间有空隙，靠文本无法区分，靠字符间距可以。
   */
  function charsAdjacent(nodeA, offA, nodeB, offB) {
    try {
      const r1 = document.createRange();
      r1.setStart(nodeA, offA);
      r1.setEnd(nodeA, offA + 1);
      const c1 = r1.getBoundingClientRect();
      const r2 = document.createRange();
      r2.setStart(nodeB, offB);
      r2.setEnd(nodeB, offB + 1);
      const c2 = r2.getBoundingClientRect();
      if (!c1 || !c2) return false;
      if (!c1.width && !c2.width) return false;
      // 不同行 → 绝不是同一个词
      const h = Math.min(c1.height || 0, c2.height || 0);
      if (Math.abs(c1.top - c2.top) > Math.max(4, h * 0.6)) return false;
      // 留 1.5px 容差：字距与浮点舍入误差
      return c2.left <= c1.right + 1.5;
    } catch (_) { return false; }
  }

  /** 单个字符的版面矩形。 */
  function charRect(node, i) {
    try {
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + 1);
      const b = r.getBoundingClientRect();
      if (!b || (!b.width && !b.height)) return null;
      return b;
    } catch (_) { return null; }
  }

  /**
   * 把「插入符位置」换算成「被点到的那个字符」。
   *
   * 【为什么不能直接用插入符位置】caretRangeFromPoint 给的是**字符边界**，
   * 落在边界上时到底是左边的字母还是右边的标点，它给不出答案：
   *  · 点在单词最后一个字母的右半边 → 边界落在字母与标点之间，
   *    按边界算会以为点在标点上 → 明明点了词却没反应（漏）；
   *  · 点在标点的左半边 → 同一条边界，按「前一个字符」算会以为点了单词（误）。
   * 两种错误方向相反、都很烦人，所以这里用字符的版面矩形按 x 坐标裁决：
   * 落在前一个字符上就用前一个，否则用当前字符。
   */
  function resolveCharOffset(node, offset, x) {
    const text = node.nodeValue || '';
    if (offset <= 0) return offset;
    if (offset >= text.length) {
      // 落在文本末尾（最后一个字符的右侧）
      if (!pr.isEnglishLetter(text[offset - 1])) return offset;
      const prev = charRect(node, offset - 1);
      if (!prev) return offset;
      // 紧贴最后一个字母的右边缘 → 算点在这个字母上；再往右（页边空白）不算
      return x <= prev.right + 2 ? offset - 1 : offset;
    }
    if (pr.isEnglishLetter(text[offset])) return offset;
    if (!pr.isEnglishLetter(text[offset - 1])) return offset;
    const prev = charRect(node, offset - 1);
    const next = charRect(node, offset);
    if (!prev || !next) return offset;
    const mid = (prev.right + next.left) / 2;
    return x <= mid ? offset - 1 : offset;
  }

  /**
   * 取落点所在的英文单词，返回 { word, range }；取不到返回 null。
   *
   * 词边界规则全部委托给 point-read-core（pr.pointReadWordRangeAt），
   * 这里只负责「落点 → 文本节点 → 跨节点补齐 → DOM Range」。
   */
  function pickWordAt(x, y) {
    const hit = textNodeAt(x, y);
    if (!hit) return null;
    const node = hit.node;
    const text = node.nodeValue || '';
    const offset = resolveCharOffset(node, hit.offset, x);
    const local = pr.pointReadWordRangeAt(text, offset);
    if (!local) return null;

    let startNode = node;
    let startOff = local.start;
    let endNode = node;
    let endOff = local.end;
    let word = text.slice(local.start, local.end);

    // 向左补齐：词首被切在节点边界（<b>hel</b>lo / PDF 文本层切分）
    let guard = 0;
    while (startOff === 0 && guard++ < 4) {
      const prev = prevTextNode(startNode);
      if (!prev) break;
      const pt = prev.nodeValue || '';
      let run = pt.length;
      while (run > 0 && pr.isAlnum(pt[run - 1])) run--;
      if (run >= pt.length) break;                 // 末尾没有词字符
      if (!charsAdjacent(prev, pt.length - 1, startNode, 0)) break;
      startNode = prev;
      startOff = run;
      word = pt.slice(run) + word;
    }

    // 向右补齐
    guard = 0;
    while (endOff === (endNode.nodeValue || '').length && guard++ < 4) {
      const next = nextTextNode(endNode);
      if (!next) break;
      const nt = next.nodeValue || '';
      let run = 0;
      while (run < nt.length && pr.isAlnum(nt[run])) run++;
      if (run === 0) break;                        // 开头没有词字符
      if (!charsAdjacent(endNode, endOff - 1, next, 0)) break;
      endNode = next;
      endOff = run;
      word = word + nt.slice(0, run);
    }

    if (!pr.isEnglishWord(word) || word.length > pr.MAX_WORD_LEN) return null;

    let range = null;
    try {
      range = document.createRange();
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
    } catch (_) { return null; }
    return { word: word, range: range };
  }

  /**
   * 把取到的单词 Range 序列化成正文位置锚点（收藏单词时记录「单词在文本中的位置」）。
   *
   * 口径与文档标注的锚点一致（见 annotation-dom.js）：start/end 是
   * document.body.textContent 的字符偏移，prefix/suffix 是前后各 40 字，
   * 文档重排后可据此兜底重新定位；heading/page 供列表展示与跨文档跳转。
   */
  function anchorOfRange(range) {
    try {
      const root = document.body;
      if (!root || !range) return null;
      const start = anDom.anOffsetOf(root, range.startContainer, range.startOffset);
      const end = anDom.anOffsetOf(root, range.endContainer, range.endOffset);
      if (!(start >= 0 && end > start)) return null;
      const full = anDom.anTextOf(root);
      let page = 0;
      try {
        const node = range.startContainer;
        const el = node && node.nodeType === 3 ? node.parentElement : node;
        const pel = el && el.closest ? el.closest('.page[data-page-number]') : null;
        if (pel) page = Number(pel.getAttribute('data-page-number')) || 0;
      } catch (_) { /* ignore */ }
      return {
        start: start,
        end: end,
        prefix: full.slice(Math.max(0, start - anDom.AN_PREFIX_LEN), start),
        suffix: full.slice(end, end + anDom.AN_PREFIX_LEN),
        scrollY: (typeof window !== 'undefined' && window.scrollY) || 0,
        heading: anDom.anHeadingNear(root, range.startContainer),
        page: page
      };
    } catch (_) { return null; }
  }

  // ---------------- 高亮 ----------------

  function clearHighlight() {
    if (hlRange) {
      try {
        if (window.CSS && CSS.highlights && typeof CSS.highlights.delete === 'function') {
          CSS.highlights.delete(HL_NAME);
        }
      } catch (_) { /* ignore */ }
      hlRange = null;
    }
    if (fallbackSpan && fallbackSpan.parentNode) {
      try {
        const parent = fallbackSpan.parentNode;
        parent.replaceChild(document.createTextNode(fallbackSpan.textContent || ''), fallbackSpan);
        parent.normalize();
      } catch (_) { /* ignore */ }
    }
    fallbackSpan = null;
  }

  function highlightRange(range) {
    clearHighlight();
    if (!range) return false;
    // 首选 CSS Custom Highlight API：不改 DOM，不会打乱 PDF 文本层与选区
    try {
      if (window.Highlight && window.CSS && CSS.highlights && typeof CSS.highlights.set === 'function') {
        CSS.highlights.set(HL_NAME, new Highlight(range));
        hlRange = range;
        return true;
      }
    } catch (_) { /* 落到兜底 */ }
    // 兜底：用 span 包住（老内核没有 Custom Highlight API）
    try {
      const span = document.createElement('span');
      span.className = 'mb-point-read-hit';
      range.surroundContents(span);
      fallbackSpan = span;
      return true;
    } catch (_) { return false; }
  }

  // ---------------- 事件 ----------------

  function onPointReadClick(e) {
    if (!enabled) return;
    if (!e || e.button !== 0) return;
    const t = e.target;
    if (t && t.closest && t.closest(SKIP_SEL)) return;
    // 用户正在划词（选区非空）→ 不抢：让划词 / 标注流程照常走
    try {
      const sel = document.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) return;
    } catch (_) { /* ignore */ }
    const hit = pickWordAt(e.clientX, e.clientY);
    if (!hit) {
      // 落在空白 / 中文 / 标点上：不猜词，但取消上一个词的选中状态
      // （点读模式下高亮是「当前选中词」的唯一反馈，点空白仍留着会像卡住）。
      clearHighlight();
      return;
    }
    try { e.preventDefault(); } catch (_) { /* ignore */ }
    // 先算位置锚点再高亮：兜底高亮可能包裹 span 改动 DOM 结构（textContent 不变），
    // 但 Range 指向的文本节点会被 split，提前算好偏移更稳。
    const anchor = anchorOfRange(hit.range);
    highlightRange(hit.range);
    try {
      ipcRenderer.sendToHost('mb-point-read-click', {
        word: hit.word,
        x: e.clientX || 0,
        y: e.clientY || 0,
        // 坐标换算用（宿主弹卡片的位置要用宿主坐标系）
        dpr: window.devicePixelRatio || 1,
        // 单词在正文中的位置（收藏到单词本时一并保存）
        anchor: anchor
      });
    } catch (_) { /* ignore */ }
  }

  // 宿主下发开关状态（切文档后 guest 的 preload 是新的，状态要重新下发）
  ipcRenderer.on('mb-point-read-mode', (_e, payload) => {
    const on = !!(payload && payload.enabled);
    enabled = on;
    if (on) injectStyle();
    else clearHighlight();
  });

  try {
    document.addEventListener('click', onPointReadClick, true);
  } catch (_) { /* ignore */ }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectStyle, { once: true });
  } else {
    injectStyle();
  }
})();

// -------------------------------------------------------------------
// 单词本：跳转到收藏时记录的单词位置
//
// 宿主单词本面板点「定位」时下发 mb-wordbook-jump（锚点与文档标注同口径）。
// 先按保存的字符偏移校验并定位；文档重排后偏移失效时用前后文兜底，
// 再不行按 PDF 页码 / scrollY 退到近似位置，最后回执是否成功。
// -------------------------------------------------------------------
(function setupWordbookJumpGuest() {
  const HL_NAME = 'mb-wordbook-jump';
  const STYLE_ID = 'mb-wordbook-jump-style';

  function ensureStyle() {
    try {
      if (document.getElementById(STYLE_ID)) return;
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = '::highlight(' + HL_NAME + '){background:rgba(255,196,0,.45);color:inherit}';
      (document.head || document.documentElement).appendChild(st);
    } catch (_) { /* ignore */ }
  }

  ipcRenderer.on('mb-wordbook-jump', (_e, payload) => {
    const p = payload || {};
    const anchor = p.anchor || null;
    const word = String(p.word || '');
    let ok = false;
    try {
      const root = document.body;
      const offsets = anchor ? anDom.anResolveOffsets(root, anchor, word) : null;
      if (offsets && offsets[1] > offsets[0]) {
        const range = anDom.anRangeFromOffsets(root, offsets[0], offsets[1]);
        if (range) {
          const node = range.startContainer;
          const el = node && node.nodeType === 3 ? node.parentElement : node;
          if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          try {
            if (window.CSS && CSS.highlights && window.Highlight) {
              ensureStyle();
              CSS.highlights.set(HL_NAME, new Highlight(range));
              setTimeout(() => {
                try { CSS.highlights.delete(HL_NAME); } catch (_) { /* ignore */ }
              }, 1800);
            }
          } catch (_) { /* 高亮失败不影响滚动定位 */ }
          ok = true;
        }
      }
    } catch (_) { /* ignore */ }
    // 兜底 1：PDF 页码
    if (!ok && anchor && Number(anchor.page) > 0) {
      try {
        const pel = document.querySelector('.page[data-page-number="' + Number(anchor.page) + '"]');
        if (pel) {
          pel.scrollIntoView({ block: 'start' });
          ok = true;
        }
      } catch (_) { /* ignore */ }
    }
    // 兜底 2：保存时的滚动位置
    if (!ok && anchor && Number(anchor.scrollY) > 0) {
      try { window.scrollTo(0, Number(anchor.scrollY)); ok = true; } catch (_) { /* ignore */ }
    }
    try {
      ipcRenderer.sendToHost('mb-wordbook-jumped', { id: String(p.id || ''), ok: ok });
    } catch (_) { /* ignore */ }
  });
})();

// -------------------------------------------------------------------
// 单词本悬浮释义：收藏过的单词在文档右侧空白处竖排显示音标与释义
//
// 宿主工具栏「悬浮释义」开关打开时下发 mb-wordbook-float-mode（带全部单词本
// 条目）。本段：
//  1. 扫描正文文本节点，按 wordbook-float-core 的规则找收藏词命中，
//     从后往前包进 <span class="mb-wbf-mark">。包裹不改变 textContent，
//     标注/点读/进度等按字符偏移锚定的能力零影响（同标注的包裹策略）；
//  2. IntersectionObserver 只关注**视口内**的标记：把这些标记对应的释义卡
//     收进「文档右侧空白栏」——fixed 竖列，每张卡按对应单词的纵向位置排序、
//     依次向下错开（wbfStackCards），永不互相重叠；卡片列右对齐贴视口右缘，
//     栏宽取「正文右边界到视口右缘」的实际留白（wbfPlanColumn）：
//     PDF 用文本层实测文字右边界，Markdown/HTML 用正文容器右边界；
//     留白不够时退化为贴右缘的窄浮栏，尽量少遮挡正文；
//     同一单词同屏只保留最靠上的一张卡（避免一屏多张重复卡）；
//     浮卡挂到 documentElement —— 刻意放在 body 之外：标注/单词本/阅读进度
//     的锚点都是 body.textContent 的字符偏移，浮卡文本混进 body 会让这些
//     偏移在悬浮模式下整体漂移；夜间阅读只反色 canvas/PDF 页面元素；
//     滚动 / resize / PDF 缩放时按标记的最新矩形重排；
//  3. 卡片 pointer-events:none —— 永不拦截阅读、划词与点击；
//  4. 关闭开关 / 切走文档时移除全部标记与浮卡，normalize 还原文本节点。
//
// 【PDF】文本层由阅读器逐页异步构建，宿主下发模式时可能还没建好 ——
// mb-pdf-text-ready（全部页建完）后重扫一次。缩放/适应宽度只重绘 canvas，
// 文本层经 --scale-factor 整体缩放不重建，标记不会丢，无需重扫；
// 但页面宽度会变 → 监听 mb-pdf-zoom / mb-pdf-fit 重新规划右侧栏位置。
// 【中英混排】CJK 视为词边界（见 wordbook-float-core.js 注释），
// 紧贴中文的英文单词也能得到悬浮释义。
// -------------------------------------------------------------------
(function setupWordbookFloatGuest() {
  const MARK_CLASS = 'mb-wbf-mark';
  const TIP_CLASS = 'mb-wbf-tip';
  const STYLE_ID = 'mb-wordbook-float-style';
  const MAX_TIPS_VISIBLE = 60;   // 同屏浮卡上限：密集页不铺成卡片海
  // 右侧释义栏布局常量（几何/排布计算在 wordbook-float-core.js 的
  // wbfPlanColumn / wbfStackCards，Node 单测可直接覆盖）
  const COL_MARGIN = 8;          // 卡片列距视口右缘的留白
  const COL_MIN_W = 140;         // 右侧留白至少这么宽（屏幕 px）才放栏，再窄文字难读
  const COL_MAX_W = 300;         // 单张卡最大宽度
  const COL_GAP = 6;             // 相邻卡片间距
  const COL_BOTTOM_INSET = 64;   // 底部留白：避开宿主右下角的「标注/摘要/索引」状态胶囊
  // 悬浮释义不介入的元素：PDF 阅读器工具栏/目录/HUD、表单控件（与点读同口径），
  // 外加自己的标记与浮卡（防御性：浮卡文本里也可能出现收藏词）
  const SKIP_SEL = '#mbPdfToolbar, #mbPdfOutline, #mbPdfHud, [role="toolbar"],' +
    ' input, textarea, select, button, option, [data-no-point-read],' +
    '.' + MARK_CLASS + ', .' + TIP_CLASS;
  const SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1,
    TEXTAREA: 1, INPUT: 1, SELECT: 1, BUTTON: 1, OPTION: 1
  };

  let enabled = false;
  let lastItems = [];        // 最近一次下发的条目：PDF 文本层就绪后重扫要用
  let dict = null;           // Map 归一词 → 条目
  let marks = [];            // [{ span, tip, shown, visible, item, key }]
  let shownCount = 0;
  let io = null;
  let scrollBound = false;
  let layoutRaf = 0;
  let reapplyTimer = 0;
  // 宿主整页缩放倍数（webview.setZoomLevel 放大后 > 1）：释义卡按屏幕尺寸恒定渲染，
  // 尺寸/间距除以该倍数换算成 CSS px，浏览器放大后卡片不会跟着变大盖住正文
  let zoomFactor = 1;
  // 宿主右侧预留栏模式：卡片由宿主画在文档视口之外的右列（不覆盖正文）；
  // dockCardW 为卡片宽度（屏幕 px）。false 时退回 guest 内贴右缘浮栏（兼容旧宿主）
  let dockMode = false;
  let dockCardW = 300;
  let dockColW = 316;        // 宿主右侧栏总宽（屏幕 px）：判断页边空白是否够放一整列
  // PDF：每页文本层实测的文字右边界缓存（WeakMap pageEl → { w, n, right }）
  const pdfRightCache = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

  function ensureStyle() {
    try {
      if (document.getElementById(STYLE_ID)) return;
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = [
        // 命中词：柔和绿底（与标注黄、点读黄、批注蓝区分开）
        '.' + MARK_CLASS + '{background:rgba(34,197,94,.22);border-radius:2px;color:inherit}',
        // 悬浮释义卡：fixed 定位，直挂 documentElement；宽度由 JS 按右侧留白设置。
        // --wbf-k（=1/整页缩放）把字号/内边距/间距换算成 CSS px，使卡片屏幕尺寸恒定
        '.' + TIP_CLASS + '{position:fixed;z-index:2147483000;box-sizing:border-box;',
        'padding:calc(7px * var(--wbf-k,1)) calc(10px * var(--wbf-k,1));',
        'border:1px solid rgba(15,23,42,.16);border-radius:calc(8px * var(--wbf-k,1));background:#fff;color:#1f2328;',
        'box-shadow:0 6px 20px rgba(0,0,0,.18);pointer-events:none;overflow-wrap:anywhere;',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;',
        'font-size:calc(12px * var(--wbf-k,1));line-height:1.55}',
        '.' + TIP_CLASS + ' .wbf-word{font-size:calc(13px * var(--wbf-k,1));font-weight:650;color:#0969da}',
        '.' + TIP_CLASS + ' .wbf-ph{margin-left:calc(6px * var(--wbf-k,1));color:#57606a;font-size:calc(12px * var(--wbf-k,1))}',
        '.' + TIP_CLASS + ' .wbf-def{margin-top:calc(3px * var(--wbf-k,1));color:#24292f;white-space:pre-wrap;word-break:break-word;',
        'display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}'
      ].join('');
      (document.head || document.documentElement).appendChild(st);
    } catch (_) { /* ignore */ }
  }

  /** 文本节点是否应跳过：表单控件 / 阅读器 UI / 脚本样式 / 可编辑区。 */
  function skipNode(node) {
    const p = node.parentElement;
    if (!p) return true;
    const tag = String(p.tagName || '').toUpperCase();
    if (SKIP_TAGS[tag]) return true;
    if (p.isContentEditable) return true;
    try {
      if (p.closest && p.closest(SKIP_SEL)) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function clear() {
    if (io) { try { io.disconnect(); } catch (_) { /* ignore */ } io = null; }
    if (layoutRaf) {
      try { cancelAnimationFrame(layoutRaf); } catch (_) { /* ignore */ }
      layoutRaf = 0;
    }
    for (const m of marks) {
      if (m.tip && m.tip.parentNode) {
        try { m.tip.parentNode.removeChild(m.tip); } catch (_) { /* ignore */ }
      }
      m.tip = null;
      m.shown = false;
      m.visible = false;
    }
    for (const m of marks) {
      const span = m.span;
      const parent = span && span.parentNode;
      if (!parent) continue;
      try {
        // 还原文本：子节点搬回原位、去掉 span（同 anUnwrapAnnotation 的做法）
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
      } catch (_) { /* ignore */ }
    }
    marks = [];
    shownCount = 0;
    sendCards([]);
    try { if (document.body) document.body.normalize(); } catch (_) { /* ignore */ }
  }

  /** 把右侧栏卡片数据发给宿主（宿主在预留列里按 top 绝对定位渲染）。
   *  meta = { docRight, floatBeside }：docRight 为文档（纸面/正文列）右缘相对
   *  guest 视口左缘的屏幕 px；floatBeside 表示右侧页边空白够宽、可直接贴文档摆放。 */
  function sendCards(cards, meta) {
    if (!dockMode) return;
    try {
      const payload = { cards: cards || [] };
      if (meta) {
        payload.docRight = meta.docRight;
        payload.floatBeside = !!meta.floatBeside;
      }
      ipcRenderer.sendToHost('mb-wordbook-float-cards', payload);
    } catch (_) { /* ignore */ }
  }

  function apply(items) {
    lastItems = Array.isArray(items) ? items : [];
    clear();
    dict = wbfBuildDict(lastItems);
    if (!dict || !dict.size) { report(); return; }
    ensureStyle();
    const root = document.body;
    if (!root) {
      // DOM 还没就绪：宿主下发可能早于 body 构建，DOMContentLoaded 后补一次
      try {
        document.addEventListener('DOMContentLoaded', () => {
          if (enabled) apply(lastItems);
        }, { once: true });
      } catch (_) { /* ignore */ }
      report();
      return;
    }

    // ① 收集命中：先收集再改 DOM，避免遍历过程中节点被 split 失效（同 anWrapAnnotation）
    const found = [];
    let total = 0;
    let scanned = 0;
    let node = null;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
      while ((node = walker.nextNode())) {
        const txt = node.nodeValue || '';
        scanned += txt.length;
        if (!txt || !txt.trim() || skipNode(node)) continue;
        const ms = wbfFindMatches(txt, dict);
        if (!ms.length) continue;
        found.push({ node: node, ms: ms });
        total += ms.length;
        if (total >= WBF_MAX_MATCHES || scanned >= WBF_MAX_SCAN_CHARS) break;
      }
    } catch (_) { /* 遍历失败按「没有命中」处理 */ }

    // ② 包裹：每个文本节点内从后往前，保证靠前命中的偏移在同一节点上仍有效
    for (const f of found) {
      if (marks.length >= WBF_MAX_MATCHES) break;
      const sorted = f.ms.slice().sort((a, b) => b.start - a.start);
      for (const m of sorted) {
        if (marks.length >= WBF_MAX_MATCHES) break;
        try {
          const range = document.createRange();
          range.setStart(f.node, m.start);
          range.setEnd(f.node, m.end);
          const span = document.createElement('span');
          span.className = MARK_CLASS;
          range.surroundContents(span);
          marks.push({
            span: span, tip: null, shown: false, visible: false,
            item: dict.get(m.key) || null, key: m.key
          });
        } catch (_) { /* 单个失败不影响其它 */ }
      }
    }

    // ③ 视口可见性 → 重排右侧释义栏
    setupObserver();
    bindScrollReposition();
    report();
    scheduleLayout();
  }

  function setupObserver() {
    if (!marks.length) return;
    try {
      io = new IntersectionObserver((entries) => {
        for (const en of entries) {
          const rec = en.target && en.target.__mbWbfRec;
          if (!rec) continue;
          rec.visible = !!en.isIntersecting;
        }
        scheduleLayout();
      }, { threshold: 0 });
      for (const m of marks) {
        m.span.__mbWbfRec = m;
        io.observe(m.span);
      }
    } catch (_) {
      // 内核不支持 IntersectionObserver：退化为全部按可见处理
      io = null;
      for (const m of marks) m.visible = true;
      scheduleLayout();
    }
  }

  // ---------------- 右侧空白栏布局 ----------------

  /** 卡片是否已创建；返回 tip 元素（失败返回 null）。 */
  function ensureTip(rec) {
    if (rec.tip) return rec.tip;
    const item = rec.item || {};
    const tip = document.createElement('div');
    tip.className = TIP_CLASS;
    const w = document.createElement('span');
    w.className = 'wbf-word';
    w.textContent = String(item.word || '');
    tip.appendChild(w);
    if (item.phonetic) {
      const ph = document.createElement('span');
      ph.className = 'wbf-ph';
      ph.textContent = '/' + item.phonetic + '/';
      tip.appendChild(ph);
    }
    if (item.translation) {
      const d = document.createElement('div');
      d.className = 'wbf-def';
      d.textContent = String(item.translation);
      tip.appendChild(d);
    }
    // 挂到 documentElement 而不是 body：标注/单词本/进度的锚点都是
    // body.textContent 的字符偏移，浮卡文本若混进 body 会污染这些偏移
    // （文末附近的 prefix/suffix 上下文、全文搜索都会带上浮卡文字）。
    try { document.documentElement.appendChild(tip); } catch (_) { return null; }
    tip.style.display = 'none';
    rec.tip = tip;
    return tip;
  }

  /** 顶部安全区：PDF 阅读器工具栏是 fixed 覆盖层，卡片不能压到它下面。
   *  k = 1/整页缩放：常量留白按屏幕 px 换算成 CSS px。 */
  function topInset(k) {
    const base = 12 * k;
    let top = base;
    try {
      const tb = document.getElementById('mbPdfToolbar');
      if (tb) {
        const r = tb.getBoundingClientRect();
        if (r.height > 0 && r.top < 12) top = Math.max(top, Math.round(r.bottom) + 8 * k);
      }
    } catch (_) { /* ignore */ }
    return top;
  }

  /** 单页文本层里文字的最右边界（视口坐标）；按页宽/子节点数缓存，滚动不必重算。 */
  function pageTextRight(el, layer) {
    let w = 0;
    try { w = el.getBoundingClientRect().width; } catch (_) { w = 0; }
    const n = layer.childElementCount;
    const cached = pdfRightCache ? pdfRightCache.get(el) : null;
    if (cached && Math.abs(cached.w - w) < 0.5 && cached.n === n) return cached.right;
    let right = 0;
    const kids = layer.children;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!k || String(k.tagName || '').toUpperCase() !== 'SPAN') continue;
      let r = null;
      try { r = k.getBoundingClientRect(); } catch (_) { r = null; }
      if (r && r.width > 0 && r.right > right) right = r.right;
    }
    if (pdfRightCache) {
      try { pdfRightCache.set(el, { w: w, n: n, right: right }); } catch (_) { /* ignore */ }
    }
    return right;
  }

  /** 文档视觉右缘（视口坐标 CSS px）：PDF 取可见纸面右边，HTML/Markdown 取正文列右边。
   *  用于宿主把释义栏紧贴文档右侧页边空白摆放（与 computeContentRight 的「文字右缘」不同）。 */
  function measureDocRight(vw, vh) {
    const pdfRoot = document.getElementById('mbPdfPages');
    if (pdfRoot) {
      let maxR = 0;
      try {
        const pages = pdfRoot.querySelectorAll('.page');
        for (let i = 0; i < pages.length; i++) {
          const r = pages[i].getBoundingClientRect();
          if (!r || r.width <= 0 || r.bottom <= 0 || r.top >= vh) continue;
          if (r.right > maxR) maxR = r.right;
        }
      } catch (_) { /* ignore */ }
      if (maxR > 0) return Math.min(maxR, vw);
    }
    let best = 0;
    try {
      const cands = document.querySelectorAll('main, article, [role="main"], .md-body, .markdown-body');
      for (let i = 0; i < cands.length; i++) {
        const r = cands[i].getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= vh) continue;
        if (r.right > best) best = r.right;
      }
    } catch (_) { /* ignore */ }
    return best > 0 ? Math.min(best, vw) : vw;
  }

  /**
   * 正文内容区的右边界（视口坐标）：右侧释义栏只能放在它右边。
   *  - PDF：可见页文本层里文字的最右边界；纸面超出视口（放大阅读）或扫描页
   *    无文字时退回纸面右边界 / 视口右缘；
   *  - Markdown/HTML：正文容器（.md-body / main / article）的 content box 右缘；
   *  - 都拿不到（纯文本等铺满整宽的内容）：按铺满视口处理。
   */
  function computeContentRight(vw, vh) {
    const pdfRoot = document.getElementById('mbPdfPages');
    if (pdfRoot) {
      let textMax = 0;
      let pageMax = 0;
      let pages = null;
      try { pages = pdfRoot.querySelectorAll('.page'); } catch (_) { pages = null; }
      if (pages && pages.length) {
        for (let i = 0; i < pages.length; i++) {
          const el = pages[i];
          let pr = null;
          try { pr = el.getBoundingClientRect(); } catch (_) { pr = null; }
          if (!pr || pr.width <= 0 || pr.bottom <= 0 || pr.top >= vh) continue;
          if (pr.right > pageMax) pageMax = pr.right;
          const layer = el.querySelector('.textLayer');
          if (!layer) continue;
          const tr = pageTextRight(el, layer);
          if (tr > textMax) textMax = tr;
        }
        // 文字右边界才是「正文边界」：纸面因居中/取整略微超出视口时，纸内右侧仍有
        // 留白（文字只排到版心右缘），不能因为纸面超界就放弃测量而把卡片甩到正文上；
        // 只有文字本身确实顶出视口（textMax >= vw）才按无留白处理。
        if (textMax > 0) return Math.min(textMax, vw);
        if (pageMax > 0) return Math.min(pageMax, vw);
      }
    }
    let best = 0;
    try {
      const cands = document.querySelectorAll('main, article, [role="main"], .md-body, .markdown-body');
      for (let i = 0; i < cands.length; i++) {
        const el = cands[i];
        let r = null;
        try { r = el.getBoundingClientRect(); } catch (_) { r = null; }
        if (!r || r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= vh) continue;
        let right = r.right;
        try {
          const padR = parseFloat(getComputedStyle(el).paddingRight) || 0;
          right -= padR;
        } catch (_) { /* ignore */ }
        if (right > best) best = right;
      }
    } catch (_) { /* ignore */ }
    return best > 0 ? Math.min(best, vw) : vw;
  }

  function scheduleLayout() {
    if (!enabled || layoutRaf) return;
    try {
      layoutRaf = requestAnimationFrame(() => {
        layoutRaf = 0;
        try { layoutTips(); } catch (_) { /* ignore */ }
      });
    } catch (_) { layoutRaf = 0; }
  }

  /** 重新规划右侧空白栏并把视口内可见标记的释义卡摆进去。 */
  function layoutTips() {
    if (!enabled) return;
    const vw = document.documentElement.clientWidth || window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw <= 0 || vh <= 0) return;

    // 整页缩放补偿：卡片按屏幕 px 恒定尺寸（除以 zoomFactor 换算成 CSS px），
    // 浏览器放大后字号/栏宽不跟着放大，右侧留白才装得下卡片、不压正文
    const z = (Number.isFinite(zoomFactor) && zoomFactor > 0.1) ? zoomFactor : 1;
    const sk = 1 / z;
    let plan;
    if (dockMode) {
      // 宿主右侧预留列模式：列内宽 dockCardW、左边距 DOCK_PAD（均为屏幕 px），
      // 换算成 guest CSS px 后量高度/排纵向位置；卡片不再画在文档视口里
      const cardW = Math.max(60, dockCardW) * sk;
      plan = {
        x: 8 * sk, width: cardW,
        top: topInset(sk), bottom: vh - COL_BOTTOM_INSET * sk, gap: COL_GAP * sk
      };
    } else {
      const contentRight = computeContentRight(vw, vh);
      plan = wbfPlanColumn({
        viewportWidth: vw, viewportHeight: vh, contentRight: contentRight,
        topInset: topInset(sk), bottomInset: COL_BOTTOM_INSET * sk,
        margin: COL_MARGIN * sk, minWidth: COL_MIN_W * sk, maxWidth: COL_MAX_W * sk, gap: COL_GAP * sk
      });
    }

    // ① 收集当前视口内可见的标记，按纵向（再横向）排序
    const vis = [];
    for (const rec of marks) {
      if (!rec.visible) continue;
      let r = null;
      try { r = rec.span.getBoundingClientRect(); } catch (_) { r = null; }
      if (!r || (!r.width && !r.height)) continue;
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      vis.push({ rec: rec, top: r.top, left: r.left });
    }
    vis.sort((a, b) => (a.top - b.top) || (a.left - b.left));

    // ② 同词只取最靠上的一处（wbfStackCards 里还会再按 key 去重/排序）
    const picked = [];
    const seenKeys = new Set();
    for (const v of vis) {
      const k = v.rec.key || '';
      if (!k || seenKeys.has(k)) continue;
      seenKeys.add(k);
      if (picked.length >= MAX_TIPS_VISIBLE) break;
      const tip = ensureTip(v.rec);
      if (!tip) continue;
      tip.style.setProperty('--wbf-k', String(sk));
      tip.style.width = plan.width + 'px';
      tip.style.left = plan.x + 'px';
      tip.style.display = '';           // 同一帧内量高度后再定位
      picked.push({ key: k, anchorY: v.top - 2 * sk, height: tip.offsetHeight || 60 * sk, rec: v.rec });
    }

    // ③ 排进右侧竖栏：卡片按对应单词的纵向位置对齐、密集处顺延、不重叠
    const result = wbfStackCards(picked, { top: plan.top, bottom: plan.bottom, gap: plan.gap });
    const placedByKey = new Map();
    for (const it of result.placed) placedByKey.set(it.key, it);
    for (const rec of marks) rec.shown = false;
    shownCount = 0;

    if (dockMode) {
      // ④a 宿主右侧栏模式：guest 内的 tip 只用来量高度，一律保持隐藏；
      // 排好的卡片数据（top/height 换算成屏幕 px）交给宿主渲染到右侧空白列
      for (const rec of marks) {
        if (rec.tip) rec.tip.style.display = 'none';
      }
      const cards = [];
      for (const it of picked) {
        const place = placedByKey.get(it.key);
        if (!place) continue;
        const rec = it.rec;
        const item = (rec && rec.item) || {};
        cards.push({
          key: it.key,
          word: String(item.word || ''),
          phonetic: String(item.phonetic || ''),
          translation: String(item.translation || ''),
          top: Math.round(place.y * z),
          height: Math.round(place.height * z),
          width: Math.round(plan.width * z)
        });
      }
      // 文档右缘与右侧页边空白宽度（屏幕 px）：宿主据此决定贴文档右缘还是让出一列
      const docRightCss = measureDocRight(vw, vh);
      const blankScreen = Math.max(0, vw - docRightCss) * z;
      sendCards(cards, {
        docRight: Math.round(docRightCss * z),
        floatBeside: blankScreen >= dockColW + 6
      });
      return;
    }

    // ④b 旧宿主兜底：先全部隐藏（重复出现的词 / 超出底边的卡不留残影），再摆放入选的卡
    for (const rec of marks) {
      if (rec.tip) rec.tip.style.display = 'none';
    }
    for (const it of picked) {
      const place = placedByKey.get(it.key);
      if (!place) continue;
      const rec = it.rec;
      const tip = rec.tip;
      if (!tip) continue;
      tip.style.left = plan.x + 'px';
      tip.style.top = place.y + 'px';
      tip.style.display = '';
      rec.shown = true;
      shownCount++;
    }
  }

  function bindScrollReposition() {
    if (scrollBound) return;
    scrollBound = true;
    try {
      // 捕获阶段：任何滚动容器（window / 内部滚动元素）的 scroll 都能接到
      document.addEventListener('scroll', scheduleLayout, true);
      // 宿主整页缩放（webview.setZoomLevel）会让 guest 触发 resize：顺便问一次最新缩放倍数
      window.addEventListener('resize', () => { requestZoom(); scheduleLayout(); });
      // PDF 缩放/适应宽度：页面宽度与文字边界变了，但没有 scroll/resize 事件
      window.addEventListener('mb-pdf-zoom', scheduleLayout);
      window.addEventListener('mb-pdf-fit', scheduleLayout);
    } catch (_) { /* ignore */ }
  }

  /** 向宿主询问当前整页缩放倍数（resize 可能来自浏览器整页缩放）。 */
  function requestZoom() {
    try { ipcRenderer.sendToHost('mb-wordbook-float-zoom-req', {}); } catch (_) { /* ignore */ }
  }

  /** 命中统计回传宿主：按钮标题据此提示「命中 N 处 / 无命中 / 单词本为空」。 */
  function report() {
    try {
      ipcRenderer.sendToHost('mb-wordbook-float-stats', {
        enabled: enabled,
        marks: marks.length,
        words: dict && dict.size ? dict.size : 0
      });
    } catch (_) { /* ignore */ }
  }

  // 宿主下发开关 + 单词本条目（切标签 / 页面重载后会重新下发）
  ipcRenderer.on('mb-wordbook-float-mode', (_e, payload) => {
    const on = !!(payload && payload.enabled);
    enabled = on;
    dockMode = !!(on && payload && payload.dock);
    const cw = Number(payload && payload.cardWidth);
    if (cw > 40) dockCardW = Math.min(420, cw);
    const dw = Number(payload && payload.dockWidth);
    if (dw > 80) dockColW = Math.min(600, dw);
    // 整页缩放倍数随模式下发；老宿主没带就主动问一次，收到后再重排
    const pz = Number(payload && payload.zoom);
    if (Number.isFinite(pz) && pz > 0.1) zoomFactor = Math.max(0.5, Math.min(5, pz));
    else requestZoom();
    if (!on) {
      lastItems = [];
      dict = null;
      clear();
      report();
      return;
    }
    apply((payload && payload.items) || []);
    requestZoom();
  });

  // 宿主回报的最新整页缩放倍数 → 重排右侧栏（卡片尺寸恒定，不随页面放大）
  ipcRenderer.on('mb-wordbook-float-zoom', (_e, payload) => {
    const nz = Number(payload && payload.zoom);
    if (!Number.isFinite(nz) || nz <= 0.1) return;
    const next = Math.max(0.5, Math.min(5, nz));
    if (Math.abs(next - zoomFactor) > 0.001) {
      zoomFactor = next;
      scheduleLayout();
    }
  });

  // PDF：宿主下发可能早于文本层构建完成，全部页建完后重扫一次
  try {
    window.addEventListener('mb-pdf-text-ready', () => {
      if (!enabled) return;
      clearTimeout(reapplyTimer);
      reapplyTimer = setTimeout(() => { if (enabled) apply(lastItems); }, 60);
    });
  } catch (_) { /* ignore */ }
})();
