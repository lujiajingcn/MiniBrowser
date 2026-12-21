'use strict';

/**
 * 智能体联网搜索：多搜索引擎 + 结构化结果抽取。
 *
 * 为什么不用「打开必应搜索页再读整页正文」：
 *   必应对中文长查询会退化成「单字字面匹配」——搜「毛大庆 房子质量」返回的是
 *   「毛（汉语汉字）」「毛泽东」这类词典条目，整页正文里全是这些噪音，
 *   模型拿到的 searchText 与问题无关，于是表现为「每次都搜不到」。
 *   同一查询在百度 / 360 上返回的正是目标内容。
 *
 * 所以这里做三件事：
 *   1) 多引擎：中文优先百度 → 360 → 必应；英文优先必应 → 百度 → 360 → DuckDuckGo。
 *      一个引擎拿不到条目就自动换下一个。
 *   2) 结构化抽取：只取「标题 + 链接 + 摘要」，不再把整页 innerText 糊给模型。
 *   3) 视频检索：kind=video 时走必应视频垂类，直接给出可打开的视频页链接。
 *
 * 依赖：UMD 包装，Node 里 require 单测，浏览器里 <script> 直接用
 *       window.MBSearch。
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBSearch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 结果条数上限：再多模型也用不完，反而挤占上下文。
  const MAX_RESULTS = 12;
  // 单条摘要长度上限（字）。
  const MAX_SNIPPET = 320;

  /**
   * 搜索引擎清单。
   * build(q) 只负责拼 URL；抽取逻辑在 guestExtract 里按 engine id 分支。
   * 顺序即优先级：pickEngines 会按查询语言重排。
   */
  const ENGINES = [
    {
      id: 'baidu',
      label: '百度',
      kind: 'web',
      lang: 'zh',
      build: (q) => 'https://www.baidu.com/s?wd=' + encodeURIComponent(q) + '&rn=20'
    },
    {
      id: 'so360',
      label: '360搜索',
      kind: 'web',
      lang: 'zh',
      build: (q) => 'https://www.so.com/s?q=' + encodeURIComponent(q) + '&pn=1'
    },
    {
      id: 'bing',
      label: '必应',
      kind: 'web',
      lang: 'any',
      build: (q) => 'https://cn.bing.com/search?q=' + encodeURIComponent(q) +
        '&setmkt=zh-CN&setlang=zh-CN&count=20&FORM=BESBTB'
    },
    {
      id: 'bing-video',
      label: '必应视频',
      kind: 'video',
      lang: 'any',
      build: (q) => 'https://cn.bing.com/videos/search?q=' + encodeURIComponent(q) +
        '&FORM=HDRSC4&first=1'
    },
    {
      id: 'duckduckgo',
      label: 'DuckDuckGo',
      kind: 'web',
      lang: 'any',
      build: (q) => 'https://duckduckgo.com/html/?q=' + encodeURIComponent(q)
    }
  ];

  function getEngine(id) {
    const key = String(id || '');
    for (const e of ENGINES) {
      if (e.id === key) return e;
    }
    return null;
  }

  /** 查询里是否含中日韩汉字（决定引擎优先级）。 */
  function hasChinese(text) {
    return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(String(text || ''));
  }

  /**
   * 按查询内容与检索类型选出要依次尝试的引擎。
   * 中文查询必须把百度排在必应前面——必应的单字匹配会直接毁掉结果。
   */
  function pickEngines(query, kind) {
    const type = kind === 'video' ? 'video' : 'web';
    if (type === 'video') {
      const ids = ['bing-video', 'bing'];
      return ids.map(getEngine).filter(Boolean);
    }
    const zh = hasChinese(query);
    const ids = zh
      ? ['baidu', 'so360', 'bing']
      : ['bing', 'baidu', 'so360', 'duckduckgo'];
    return ids.map(getEngine).filter(Boolean);
  }

  /** 拼搜索页 URL；引擎 id 不认识时回落到必应。 */
  function buildUrl(engineId, query) {
    const eng = getEngine(engineId) || getEngine('bing');
    return eng.build(String(query || ''));
  }

  /**
   * 清洗单条文本：去标签、解实体、压空白。
   * 标签替换成空串而不是空格：中文正文里 <em>毛大庆</em>对2018年后… 这种高亮标记
   * 换成空格会插入多余空格（「毛大庆 对2018年」），换成空串才对。
   */
  function cleanText(s) {
    if (s == null) return '';
    return String(s)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#0?39;/gi, "'")
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 归一化搜索结果：去脏、去重、截断。
   * 丢掉没有标题也没有摘要的条目（多半是导航块），但保留只有链接的条目。
   */
  function normalizeResults(list, engineId) {
    const src = Array.isArray(list) ? list : [];
    const out = [];
    const seen = new Set();
    for (const raw of src) {
      if (!raw || typeof raw !== 'object') continue;
      const title = cleanText(raw.title).slice(0, 200);
      const snippet = cleanText(raw.snippet).slice(0, MAX_SNIPPET);
      let url = String(raw.url || '').trim();
      if (url && !/^https?:\/\//i.test(url)) url = '';
      const displayUrl = cleanText(raw.displayUrl).slice(0, 200);
      if (!title && !snippet) continue;
      if (!title && !url) continue;
      // 去重：同链接、或同标题只保留第一条。
      const key = (url || ('t:' + title)).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        title: title,
        url: url,
        displayUrl: displayUrl,
        snippet: snippet,
        kind: raw.kind === 'video' ? 'video' : 'web'
      });
      if (out.length >= MAX_RESULTS) break;
    }
    return out;
  }

  /**
   * 把结构化结果排成给模型看的正文。
   * 标题 / 链接 / 摘要分行，模型能直接引用，也能照着链接去 open_tab 读全文。
   */
  function formatResults(payload) {
    const p = payload || {};
    const results = Array.isArray(p.results) ? p.results : [];
    if (!results.length) return '';
    const lines = [];
    const head = '搜索：' + String(p.query || '') +
      '（来源：' + String(p.engineLabel || p.engine || '未知') +
      '，命中 ' + results.length + ' 条）';
    lines.push(head);
    results.forEach((r, i) => {
      lines.push((i + 1) + '. ' + (r.title || '(无标题)'));
      if (r.url) lines.push('   链接：' + r.url);
      if (r.displayUrl && r.displayUrl !== r.url) lines.push('   来源：' + r.displayUrl);
      if (r.snippet) lines.push('   摘要：' + r.snippet);
    });
    return lines.join('\n');
  }

  /**
   * guest 页里跑的抽取函数。
   *
   * 这个函数会被 toString() 后注入隐藏 webview，所以：
   *   - 必须完全自包含（不能引用模块作用域的任何东西）；
   *   - 不能用模板字符串（注入时会被当成普通文本拼接）。
   *
   * 各引擎的真实结构（已实测）：
   *   百度   #content_left .c-container → h3 a 取标题，容器 mu 属性是真实链接，
   *          .c-abstract 取摘要，.c-showurl 是显示来源
   *   360    li.res-list → h3.res-title a 取标题，a[data-mdurl] 是真实链接，
   *          .res-list-summary 取摘要
   *   必应   li.b_algo → h2 a 取标题与链接，.b_caption p 取摘要，
   *          .b_attribution cite 是显示来源
   *   必应视频 .mc_vtvc → a.mc_vtvc_link 是视频页链接，aria-label 里带标题/来源/时长，
   *          容器 mmeta 属性是 JSON，含 pgurl / murl
   *   DDG    .result → a.result__a 取标题链接，.result__snippet 取摘要
   */
  function guestExtract(cfg) {
    cfg = cfg || {};
    var engine = String(cfg.engine || 'bing');
    var LIMIT = 12;
    var results = [];

    function clean(s) {
      if (s == null) return '';
      return String(s)
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#0?39;/gi, "'")
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#x([0-9a-f]+);/gi, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
        .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
        .replace(/\s+/g, ' ')
        .trim();
    }

    function absUrl(href) {
      if (!href) return '';
      try { return new URL(String(href), location.href).href; } catch (e) { return ''; }
    }

    function qsa(root, sel) {
      if (!root || !root.querySelector) return null;
      try { return root.querySelector(sel); } catch (e) { return null; }
    }

    function qsaAll(root, sel) {
      if (!root || !root.querySelectorAll) return [];
      try { return Array.prototype.slice.call(root.querySelectorAll(sel)); } catch (e) { return []; }
    }

    function firstText(root, sels) {
      for (var i = 0; i < sels.length; i++) {
        var el = qsa(root, sels[i]);
        if (!el) continue;
        var t = clean(el.textContent || el.innerText || '');
        if (t) return t;
      }
      return '';
    }

    function blockText(el) {
      try { return clean(el.innerText || el.textContent || ''); } catch (e) { return ''; }
    }

    /** 兜底摘要：整块文本去掉标题后的部分。 */
    function fallbackSnippet(box, title) {
      var whole = blockText(box);
      if (!whole) return '';
      if (title && whole.indexOf(title) === 0) return whole.slice(title.length).trim();
      return whole;
    }

    function push(title, url, snippet, displayUrl, kind) {
      if (results.length >= LIMIT) return;
      if (!title && !snippet) return;
      if (!url && !title) return;
      results.push({
        title: title,
        url: url || '',
        snippet: snippet || '',
        displayUrl: displayUrl || '',
        kind: kind || 'web'
      });
    }

    function fromBaidu() {
      var boxes = qsaAll(document, '#content_left .c-container');
      if (!boxes.length) boxes = qsaAll(document, '.c-container');
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        if (box.__mbSeen) continue;
        box.__mbSeen = 1;
        // 百度把「AI 直答卡片」「相关搜索」也塞进 .c-container，但它们没有 h3 标题。
        // 误当结果收进来，模型看到的就是「大家还在搜 毛大庆女儿杜怡霖年龄多大了」这类噪音。
        var tpl = box.getAttribute ? (box.getAttribute('tpl') || '') : '';
        if (tpl === 'wenda_generate' || tpl === 'recommend_list') continue;
        var a = qsa(box, 'h3 a') || qsa(box, '.c-title a');
        if (!a) continue;
        var title = clean(a.textContent || '');
        if (!title) continue;
        var url = '';
        // 百度真实链接放在容器的 mu 属性里；a[href] 是 www.baidu.com/link?url= 跳转。
        var mu = box.getAttribute ? box.getAttribute('mu') : '';
        if (mu && mu !== 'null' && /^https?:/i.test(mu)) url = mu;
        if (!url) url = absUrl(a.getAttribute('href'));
        if (!url) continue;
        var snippet = firstText(box, [
          '.c-abstract', '[class*="content-right"]', '.c-span-last', '.c-summary'
        ]);
        if (!snippet) snippet = fallbackSnippet(box, title);
        var display = firstText(box, ['.c-showurl', '[class*="source"] span']);
        push(title, url, snippet, display, 'web');
      }
    }

    function fromSo360() {
      var boxes = qsaAll(document, 'li.res-list');
      if (!boxes.length) boxes = qsaAll(document, '.res-list');
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        if (box.__mbSeen) continue;
        box.__mbSeen = 1;
        var a = qsa(box, 'h3.res-title a') || qsa(box, 'h3 a');
        if (!a) continue;
        var title = clean(a.textContent || '');
        if (!title) continue;
        var url = '';
        // 360 把真实链接放在 a[data-mdurl]，href 是 so.com/link?m= 跳转。
        var md = a.getAttribute ? a.getAttribute('data-mdurl') : '';
        if (md && /^https?:/i.test(md)) url = md;
        if (!url) url = absUrl(a.getAttribute('href'));
        if (!url) continue;
        var snippet = firstText(box, [
          '.res-list-summary', '.res-desc', '.summary', '.res-rich .content'
        ]);
        if (!snippet) snippet = fallbackSnippet(box, title);
        var display = firstText(box, ['.g-linkinfo cite', 'cite']);
        push(title, url, snippet, display, 'web');
      }
    }

    function fromBing() {
      var boxes = qsaAll(document, 'li.b_algo');
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        if (box.__mbSeen) continue;
        box.__mbSeen = 1;
        var a = qsa(box, 'h2 a');
        if (!a) continue;
        var title = clean(a.textContent || '');
        var url = absUrl(a.getAttribute('href'));
        if (!url) continue;
        var snippet = firstText(box, ['.b_caption p', '.b_lineclamp2', '.b_caption']);
        if (!snippet) snippet = fallbackSnippet(box, title);
        var display = firstText(box, ['.b_attribution cite', 'cite']);
        push(title, url, snippet, display, 'web');
      }
    }

    function fromBingVideo() {
      var boxes = qsaAll(document, '.mc_vtvc');
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        if (box.__mbSeen) continue;
        box.__mbSeen = 1;
        var a = qsa(box, 'a.mc_vtvc_link') || qsa(box, 'a[href]');
        var url = '';
        var label = '';
        if (a) {
          url = absUrl(a.getAttribute('href'));
          label = a.getAttribute('aria-label') || a.getAttribute('title') || '';
        }
        if (!url) {
          try {
            var meta = JSON.parse(box.getAttribute('mmeta') || '{}');
            url = meta.pgurl || meta.murl || '';
          } catch (e) { /* ignore */ }
        }
        if (!url) continue;
        var title = firstText(box, ['.mc_vtvc_title', '.mc_vtvc_con_rc .title']);
        var source = '';
        if (!title && label) {
          // aria-label 形如「标题 来源: douyin.com · 时长: 1 分 21 秒 · ...」
          var at = label.indexOf('来源');
          title = at > 0 ? clean(label.slice(0, at)) : clean(label);
          if (at >= 0) {
            var tail = label.slice(at + 2).replace(/^[:：]/, '');
            source = clean(tail.split('·')[0]);
          }
        }
        var snippet = firstText(box, ['.mc_vtvc_desc', '.mc_vtvc_subline']);
        if (!snippet && label) {
          var at2 = label.indexOf('时长');
          if (at2 >= 0) snippet = clean(label.slice(at2));
        }
        push(title, url, snippet, source, 'video');
      }
    }

    function fromDdg() {
      var boxes = qsaAll(document, '.result, .web-result');
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        if (box.__mbSeen) continue;
        box.__mbSeen = 1;
        var a = qsa(box, 'a.result__a') || qsa(box, 'a.result-link');
        if (!a) continue;
        var title = clean(a.textContent || '');
        if (!title) continue;
        var url = absUrl(a.getAttribute('href'));
        // DDG 的链接是 /l/?uddg=<encoded>，取真实地址。
        if (url.indexOf('uddg=') >= 0) {
          try {
            var u = new URL(url);
            var real = u.searchParams.get('uddg');
            if (real) url = real;
          } catch (e) { /* ignore */ }
        }
        if (!url) continue;
        var snippet = firstText(box, ['.result__snippet', '.result-snippet']);
        if (!snippet) snippet = fallbackSnippet(box, title);
        push(title, url, snippet, '', 'web');
      }
    }

    try {
      if (engine === 'baidu') fromBaidu();
      else if (engine === 'so360') fromSo360();
      else if (engine === 'bing-video') fromBingVideo();
      else if (engine === 'duckduckgo') fromDdg();
      else fromBing();
    } catch (e) {
      results.push({ title: '', url: '', snippet: '抽取异常：' + ((e && e.message) || String(e)), displayUrl: '', kind: 'web' });
    }

    var bodyText = '';
    try {
      if (document.body) bodyText = (document.body.innerText || '').slice(0, 20000);
    } catch (e) { /* ignore */ }

    return JSON.stringify({
      title: document.title || '',
      url: location.href,
      engine: engine,
      results: results,
      text: bodyText,
      ready: document.readyState
    });
  }

  /** 生成注入 guest 的表达式：'(' + fn + ')(' + cfg + ')'。 */
  function buildExtractScript(engineId) {
    return '(' + guestExtract.toString() + ')(' + JSON.stringify({ engine: String(engineId || 'bing') }) + ')';
  }

  return {
    ENGINES: ENGINES,
    MAX_RESULTS: MAX_RESULTS,
    MAX_SNIPPET: MAX_SNIPPET,
    getEngine: getEngine,
    hasChinese: hasChinese,
    pickEngines: pickEngines,
    buildUrl: buildUrl,
    cleanText: cleanText,
    normalizeResults: normalizeResults,
    formatResults: formatResults,
    guestExtract: guestExtract,
    buildExtractScript: buildExtractScript
  };
});
