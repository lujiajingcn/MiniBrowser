'use strict';

/**
 * 阅读模式（Reader Mode）：把网页正文抽出来，覆盖一层干净的阅读视图。
 *
 * 【为什么做成「独立源码 + executeJavaScript 注入」而不是写进 preload】
 * 阅读视图要隐藏原页面、操作的是网页真实 DOM；preload 跑在隔离世界，拿不到页面节点。
 * 因此与 element-eraser.js 同一套注入形态：宿主同步 XHR 读源码，再 executeJavaScript 注入主世界。
 *
 * 【两个运行环境】
 *  - 浏览器主世界：注入后挂到 window.__mbReaderMode，宿主调用 enter/exit/toggle/isOn/getText；
 *  - Node（单测）：module.exports 只导出不碰 DOM 的纯逻辑，DOM 由调用方作为参数传入。
 *
 * 纯逻辑部分在模块加载时不读取 document / window，因此 Node 里 require 不会因缺少 DOM 而报错。
 */

(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) {
    // Node/CommonJS：只导出纯逻辑便于单测；浏览器入口在无 document 的环境下调用会返回 ok:false
    module.exports = {
      extractArticle: api.extractArticle,
      scoreCandidate: api.scoreCandidate,
      sanitizeHtml: api.sanitizeHtml,
      absolutizeUrl: api.absolutizeUrl,
      normalizeOptions: api.normalizeOptions,
      DEFAULT_OPTIONS: api.DEFAULT_OPTIONS,
      MIN_TEXT_LENGTH: api.MIN_TEXT_LENGTH
    };
  }
  // 浏览器主世界：挂到 window 供宿主调用。不用 else：个别页面自己定义了全局 module，两个出口都要走
  if (root && (typeof root.document !== 'undefined' || (typeof window !== 'undefined' && root === window))) {
    root.__mbReaderMode = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (win) {
  'use strict';

  /** 正文少于该字数视为提取失败：不打开空阅读视图，由宿主提示用户 */
  const MIN_TEXT_LENGTH = 200;

  /** 阅读视图默认参数（opts 全部可选，缺省走这里） */
  const DEFAULT_OPTIONS = {
    theme: 'light', fontSize: 18, fontFamily: 'serif', maxWidth: 720,
    // 排版：行高、段距、首行缩进、两端对齐、双栏、隐藏图片
    lineHeight: 1.8, paragraphGap: 1.15, textIndent: 0, justify: false,
    columns: 1, hideImages: false
  };

  // ---------- 通用小工具 ----------

  function clampNumber(value, fallback, min, max) {
    const n = typeof value === 'number' ? value : parseFloat(value);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  /** 折叠空白（含不换行空格、零宽空格、BOM），用于字数统计与标题归一化 */
  function normalizeText(value) {
    return String(value == null ? '' : value).replace(/[\s\u00a0\u200b\ufeff]+/g, ' ').trim();
  }

  /** 安全读取属性：元素缺失或 getAttribute 抛错时返回空串 */
  function attrOf(el, name) {
    try {
      return el && typeof el.getAttribute === 'function' ? String(el.getAttribute(name) || '') : '';
    } catch (_) {
      return '';
    }
  }

  /** 元素 id + class 拼成的语义签名，用于识别 comment / sidebar / article-content 一类命名 */
  function signatureOf(el) {
    if (!el || el.nodeType !== 1) return '';
    let id = '';
    try { id = String(el.getAttribute('id') || ''); } catch (_) { id = ''; }
    let cls = '';
    try {
      cls = typeof el.className === 'string' ? el.className : String(attrOf(el, 'class'));
    } catch (_) {
      cls = '';
    }
    return (id + ' ' + cls).replace(/\s+/g, ' ').trim();
  }

  // ---------- HTML 实体 ----------

  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
    colon: ':', tab: '\t', newline: '\n', sol: '/', quest: '?',
    num: '#', period: '.', percnt: '%', comma: ',', equals: '=', plus: '+'
  };

  /**
   * 把 HTML 实体解码一次（命名实体 + 十进制/十六进制数字实体）。
   * 必须「先解码再校验协议」：属性值写成 jav&#x61;script: 时，只按字面检查会被绕过。
   */
  function decodeEntitiesOnce(value) {
    return String(value == null ? '' : value).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, function (m, body) {
      if (body.charAt(0) === '#') {
        const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
        const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return '';
      }
      const key = body.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : m;
    });
  }

  function escapeAttr(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** 文本节点只转义尖括号：实体保持原样，避免 &amp; 被二次转义成 &amp;amp; */
  function escapeText(value) {
    return String(value == null ? '' : value).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ---------- 地址处理 ----------

  /**
   * 取 URL 的协议名（小写），相对地址返回空串。
   * 先解码实体、去掉空白与控制字符：浏览器解析 javascript: 时会忽略它们。
   */
  function schemeOf(raw) {
    const norm = decodeEntitiesOnce(String(raw == null ? '' : raw)).replace(/[\u0000-\u0020\u007f]+/g, '');
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(norm);
    return m ? m[1].toLowerCase() : '';
  }

  const BASE_FALLBACK_RE = /^(https?:)\/\/([^\/?#]+)([^?#]*)/i;

  /** 没有 URL 构造器或 base 非法时的手工相对地址解析，只处理 http(s) 基准 */
  function resolveRelativeFallback(rel, base) {
    const m = BASE_FALLBACK_RE.exec(String(base || '').trim());
    if (!m) return rel;
    const scheme = m[1];
    const origin = scheme + '//' + m[2];
    if (rel.indexOf('//') === 0) return scheme + rel;
    if (rel.charAt(0) === '/') return origin + rel;
    if (rel.charAt(0) === '#') return String(base).split('#')[0] + rel;
    const dir = m[3].slice(0, m[3].lastIndexOf('/') + 1) || '/';
    return origin + dir + rel;
  }

  /**
   * 相对地址转绝对地址；危险协议（javascript: / vbscript: / file:，以及非位图的 data:）直接返回空串。
   * 没有 base 时退回手工拼接；解析失败也不会把可疑原始值放出去。
   */
  function absolutizeUrl(raw, base) {
    if (raw == null) return '';
    const s = String(raw).replace(/^[\s\u0000-\u001f]+|[\s\u0000-\u001f]+$/g, '');
    if (!s) return '';
    const scheme = schemeOf(s);
    if (scheme === 'javascript' || scheme === 'vbscript' || scheme === 'file') return '';
    if (scheme === 'data') {
      // 只放行位图内联图片：data:image/svg+xml 可以内嵌脚本，一律拒绝
      const compact = s.replace(/[\u0000-\u0020\u007f]+/g, '');
      if (!/^data:image\/(png|jpe?g|gif|webp|bmp)[;,]/i.test(compact)) return '';
      return s;
    }
    if (scheme) return s;
    try {
      if (typeof URL === 'function') {
        const parsed = base && String(base).trim() ? new URL(s, String(base)) : new URL(s);
        return parsed.href;
      }
    } catch (_) { /* base 缺失/非法或没有 URL 构造器：走手工兜底 */ }
    return resolveRelativeFallback(s, base);
  }

  /**
   * 按用途校验地址：href 只允许 http/https/mailto/tel/ftp 与相对地址；
   * img src 额外允许 blob: 与位图 data:。先走 absolutizeUrl 复用危险协议拦截。
   */
  function safeUrlValue(raw, kind, base) {
    const v = absolutizeUrl(raw, base);
    if (!v) return '';
    const scheme = schemeOf(v);
    if (!scheme) return v;
    if (kind === 'img') {
      return (scheme === 'http' || scheme === 'https' || scheme === 'blob' || scheme === 'data') ? v : '';
    }
    return (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel' || scheme === 'ftp' || scheme === 'ftps') ? v : '';
  }

  // ---------- HTML 白名单清洗（纯字符串实现，Node 里也能跑） ----------

  // 标签 => 允许保留的属性。属性之外一律丢弃：页面样式不进入阅读视图，保留 class/style 只会给原站 CSS 留后门
  const ALLOWED_TAGS = {
    a: ['href'], img: ['src', 'alt', 'title'], br: [], hr: [], p: [], div: [], span: [],
    // section：EPUB 章节容器（doc-convert 写 data-mb-chapter 章节名，目录用）
    section: ['data-mb-chapter'],
    h1: [], h2: [], h3: [], h4: [], h5: [], h6: [],
    ul: [], ol: ['start'], li: [], dl: [], dt: [], dd: [],
    blockquote: [], pre: [], code: [], kbd: [], samp: [], var: [],
    em: [], strong: [], b: [], i: [], u: [], s: [], del: [], ins: [], mark: [], small: [], sub: [], sup: [],
    figure: [], figcaption: [], picture: [],
    table: [], caption: [], thead: [], tbody: [], tfoot: [], tr: [], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'], col: [], colgroup: [],
    time: ['datetime'], abbr: ['title'], q: []
  };

  const VOID_TAGS = { br: 1, hr: 1, img: 1, col: 1 };

  // 连同内容整块删除的元素：脚本/样式/表单控件/嵌入内容等，其文本不属于正文
  const DROP_BLOCK_RE = /<(script|style|noscript|template|iframe|frame|frameset|noframes|object|embed|applet|svg|math|form|textarea|select|button|canvas|video|audio|title|base|link|meta)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  // 落单的危险标签（未闭合的 <script>、单独出现的 </svg> 等）单独剔除
  const DANGER_TAG_RE = /<\/?(?:script|style|noscript|template|iframe|frame|frameset|noframes|object|embed|applet|svg|math|form|textarea|select|button|canvas|video|audio|title|base|link|meta|source)\b[^>]*>/gi;
  const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  /** 反复移除危险元素整块直到不再变化：抵御 <scr<script>ipt> 这类套娃拼出新标签 */
  function stripDangerousBlocks(html) {
    let cur = html;
    for (let i = 0; i < 8; i++) {
      const next = cur.replace(DROP_BLOCK_RE, '');
      if (next === cur) break;
      cur = next;
    }
    // 残下的危险标签去掉标签壳；夹在里面的文本后续会被当普通文本转义
    return cur.replace(DANGER_TAG_RE, '');
  }

  /** 清洗单个标签的属性，返回形如 ' href="..."' 的片段（已转义） */
  function buildSanitizedAttrs(tag, attrSrc, base) {
    const allowed = ALLOWED_TAGS[tag];
    if (!allowed || !allowed.length || !attrSrc) return '';
    let out = '';
    const seen = Object.create(null);
    ATTR_RE.lastIndex = 0;
    let m;
    while ((m = ATTR_RE.exec(attrSrc))) {
      const name = m[1].toLowerCase();
      if (allowed.indexOf(name) < 0 || seen[name]) continue;
      const raw = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
      const val = decodeEntitiesOnce(raw).trim();
      if (!val) continue;
      let finalVal = '';
      if (name === 'href') {
        finalVal = safeUrlValue(val, 'href', base);
        if (!finalVal) continue;
      } else if (name === 'src') {
        finalVal = safeUrlValue(val, 'img', base);
        if (!finalVal) continue;
      } else if (name === 'colspan' || name === 'rowspan') {
        if (!/^\d{1,3}$/.test(val)) continue;
        const n = parseInt(val, 10);
        if (!(n >= 1)) continue;
        finalVal = String(n);
      } else if (name === 'start') {
        if (!/^-?\d{1,6}$/.test(val)) continue;
        finalVal = val;
      } else if (name === 'datetime') {
        if (!/^[0-9T:\-+.Z ]{1,40}$/i.test(val)) continue;
        finalVal = val;
      } else {
        finalVal = val.length > 1000 ? val.slice(0, 1000) : val;
      }
      seen[name] = true;
      out += ' ' + name + '="' + escapeAttr(finalVal) + '"';
    }
    return out;
  }

  /**
   * 白名单式清洗 HTML 字符串：只保留阅读视图认识的标签与属性，文本里的尖括号转义。
   * @param {string} html 待清洗的 HTML
   * @param {string} [base] 相对地址转绝对地址用的基准 URL（extractArticle 传入 doc.baseURI）
   * @returns {string} 清洗后的 HTML
   */
  function sanitizeHtml(html, base) {
    if (html == null) return '';
    let s = String(html);
    // 注释与 CDATA 不是正文；注释还会干扰标签边界判断，先剔除
    s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    s = stripDangerousBlocks(s);

    let out = '';
    let last = 0;
    TAG_RE.lastIndex = 0;
    let m;
    while ((m = TAG_RE.exec(s))) {
      if (m.index > last) out += escapeText(s.slice(last, m.index));
      last = TAG_RE.lastIndex;
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrSrc = m[3] || '';
      if (!Object.prototype.hasOwnProperty.call(ALLOWED_TAGS, tag)) continue; // 不在白名单：去标签留文本
      if (closing) {
        if (!VOID_TAGS[tag]) out += '</' + tag + '>';
        continue;
      }
      let attrs = buildSanitizedAttrs(tag, attrSrc, base);
      if (tag === 'img' && attrs.indexOf(' src="') < 0) continue; // 没有可用地址的图片直接丢掉
      if (tag === 'a' && attrs.indexOf(' href="') >= 0) attrs += ' rel="noopener noreferrer"';
      out += '<' + tag + attrs + '>';
    }
    if (last < s.length) out += escapeText(s.slice(last));
    return out;
  }

  // ---------- 正文提取（纯逻辑：只操作传入的 Document，不读全局） ----------

  // 整块丢弃的标签：脚本、页面骨架、交互控件、嵌入内容、图片的懒加载 source 等
  const NOISE_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, NAV: 1, HEADER: 1, FOOTER: 1, ASIDE: 1,
    FORM: 1, LABEL: 1, BUTTON: 1, SELECT: 1, OPTION: 1, OPTGROUP: 1, TEXTAREA: 1, INPUT: 1,
    IFRAME: 1, FRAME: 1, FRAMESET: 1, NOFRAMES: 1, OBJECT: 1, EMBED: 1, APPLET: 1,
    SVG: 1, MATH: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, SOURCE: 1, TRACK: 1,
    DIALOG: 1, MENU: 1, LINK: 1, META: 1, BASE: 1, TITLE: 1, HEAD: 1, MAP: 1, AREA: 1
  };

  // 负向语义：评论、分享、侧栏、推荐、广告、导航等区域；既用于容器打分降权，也用于从选中容器里剪掉噪声块
  const NOISE_SIG_RE = /(^|[\s_-])(comment|comments|comment-list|disqus|reply|replies|respond|sidebar|side-bar|footer|header|nav|navbar|navigation|menu|submenu|share|sharing|social|related|recommend|recommended|recommendation|advert|advertisement|advertising|ad|ads|banner|promo|promotion|popup|modal|cookie|cookies|breadcrumb|breadcrumbs|pagination|pager|paging|toolbar|widget|subscribe|subscription|newsletter|login|signin|signup|sponsor|sponsored|outbrain|taboola|masthead|topbar|skip-link)(?=[\s_-]|$)/i;

  // 正向语义：正文容器的常见命名
  const POSITIVE_SIG_RE = /(^|[\s_-])(article|articlebody|article-body|content|entry|entry-content|main|main-content|post|post-content|post-body|text|story|blog|markdown|prose|read)(?=[\s_-]|$)/i;

  const CANDIDATE_SELECTOR = 'article, main, [role="main"], [role="article"], section, div, td, blockquote, pre, [itemprop="articleBody"]';

  const BLOCKISH_TAGS = {
    DIV: 1, SECTION: 1, UL: 1, OL: 1, ASIDE: 1, NAV: 1, FORM: 1, TABLE: 1, FIGURE: 1,
    P: 1, DL: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1, BLOCKQUOTE: 1, MAIN: 1
  };

  /** 统计容器内文字量、链接密度、段落/标点数等打分需要的特征 */
  function computeStats(el) {
    const text = normalizeText(el.textContent);
    const len = text.length;
    let linkLen = 0;
    let linkCount = 0;
    let pCount = 0;
    let liCount = 0;
    let brCount = 0;
    let mediaCount = 0;
    let formCount = 0;
    if (typeof el.querySelectorAll === 'function') {
      const links = el.querySelectorAll('a');
      for (let i = 0; i < links.length; i++) {
        linkLen += normalizeText(links[i].textContent).length;
        linkCount++;
      }
      pCount = el.querySelectorAll('p').length;
      liCount = el.querySelectorAll('li').length;
      brCount = el.querySelectorAll('br').length;
      mediaCount = el.querySelectorAll('img, table, pre, blockquote, figure').length;
      formCount = el.querySelectorAll('input, select, textarea, button').length;
    }
    const punctMatches = text.match(/[。！？；，、：,.!?;:]/g);
    return {
      len: len,
      linkLen: linkLen,
      linkCount: linkCount,
      linkDensity: len > 0 ? Math.min(1, linkLen / len) : 0,
      pCount: pCount,
      liCount: liCount,
      brCount: brCount,
      mediaCount: mediaCount,
      formCount: formCount,
      punctCount: punctMatches ? punctMatches.length : 0
    };
  }

  /**
   * 给候选容器打分：分数越高越像正文。
   * 底分 = 文字量 ×（1 - 链接密度）；再乘上段落/标点带来的结构加成与语义标签加成，
   * 负向命名（评论、侧栏、分享…）重罚。思路源自 Readability，但去掉了它的兄弟合并等复杂步骤。
   * @param {Element} el 候选容器（可以是脱离文档的克隆节点）
   * @returns {number} 分数；元素无效或文字过少返回 0
   */
  function scoreCandidate(el) {
    if (!el || el.nodeType !== 1) return 0;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'html' || tag === 'head') return 0;
    const st = computeStats(el);
    if (st.len < 25) return 0;
    // 底分：链接文字不算正文，纯链接列表的底分趋近 0
    let score = st.len * (1 - st.linkDensity);
    if (score <= 0) return 0;
    // 结构加成：成篇正文有段落、句读、换行；设上限防止超长列表刷分
    score *= 1 +
      Math.min(st.pCount, 40) * 0.045 +
      Math.min(st.liCount, 40) * 0.01 +
      Math.min(st.punctCount, 80) * 0.012 +
      Math.min(st.brCount, 60) * 0.004;
    // 图片、表格、代码块、引用：正文的常见组成
    score *= 1 + Math.min(st.mediaCount, 12) * 0.01;
    // 链接密度：超过三分之一偏导航/相关推荐，超过一半基本不是正文
    if (st.linkDensity > 0.5) score *= 0.15;
    else if (st.linkDensity > 0.3) score *= 0.55;
    // 表单控件密集：登录、搜索、评论编辑器
    if (st.formCount > 0) score *= 1 / (1 + Math.min(st.formCount, 10) * 0.3);
    // 语义标签
    if (tag === 'article') score *= 1.45;
    else if (tag === 'main') score *= 1.25;
    const role = attrOf(el, 'role').toLowerCase();
    if (role === 'main') score *= 1.2;
    else if (role === 'article') score *= 1.25;
    const itemprop = attrOf(el, 'itemprop').toLowerCase();
    if (itemprop === 'articlebody' || itemprop === 'body') score *= 1.3;
    // body 只作兜底：页面上找不到更聚焦的容器时才让整页胜出
    if (tag === 'body') score *= 0.6;
    // class/id 命名语义
    const sig = signatureOf(el);
    if (sig) {
      if (NOISE_SIG_RE.test(sig) && !POSITIVE_SIG_RE.test(sig)) score *= 0.2;
      else if (POSITIVE_SIG_RE.test(sig)) score *= 1.12;
    }
    return Math.round(score * 100) / 100;
  }

  /** 收集克隆树里值得打分的候选容器（不含根节点自身，根节点由调用方另行兜底） */
  function collectCandidates(rootEl) {
    const out = [];
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return out;
    try {
      const list = rootEl.querySelectorAll(CANDIDATE_SELECTOR);
      for (let i = 0; i < list.length; i++) out.push(list[i]);
    } catch (_) {
      // 个别引擎不认属性选择器时退回纯标签选择器
      try {
        const list = rootEl.querySelectorAll('article, main, section, div, td');
        for (let i = 0; i < list.length; i++) out.push(list[i]);
      } catch (__) { /* ignore */ }
    }
    return out;
  }

  /**
   * 从选中的正文容器里剪掉负向命名（评论、分享、相关推荐…）的后代块。
   * 操作的是克隆树，删了也不影响原页面，所以可以放心删。
   */
  function pruneNoise(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    let nodes;
    try { nodes = container.querySelectorAll('[class],[id]'); } catch (_) { return; }
    const remove = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n === container) continue;
      if (!BLOCKISH_TAGS[String(n.tagName || '').toUpperCase()]) continue; // 只删块级容器，避免误删行内小元素
      const sig = signatureOf(n);
      if (!sig || !NOISE_SIG_RE.test(sig) || POSITIVE_SIG_RE.test(sig)) continue;
      remove.push(n);
    }
    for (let j = 0; j < remove.length; j++) {
      const n = remove[j];
      try { if (n.parentNode) n.parentNode.removeChild(n); } catch (_) { /* ignore */ }
    }
  }

  function measureTextLength(el) {
    if (!el) return 0;
    try { return normalizeText(el.textContent).length; } catch (_) { return 0; }
  }

  /**
   * 判断元素对读者是否不可见。克隆节点脱离文档后没有计算样式，
   * 所以这一步必须在原页面节点上做：优先 getComputedStyle，取不到再看属性与内联样式。
   */
  function isHiddenElement(el, view) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return true;
      if (attrOf(el, 'aria-hidden').toLowerCase() === 'true') return true;
    } catch (_) { /* ignore */ }
    try {
      if (view && typeof view.getComputedStyle === 'function') {
        const cs = view.getComputedStyle(el);
        if (cs) {
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
          // 整块透明的元素通常是跳转链接/占位层，不是给读者看的内容
          if (cs.opacity !== '' && parseFloat(cs.opacity) === 0) return true;
        }
      }
    } catch (_) { /* 取不到计算样式时退回属性与内联样式判断 */ }
    return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrOf(el, 'style'));
  }

  // 懒加载图片常把真地址放在 data-* 里，src 只放 1x1 占位图
  const LAZY_IMG_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-original-src', 'data-url', 'data-echo', 'data-lazyload', 'data-lazy', 'data-image'];
  const PLACEHOLDER_SRC_RE = /^(about:blank|data:image\/(?:gif|png);base64,[a-z0-9+/=]{1,160})$/i;

  function isPlaceholderSrc(src) {
    return !src || PLACEHOLDER_SRC_RE.test(String(src).trim());
  }

  /** 取图片真实地址：src 是占位图时依次查 data-* 与 srcset；都没有返回空串 */
  function readImageSrc(el) {
    const direct = String(attrOf(el, 'src') || '').trim();
    if (direct && !isPlaceholderSrc(direct)) return direct;
    for (let i = 0; i < LAZY_IMG_ATTRS.length; i++) {
      const v = String(attrOf(el, LAZY_IMG_ATTRS[i]) || '').trim();
      if (v && !isPlaceholderSrc(v)) return v;
    }
    const srcset = String(attrOf(el, 'srcset') || attrOf(el, 'data-srcset') || '').trim();
    if (srcset) {
      const first = srcset.split(',')[0].trim().split(/\s+/)[0];
      if (first && !isPlaceholderSrc(first)) return first;
    }
    return '';
  }

  /** 只搬运白名单属性；地址解析与转义统一交给后续 sanitizeHtml 校验 */
  function copyAllowedAttrs(src, dst, tag) {
    try {
      if (tag === 'a') {
        const href = src.getAttribute('href');
        if (href != null) dst.setAttribute('href', href);
      } else if (tag === 'img') {
        const s = readImageSrc(src);
        if (s) dst.setAttribute('src', s);
        const alt = src.getAttribute('alt');
        if (alt != null) dst.setAttribute('alt', alt);
        const title = src.getAttribute('title');
        if (title != null) dst.setAttribute('title', title);
      } else if (tag === 'td' || tag === 'th') {
        const cs = src.getAttribute('colspan');
        if (cs != null) dst.setAttribute('colspan', cs);
        const rs = src.getAttribute('rowspan');
        if (rs != null) dst.setAttribute('rowspan', rs);
      } else if (tag === 'ol') {
        const start = src.getAttribute('start');
        if (start != null) dst.setAttribute('start', start);
      } else if (tag === 'time') {
        const dt = src.getAttribute('datetime');
        if (dt != null) dst.setAttribute('datetime', dt);
      } else if (tag === 'abbr') {
        const t = src.getAttribute('title');
        if (t != null) dst.setAttribute('title', t);
      } else if (tag === 'section') {
        // EPUB 章节名（doc-convert 从 toc.ncx/nav 写入），目录 collectHeadings 用
        const ch = src.getAttribute('data-mb-chapter');
        if (ch != null) dst.setAttribute('data-mb-chapter', ch);
      }
    } catch (_) { /* 属性读取失败不影响节点本身 */ }
  }

  /**
   * 边遍历原页面的活节点，边重建一棵「干净克隆树」：
   *  - 原页面一个节点都不动（退出阅读模式时页面完好无损）；
   *  - 过滤隐藏元素只能趁节点还在文档里时做（能拿到计算样式）；
   *  - 剔除 script/style/nav/header/footer/aside/form/iframe/svg 等噪声标签。
   */
  function buildCleanTree(node, doc, view) {
    if (!node) return null;
    const nt = node.nodeType;
    if (nt === 3) return doc.createTextNode(node.nodeValue || '');
    if (nt !== 1) return null; // 注释、处理指令等不参与正文
    const upper = String(node.tagName || '').toUpperCase();
    if (NOISE_TAGS[upper]) return null;
    if (isHiddenElement(node, view)) return null;
    const tag = upper.toLowerCase();
    const el = doc.createElement(tag);
    copyAllowedAttrs(node, el, tag);
    if (tag === 'img' && !attrOf(el, 'src')) return null; // 拿不到真实地址的图片不留空白占位
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const child = buildCleanTree(kids[i], doc, view);
      if (child) el.appendChild(child);
    }
    return el;
  }

  /** 把克隆容器序列化成 HTML 字符串；HTML 文档走 innerHTML，XML 文档退回 XMLSerializer */
  function serializeNode(doc, el) {
    try {
      if (typeof el.innerHTML === 'string') return el.innerHTML;
    } catch (_) { /* ignore */ }
    try {
      const View = doc.defaultView;
      const Serializer = (View && View.XMLSerializer) || (typeof XMLSerializer === 'function' ? XMLSerializer : null);
      if (Serializer) return new Serializer().serializeToString(el);
    } catch (_) { /* ignore */ }
    return '';
  }

  /** 标题优先级：og:title/twitter:title → 与 <title> 吻合的 h1 → <title> → 首个 h1 */
  function pickTitle(doc) {
    let metaTitle = '';
    let h1 = '';
    let docTitle = '';
    try {
      const metas = typeof doc.querySelectorAll === 'function'
        ? doc.querySelectorAll('meta[property="og:title"], meta[name="twitter:title"], meta[property="twitter:title"]')
        : [];
      for (let i = 0; i < metas.length; i++) {
        const c = normalizeText(attrOf(metas[i], 'content'));
        if (c) { metaTitle = c; break; }
      }
    } catch (_) { /* ignore */ }
    try { docTitle = normalizeText(doc.title || ''); } catch (_) { docTitle = ''; }
    try {
      const hs = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('h1') : [];
      for (let i = 0; i < hs.length; i++) {
        const t = normalizeText(hs[i].textContent);
        if (t) { h1 = t; break; }
      }
    } catch (_) { /* ignore */ }
    const clip = function (s) { return s.length > 200 ? s.slice(0, 200).trim() : s; };
    if (metaTitle) return clip(metaTitle);
    // 很多站点把站点名拼进 <title>（「标题 - 站点名」）；h1 往往是干净标题，此时优先 h1
    if (h1 && docTitle && docTitle !== h1 && docTitle.indexOf(h1) >= 0) return clip(h1);
    if (docTitle) return clip(docTitle);
    if (h1) return clip(h1);
    return '';
  }

  function pickLang(doc) {
    try {
      const rootEl = doc.documentElement;
      let lang = rootEl && typeof rootEl.getAttribute === 'function'
        ? String(rootEl.getAttribute('lang') || rootEl.getAttribute('xml:lang') || '')
        : '';
      lang = lang.trim();
      if (!lang && typeof doc.querySelector === 'function') {
        const meta = doc.querySelector('meta[http-equiv="content-language"]');
        if (meta) lang = normalizeText(attrOf(meta, 'content'));
      }
      return lang.slice(0, 20);
    } catch (_) { return ''; }
  }

  /** 作者/来源署名：先看 meta，再看页面里常见的署名节点 */
  function pickByline(doc) {
    const selectors = [
      'meta[name="author"]',
      'meta[property="article:author"]',
      '[itemprop="author"]',
      '[rel="author"]',
      '#byline', '.byline', '[class*="byline"]', '[class*="author"]'
    ];
    for (let i = 0; i < selectors.length; i++) {
      let el = null;
      try { el = typeof doc.querySelector === 'function' ? doc.querySelector(selectors[i]) : null; } catch (_) { el = null; }
      if (!el) continue;
      let txt = '';
      try {
        const isMeta = String(el.tagName || '').toUpperCase() === 'META';
        txt = normalizeText(isMeta ? attrOf(el, 'content') : el.textContent);
      } catch (_) { txt = ''; }
      if (!txt || txt.length > 120) continue;
      if (/^https?:\/\//i.test(txt)) continue; // article:author 多半是作者主页链接，不是署名
      return txt;
    }
    return '';
  }

  /**
   * 从 Document 提取正文。
   * @param {Document} doc 目标文档（浏览器里是 window.document；单测可传任意 Document 实现）
   * @returns {{title:string, byline:string, contentHtml:string, textLength:number, lang:string}}
   */
  function extractArticle(doc) {
    const empty = { title: '', byline: '', contentHtml: '', textLength: 0, lang: '' };
    if (!doc || typeof doc.createElement !== 'function') return empty;
    try {
      const title = pickTitle(doc);
      const lang = pickLang(doc);
      empty.title = title;
      empty.lang = lang;
      let host = doc.body || null;
      if (!host && typeof doc.getElementsByTagName === 'function') {
        host = doc.getElementsByTagName('body')[0] || null;
      }
      if (!host) return empty;

      const view = doc.defaultView || null;
      const clean = buildCleanTree(host, doc, view);
      if (!clean) return empty;

      const base = String(doc.baseURI || (doc.location && doc.location.href) || '');

      // 在克隆树上挑分数最高的容器；克隆的 body 作为兜底候选先放进去比较
      let best = null;
      let bestScore = 0;
      const consider = function (el) {
        if (!el) return;
        let sc = 0;
        try { sc = scoreCandidate(el); } catch (_) { sc = 0; }
        if (sc > bestScore) { bestScore = sc; best = el; }
      };
      consider(clean);
      const found = collectCandidates(clean);
      for (let i = 0; i < found.length; i++) consider(found[i]);
      if (!best || bestScore <= 0) return empty;

      pruneNoise(best);
      const contentHtml = sanitizeHtml(serializeNode(doc, best), base);
      const textLength = measureTextLength(best);
      return {
        title: title,
        byline: pickByline(doc),
        contentHtml: contentHtml,
        textLength: textLength,
        lang: lang
      };
    } catch (_) {
      return empty; // 提取失败不向外抛：调用方按 too-short 处理
    }
  }

  // ---------- 阅读视图（仅浏览器主世界使用） ----------

  const ROOT_ID = 'mb-reader-root';
  const STYLE_ID = 'mb-reader-style';
  const HTML_CLASS = 'mb-reader-on';

  const FONT_SERIF = 'Georgia, "Times New Roman", "Songti SC", "SimSun", serif';
  const FONT_SANS = '-apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", Arial, sans-serif';

  // 阅读视图的全部样式都限定在 #mb-reader-root 之下（主题变量也定义在根节点上），不污染原页面。
  // 只有 html.mb-reader-on 的两条规则用于隐藏原页面。
  // 关键属性加 !important：原页面可能用 !important 写 body/p 等规则，必须压得住。
  const READER_CSS = `
html.mb-reader-on { overflow: hidden !important; }
html.mb-reader-on > body { display: none !important; }

#mb-reader-root {
  --mb-rm-bg: #ffffff;
  --mb-rm-fg: #1f2328;
  --mb-rm-muted: #6b7280;
  --mb-rm-border: #e5e7eb;
  --mb-rm-link: #0969da;
  --mb-rm-code: #f3f4f6;
  --mb-rm-panel: #f6f8fa;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: none !important;
  max-height: none !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  z-index: 2147483647 !important;
  display: block !important;
  overflow: hidden !important;
  background: var(--mb-rm-bg) !important;
  color: var(--mb-rm-fg) !important;
  font-family: Georgia, "Times New Roman", "Songti SC", "SimSun", serif !important;
  font-size: 18px !important;
  font-weight: 400 !important;
  line-height: 1.8 !important;
  text-align: left !important;
  text-indent: 0 !important;
  letter-spacing: normal !important;
  word-spacing: normal !important;
  white-space: normal !important;
  direction: ltr !important;
  transform: none !important;
  filter: none !important;
  opacity: 1 !important;
  visibility: visible !important;
  box-sizing: border-box !important;
  -webkit-text-size-adjust: 100%;
}
#mb-reader-root[data-theme="sepia"] {
  --mb-rm-bg: #f4ecd8;
  --mb-rm-fg: #4a3b2a;
  --mb-rm-muted: #85745c;
  --mb-rm-border: #e0d3b8;
  --mb-rm-link: #8a4b1f;
  --mb-rm-code: #eadfc6;
  --mb-rm-panel: #efe4cc;
}
#mb-reader-root[data-theme="dark"] {
  --mb-rm-bg: #16181c;
  --mb-rm-fg: #d6d8dc;
  --mb-rm-muted: #9aa0a6;
  --mb-rm-border: #343840;
  --mb-rm-link: #7ab8ff;
  --mb-rm-code: #24272d;
  --mb-rm-panel: #202329;
}
#mb-reader-root *,
#mb-reader-root *::before,
#mb-reader-root *::after {
  box-sizing: border-box !important;
}
#mb-reader-root #mb-reader-scroll {
  position: absolute !important;
  top: 0 !important;
  left: 0 !important;
  width: 100% !important;
  height: 100vh !important;
  overflow-y: auto !important;
  overflow-x: hidden !important;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  margin: 0 !important;
  padding: 56px 24px 96px !important;
  outline: none !important;
  background: var(--mb-rm-bg) !important;
  color: var(--mb-rm-fg) !important;
}
#mb-reader-root #mb-reader-bar {
  position: fixed !important;
  top: 12px !important;
  right: 16px !important;
  left: auto !important;
  z-index: 5 !important;
  display: flex !important;
  align-items: center;
  gap: 8px;
  margin: 0 !important;
  padding: 0 !important;
}
#mb-reader-root #mb-reader-exit {
  -webkit-appearance: none !important;
  appearance: none !important;
  display: inline-block !important;
  margin: 0 !important;
  padding: 8px 14px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 6px !important;
  background: var(--mb-rm-panel) !important;
  color: var(--mb-rm-fg) !important;
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", Arial, sans-serif !important;
  font-size: 13px !important;
  font-weight: 500 !important;
  line-height: 1.2 !important;
  text-transform: none !important;
  cursor: pointer !important;
  opacity: 0.85;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
}
#mb-reader-root #mb-reader-exit:hover { opacity: 1; }
#mb-reader-root #mb-reader-exit:focus-visible { outline: 2px solid var(--mb-rm-link); outline-offset: 2px; }

/* ---- 排版扩展：双栏 / 隐藏图片 / 朗读高亮 / 搜索命中 ---- */
#mb-reader-root #mb-reader-article {
  column-count: var(--mb-rm-cols, 1) !important;
  column-gap: 2.2em !important;
}
#mb-reader-root[data-images="hidden"] #mb-reader-content img,
#mb-reader-root[data-images="hidden"] #mb-reader-content figure,
#mb-reader-root[data-images="hidden"] #mb-reader-content picture,
#mb-reader-root[data-images="hidden"] #mb-reader-content svg { display: none !important; }
#mb-reader-root .mb-rm-sent { background: transparent !important; }
#mb-reader-root .mb-rm-sent.mb-rm-speaking {
  background: rgba(255, 214, 10, 0.45) !important;
  border-radius: 3px;
}
#mb-reader-root mark.mb-rm-hit {
  background: rgba(255, 214, 10, 0.5) !important;
  color: inherit !important;
  padding: 0 !important;
}
#mb-reader-root mark.mb-rm-hit.mb-rm-hit-current { background: rgba(255, 138, 0, 0.62) !important; }
#mb-reader-root .mb-rm-btn {
  -webkit-appearance: none !important;
  appearance: none !important;
  display: inline-block !important;
  margin: 0 !important;
  padding: 8px 12px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 6px !important;
  background: var(--mb-rm-panel) !important;
  color: var(--mb-rm-fg) !important;
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif !important;
  font-size: 13px !important;
  font-weight: 500 !important;
  line-height: 1.2 !important;
  cursor: pointer !important;
  opacity: 0.85;
}
#mb-reader-root .mb-rm-btn:hover { opacity: 1; }
#mb-reader-root .mb-rm-btn.mb-rm-on {
  background: var(--mb-rm-link) !important;
  color: #fff !important;
  border-color: var(--mb-rm-link) !important;
  opacity: 1;
}
#mb-reader-root .mb-rm-panel {
  position: fixed !important;
  top: 56px !important;
  right: 16px !important;
  z-index: 6 !important;
  width: 300px !important;
  max-height: 62vh !important;
  overflow-y: auto !important;
  padding: 8px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 8px !important;
  background: var(--mb-rm-panel) !important;
  color: var(--mb-rm-fg) !important;
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif !important;
  font-size: 13px !important;
  line-height: 1.5 !important;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18) !important;
}
#mb-reader-root .mb-rm-panel.hidden { display: none !important; }
#mb-reader-root .mb-rm-search-row {
  display: flex !important;
  gap: 6px !important;
  align-items: center !important;
}
#mb-reader-root .mb-rm-search-row input {
  flex: 1 1 auto !important;
  min-width: 0 !important;
  padding: 5px 8px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 6px !important;
  background: var(--mb-rm-bg) !important;
  color: var(--mb-rm-fg) !important;
  font: inherit !important;
  outline: none !important;
}
#mb-reader-root .mb-rm-search-row button {
  padding: 5px 8px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 6px !important;
  background: var(--mb-rm-bg) !important;
  color: var(--mb-rm-fg) !important;
  cursor: pointer !important;
  font: inherit !important;
  white-space: nowrap !important;
}
#mb-reader-root .mb-rm-search-info {
  font-size: 12px !important;
  color: var(--mb-rm-muted) !important;
  white-space: nowrap !important;
}
#mb-reader-root .mb-rm-toc-title { font-weight: 600 !important; margin-bottom: 6px !important; }
#mb-reader-root .mb-rm-toc-item {
  display: block !important;
  width: 100% !important;
  text-align: left !important;
  padding: 4px 6px !important;
  border: 0 !important;
  border-radius: 5px !important;
  background: transparent !important;
  color: var(--mb-rm-fg) !important;
  cursor: pointer !important;
  font: inherit !important;
  line-height: 1.4 !important;
}
#mb-reader-root .mb-rm-toc-item:hover { background: var(--mb-rm-bg) !important; }
@media (max-width: 860px) {
  #mb-reader-root #mb-reader-article { column-count: 1 !important; }
}
#mb-reader-root #mb-reader-article {
  display: block !important;
  max-width: var(--mb-rm-mw, 720px) !important;
  margin: 0 auto !important;
  padding: 0 !important;
  background: transparent !important;
  color: var(--mb-rm-fg) !important;
  font-family: var(--mb-rm-ff, Georgia, "Times New Roman", "Songti SC", "SimSun", serif) !important;
  font-size: var(--mb-rm-fs, 18px) !important;
  font-weight: 400 !important;
  line-height: var(--mb-rm-lh, 1.8) !important;
  text-align: var(--mb-rm-align, left) !important;
  word-wrap: break-word !important;
  overflow-wrap: break-word !important;
}
#mb-reader-root #mb-reader-title {
  display: block !important;
  margin: 0 0 0.45em !important;
  padding: 0 !important;
  border: 0 !important;
  color: var(--mb-rm-fg) !important;
  font-family: inherit !important;
  font-size: 1.75em !important;
  font-weight: 700 !important;
  line-height: 1.3 !important;
  letter-spacing: normal !important;
}
#mb-reader-root #mb-reader-byline {
  margin: 0 0 1.8em !important;
  padding: 0 0 1em !important;
  border: 0 !important;
  border-bottom: 1px solid var(--mb-rm-border) !important;
  color: var(--mb-rm-muted) !important;
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", Arial, sans-serif !important;
  font-size: 0.8em !important;
  line-height: 1.5 !important;
}
#mb-reader-root #mb-reader-content {
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
  color: var(--mb-rm-fg) !important;
  font-size: inherit !important;
  line-height: inherit !important;
}
#mb-reader-root #mb-reader-content p { margin: 0 0 var(--mb-rm-ps, 1.15em) !important; padding: 0 !important; }
#mb-reader-root #mb-reader-content > p { text-indent: var(--mb-rm-indent, 0) !important; }
#mb-reader-root #mb-reader-content div { margin: 0 !important; padding: 0 !important; background: transparent !important; }
#mb-reader-root #mb-reader-content h1,
#mb-reader-root #mb-reader-content h2,
#mb-reader-root #mb-reader-content h3,
#mb-reader-root #mb-reader-content h4,
#mb-reader-root #mb-reader-content h5,
#mb-reader-root #mb-reader-content h6 {
  margin: 1.6em 0 0.6em !important;
  padding: 0 !important;
  border: 0 !important;
  color: var(--mb-rm-fg) !important;
  font-family: inherit !important;
  font-weight: 700 !important;
  line-height: 1.35 !important;
  background: transparent !important;
}
#mb-reader-root #mb-reader-content h1 { font-size: 1.55em !important; }
#mb-reader-root #mb-reader-content h2 { font-size: 1.35em !important; }
#mb-reader-root #mb-reader-content h3 { font-size: 1.2em !important; }
#mb-reader-root #mb-reader-content h4 { font-size: 1.08em !important; }
#mb-reader-root #mb-reader-content h5 { font-size: 1em !important; }
#mb-reader-root #mb-reader-content h6 { font-size: 0.95em !important; }
#mb-reader-root #mb-reader-content a {
  color: var(--mb-rm-link) !important;
  text-decoration: underline !important;
  text-underline-offset: 2px;
  background: transparent !important;
}
#mb-reader-root #mb-reader-content img {
  display: block !important;
  max-width: 100% !important;
  height: auto !important;
  margin: 1.2em auto !important;
  padding: 0 !important;
  border: 0 !important;
  border-radius: 4px;
  background: transparent !important;
}
#mb-reader-root #mb-reader-content figure { margin: 1.2em 0 !important; padding: 0 !important; max-width: 100% !important; }
#mb-reader-root #mb-reader-content figcaption {
  margin: 0.5em 0 0 !important;
  color: var(--mb-rm-muted) !important;
  font-size: 0.82em !important;
  line-height: 1.5 !important;
  text-align: center !important;
}
#mb-reader-root #mb-reader-content ul,
#mb-reader-root #mb-reader-content ol {
  margin: 0 0 1.15em !important;
  padding: 0 0 0 1.6em !important;
  list-style-position: outside !important;
}
#mb-reader-root #mb-reader-content ul { list-style-type: disc !important; }
#mb-reader-root #mb-reader-content ol { list-style-type: decimal !important; }
#mb-reader-root #mb-reader-content li { margin: 0.3em 0 !important; }
#mb-reader-root #mb-reader-content li p { margin: 0 0 0.4em !important; }
#mb-reader-root #mb-reader-content dl { margin: 0 0 1.15em !important; }
#mb-reader-root #mb-reader-content dt { font-weight: 700 !important; }
#mb-reader-root #mb-reader-content dd { margin: 0 0 0.5em 1.4em !important; }
#mb-reader-root #mb-reader-content blockquote {
  margin: 1.2em 0 !important;
  padding: 0.2em 0 0.2em 1em !important;
  border: 0 !important;
  border-left: 3px solid var(--mb-rm-border) !important;
  color: var(--mb-rm-muted) !important;
  background: transparent !important;
}
#mb-reader-root #mb-reader-content pre {
  display: block !important;
  margin: 1.2em 0 !important;
  padding: 12px 14px !important;
  border: 1px solid var(--mb-rm-border) !important;
  border-radius: 6px !important;
  background: var(--mb-rm-code) !important;
  color: var(--mb-rm-fg) !important;
  font-family: Consolas, "Courier New", monospace !important;
  font-size: 0.85em !important;
  line-height: 1.55 !important;
  white-space: pre !important;
  overflow-x: auto !important;
  tab-size: 4;
}
#mb-reader-root #mb-reader-content code {
  padding: 0.1em 0.3em !important;
  border-radius: 3px !important;
  background: var(--mb-rm-code) !important;
  color: var(--mb-rm-fg) !important;
  font-family: Consolas, "Courier New", monospace !important;
  font-size: 0.9em !important;
}
#mb-reader-root #mb-reader-content pre code { padding: 0 !important; background: transparent !important; font-size: inherit !important; }
#mb-reader-root #mb-reader-content table {
  display: block !important;
  width: auto !important;
  max-width: 100% !important;
  margin: 1.2em 0 !important;
  overflow-x: auto !important;
  border-collapse: collapse !important;
  font-size: 0.9em !important;
  line-height: 1.5 !important;
}
#mb-reader-root #mb-reader-content th,
#mb-reader-root #mb-reader-content td {
  padding: 6px 10px !important;
  border: 1px solid var(--mb-rm-border) !important;
  background: transparent !important;
  color: var(--mb-rm-fg) !important;
  text-align: left !important;
  vertical-align: top !important;
}
#mb-reader-root #mb-reader-content th { background: var(--mb-rm-code) !important; font-weight: 700 !important; }
#mb-reader-root #mb-reader-content hr { height: 0 !important; margin: 2em 0 !important; padding: 0 !important; border: 0 !important; border-top: 1px solid var(--mb-rm-border) !important; }
#mb-reader-root #mb-reader-content sub,
#mb-reader-root #mb-reader-content sup { font-size: 0.75em !important; line-height: 0 !important; }
#mb-reader-root #mb-reader-content mark { background: #fff3a3 !important; color: inherit !important; }
#mb-reader-root #mb-reader-content kbd,
#mb-reader-root #mb-reader-content samp { font-family: Consolas, "Courier New", monospace !important; font-size: 0.9em !important; }
`;

  // 一次阅读会话的状态：root/scroll 是面板节点引用，scrollPos 是原页面滚动位置（body 隐藏后滚动量会归零，退出时要还原）
  let state = { on: false, root: null, scroll: null, scrollPos: null, sentences: [], headings: [] };
  let keyHandler = null;

  /**
   * 把阅读模式的开/关状态告诉宿主：工具栏按钮的高亮与面板文案要跟着真实状态走。
   * 退出可能由页面内的「退出阅读」按钮或 Esc 触发，宿主并不知情，之前表现为按钮一直亮着。
   * 这里在主世界派发事件，由 webview-preload 监听后转成 sendToHost（与 mb-pdf-* 同一套形态）。
   * Node 下没有 dispatchEvent，直接跳过；派发失败也绝不能影响阅读模式本身。
   */
  function notifyHost(on) {
    try {
      if (!win || typeof win.dispatchEvent !== 'function' || typeof win.CustomEvent !== 'function') return;
      win.dispatchEvent(new win.CustomEvent('mb-reader-state', { detail: { on: !!on } }));
    } catch (_) { /* 通知宿主失败不影响阅读模式本身 */ }
  }

  /** 取当前文档：Node 下没有 document，返回 null，浏览器入口据此返回 ok:false */
  function getDoc() {
    try {
      if (win && win.document) return win.document;
    } catch (_) { /* ignore */ }
    return null;
  }

  /** 把宿主传来的 opts 规整成合法取值（非法值回退默认），字号/宽度做上下限钳制 */
  function normalizeOptions(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const theme = (o.theme === 'light' || o.theme === 'sepia' || o.theme === 'dark') ? o.theme : DEFAULT_OPTIONS.theme;
    const fontFamily = o.fontFamily === 'sans' ? 'sans' : 'serif';
    return {
      theme: theme,
      fontSize: Math.round(clampNumber(o.fontSize, DEFAULT_OPTIONS.fontSize, 12, 48) * 10) / 10,
      fontFamily: fontFamily,
      maxWidth: Math.round(clampNumber(o.maxWidth, DEFAULT_OPTIONS.maxWidth, 320, 1600)),
      lineHeight: Math.round(clampNumber(o.lineHeight, DEFAULT_OPTIONS.lineHeight, 1.2, 2.6) * 100) / 100,
      paragraphGap: Math.round(clampNumber(o.paragraphGap, DEFAULT_OPTIONS.paragraphGap, 0, 3) * 100) / 100,
      textIndent: Math.round(clampNumber(o.textIndent, DEFAULT_OPTIONS.textIndent, 0, 3)),
      justify: o.justify === true,
      columns: o.columns === 2 ? 2 : 1,
      hideImages: o.hideImages === true
    };
  }

  function captureScroll(doc) {
    const view = doc.defaultView || win;
    const x = view && typeof view.scrollX === 'number' ? view.scrollX : ((view && view.pageXOffset) || 0);
    const y = view && typeof view.scrollY === 'number' ? view.scrollY : ((view && view.pageYOffset) || 0);
    return { x: x || 0, y: y || 0 };
  }

  function restoreScroll(doc, pos) {
    if (!pos) return;
    const view = doc.defaultView || win;
    const apply = function () {
      try {
        if (view && typeof view.scrollTo === 'function') view.scrollTo(pos.x, pos.y);
      } catch (_) { /* ignore */ }
    };
    apply();
    // 页面从 display:none 恢复后布局可能晚一帧才稳定，下一帧再校正一次
    try {
      if (view && typeof view.requestAnimationFrame === 'function') view.requestAnimationFrame(apply);
    } catch (_) { /* ignore */ }
  }

  // ---------- 朗读 / 目录 / 页内搜索 ----------
  //
  // 三件事都在阅读视图内部完成（宿主只通过 window.__mbReaderMode 的接口调用）：
  //  - 朗读：用 Chromium 内置 speechSynthesis 逐句念，念到哪句哪句高亮；不发任何请求。
  //  - 目录：从正文里的 h1~h4 生成，点击跳到对应小节。
  //  - 搜索：在正文里查找关键词，命中高亮，可上下跳转。
  //
  // 切句与高亮都用「把文本节点包成 span / mark」的做法：不依赖 CSS Custom Highlight API，
  // 各版本 Chromium 行为一致，退出阅读模式时也能一次性清掉。

  const MAX_SENTENCES = 3000;
  const MAX_SEARCH_HITS = 800;

  let speechState = { on: false, paused: false, idx: 0, rate: 1, utter: null };
  let searchMarks = [];
  let searchHitIndex = -1;
  let searchTimer = 0;

  /** 断句：句末标点收尾；英文句点后必须跟空白才算句末（避免切开 3.14 / example.com） */
  function splitSentences(text) {
    const chars = String(text || '');
    const stops = '。！？!?；;…';
    const out = [];
    let buf = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      buf += ch;
      if (stops.indexOf(ch) >= 0) { out.push(buf); buf = ''; continue; }
      if (ch === '.') {
        const nextCode = i + 1 < chars.length ? chars.charCodeAt(i + 1) : 0;
        if (nextCode === 0 || nextCode === 32 || nextCode === 10 || nextCode === 9) { out.push(buf); buf = ''; }
      }
    }
    if (buf) out.push(buf);
    return out;
  }

  /** 把正文里的文本节点切成句子 span，返回 [{el, text}] */
  function buildSentences(contentEl, doc) {
    const out = [];
    if (!contentEl || !doc || typeof doc.createTreeWalker !== 'function') return out;
    let walker = null;
    try { walker = doc.createTreeWalker(contentEl, 4, null); } catch (_) { walker = null; }
    if (!walker) return out;
    const nodes = [];
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentNode;
      const tag = parent && parent.tagName ? String(parent.tagName).toUpperCase() : '';
      if (tag !== 'PRE' && tag !== 'CODE' && tag !== 'KBD' && tag !== 'SAMP') nodes.push(node);
      if (nodes.length > 20000) break;
      node = walker.nextNode();
    }
    for (let i = 0; i < nodes.length && out.length < MAX_SENTENCES; i++) {
      const n = nodes[i];
      const text = n.nodeValue || '';
      if (!text || !text.trim()) continue;
      const parts = splitSentences(text);
      const frag = doc.createDocumentFragment();
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j];
        if (!p) continue;
        const span = doc.createElement('span');
        span.className = 'mb-rm-sent';
        span.textContent = p;
        frag.appendChild(span);
        out.push({ el: span, text: p });
        if (out.length >= MAX_SENTENCES) break;
      }
      if (n.parentNode) n.parentNode.replaceChild(frag, n);
    }
    return out;
  }

  /** 收集正文标题作为目录条目 */
  function collectHeadings(contentEl, doc) {
    const out = [];
    if (!contentEl || typeof contentEl.querySelectorAll !== 'function') return out;
    // EPUB 章节：doc-convert 把 toc/nav 目录写到 <section data-mb-chapter> 上，
    // 作为一级目录条目与 h1~h4 一起按文档顺序合并（保证 EPUB 目录与真实章节一致）
    let nodes = [];
    try { nodes = contentEl.querySelectorAll('[data-mb-chapter],h1,h2,h3,h4'); } catch (_) { nodes = []; }
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const isChapter = el.hasAttribute && el.hasAttribute('data-mb-chapter');
      const text = normalizeText(isChapter ? el.getAttribute('data-mb-chapter') : el.textContent);
      if (!text) continue;
      if (isChapter) {
        const id = 'mb-rm-h-' + i;
        try { el.setAttribute('data-mb-rm-heading', id); } catch (_) { /* ignore */ }
        out.push({ id: id, text: text, level: 1, el: el });
        continue;
      }
      const tag = el.tagName ? String(el.tagName).toUpperCase() : 'H2';
      const level = tag.charAt(0) === 'H' ? Number(tag.charAt(1)) : 2;
      const id = 'mb-rm-h-' + i;
      // 用 data 属性标记，不覆盖正文原有的 id（文内锚点链接依赖它）
      try { el.setAttribute('data-mb-rm-heading', id); } catch (_) { /* ignore */ }
      out.push({ id: id, text: text, level: level > 0 ? level : 2, el: el });
    }
    return out;
  }

  function speechSupported() {
    try { return !!(win && win.speechSynthesis && typeof win.speechSynthesis.speak === 'function'); } catch (_) { return false; }
  }

  function docLang() {
    try {
      const doc = getDoc();
      const el = doc && doc.documentElement;
      const lang = el ? String(el.getAttribute('lang') || '') : '';
      return lang || 'zh-CN';
    } catch (_) { return 'zh-CN'; }
  }

  function pickVoice(lang) {
    try {
      const voices = win.speechSynthesis.getVoices() || [];
      const want = String(lang || '').toLowerCase();
      if (!want || !voices.length) return null;
      for (let i = 0; i < voices.length; i++) {
        if (String(voices[i].lang || '').toLowerCase() === want) return voices[i];
      }
      const pre = want.split('-')[0];
      for (let i = 0; i < voices.length; i++) {
        const vl = String(voices[i].lang || '').toLowerCase();
        if (vl.indexOf(pre) === 0) return voices[i];
      }
      return null;
    } catch (_) { return null; }
  }

  function clearSpeakHighlight() {
    try {
      const list = state.sentences || [];
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        if (it && it.el && it.el.classList) it.el.classList.remove('mb-rm-speaking');
      }
    } catch (_) { /* ignore */ }
  }

  function highlightSentence(item) {
    clearSpeakHighlight();
    if (!item || !item.el) return;
    try {
      item.el.classList.add('mb-rm-speaking');
      const scroll = state.scroll;
      if (scroll && typeof item.el.getBoundingClientRect === 'function' && typeof scroll.getBoundingClientRect === 'function') {
        const r = item.el.getBoundingClientRect();
        const sr = scroll.getBoundingClientRect();
        if (r.top < sr.top + 40 || r.bottom > sr.bottom - 40) {
          if (typeof item.el.scrollIntoView === 'function') item.el.scrollIntoView({ block: 'center' });
        }
      }
    } catch (_) { /* ignore */ }
  }

  function updateSpeakButtons() {
    try {
      const rootEl = state.root;
      if (!rootEl || typeof rootEl.querySelector !== 'function') return;
      const btn = rootEl.querySelector('#mb-reader-speak-btn');
      if (!btn) return;
      btn.textContent = speechState.on ? (speechState.paused ? '继续' : '停止') : '朗读';
      btn.classList.toggle('mb-rm-on', !!speechState.on);
    } catch (_) { /* ignore */ }
  }

  function speakNext() {
    if (!speechState.on) return;
    const list = state.sentences || [];
    if (speechState.idx >= list.length) { stopSpeak(); return; }
    const item = list[speechState.idx];
    highlightSentence(item);
    try {
      const u = new win.SpeechSynthesisUtterance(item.text);
      u.rate = speechState.rate;
      u.lang = docLang();
      const v = pickVoice(u.lang);
      if (v) u.voice = v;
      u.onend = function () { speechState.idx++; speakNext(); };
      u.onerror = function () { speechState.idx++; speakNext(); };
      speechState.utter = u;
      win.speechSynthesis.speak(u);
    } catch (_) {
      // 这一句念不了就跳过；用定时器续跑，避免异常时同步递归太深把栈压爆
      speechState.idx++;
      setTimeout(speakNext, 0);
      return;
    }
    updateSpeakButtons();
  }

  /** 开始朗读；from 可指定从第几句开始 */
  function speak(opts) {
    if (!speechSupported()) return { ok: false, error: '当前环境不支持朗读' };
    const list = state.sentences || [];
    if (!list.length) return { ok: false, error: '没有可朗读的正文' };
    const o = opts || {};
    try { win.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    speechState.rate = clampNumber(o.rate, speechState.rate || 1, 0.5, 3);
    const from = Math.floor(Number(o.from) || 0);
    speechState.idx = from > 0 && from < list.length ? from : 0;
    speechState.on = true;
    speechState.paused = false;
    speakNext();
    return { ok: true, count: list.length, on: true };
  }

  function pauseSpeak() {
    if (!speechState.on) return { ok: false, on: false };
    try {
      if (speechState.paused) win.speechSynthesis.resume();
      else win.speechSynthesis.pause();
      speechState.paused = !speechState.paused;
    } catch (_) { /* ignore */ }
    updateSpeakButtons();
    return { ok: true, on: true, paused: speechState.paused };
  }

  function stopSpeak(silent) {
    speechState.on = false;
    speechState.paused = false;
    speechState.utter = null;
    try { if (win.speechSynthesis) win.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    clearSpeakHighlight();
    if (!silent) updateSpeakButtons();
  }

  /** 朗读开关：正在念就停，没在念就开始 */
  function toggleSpeak(opts) {
    if (speechState.on) { stopSpeak(); return { ok: true, on: false }; }
    return speak(opts);
  }

  function updateSearchInfo(total, current) {
    try {
      const rootEl = state.root;
      if (!rootEl || typeof rootEl.querySelector !== 'function') return;
      const el = rootEl.querySelector('#mb-reader-search-info');
      if (el) el.textContent = (current > 0 ? current : 0) + '/' + total;
    } catch (_) { /* ignore */ }
  }

  function clearSearch() {
    try {
      for (let i = 0; i < searchMarks.length; i++) {
        const m = searchMarks[i];
        if (m && m.parentNode) {
          const txt = m.ownerDocument.createTextNode(m.textContent || '');
          m.parentNode.replaceChild(txt, m);
        }
      }
      if (searchMarks.length && state.root && typeof state.root.normalize === 'function') state.root.normalize();
    } catch (_) { /* ignore */ }
    searchMarks = [];
    searchHitIndex = -1;
    updateSearchInfo(0, 0);
  }

  /** 在正文里查找关键词，命中处包成 mark；返回命中数 */
  function runSearch(query) {
    clearSearch();
    const q = String(query || '').trim();
    const rootEl = state.root;
    const contentEl = rootEl && typeof rootEl.querySelector === 'function' ? rootEl.querySelector('#mb-reader-content') : null;
    const doc = getDoc();
    if (!q || !contentEl || !doc) { updateSearchInfo(0, 0); return 0; }
    let walker = null;
    try { walker = doc.createTreeWalker(contentEl, 4, null); } catch (_) { walker = null; }
    if (!walker) return 0;
    const nodes = [];
    let node = walker.nextNode();
    while (node) {
      nodes.push(node);
      if (nodes.length > 20000) break;
      node = walker.nextNode();
    }
    const lower = q.toLowerCase();
    let count = 0;
    for (let i = 0; i < nodes.length && count < MAX_SEARCH_HITS; i++) {
      const n = nodes[i];
      const text = n.nodeValue || '';
      if (!text) continue;
      const low = text.toLowerCase();
      let at = low.indexOf(lower);
      if (at < 0) continue;
      const frag = doc.createDocumentFragment();
      let pos = 0;
      while (at >= 0 && count < MAX_SEARCH_HITS) {
        frag.appendChild(doc.createTextNode(text.slice(pos, at)));
        const mark = doc.createElement('mark');
        mark.className = 'mb-rm-hit';
        mark.textContent = text.slice(at, at + q.length);
        frag.appendChild(mark);
        searchMarks.push(mark);
        count++;
        pos = at + q.length;
        at = low.indexOf(lower, pos);
      }
      if (pos < text.length) frag.appendChild(doc.createTextNode(text.slice(pos)));
      if (n.parentNode) n.parentNode.replaceChild(frag, n);
    }
    searchHitIndex = count ? 0 : -1;
    updateSearchInfo(count, count ? 1 : 0);
    focusHit(0);
    return count;
  }

  function focusHit(index) {
    if (!searchMarks.length) return;
    let i = index;
    if (i < 0) i = searchMarks.length - 1;
    if (i >= searchMarks.length) i = 0;
    if (searchMarks[searchHitIndex]) searchMarks[searchHitIndex].classList.remove('mb-rm-hit-current');
    searchHitIndex = i;
    const mark = searchMarks[i];
    if (!mark) return;
    try {
      mark.classList.add('mb-rm-hit-current');
      if (typeof mark.scrollIntoView === 'function') mark.scrollIntoView({ block: 'center' });
    } catch (_) { /* ignore */ }
    updateSearchInfo(searchMarks.length, i + 1);
  }

  function stepHit(dir) {
    if (!searchMarks.length) return;
    focusHit(searchHitIndex + (dir < 0 ? -1 : 1));
  }

  function buildSearchPanel(doc) {
    const panel = doc.createElement('div');
    panel.id = 'mb-reader-search';
    panel.className = 'mb-rm-panel hidden';
    const row = doc.createElement('div');
    row.className = 'mb-rm-search-row';
    const input = doc.createElement('input');
    input.id = 'mb-reader-search-input';
    input.type = 'text';
    input.placeholder = '在本文中查找';
    const info = doc.createElement('span');
    info.id = 'mb-reader-search-info';
    info.className = 'mb-rm-search-info';
    info.textContent = '0/0';
    const mk = function (label, handler) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', function (e) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        handler();
      });
      return b;
    };
    row.appendChild(input);
    row.appendChild(info);
    row.appendChild(mk('上一处', function () { stepHit(-1); }));
    row.appendChild(mk('下一处', function () { stepHit(1); }));
    row.appendChild(mk('关闭', function () { toggleSearch(); }));
    panel.appendChild(row);
    input.addEventListener('input', function () { scheduleSearch(); });
    input.addEventListener('keydown', function (e) {
      if (!e) return;
      const key = e.key;
      if (key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        stepHit(e.shiftKey ? -1 : 1);
      } else if (key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        toggleSearch();
      }
    });
    return panel;
  }

  function scheduleSearch() {
    if (searchTimer) {
      try { clearTimeout(searchTimer); } catch (_) { /* ignore */ }
      searchTimer = 0;
    }
    searchTimer = setTimeout(function () {
      searchTimer = 0;
      const rootEl = state.root;
      const input = rootEl && typeof rootEl.querySelector === 'function' ? rootEl.querySelector('#mb-reader-search-input') : null;
      runSearch(input ? input.value : '');
    }, 180);
  }

  function toggleSearch() {
    const rootEl = state.root;
    if (!rootEl || typeof rootEl.querySelector !== 'function') return;
    const panel = rootEl.querySelector('#mb-reader-search');
    const btn = rootEl.querySelector('#mb-reader-search-btn');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (btn) btn.classList.toggle('mb-rm-on', show);
    if (show) {
      const input = rootEl.querySelector('#mb-reader-search-input');
      if (input) { try { input.focus(); } catch (_) { /* ignore */ } }
    } else {
      clearSearch();
    }
  }

  function buildTocPanel(doc) {
    const panel = doc.createElement('div');
    panel.id = 'mb-reader-toc';
    panel.className = 'mb-rm-panel hidden';
    const title = doc.createElement('div');
    title.className = 'mb-rm-toc-title';
    title.textContent = '目录';
    const list = doc.createElement('div');
    list.id = 'mb-reader-toc-list';
    panel.appendChild(title);
    panel.appendChild(list);
    return panel;
  }

  function renderToc() {
    const rootEl = state.root;
    if (!rootEl || typeof rootEl.querySelector !== 'function') return;
    const list = rootEl.querySelector('#mb-reader-toc-list');
    if (!list) return;
    const doc = getDoc();
    list.innerHTML = '';
    const heads = state.headings || [];
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i];
      const item = doc.createElement('button');
      item.type = 'button';
      item.className = 'mb-rm-toc-item';
      item.textContent = h.text;
      item.style.paddingLeft = (6 + Math.max(0, h.level - 1) * 14) + 'px';
      item.addEventListener('click', function (e) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        scrollToHeading(h);
      });
      list.appendChild(item);
    }
  }

  function scrollToHeading(h) {
    try {
      const scroll = state.scroll;
      if (!scroll) return;
      if (h && h.el && typeof h.el.getBoundingClientRect === 'function') {
        const sr = scroll.getBoundingClientRect();
        const r = h.el.getBoundingClientRect();
        scroll.scrollTop += (r.top - sr.top) - 24;
      } else if (h && h.id) {
        const doc = getDoc();
        const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById(h.id) : null;
        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
      }
    } catch (_) { /* ignore */ }
  }

  function toggleToc() {
    const rootEl = state.root;
    if (!rootEl || typeof rootEl.querySelector !== 'function') return;
    const panel = rootEl.querySelector('#mb-reader-toc');
    const btn = rootEl.querySelector('#mb-reader-toc-btn');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (btn) btn.classList.toggle('mb-rm-on', show);
    if (show) renderToc();
  }

  /** 把排版参数写进根节点的自定义属性与 data 属性（不重建视图，可热更新） */
  function applyStyleVars(rootEl, options) {
    if (!rootEl) return;
    try {
      rootEl.setAttribute('data-theme', options.theme);
      rootEl.setAttribute('data-columns', options.columns === 2 ? '2' : '1');
      rootEl.setAttribute('data-images', options.hideImages ? 'hidden' : 'shown');
      rootEl.style.setProperty('--mb-rm-fs', options.fontSize + 'px');
      // 双栏时自动加宽：两栏挤在 720px 里已经没法读了
      const width = options.columns === 2 ? Math.max(options.maxWidth, 980) : options.maxWidth;
      rootEl.style.setProperty('--mb-rm-mw', width + 'px');
      rootEl.style.setProperty('--mb-rm-ff', options.fontFamily === 'sans' ? FONT_SANS : FONT_SERIF);
      rootEl.style.setProperty('--mb-rm-lh', String(options.lineHeight));
      rootEl.style.setProperty('--mb-rm-ps', options.paragraphGap + 'em');
      rootEl.style.setProperty('--mb-rm-indent', options.textIndent + 'em');
      rootEl.style.setProperty('--mb-rm-align', options.justify ? 'justify' : 'left');
      rootEl.style.setProperty('--mb-rm-cols', String(options.columns));
    } catch (_) { /* 不支持自定义属性时用 CSS 默认值兜底 */ }
  }

  /** 阅读模式开着时热更新排版参数（不退出重进） */
  function applyOptions(opts) {
    const rootEl = state.root;
    if (!rootEl) return { ok: false, error: 'not-on' };
    applyStyleVars(rootEl, normalizeOptions(opts));
    return { ok: true };
  }

  /** 构造阅读视图：根节点 → 退出栏 + 滚动容器 → 文章（标题/署名/正文） */
  function buildRoot(doc, article, options) {
    const rootEl = doc.createElement('div');
    rootEl.id = ROOT_ID;
    rootEl.setAttribute('data-theme', options.theme);
    rootEl.setAttribute('role', 'dialog');
    rootEl.setAttribute('aria-modal', 'true');
    rootEl.setAttribute('aria-label', '阅读模式');
    // 字号/宽度/字体/行距等用自定义属性下发，CSS 里 var() 读取，换参数不用重建样式表
    applyStyleVars(rootEl, options);

    const bar = doc.createElement('div');
    bar.id = 'mb-reader-bar';

    // 工具栏：目录 / 搜索 / 朗读 / 退出。按钮都在阅读视图内部，点它们不会影响原页面。
    const mkBtn = function (id, text, title) {
      const b = doc.createElement('button');
      b.id = id;
      b.type = 'button';
      b.className = 'mb-rm-btn';
      b.textContent = text;
      b.title = title || text;
      return b;
    };
    const tocBtn = mkBtn('mb-reader-toc-btn', '目录', '显示文章目录');
    const searchBtn = mkBtn('mb-reader-search-btn', '搜索', '在本文中查找');
    const speakBtn = mkBtn('mb-reader-speak-btn', '朗读', '朗读本文（逐句高亮）');
    tocBtn.addEventListener('click', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      toggleToc();
    });
    searchBtn.addEventListener('click', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      toggleSearch();
    });
    speakBtn.addEventListener('click', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      toggleSpeak();
    });

    const exitBtn = doc.createElement('button');
    exitBtn.id = 'mb-reader-exit';
    exitBtn.type = 'button';
    exitBtn.textContent = '退出阅读 (Esc)';
    exitBtn.title = '退出阅读模式（Esc）';
    exitBtn.addEventListener('click', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      exit();
    });
    bar.appendChild(tocBtn);
    bar.appendChild(searchBtn);
    bar.appendChild(speakBtn);
    bar.appendChild(exitBtn);

    const scroll = doc.createElement('div');
    scroll.id = 'mb-reader-scroll';
    scroll.setAttribute('tabindex', '-1');
    scroll.setAttribute('role', 'document');

    const articleEl = doc.createElement('article');
    articleEl.id = 'mb-reader-article';
    if (article.lang && /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/.test(article.lang)) {
      articleEl.setAttribute('lang', article.lang);
    }
    if (article.title) {
      const h1 = doc.createElement('h1');
      h1.id = 'mb-reader-title';
      h1.textContent = article.title;
      articleEl.appendChild(h1);
    }
    if (article.byline) {
      const by = doc.createElement('div');
      by.id = 'mb-reader-byline';
      by.textContent = article.byline;
      articleEl.appendChild(by);
    }
    const content = doc.createElement('div');
    content.id = 'mb-reader-content';
    // contentHtml 已由 sanitizeHtml 白名单清洗，不含脚本与事件属性
    content.innerHTML = article.contentHtml || '';
    articleEl.appendChild(content);

    scroll.appendChild(articleEl);
    rootEl.appendChild(bar);
    rootEl.appendChild(scroll);
    rootEl.appendChild(buildSearchPanel(doc));
    rootEl.appendChild(buildTocPanel(doc));
    return { root: rootEl, scroll: scroll, exitBtn: exitBtn, content: content };
  }

  /**
   * 拆除阅读视图并还原页面（幂等）。除了当前闭包里的状态，还按固定 id 兜底清理：
   * 脚本被重复注入时，旧闭包留下的节点在新闭包里没有引用，只能靠 id 找出来，避免叠层。
   */
  function teardown(doc) {
    const d = doc || getDoc();
    if (!d) return;
    if (keyHandler && typeof d.removeEventListener === 'function') {
      try { d.removeEventListener('keydown', keyHandler, true); } catch (_) { /* ignore */ }
    }
    keyHandler = null;

    const staleIds = [ROOT_ID, STYLE_ID];
    let removedStale = false; // 脚本被重复注入时，旧闭包留下的视图也要算「曾经开着」
    for (let i = 0; i < staleIds.length; i++) {
      let n = null;
      try { n = typeof d.getElementById === 'function' ? d.getElementById(staleIds[i]) : null; } catch (_) { n = null; }
      if (n && n.parentNode) {
        removedStale = true;
        try { n.parentNode.removeChild(n); } catch (_) { /* ignore */ }
      }
    }
    try {
      if (d.documentElement && d.documentElement.classList) {
        d.documentElement.classList.remove(HTML_CLASS);
      }
    } catch (_) { /* ignore */ }

    // 退出阅读模式要停掉朗读并清掉搜索高亮，否则会在隐藏的页面上继续出声
    stopSpeak(true);
    clearSearch();

    const wasOn = !!state.on;
    const pos = state.scrollPos;
    state.on = false;
    state.root = null;
    state.scroll = null;
    state.scrollPos = null;
    state.sentences = [];
    state.headings = [];
    if (wasOn) restoreScroll(d, pos);
    // 视图确实存在过才通知：宿主据此取消按钮选中态（页面内退出 / Esc / 重复注入清理都走这里）
    if (wasOn || removedStale) notifyHost(false);
  }

  function focusQuietly(el) {
    if (!el || typeof el.focus !== 'function') return;
    try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (__) { /* ignore */ } }
  }

  /**
   * 阅读模式期间的键盘处理：Esc 退出；单字符按键拦在阅读视图内，
   * 避免页面自己的单键快捷键（j/k、/、? 之类）在阅读时被误触。
   * 方向键 / PageUp / PageDown / 空格 / Tab / Enter 以及带修饰键的组合一律放行，保证滚动与复制可用。
   */
  function onReaderKeyDown(e) {
    if (!e) return;
    try {
      const key = e.key;
      const code = e.keyCode || e.which;
      if (key === 'Escape' || key === 'Esc' || code === 27) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        exit();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (typeof key !== 'string' || key.length !== 1) return;
      if (key === ' ') return;
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    } catch (_) { /* 键盘处理绝不影响页面 */ }
  }

  /**
   * 进入阅读模式。
   * @param {{theme?:string,fontSize?:number,fontFamily?:string,maxWidth?:number}} [opts]
   * @returns {{ok:boolean,title?:string,textLength?:number,reason?:string,error?:string}}
   */
  function enter(opts) {
    try {
      const doc = getDoc();
      if (!doc || !doc.documentElement) return { ok: false, reason: 'error', error: 'no-document' };
      // 先彻底拆掉旧视图：既保证重复调用不叠层，也让页面处于可见状态，提取时拿得到真实计算样式
      teardown(doc);

      const article = extractArticle(doc);
      const textLength = article && typeof article.textLength === 'number' ? article.textLength : 0;
      if (textLength < MIN_TEXT_LENGTH) {
        return { ok: false, reason: 'too-short', title: article ? article.title : '', textLength: textLength };
      }
      const options = normalizeOptions(opts);
      const scrollPos = captureScroll(doc);

      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = READER_CSS;
      (doc.head || doc.documentElement).appendChild(style);

      const parts = buildRoot(doc, article, options);
      // 根节点挂在 documentElement 下而不是 body 里：body 要被 display:none 隐藏，挂在 body 里会一起消失
      doc.documentElement.appendChild(parts.root);
      doc.documentElement.classList.add(HTML_CLASS);

      keyHandler = onReaderKeyDown;
      doc.addEventListener('keydown', keyHandler, true);

      state.on = true;
      state.root = parts.root;
      state.scroll = parts.scroll;
      state.scrollPos = scrollPos;

      // 正文切句（朗读用）与目录（h1~h4）都在视图建好后收集；
      // 收集失败只影响朗读与目录，不能连累整个阅读模式。
      try {
        state.sentences = buildSentences(parts.content, doc);
      } catch (_) { state.sentences = []; }
      try {
        state.headings = collectHeadings(parts.content, doc);
      } catch (_) { state.headings = []; }

      focusQuietly(parts.scroll);
      notifyHost(true);
      return { ok: true, title: article.title, textLength: textLength };
    } catch (e) {
      try { teardown(); } catch (_) { /* ignore */ }
      return { ok: false, reason: 'error', error: String(e) };
    }
  }

  /** 退出阅读模式并还原页面（样式、面板、html class、滚动位置） */
  function exit() {
    try {
      teardown();
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: 'error', error: String(e) };
    }
  }

  function toggle(opts) {
    try {
      if (isOn()) return exit();
      return enter(opts);
    } catch (e) {
      return { ok: false, reason: 'error', error: String(e) };
    }
  }

  function isOn() {
    try {
      if (!state.on) return false;
      const doc = getDoc();
      if (!doc || !doc.documentElement) return false;
      const hasClass = !!(doc.documentElement.classList && doc.documentElement.classList.contains(HTML_CLASS));
      const hasRoot = !!(state.root && state.root.parentNode);
      return hasClass && hasRoot;
    } catch (_) {
      return false;
    }
  }

  /** 取纯文本：优先用 innerText（保留段落换行），取不到退回 textContent 并折叠空白 */
  function plainTextOf(el) {
    let t = '';
    try { if (typeof el.innerText === 'string') t = el.innerText; } catch (_) { t = ''; }
    if (!t) {
      try { t = String(el.textContent || ''); } catch (_) { t = ''; }
    }
    return String(t)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * 返回当前阅读视图的纯文本（标题 + 署名 + 正文），供宿主做「整页摘要」。
   * 未开启阅读模式时返回空串。
   * @param {number} [maxChars] 可选，截断到该字符数
   * @returns {string}
   */
  function getText(maxChars) {
    try {
      if (!state.on) return '';
      const doc = getDoc();
      const rootEl = (state.root && state.root.parentNode)
        ? state.root
        : (doc && typeof doc.getElementById === 'function' ? doc.getElementById(ROOT_ID) : null);
      if (!rootEl || typeof rootEl.querySelector !== 'function') return '';
      const titleEl = rootEl.querySelector('#mb-reader-title');
      const bylineEl = rootEl.querySelector('#mb-reader-byline');
      const contentEl = rootEl.querySelector('#mb-reader-content');
      const parts = [];
      const t = titleEl ? normalizeText(titleEl.textContent) : '';
      const b = bylineEl ? normalizeText(bylineEl.textContent) : '';
      if (t) parts.push(t);
      if (b) parts.push(b);
      const body = contentEl ? plainTextOf(contentEl) : '';
      if (body) parts.push(body);
      let text = parts.join('\n\n').trim();
      const limit = typeof maxChars === 'number' && isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;
      if (limit > 0 && text.length > limit) text = text.slice(0, limit);
      return text;
    } catch (_) {
      return '';
    }
  }

  return {
    // 纯逻辑（同时供 Node 单测导出）
    extractArticle: extractArticle,
    scoreCandidate: scoreCandidate,
    sanitizeHtml: sanitizeHtml,
    absolutizeUrl: absolutizeUrl,
    normalizeOptions: normalizeOptions,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    MIN_TEXT_LENGTH: MIN_TEXT_LENGTH,
    // 浏览器入口（注入主世界后由宿主调用）
    enter: enter,
    exit: exit,
    toggle: toggle,
    isOn: isOn,
    getText: getText,
    applyOptions: applyOptions,
    speak: speak,
    toggleSpeak: toggleSpeak,
    pauseSpeak: pauseSpeak,
    stopSpeak: stopSpeak,
    search: runSearch
  };
});
