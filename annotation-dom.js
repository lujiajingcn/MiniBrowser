'use strict';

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

module.exports = {
  AN_STYLE_ID, AN_SPAN_ATTR, AN_PREFIX_LEN, AN_STYLE_CSS,
  QA_MARK_ATTR, QA_MARK_CLASS,
  anTextOf, anOffsetOf, anSerializeSelection, anHeadingNear, anPageNear,
  anLocateByContext, anResolveOffsets, anHasIntactContext, anRangeFromOffsets,
  anEnsureStyle, anWrapRange, anWrapAnnotation, anUnwrapAnnotation, anClearAll,
  anApplyAnnotations, anScrollTo, anLocateAnchor, anCaptureBookmark, anValidAnchor,
  anResolveQaOffsets, anApplyQaMarks, anClearQaMarks, anScrollToQaMark,
  anPointAt, anCollectRectHints, anResolveAnnoOffsets
};
