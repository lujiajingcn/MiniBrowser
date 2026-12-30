(function () {
  'use strict';

  // 站点专属功能 · 运行时（宿主侧）。
  //
  // 职责：
  //  - 按 URL 向主进程要「这个页面该生效哪些功能」
  //  - pick-save     页面内挂勾选框（通用提取引擎，按配置工作）+ 宿主悬浮工具栏
  //  - inject-script 在页面主世界执行一段脚本
  //  - inject-style  给页面注入一段 CSS
  //
  // 管理界面在 site-tools-panel.js，本文件只暴露 window.__mbSiteTools。

  if (window.__mbSiteTools) return;
  const API = window.electronAPI;
  if (!API || typeof API.siteToolsForUrl !== 'function') return; // 老环境 / 诊断窗口没有桥接
  window.__mbSiteTools = { version: 1 };

  const STYLE_ID = 'mb-st-style';
  const BARS_ID = 'mb-st-bars';
  const POLL_MS = 1500;

  let doc = { sites: [] };
  // 运行态按「标签页 → 功能」两层存放：同一个功能在两个标签页里各有一份计数，
  // 切换标签时不会把上一个页面的「已选 N 条」带过来。
  const rt = {};

  // 运行态键：标签页 id + 功能 id。
  function rtKey(tab, fid) {
    const id = tab && tab.id != null ? String(tab.id) : '';
    return id + '::' + fid;
  }

  function rtState(tab, fid) {
    const k = rtKey(tab, fid);
    if (!rt[k]) rt[k] = {};
    return rt[k];
  }

  // ------------------------------------------------------------ 宿主桥接
  function hostTabs() { try { return tabs; } catch (_) { return []; } }
  function hostActiveId() { try { return activeTabId; } catch (_) { return null; } }
  function hostActiveTab() { try { return activeTab(); } catch (_) { return null; } }
  function hostToast(msg) {
    try { toast(msg); } catch (_) { console.log('[mb-site-tools] ' + msg); }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function tabUrl(tab) {
    if (!tab) return '';
    try {
      const wv = tab.webview;
      const u = wv && typeof wv.getURL === 'function' ? wv.getURL() : '';
      return u || tab.url || '';
    } catch (_) { return tab.url || ''; }
  }

  function guestExec(tab, code) {
    const wv = tab && tab.webview;
    if (!wv || typeof wv.executeJavaScript !== 'function') return Promise.reject(new Error('页面不可用'));
    return Promise.resolve(wv.executeJavaScript(code));
  }

  // ------------------------------------------------------------ 页面内提取引擎
  // 整段注入页面主世界，必须完全自包含：不能引用本文件的任何外部变量。
  // 同一页面可以装多个功能实例（window.__mbSiteTools[featureId]）。
  //
  // 字段规格（由主进程校验后传进来）：
  //   key        输出字段名，支持点号分组（author.name）
  //   selector   CSS 选择器；留空表示卡片自身
  //   take       text | html | exists | attr:<名>；数组表示按顺序取第一个非空
  //   all        取全部匹配（输出数组）
  //   number     按数字解析（支持「1.2万」）
  //   url        规范成绝对地址
  //   imgAlt     取 text 时把 <img> 换成 alt（微博表情）
  //   match      只保留值匹配该正则的候选
  //   regex/group 从值里再抽取；正则不匹配时保留原值
  //   json       把取到的值当 JSON 解析，再按点号路径取值
  //   closest    取值前先向上找最近的祖先
  //   exclude    节点自身或祖先命中则丢弃（用于跳过转发块）
  //   skipNode   节点自身命中则丢弃（用于跳过头像/图标）
  //   skip       值命中任一正则则丢弃
  //   template   不取节点，用 {字段名} 拼字符串
  //   rewrite    {pattern, replace} 改写地址（缩略图换原图）
  //   keepRenderedAs 配合 rewrite：把改写前的值另存一个数组，两边长度顺序一致
  function guestInstall(fid, cfg, savedIds) {
    var NS = window.__mbSiteTools = window.__mbSiteTools || {};
    if (NS[fid]) {
      try { NS[fid].scan(); } catch (e) { /* 下一轮轮询再试 */ }
      return true;
    }

    var STYLE_ID = 'mb-st-guest-style-' + fid;
    var PICK = 'data-mb-st-pick-' + fid;
    var BOX = 'data-mb-st-box-' + fid;
    var SEL = 'mb-st-sel-' + fid;
    var ID = 'data-mb-st-id-' + fid;
    var DONE = 'mb-st-done-' + fid;
    var CARD = cfg.cardSelector;
    var accent = cfg.accent || '#0969da';
    var selected = {};
    // 已保存的条目 id：保存成功后由宿主回传，页面上标成「已保存」并取消勾选。
    var saved = {};
    if (savedIds && savedIds.length) {
      for (var s0 = 0; s0 < savedIds.length; s0++) saved[String(savedIds[s0])] = true;
    }
    var last = { selected: -1, total: -1 };
    var timer = null;
    var mo = null;
    // 短字段（作者签名等）折叠换行与连续空白；用 fromCharCode 拼，源码里不出现反斜杠。
    var ONE_LINE_RE = new RegExp('[' + String.fromCharCode(92) + 's]+', 'g');

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return;
      var parent = document.head || document.documentElement || document.body;
      if (!parent) return; // SPA 导航瞬间 head 可能还不存在，下一轮再补
      var s = document.createElement('style');
      s.id = STYLE_ID;
      s.textContent = [
        '.mb-st-pick-' + fid + '{display:inline-flex !important;align-items:center;gap:5px;margin:0 8px 8px 0 !important;padding:3px 9px !important;border:1px solid #d0d7de !important;border-radius:999px !important;background:#fff !important;color:#1f2328 !important;font-size:12px !important;line-height:1.5 !important;cursor:pointer !important;user-select:none !important}',
        '.mb-st-pick-' + fid + ':hover{border-color:' + accent + ' !important;color:' + accent + ' !important}',
        '.mb-st-pick-' + fid + '.mb-on{background:' + accent + '1a !important;border-color:' + accent + ' !important;color:' + accent + ' !important}',
        '.mb-st-pick-' + fid + ' input{margin:0 !important;width:14px !important;height:14px !important;cursor:pointer !important;accent-color:' + accent + '}',
        '.' + SEL + '{outline:2px solid ' + accent + ' !important;outline-offset:4px !important}',
        '.' + DONE + '{border-color:#1a7f37 !important;background:#f0fff4 !important;color:#1a7f37 !important;cursor:default !important}',
        '.' + DONE + ':hover{border-color:#1a7f37 !important;color:#1a7f37 !important}',
        '.' + DONE + ' input{display:none !important}'
      ].join('\n');
      parent.appendChild(s);
    }

    function clean(s) {
      return String(s == null ? '' : s)
        .replace(/\u200b/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    // 只把「看起来像地址」的值规范化；纯数字之类的值直接放弃，避免被拼成相对地址。
    function abs(u) {
      u = String(u == null ? '' : u).trim();
      if (!u) return '';
      if (/^https?:\/\//i.test(u)) return u;
      if (u.indexOf('//') === 0) return location.protocol + u;
      if (u.charAt(0) === '/' || u.indexOf('./') === 0 || u.indexOf('../') === 0) {
        try { return new URL(u, location.href).href; } catch (e) { return ''; }
      }
      return '';
    }

    function num(s) {
      s = String(s == null ? '' : s).replace(/,/g, '').trim();
      if (!s) return null;
      var w = /([\d.]+)\s*万/.exec(s);
      if (w) return Math.round(parseFloat(w[1]) * 10000);
      var n = /(\d+)/.exec(s);
      return n ? parseInt(n[1], 10) : null;
    }

    function re(src) {
      try { return new RegExp(src); } catch (e) { return null; }
    }

    function nodesOf(root, sel) {
      if (!sel) return [root];
      var out = [];
      try { if (root.matches && root.matches(sel)) out.push(root); } catch (e) { /* 非法选择器按无匹配处理 */ }
      var l;
      try { l = root.querySelectorAll(sel); } catch (e) { return out; }
      for (var i = 0; i < l.length; i++) out.push(l[i]);
      return out;
    }

    function dropped(node, f) {
      if (f.skipNode) {
        try { if (node.matches(f.skipNode)) return true; } catch (e) { /* ignore */ }
      }
      if (f.exclude) {
        var list = Array.isArray(f.exclude) ? f.exclude : [f.exclude];
        for (var i = 0; i < list.length; i++) {
          if (!list[i]) continue;
          try { if (node.closest(list[i])) return true; } catch (e) { /* ignore */ }
        }
      }
      return false;
    }

    // 按节点遍历取文本：块级元素补换行；imgAlt 为真时把表情 <img> 换成 alt。
    function textOf(el, imgAlt) {
      var parts = [];
      (function walk(n) {
        if (n.nodeType === 3) { parts.push(n.nodeValue); return; }
        if (n.nodeType !== 1) return;
        var tag = n.tagName;
        if (tag === 'IMG') {
          if (imgAlt) {
            var src = n.getAttribute('src') || '';
            if (/face\.t\.sinajs\.cn|expression/.test(src)) parts.push(n.getAttribute('alt') || '[表情]');
          }
          return;
        }
        if (tag === 'BR') { parts.push('\n'); return; }
        // NOSCRIPT / TEMPLATE 的内容是原始标记文本，不能当正文读。
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
        var block = /^(P|DIV|LI|UL|OL|H1|H2|H3|H4|H5|H6|BLOCKQUOTE|SECTION|FIGURE)$/.test(tag);
        if (block) parts.push('\n');
        for (var i = 0; i < n.childNodes.length; i++) walk(n.childNodes[i]);
        if (block) parts.push('\n');
      })(el);
      return clean(parts.join(''));
    }

    function takeFrom(node, take, imgAlt) {
      var list = Array.isArray(take) ? take : [take];
      for (var i = 0; i < list.length; i++) {
        var t = String(list[i] || '');
        var v;
        if (t === 'text') v = textOf(node, imgAlt);
        else if (t === 'html') v = node.innerHTML;
        else if (t === 'exists') return true;
        else if (t.indexOf('attr:') === 0) v = node.getAttribute(t.slice(5));
        else v = null;
        if (v != null && String(v).trim() !== '') return v;
      }
      return '';
    }

    function jsonPath(text, path) {
      var obj;
      try { obj = JSON.parse(text); } catch (e) { return undefined; }
      var parts = String(path || '').split('.');
      for (var i = 0; i < parts.length; i++) {
        if (obj == null || typeof obj !== 'object') return undefined;
        obj = obj[parts[i]];
      }
      return obj === undefined || obj === null ? undefined : obj;
    }

    function getPath(rec, path) {
      var parts = String(path || '').split('.');
      var cur = rec;
      for (var i = 0; i < parts.length; i++) {
        if (cur == null || typeof cur !== 'object') return '';
        cur = cur[parts[i]];
      }
      return cur == null ? '' : cur;
    }

    function setPath(rec, path, value) {
      var parts = String(path || '').split('.');
      var cur = rec;
      for (var i = 0; i < parts.length - 1; i++) {
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
    }

    function applyTemplate(tpl, rec) {
      return String(tpl).replace(/\{([A-Za-z0-9_.-]+)\}/g, function (m, key) {
        var v = getPath(rec, key);
        return v === '' || v == null ? '' : String(v);
      });
    }

    function extractField(root, f, rec) {
      if (f.template) return applyTemplate(f.template, rec);

      if (f.take === 'exists') {
        var cs = nodesOf(root, f.selector);
        for (var e = 0; e < cs.length; e++) {
          if (!dropped(cs[e], f)) return true;
        }
        return false;
      }

      var cands = nodesOf(root, f.selector);
      var out = [];
      var pair = [];
      var seen = {};
      for (var i = 0; i < cands.length; i++) {
        var node = cands[i];
        if (dropped(node, f)) continue;
        var target = node;
        if (f.closest) {
          try { var c = node.closest(f.closest); if (c) target = c; } catch (err) { /* ignore */ }
        }
        var v = takeFrom(target, f.take, f.imgAlt);
        if (v === '' || v === null || v === undefined) continue;

        if (f.json && typeof v === 'string') {
          v = jsonPath(v, f.json);
          if (v === undefined) continue;
        }
        if (typeof v === 'string') {
          var bad = false;
          if (f.skip) {
            for (var s = 0; s < f.skip.length; s++) {
              var sr = re(f.skip[s]);
              if (sr && sr.test(v)) { bad = true; break; }
            }
          }
          if (bad) continue;
          if (f.url) {
            v = abs(v);
            if (!v) continue;
          }
        }
        var pairVal = v; // 改写前的值：用于去重，也用于配对数组
        if (f.rewrite && typeof v === 'string') {
          var rw = re(f.rewrite.pattern);
          if (rw) v = v.replace(rw, f.rewrite.replace);
        }
        if (f.match) {
          var mr = re(f.match);
          if (mr && !mr.test(String(v))) continue;
        }
        if (f.regex) {
          var rr = re(f.regex);
          if (rr) {
            var mm = rr.exec(String(v));
            if (mm) v = mm[f.group || 0];
          }
        }
        if (f.number) {
          v = num(v);
          // 数字取不到（图标在但没有数字）时按 emptyNumber 记，别把 0 和未知混为一谈。
          if (v === null && typeof f.emptyNumber === 'number') v = f.emptyNumber;
        }

        if (f.oneLine && typeof v === 'string') v = v.replace(ONE_LINE_RE, ' ').trim();

        if (f.all) {
          var key = String(pairVal);
          if (seen[key]) continue;
          seen[key] = 1;
          out.push(v);
          pair.push(pairVal);
          if (out.length >= 200) break;
        } else {
          out.push(v);
          break;
        }
      }

      if (f.all) {
        if (f.keepRenderedAs && f.rewrite) setPath(rec, f.keepRenderedAs, pair);
        return out;
      }
      if (out.length) return out[0];
      if (f.number) return typeof f.emptyNumber === 'number' ? f.emptyNumber : null;
      return '';
    }

    function buildRecord(root, fields, nested) {
      var rec = {};
      for (var i = 0; i < fields.length; i++) {
        var f = fields[i];
        setPath(rec, f.key, extractField(root, f, rec));
      }
      if (nested) {
        for (var j = 0; j < nested.length; j++) {
          var b = nested[j];
          var node = null;
          try { node = root.querySelector(b.selector); } catch (e) { node = null; }
          if (node) setPath(rec, b.key, buildRecord(node, b.fields || [], null));
        }
      }
      return rec;
    }

    function simpleHash(s) {
      var h = 5381;
      for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
      return String(h >>> 0);
    }

    // 优先用配置指定的 idField；取不到就用内容签名，保证同一条微博/回答在重排后仍认得。
    function recordId(rec) {
      var id = cfg.idField ? getPath(rec, cfg.idField) : '';
      if (id !== '' && id != null) return String(id);
      return 'sig-' + simpleHash(JSON.stringify(rec).slice(0, 400));
    }

    function extractCard(el) {
      var rec = buildRecord(el, cfg.fields || [], cfg.nested || []);
      rec.__id = recordId(rec);
      return rec;
    }

    function boxOf(el) { return el.querySelector('[' + BOX + ']'); }

    function apply(el, on) {
      var label = el.querySelector('[' + PICK + ']');
      if (label) label.classList.toggle('mb-on', !!on);
      el.classList.toggle(SEL, !!on);
    }

    function decorate(el) {
      if (!el) return;
      if (el.querySelector('[' + PICK + ']')) {
        // 已经装饰过：若它已被保存过，把状态同步成「已保存」。
        var rid0 = el.getAttribute(ID);
        if (rid0 && saved[rid0]) markSavedCard(el, rid0);
        return;
      }
      var label = document.createElement('label');
      label.className = 'mb-st-pick-' + fid;
      label.setAttribute(PICK, '1');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.setAttribute(BOX, '1');
      var span = document.createElement('span');
      span.textContent = cfg.label || '选中这一条';
      label.appendChild(box);
      label.appendChild(span);
      box.addEventListener('change', function () {
        selected[extractCard(el).__id] = box.checked;
        apply(el, box.checked);
        notify();
      });
      label.addEventListener('click', function (ev) { ev.stopPropagation(); });
      el.insertBefore(label, el.firstChild);
      var rid = extractCard(el).__id;
      el.setAttribute(ID, rid);
      box.checked = saved[rid] ? false : !!selected[rid];
      apply(el, box.checked);
      if (saved[rid]) markSavedCard(el, rid);
    }

    // 已保存的卡片：标签改成「已保存」，勾选框隐藏并取消勾选。
    function markSavedCard(el, rid) {
      var label = el.querySelector('[' + PICK + ']');
      if (!label) return;
      var box = boxOf(el);
      if (box) { box.checked = false; box.disabled = true; }
      selected[rid] = false;
      var span = label.querySelector('span');
      if (span) span.textContent = '已保存';
      label.classList.add(DONE);
      apply(el, false);
    }

    // 宿主保存成功后回传：把这些条目在页面上标成「已保存」并取消勾选。
    function markSaved(ids) {
      var list = Array.isArray(ids) ? ids : [];
      var n = 0;
      for (var i = 0; i < list.length; i++) saved[String(list[i])] = true;
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { items = []; }
      for (var j = 0; j < items.length; j++) {
        var el = items[j];
        var rid = el.getAttribute(ID) || extractCard(el).__id;
        if (!rid || !saved[rid]) continue;
        el.setAttribute(ID, rid);
        markSavedCard(el, rid);
        n++;
      }
      notify();
      return n;
    }

    function scan() {
      ensureStyle();
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { return 0; }
      for (var i = 0; i < items.length; i++) decorate(items[i]);
      return items.length;
    }

    function counts() {
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { return { selected: 0, total: 0 }; }
      var n = 0;
      for (var i = 0; i < items.length; i++) {
        var b = boxOf(items[i]);
        if (b && b.checked) n++;
      }
      return { selected: n, total: items.length };
    }

    function notify() {
      var c = counts();
      if (c.selected === last.selected && c.total === last.total) return;
      last = { selected: c.selected, total: c.total };
      try {
        window.dispatchEvent(new CustomEvent('mb-site-tool', {
          detail: { featureId: fid, selected: c.selected, total: c.total }
        }));
      } catch (e) { /* 派发失败不影响勾选本身 */ }
    }

    function setAll(on) {
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { return counts(); }
      for (var i = 0; i < items.length; i++) {
        var b = boxOf(items[i]);
        if (!b || b.disabled) continue; // 已保存的条目不再参与勾选
        b.checked = !!on;
        selected[extractCard(items[i]).__id] = !!on;
        apply(items[i], !!on);
      }
      notify();
      return counts();
    }

    function collect() {
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { items = []; }
      var out = [];
      var ids = [];
      for (var i = 0; i < items.length; i++) {
        var b = boxOf(items[i]);
        if (!b || !b.checked) continue;
        var rec = extractCard(items[i]);
        var rid = rec.__id;
        delete rec.__id;
        out.push(rec);
        ids.push(rid);
      }
      return {
        page: { title: String(document.title || '').trim(), url: location.href },
        items: out,
        ids: ids,
        pageUrl: location.href
      };
    }

    // 已勾选复选框在页面里的位置（guest CSS px）：宿主据此把工具面板挪到帖子旁边。
    function anchorRect() {
      var items;
      try { items = document.querySelectorAll(CARD); } catch (e) { return null; }
      var vh = window.innerHeight || 0;
      var mid = vh / 2;
      var best = null, bestD = Infinity, fallback = null;
      for (var i = 0; i < items.length; i++) {
        var b = boxOf(items[i]);
        if (!b || !b.checked) continue;
        var r;
        try { r = b.getBoundingClientRect(); } catch (e) { continue; }
        if (!r || (!r.width && !r.height)) continue;
        var key = items[i].getAttribute(ID) || '';
        if (!fallback) fallback = { key: key, r: r };
        if (vh && (r.bottom <= 0 || r.top >= vh)) continue; // 不在视口内
        var d = Math.abs((r.top + r.height / 2) - mid);
        if (d < bestD) { best = { key: key, r: r }; bestD = d; }
      }
      var pick = best || fallback;
      if (!pick) return null;
      var rect = pick.r;
      return {
        key: pick.key,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        dpr: window.devicePixelRatio || 1
      };
    }

    function poll() {
      scan();
      var c = counts();
      return { ok: true, selected: c.selected, total: c.total, anchor: anchorRect() };
    }

    function teardown() {
      var labels = document.querySelectorAll('[' + PICK + ']');
      for (var i = 0; i < labels.length; i++) {
        if (labels[i].parentNode) labels[i].parentNode.removeChild(labels[i]);
      }
      var picked = document.querySelectorAll('.' + SEL);
      for (var j = 0; j < picked.length; j++) picked[j].classList.remove(SEL);
      var st = document.getElementById(STYLE_ID);
      if (st && st.parentNode) st.parentNode.removeChild(st);
      selected = {};
      last = { selected: -1, total: -1 };
    }

    function disable() {
      try { if (mo) mo.disconnect(); } catch (e) { /* ignore */ }
      if (timer) { clearTimeout(timer); timer = null; }
      teardown();
      try { delete NS[fid]; } catch (e) { NS[fid] = null; }
      return true;
    }

    NS[fid] = {
      version: 1,
      scan: scan,
      counts: counts,
      setAll: setAll,
      collect: collect,
      markSaved: markSaved,
      poll: poll,
      teardown: teardown,
      disable: disable
    };

    // 懒加载的卡片也要补上勾选框；观察器先装，即使首次扫描失败也会被后续重排触发。
    try {
      mo = new MutationObserver(function () {
        if (timer) return;
        timer = setTimeout(function () { timer = null; scan(); notify(); }, 200);
      });
      mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* 观察失败时靠宿主轮询兜底 */ }

    try { ensureStyle(); scan(); notify(); } catch (e) { /* 首次扫描失败时靠轮询/重排重试 */ }

    return true;
  }

  const GUEST_INSTALL = '(' + guestInstall.toString() + ')(';
  const GUEST_CALL = 'window.__mbSiteTools&&window.__mbSiteTools[%s]?window.__mbSiteTools[%s].%s:null';

  function guestCall(fid, method) {
    const q = JSON.stringify(fid);
    return GUEST_CALL.replace('%s', q).replace('%s', q).replace('%s', method);
  }

  function installCode(fid, config, savedIds) {
    return GUEST_INSTALL + JSON.stringify(fid) + ',' + JSON.stringify(config) + ',' + JSON.stringify(savedIds || []) + ')';
  }

  // ------------------------------------------------------------ 悬浮工具栏
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#' + BARS_ID + '{position:fixed;right:18px;bottom:18px;z-index:10030;display:flex;flex-direction:column;gap:8px;align-items:flex-end;-webkit-app-region:no-drag}',
      '#' + BARS_ID + '.hidden{display:none}',
      '.mb-st-bar{width:272px;background:#fff;border:1px solid #d0d7de;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.22);font:12px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '.mb-st-bar.hidden{display:none}',
      '.mb-st-bar *{box-sizing:border-box}',
      '.mb-st-bar.compact{width:auto;display:flex;align-items:center;gap:10px;padding:6px 10px;box-shadow:0 4px 14px rgba(0,0,0,.18)}',
      '.mb-st-bar.compact .mb-st-head{border-bottom:none;padding:0;flex:0 0 auto}',
      '.mb-st-bar.compact .mb-st-title{display:none}',
      '.mb-st-bar.compact .mb-st-body{padding:0;display:flex;align-items:center;gap:8px}',
      '.mb-st-bar.compact .mb-st-count{margin:0;white-space:nowrap}',
      '.mb-st-bar.compact .mb-st-row{margin:0;flex:0 0 auto;flex-wrap:nowrap}',
      '.mb-st-bar.compact .mb-st-note,.mb-st-bar.compact .mb-st-saved{display:none}',
      '.mb-st-bar .mb-st-head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #eaeef2;font-weight:600}',
      '.mb-st-bar .mb-st-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-st-bar .mb-st-x{border:0;background:transparent;cursor:pointer;color:#57606a;font-size:13px;padding:2px 6px;border-radius:5px}',
      '.mb-st-bar .mb-st-x:hover{background:#eef1f4}',
      '.mb-st-bar .mb-st-body{padding:9px 10px 10px}',
      '.mb-st-bar .mb-st-count{font-size:12px;margin-bottom:8px}',
      '.mb-st-bar .mb-st-count b{color:var(--mb-st-accent,#0969da)}',
      '.mb-st-bar .mb-st-row{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}',
      '.mb-st-bar .mb-st-b{flex:1 1 auto;border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:6px;padding:5px 8px;cursor:pointer;font-size:12px;white-space:nowrap}',
      '.mb-st-bar .mb-st-b:hover{background:#eef1f4}',
      '.mb-st-bar .mb-st-b.primary{border-color:var(--mb-st-accent,#0969da);background:var(--mb-st-accent,#0969da);color:#fff}',
      '.mb-st-bar .mb-st-b[disabled]{opacity:.55;cursor:default}',
      '.mb-st-bar .mb-st-note{font-size:11px;color:#8b949e}',
      '.mb-st-bar .mb-st-saved{font-size:11px;color:#1a7f37;word-break:break-all;margin-top:6px}',
      '.mb-st-bar .mb-st-saved button{border:0;background:transparent;color:#0969da;cursor:pointer;padding:0;font-size:11px;text-decoration:underline}',
      '.mb-st-bar .hidden{display:none}',
      '[data-theme="dark"] .mb-st-bar{background:#1f2125;border-color:#3a3f45;color:#e6edf3}',
      '[data-theme="dark"] .mb-st-bar .mb-st-head{border-bottom-color:#30363d}',
      '[data-theme="dark"] .mb-st-bar .mb-st-x{color:#8b949e}',
      '[data-theme="dark"] .mb-st-bar .mb-st-x:hover{background:#30343a}',
      '[data-theme="dark"] .mb-st-bar .mb-st-b{background:#26292e;border-color:#3a3f45;color:#e6edf3}',
      '[data-theme="dark"] .mb-st-bar .mb-st-b:hover{background:#30343a}',
      '[data-theme="dark"] .mb-st-bar .mb-st-note{color:#8b949e}'
    ].join('\n');
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function barsHost() {
    let el = document.getElementById(BARS_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = BARS_ID;
    el.className = 'hidden';
    el.addEventListener('click', onBarClick);
    (document.body || document.documentElement).appendChild(el);
    return el;
  }

  function ensureBar(feat) {
    const id = 'mb-st-bar-' + feat.featureId;
    let bar = document.getElementById(id);
    if (bar) return bar;
    const c = feat.config || {};
    bar = document.createElement('div');
    bar.id = id;
    bar.className = 'mb-st-bar hidden';
    bar.setAttribute('data-fid', feat.featureId);
    bar.style.setProperty('--mb-st-accent', c.accent || '#0969da');
    bar.innerHTML =
      '<div class="mb-st-head"><span class="mb-st-title">' + esc(c.toolbarTitle || feat.name) + '</span>' +
      '<button class="mb-st-x" data-act="dismiss" title="隐藏（下次打开页面时恢复）">✕</button></div>' +
      '<div class="mb-st-body">' +
      '<div class="mb-st-count" data-role="count">正在读取页面…</div>' +
      '<div class="mb-st-row">' +
      '<button class="mb-st-b" data-act="all">全选本页</button>' +
      '<button class="mb-st-b" data-act="none">清空</button>' +
      '<button class="mb-st-b primary" data-act="save">' + esc(c.saveLabel || '保存为 JSON') + '</button>' +
      '</div>' +
      (c.note ? '<div class="mb-st-note">' + esc(c.note) + '</div>' : '') +
      '<div class="mb-st-saved hidden" data-role="saved"></div>' +
      '</div>';
    barsHost().appendChild(bar);
    return bar;
  }

  function renderBar(feat) {
    const s = rtState(hostActiveTab(), feat.featureId);
    const bar = ensureBar(feat);
    const countEl = bar.querySelector('[data-role="count"]');
    const saveBtn = bar.querySelector('[data-act="save"]');
    if (countEl) {
      const total = Number(s.total);
      const selected = Number(s.selected);
      if (!Number.isFinite(total)) countEl.textContent = '正在读取页面…';
      else if (total === 0) countEl.textContent = '本页还没有加载出内容，往下滚动即可加载更多';
      else countEl.innerHTML = '已选 <b>' + (Number.isFinite(selected) ? selected : 0) + '</b> / 本页已加载 <b>' + total + '</b> 条';
    }
    if (saveBtn) saveBtn.disabled = !!s.saving || !s.ready || !(Number(s.selected) > 0);
  }

  function showBar(feat) {
    const bar = ensureBar(feat);
    bar.classList.remove('hidden');
    barsHost().classList.remove('hidden');
    renderBar(feat);
  }

  function hideBar(featureId) {
    const bar = document.getElementById('mb-st-bar-' + featureId);
    if (bar) bar.classList.add('hidden');
    const host = document.getElementById(BARS_ID);
    if (host && !host.querySelector('.mb-st-bar:not(.hidden)')) host.classList.add('hidden');
  }

  function hideAllBars() {
    const host = document.getElementById(BARS_ID);
    if (!host) return;
    host.querySelectorAll('.mb-st-bar').forEach(function (b) {
      b.classList.add('hidden');
      b.classList.remove('compact');
    });
    host.classList.add('hidden');
    resetBarPos();
  }

  function showSaved(feat, r) {
    const bar = ensureBar(feat);
    const el = bar.querySelector('[data-role="saved"]');
    if (!el) return;
    el.innerHTML = '已保存 ' + esc(r.count) + ' 条 → ' + esc(r.name || r.file || '') +
      ' <button data-act="dir">打开目录</button>';
    el.classList.remove('hidden');
  }

  function clearSaved(feat) {
    const bar = ensureBar(feat);
    const el = bar.querySelector('[data-role="saved"]');
    if (el) { el.textContent = ''; el.classList.add('hidden'); }
  }

  // ------------------------------------------------------------ 动作
  let activeFeats = []; // 当前标签页上生效的功能

  function featById(fid) {
    for (let i = 0; i < activeFeats.length; i++) {
      if (activeFeats[i].featureId === fid) return activeFeats[i];
    }
    return null;
  }

  async function doSetAll(feat, on) {
    const tab = hostActiveTab();
    if (!tab) return;
    try {
      const c = await guestExec(tab, guestCall(feat.featureId, 'setAll(' + (on ? 'true' : 'false') + ')'));
      const s = rtState(tab, feat.featureId);
      if (c && typeof c === 'object') {
        s.selected = Number(c.selected) || 0;
        s.total = Number(c.total) || 0;
      } else {
        // 页面里没有这个功能的实例（面板可能是上一个标签页残留的）：
        // 说清楚原因，别在面板上显示「undefined 条」。
        s.ready = false;
        s.selected = 0;
        s.total = 0;
        hostToast('当前页面里没有这个功能，请刷新页面后再试');
      }
      clearSaved(feat);
      renderBar(feat);
    } catch (e) {
      hostToast('操作失败：' + ((e && e.message) || String(e)));
    }
  }

  async function doSave(feat) {
    const tab = hostActiveTab();
    if (!tab) return;
    const s = rtState(tab, feat.featureId);
    if (s.saving) return;
    s.saving = true;
    renderBar(feat);
    try {
      const data = await guestExec(tab, guestCall(feat.featureId, 'collect()'));
      const items = data && data.items;
      if (!items || !items.length) {
        hostToast('没有选中的内容');
        return;
      }
      const c = feat.config || {};
      const ids = (data && Array.isArray(data.ids)) ? data.ids : [];
      const r = await API.siteToolsSaveItems({
        dirName: c.dirName || 'SiteClips',
        recordType: c.recordType || 'site-items',
        idField: c.idField || 'id',
        tool: feat.featureId,
        pageUrl: data.pageUrl,
        page: data.page,
        items: items,
        ids: ids
      });
      if (r && r.ok) {
        // 保存成功的条目在页面上标成「已保存」，并取消勾选。
        const marked = (r && Array.isArray(r.savedIds) && r.savedIds.length) ? r.savedIds : ids;
        if (marked.length) {
          try {
            await guestExec(tab, guestCall(feat.featureId, 'markSaved(' + JSON.stringify(marked) + ')'));
          } catch (_) { /* 标记失败不影响已保存的结果 */ }
          const cache = savedIdsCache[feat.featureId] || (savedIdsCache[feat.featureId] = []);
          for (let i = 0; i < marked.length; i++) {
            const id = String(marked[i]);
            if (cache.indexOf(id) < 0) cache.push(id);
          }
        }
        showSaved(feat, r);
        hostToast('已保存 ' + r.count + ' 条' + (r.skipped ? '（跳过 ' + r.skipped + ' 条已存过的）' : ''));
      } else if (r && r.skipped) {
        hostToast('这 ' + r.skipped + ' 条已经保存过了');
      } else {
        hostToast('保存失败：' + ((r && r.error) || '未知错误'));
      }
    } catch (e) {
      hostToast('保存失败：' + ((e && e.message) || String(e)));
    } finally {
      s.saving = false;
      renderBar(feat);
    }
  }

  function onBarClick(e) {
    const t = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!t) return;
    const bar = t.closest('.mb-st-bar');
    if (!bar) return;
    const feat = featById(bar.getAttribute('data-fid'));
    if (!feat) return;
    const act = t.getAttribute('data-act');
    if (act === 'all') doSetAll(feat, true);
    else if (act === 'none') doSetAll(feat, false);
    else if (act === 'save') doSave(feat);
    else if (act === 'dismiss') {
      const s = rtState(hostActiveTab(), feat.featureId);
      s.dismissed = true;
      hideBar(feat.featureId);
      const tab = hostActiveTab();
      if (tab) guestExec(tab, guestCall(feat.featureId, 'disable()')).catch(function () { /* ignore */ });
    } else if (act === 'dir') {
      try { API.siteToolsDir((feat.config || {}).dirName || 'SiteClips'); } catch (_) { /* ignore */ }
    }
  }

  // 每个功能已经保存过的条目 id（从磁盘上的 JSON 读）：给页面上的卡片打「已保存」标记。
  const savedIdsCache = {};
  async function savedIdsOf(feat) {
    const k = feat.featureId;
    if (savedIdsCache[k]) return savedIdsCache[k];
    let ids = [];
    try {
      if (typeof API.siteToolsSavedIds === 'function') {
        const r = await API.siteToolsSavedIds(k);
        if (r && r.ok && Array.isArray(r.ids)) ids = r.ids.map(String);
      }
    } catch (_) { ids = []; }
    savedIdsCache[k] = ids;
    return ids;
  }

  // ------------------------------------------------------------ 应用到标签页
  function tabState(tab) {
    if (!tab.__mbSt) tab.__mbSt = { url: '', feats: [], done: {} };
    return tab.__mbSt;
  }

  async function applyToTab(tab, force) {
    if (!tab || !tab.webview) return;
    const url = tabUrl(tab);
    if (!/^https?:/i.test(url)) {
      if (tab.id === hostActiveId()) { activeFeats = []; hideAllBars(); }
      return;
    }
    const st = tabState(tab);
    if (force || st.url !== url) {
      // 查功能清单是异步的：等待期间页面可能已经跳走，拿到结果后必须确认地址没变才采用，
      // 否则上一个站点的功能会挂到新页面上（知乎面板跑到微博页就是这么来的）。
      st.want = url;
      st.seq = (st.seq || 0) + 1;
      const seq = st.seq;
      st.loading = true;
      let feats = [];
      try {
        const r = await API.siteToolsForUrl(url);
        feats = (r && r.features) || [];
      } catch (_) {
        feats = [];
      }
      if (st.seq === seq) st.loading = false;
      if (st.seq !== seq || st.want !== url) return;
      st.url = url;
      st.feats = feats;
      st.done = {};
    }
    // 注入类功能：每个 URL 只做一次
    for (let i = 0; i < st.feats.length; i++) {
      const f = st.feats[i];
      if (st.done[f.featureId]) continue;
      if (f.type === 'inject-script') {
        st.done[f.featureId] = true;
        const code = 'try{(function(){' + (f.config.code || '') +
          '\n})();}catch(e){console.error("[mb-site-tool]", ' + JSON.stringify(f.name) + ', e);}';
        guestExec(tab, code).catch(function () { /* 注入失败不影响页面 */ });
      } else if (f.type === 'inject-style') {
        st.done[f.featureId] = true;
        try { tab.webview.insertCSS(f.config.css || ''); } catch (_) { /* ignore */ }
      }
    }
    if (tab.id === hostActiveId()) {
      activeFeats = st.feats;
      await pollActive(tab);
    }
  }

  // guest 坐标 → 宿主坐标。优先用宿主已有的换算层（页面被缩放时也不会偏）。
  function toHostPoint(tab, x, y, dpr) {
    const wv = tab && tab.webview;
    try {
      if (typeof guestPointToHost === 'function') return guestPointToHost(wv, x, y, dpr);
    } catch (_) { /* 诊断环境没有这个全局 */ }
    try {
      const gc = window.MbGuestCoords;
      if (gc && typeof gc.toHost === 'function') return gc.toHost(wv, x, y, dpr);
    } catch (_) { /* ignore */ }
    let rect = { left: 0, top: 0 };
    try {
      if (wv && typeof wv.getBoundingClientRect === 'function') rect = wv.getBoundingClientRect() || rect;
    } catch (_) { /* ignore */ }
    return { x: (rect.left || 0) + (Number(x) || 0), y: (rect.top || 0) + (Number(y) || 0) };
  }

  function resetBarPos() {
    const host = document.getElementById(BARS_ID);
    if (!host) return;
    host.style.left = '';
    host.style.top = '';
    host.style.right = '';
    host.style.bottom = '';
  }

  // 面板跟着已勾选的帖子走：只有勾选目标变了才重新定位，滚动时面板不会乱跳。
  function applyAnchor(feat, tab, anchor) {
    const s = rtState(hostActiveTab(), feat.featureId);
    const key = anchor ? String(anchor.key || '') : '';
    if (s.anchorKey === key) return;
    s.anchorKey = key;
    placeBars(tab, anchor);
  }

  function placeBars(tab, anchor) {
    const host = document.getElementById(BARS_ID);
    if (!host) return;
    host.querySelectorAll('.mb-st-bar').forEach(function (b) {
      b.classList.toggle('compact', !!anchor);
    });
    if (!anchor || !tab) { resetBarPos(); return; }
    const dpr = Number(anchor.dpr) || 1;
    const tl = toHostPoint(tab, anchor.left, anchor.top, dpr);
    const br = toHostPoint(tab, anchor.right, anchor.bottom, dpr);
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    const w = host.offsetWidth || 360;
    const h = host.offsetHeight || 34;
    let x = br.x + 10;                               // 默认贴在复选框右边
    if (vw && x + w > vw - 8) x = tl.x - w - 10;      // 右边放不下就放左边
    if (vw && x < 8) x = vw - w - 8;                  // 还是放不下就贴窗口右边
    let y = tl.y - 6;
    if (vh && y + h > vh - 8) y = vh - h - 8;
    if (y < 8) y = 8;
    host.style.left = Math.round(x) + 'px';
    host.style.top = Math.round(y) + 'px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  }

  let polling = false;

  async function pollActive(tab) {
    if (polling || !tab || !tab.webview) return;
    polling = true;
    try {
      const st = tabState(tab);
      if (st.loading) return; // 功能清单还没查回来，先保持现状，别急着收面板
      // 当前生效的功能始终跟着这个标签页走：切标签时清空过，这里补回来，
      // 否则地址没变的标签页会一直点不动「全选 / 清空 / 保存」。
      activeFeats = st.feats;
      const mine = {};
      let anyVisible = false;
      for (let i = 0; i < st.feats.length; i++) {
        const f = st.feats[i];
        if (f.type !== 'pick-save') continue;
        mine[f.featureId] = true;
        const s = rtState(tab, f.featureId);
        if (s.dismissed) { hideBar(f.featureId); continue; }
        let r = null;
        try { r = await guestExec(tab, guestCall(f.featureId, 'poll()')); } catch (_) { r = null; }
        if (r === null || r === undefined) {
          // 页面里还没有这个功能的实例：整段注入一次，再读一次计数。
          try {
            const ids = await savedIdsOf(f);
            await guestExec(tab, installCode(f.featureId, f.config, ids));
            await guestExec(tab, guestCall(f.featureId, 'markSaved(' + JSON.stringify(ids) + ')'));
            r = await guestExec(tab, guestCall(f.featureId, 'poll()'));
          } catch (_) { r = null; }
        }
        if (r && r.ok) {
          s.ready = true;
          s.selected = Number(r.selected) || 0;
          s.total = Number(r.total) || 0;
        } else {
          s.ready = false;
        }
        // 页面里一条都没有时不显示工具栏，避免在登录页/设置页到处打扰。
        if (s.total > 0) { showBar(f); anyVisible = true; }
        else hideBar(f.featureId);
        // 面板挪到已勾选的复选框旁边（只在勾选目标变化时重新定位）。
        applyAnchor(f, tab, (r && r.ok) ? r.anchor : null);
      }
      const host = document.getElementById(BARS_ID);
      if (host) {
        // 只显示当前标签页的功能面板：别的站点/别的标签页残留的面板一律收掉。
        host.querySelectorAll('.mb-st-bar').forEach(function (b) {
          const fid = b.getAttribute('data-fid');
          if (!mine[fid]) b.classList.add('hidden');
        });
      }
      if (host && !anyVisible) host.classList.add('hidden');
    } finally {
      polling = false;
    }
  }

  function onGuestMessage(tab, payload) {
    if (!tab || tab.id !== hostActiveId()) return;
    if (!payload || typeof payload !== 'object') return;
    const feat = featById(String(payload.featureId || ''));
    if (!feat) return;
    const s = rtState(tab, feat.featureId);
    s.ready = true;
    s.selected = Number(payload.selected) || 0;
    s.total = Number(payload.total) || 0;
    if (s.dismissed || s.total === 0) return;
    renderBar(feat);
  }

  // 在既有钩子外面再包一层：保留 features-ui.js 等模块的处理，只追加本模块的通道。
  function chain(name, fn) {
    const prev = window[name];
    window[name] = function () {
      if (typeof prev === 'function') {
        try { prev.apply(this, arguments); } catch (_) { /* 既有能力出错不影响本模块 */ }
      }
      try { fn.apply(null, arguments); } catch (_) { /* 本模块出错不影响既有能力 */ }
    };
  }

  async function loadDoc() {
    try {
      const r = await API.siteToolsGet();
      if (r && r.ok && r.doc) doc = r.doc;
    } catch (_) { /* 读不到就按空注册表运行 */ }
  }

  function reapplyAll() {
    // 注册表变了：让所有标签页重新按新配置注入。
    hostTabs().forEach(function (t) {
      try { delete t.__mbSt; } catch (_) { t.__mbSt = null; }
    });
    Object.keys(rt).forEach(function (k) { delete rt[k]; });
    Object.keys(savedIdsCache).forEach(function (k) { delete savedIdsCache[k]; });
    hideAllBars();
    const tab = hostActiveTab();
    if (tab) applyToTab(tab, true);
  }

  function boot() {
    try {
      injectStyle();
      barsHost();
      chain('__mbOnGuestMessage', function (tab, channel, payload) {
        if (channel === 'mb-site-tool') onGuestMessage(tab, payload);
      });
      chain('__mbOnGuestReady', function (tab) {
        // 导航后页面主世界已重置：清掉这个标签页的注入记录与运行状态。
        try { delete tab.__mbSt; } catch (_) { tab.__mbSt = null; }
        const pre = rtKey(tab, '');
        Object.keys(rt).forEach(function (k) { if (k.indexOf(pre) === 0) delete rt[k]; });
        // 只有当前显示的标签页才需要收面板：后台标签页加载不该打断正在看的页面。
        if (tab && tab.id === hostActiveId()) {
          activeFeats = [];
          hideAllBars();
        }
        applyToTab(tab, true);
      });
      chain('__mbOnTabActivated', function (tab) {
        // 先清空「当前生效的功能」：查询是异步的，这期间不该再操作上一个标签页的面板。
        activeFeats = [];
        hideAllBars();
        applyToTab(tab || hostActiveTab(), false);
      });
      loadDoc().then(function () {
        const tab = hostActiveTab();
        if (tab) applyToTab(tab, true);
      });
      setInterval(function () {
        const tab = hostActiveTab();
        if (!tab) return;
        const st = tabState(tab);
        if (st.url !== tabUrl(tab)) applyToTab(tab, false);
        else pollActive(tab);
      }, POLL_MS);
    } catch (e) {
      console.error('[mb-site-tools] boot failed', e);
    }
  }

  // 供管理面板使用
  window.__mbSiteTools.getDoc = function () { return doc; };
  window.__mbSiteTools.reload = function () { return loadDoc().then(reapplyAll); };
  window.__mbSiteTools.reapply = reapplyAll;
  window.__mbSiteTools.toast = hostToast;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

})();
