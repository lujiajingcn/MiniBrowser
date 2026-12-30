'use strict';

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

module.exports = {
  classifyVideoUrl,
  normalizeUrl,
  collectVideoSources,
  findVideoInPath,
  shouldAttachPageM3u8,
  pickVideoAtPoint,
  MIN_VIDEO_EDGE,
  normalizeTitleText,
  siteKeyFromHost,
  siteTextKeys,
  isSiteOnlyText,
  stripSiteSuffix,
  isTitleBlockWord,
  looksLikeIdentifier,
  pickSmartTitle,
  isRelativeTimeText,
  containsRelativeTime,
  titleFromDescription,
  TITLE_TEXT_MAX,
  TITLE_MAX_LEN,
  TITLE_BLOCK_WORDS,
  TITLE_SCORE
};
