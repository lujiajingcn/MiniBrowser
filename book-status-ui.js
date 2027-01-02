'use strict';

/**
 * 本地文档状态 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 合并自 book-index-ui.js 与 book-summary-ui.js：两者原本各有一套完全相同的
 * webview 检测、路径还原、轮询、防过期与样式，只有文案、配色和触发的 IPC 不同。
 * 现在由本模块统一检测当前本地文档、统一轮询，两个徽标各自渲染自己的状态：
 *  - 全文索引徽标（#mb-book-index-root，右下角 right:16px）：
 *      未建立 / 后台构建中（百分比）/ 已就绪（页数、图片页数、OCR 进度）
 *  - 摘要缓存徽标（#mb-book-summary-root，右下角 right:172px）：
 *      未建立 / 后台生成中（百分比）/ 已就绪（分块数）/ 待更新
 *
 * DOM 结构、元素 id 与 window.mbBookIndexUI / window.mbBookSummaryUI 导出保持不变，
 * 供 annotations-ui.js（按 #mb-book-index-root 让位）与诊断脚本继续使用。
 */

(function () {
  if (window.__mbBookStatusUI) return;
  window.__mbBookStatusUI = true;

  const API = window.electronAPI;
  if (!API) return; // 老环境/诊断窗口没有桥接，静默退出
  const HAS_INDEX = typeof API.bookIndexStatus === 'function';
  const HAS_SUMMARY = typeof API.bookSummaryStatus === 'function';
  if (!HAS_INDEX && !HAS_SUMMARY) return;

  const LD = window.MbLocalDocUI || {
    activeWebview: () => {
      const active = document.querySelector('webview.active') || document.querySelector('webview');
      if (!active || active.tagName !== 'WEBVIEW') return null;
      try {
        const r = active.getBoundingClientRect();
        return r.width > 4 && r.height > 4 ? active : null;
      } catch (_) { return null; }
    },
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  const POLL_MS = 1500;

  // ---------------- 样式（一份；两个徽标共用，颜色用 --mb-bs-accent 区分） ----------------
  const STYLE_ID = 'mb-book-status-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '.mb-bs-root{position:fixed;bottom:16px;z-index:2147482984;',
      'font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '#mb-book-index-root{right:16px;z-index:2147482985;--mb-bs-accent:#bf8700}',
      '#mb-book-summary-root{right:172px;--mb-bs-accent:#8250df}',
      '.mb-bs-root.hidden{display:none}',
      '.mb-bs-chip{background:#fff;border:1px solid #d0d7de;border-radius:16px;',
      'box-shadow:0 3px 12px rgba(0,0,0,.12);padding:5px 11px;cursor:pointer;white-space:nowrap;',
      'display:flex;align-items:center;gap:6px}',
      '.mb-bs-chip .dot{width:7px;height:7px;border-radius:50%;background:#8c959f;flex:none}',
      '.mb-bs-chip.building .dot{background:var(--mb-bs-accent)}',
      '.mb-bs-chip.ready .dot{background:#1a7f37}',
      '.mb-bs-chip .txt{color:#57606a}',
      '.mb-bs-bar{height:3px;background:#eaeef2;border-radius:2px;overflow:hidden;margin-top:5px;display:none}',
      '.mb-bs-bar>i{display:block;height:100%;background:var(--mb-bs-accent);width:0;transition:width .3s}',
      '.mb-bs-info{border:1px solid #d0d7de;border-radius:8px;background:#fff;',
      'box-shadow:0 4px 18px rgba(0,0,0,.14);padding:9px 11px;margin-bottom:6px;max-width:300px;',
      'color:#57606a;cursor:default}',
      '.mb-bs-info.hidden,.mb-bs-bar.hidden{display:none}',
      '.mb-bs-info b{color:#1f2328}',
      '@media(prefers-color-scheme:dark){',
      '.mb-bs-chip,.mb-bs-info{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '.mb-bs-chip .txt,.mb-bs-info{color:#8b949e}',
      '.mb-bs-info b{color:#e6edf3}',
      '.mb-bs-bar{background:#30363d}',
      '}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  /** 创建一个徽标（根容器 + 信息卡 + 胶囊 + 进度条）；prefix 为 mb-book-index / mb-book-summary。 */
  function makeBadge(prefix, initialText) {
    const root = document.createElement('div');
    root.id = prefix + '-root';
    root.className = 'mb-bs-root hidden';
    root.innerHTML = [
      '<div id="' + prefix + '-info" class="mb-bs-info hidden"></div>',
      '<div id="' + prefix + '-chip" class="mb-bs-chip">',
      '<span class="dot"></span><span class="txt">' + initialText + '</span>',
      '</div>',
      '<div id="' + prefix + '-bar" class="mb-bs-bar hidden"><i></i></div>'
    ].join('');
    (document.body || document.documentElement).appendChild(root);
    const chip = root.querySelector('#' + prefix + '-chip');
    const info = root.querySelector('#' + prefix + '-info');
    const bar = root.querySelector('#' + prefix + '-bar');
    const txt = chip.querySelector('.txt');
    const barFill = bar.querySelector('i');
    return {
      root, chip, info, bar,
      setChip: (cls, text) => {
        chip.className = 'mb-bs-chip' + (cls ? ' ' + cls : '');
        txt.textContent = text;
      },
      setProgress: (pct) => {
        bar.classList.remove('hidden');
        barFill.style.width = pct + '%';
      },
      hideBar: () => bar.classList.add('hidden'),
      hideInfo: () => info.classList.add('hidden'),
      toggleInfo: () => info.classList.toggle('hidden'),
      isInfoOpen: () => !info.classList.contains('hidden'),
      setInfoHtml: (html) => { info.innerHTML = html; },
      show: () => root.classList.remove('hidden'),
      hide: () => root.classList.add('hidden')
    };
  }

  injectStyle();
  const indexBadge = HAS_INDEX ? makeBadge('mb-book-index', '全文索引') : null;
  const summaryBadge = HAS_SUMMARY ? makeBadge('mb-book-summary', '摘要') : null;

  // ---------------- webview 检测（两个徽标共用同一份判定） ----------------
  function safeUrl(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }
  function isLocalPdf(url) {
    if (API.pdfIsViewUrl && API.pdfIsViewUrl(url)) return true;
    return /^file:\/\//i.test(String(url || '')) && /\.pdf(?:[#?]|$)/i.test(String(url || ''));
  }
  function normalizeKey(url) {
    if (API.pdfIsViewUrl && API.pdfIsViewUrl(url) && API.pdfDocKeyOf) {
      return API.pdfDocKeyOf(url);
    }
    try {
      const u = new URL(url);
      u.hash = '';
      u.search = '';
      return u.href;
    } catch (_) {
      return String(url || '').split('#')[0].split('?')[0];
    }
  }
  function isIndexableUrl(url) {
    if (isLocalPdf(url)) return true;
    const p = toFilePath(url);
    if (!p) return false;
    return new RegExp('[.](txt|text|md|markdown|log|docx|epub|rtf|csv|mobi|azw3?|html?)$', 'i').test(p);
  }
  function activeWebview() {
    // 全文索引与摘要服务当前激活的本地文档（PDF 与文本类文档）；网页和后台标签一律不显示。
    const wv = LD.activeWebview() || null;
    if (!wv) return null;
    return isIndexableUrl(safeUrl(wv)) ? wv : null;
  }
  function localPathOf(url) {
    // mb-view://<kind>/<encodeURIComponent(绝对路径)>：还原原始文件路径
    const m = new RegExp('^mb-view://([a-z][a-z0-9]*)/([^?#]*)', 'i').exec(String(url || ''));
    if (!m) return '';
    if (String(m[1]).toLowerCase() === 'pdf') return ''; // PDF 由 pdfFilePathOf 处理
    try { return decodeURIComponent(m[2]); } catch (_) { return ''; }
  }
  function toFilePath(fileUrl) {
    if (API.pdfFilePathOf && API.pdfIsViewUrl && API.pdfIsViewUrl(fileUrl)) {
      const p = API.pdfFilePathOf(fileUrl);
      if (p) return p;
    }
    const mv = localPathOf(fileUrl);
    if (mv) return mv;
    // 和主进程 pdf-text.js 的 localPathOf 对齐的轻量实现（仅 file:// 绝对 Windows 路径）
    let s = String(fileUrl || '').split('#')[0].split('?')[0].replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch (_) { /* ignore */ }
    s = s.replace(/^\/+/, '').replace(/\//g, '\\');
    return s;
  }

  // ---------------- 状态与渲染 ----------------
  let currentWebview = null;
  let currentKey = '';
  let currentFilePath = '';
  let indexStatus = null;
  let summaryStatus = null;
  let pollTimer = 0;
  let pollSeq = 0;

  // 过期响应防护：poll 在 await 期间用户可能切了标签并触发新一轮 poll，
  // 旧响应迟到会无条件 remove('hidden')，把已隐藏的徽标带着旧文档状态重新显示出来
  // （与 dictionary-ui.js 对同类问题同口径的 reqSeq 守卫）。
  function applyIndexStatus(st) {
    indexStatus = st;
    const b = indexBadge;
    if (!st || st.ok === false) {
      b.setChip('', '全文索引 不可用');
      b.show();
      return;
    }
    const status = st.status;
    if (status === 'building') {
      const pct = Math.round((Number(st.progress) || 0) * 100);
      b.setChip('building', '全文索引 ' + pct + '%');
      b.setProgress(pct);
      b.hideInfo();
    } else if (status === 'ready') {
      const ocr = st.ocr || { done: 0, total: 0, pending: 0 };
      const ocrRunning = ocr.pending > 0;
      b.setChip('ready', ocrRunning ? ('全文索引 已就绪 · OCR ' + ocr.done + '/' + ocr.total) : '全文索引 已就绪');
      b.hideBar();
      const img = Number(st.imagePages) || 0;
      let tip = '已索引 <b>' + st.totalPages + '</b> 页' +
        (img ? '，其中 ' + img + ' 页为图片页' : '') +
        '<br>问「总结这本书 / 第几章讲什么」时，智能体会自动检索全文。';
      if (img && ocrRunning) {
        tip += '<br><span style="color:#0969da">图片页 OCR 后台进行中：' + ocr.done + '/' + ocr.total +
          '，完成后扫描页即可全文检索。</span>';
      } else if (img && ocr.done >= ocr.total && ocr.total > 0) {
        tip += '<br><span style="color:#1a7f37">图片页 OCR 已全部完成，扫描页可全文检索。</span>';
      }
      b.setInfoHtml(tip);
    } else {
      b.setChip('', '全文索引 未建立');
      b.hideBar();
      b.setInfoHtml('全文索引未建立。点击开始构建（后台进行，不影响阅读）。');
    }
    b.show();
  }

  function applySummaryStatus(st) {
    summaryStatus = st;
    const b = summaryBadge;
    if (!st || st.ok === false) {
      b.setChip('', '摘要 不可用');
      b.show();
      return;
    }
    const status = st.status;
    if (status === 'building') {
      const pct = Math.round((Number(st.progress) || 0) * 100);
      b.setChip('building', '摘要 ' + pct + '%');
      b.setProgress(pct);
      b.hideInfo();
    } else if (status === 'ready') {
      b.setChip('ready', '摘要 已就绪');
      b.hideBar();
      const stats = st.stats || {};
      const mode = (st.hasDigest) ? '含整书概览' : '仅分块摘要';
      const tip = '已缓存 <b>' + (stats.blockCount || 0) + '</b> 个分块摘要（' + mode + '）' +
        '<br>问「总结这本书 / 第几章讲什么」时，智能体会优先读缓存，零模型成本。' +
        '<br>文件未变化不会重复生成；点击可手动重建。';
      b.setInfoHtml(tip);
    } else if (status === 'stale') {
      b.setChip('', '摘要 待更新');
      b.hideBar();
      b.setInfoHtml('文档已变化，摘要将在下次提问时增量更新（仅重算变动的分块）。点击可立即重建。');
    } else {
      b.setChip('', '摘要 未建立');
      b.hideBar();
      b.setInfoHtml('摘要未建立。点击后台生成（不影响阅读）；需要全文索引先就绪。');
    }
    b.show();
  }

  async function poll() {
    const seq = ++pollSeq;
    const wv = activeWebview();
    if (!wv) {
      currentWebview = null;
      currentKey = '';
      currentFilePath = '';
      indexStatus = null;
      summaryStatus = null;
      [indexBadge, summaryBadge].forEach((b) => {
        if (!b) return;
        b.hideInfo();
        b.hideBar();
        b.hide();
      });
      return;
    }
    const url = safeUrl(wv);
    const key = normalizeKey(url);
    if (key !== currentKey) {
      currentKey = key;
      currentWebview = wv;
      currentFilePath = toFilePath(url);
      if (indexBadge) indexBadge.hideInfo();
      if (summaryBadge) summaryBadge.hideInfo();
    }
    const payload = { docKey: key, filePath: currentFilePath };
    const jobs = [];
    if (indexBadge) {
      jobs.push(Promise.resolve()
        .then(() => API.bookIndexStatus(payload))
        .then((st) => { if (seq === pollSeq) applyIndexStatus(st); })
        .catch(() => { /* 单次失败不影响后续轮询 */ }));
    }
    if (summaryBadge) {
      jobs.push(Promise.resolve()
        .then(() => API.bookSummaryStatus(payload))
        .then((st) => { if (seq === pollSeq) applySummaryStatus(st); })
        .catch(() => { /* 单次失败不影响后续轮询 */ }));
    }
    await Promise.all(jobs);
  }

  // ---------------- 交互 ----------------
  if (indexBadge) {
    indexBadge.chip.addEventListener('click', async () => {
      if (!currentKey) return;
      indexBadge.toggleInfo();
      if (indexBadge.isInfoOpen() && (!indexStatus || indexStatus.status !== 'ready')) {
        try {
          await API.bookIndexEnsure({ docKey: currentKey, filePath: currentFilePath });
          poll();
        } catch (_) { /* ignore */ }
      }
    });
  }
  if (summaryBadge) {
    summaryBadge.chip.addEventListener('click', async () => {
      if (!currentKey) return;
      summaryBadge.toggleInfo();
      if (summaryBadge.isInfoOpen() && (!summaryStatus || summaryStatus.status !== 'ready')) {
        try {
          await API.bookSummaryBuild({ docKey: currentKey, filePath: currentFilePath });
          poll();
        } catch (_) { /* ignore */ }
      }
    });
  }

  // 标签切换或同一标签跳到网页时立刻刷新（两个徽标一起）；轮询作为兜底。
  LD.subscribe(() => { poll().catch(() => {}); });
  pollTimer = setInterval(() => { poll().catch(() => {}); }, POLL_MS);
  poll();

  if (indexBadge) {
    window.mbBookIndexUI = {
      refresh: () => poll(),
      getKey: () => currentKey
    };
  }
  if (summaryBadge) {
    window.mbBookSummaryUI = {
      refresh: () => poll(),
      getKey: () => currentKey
    };
  }
})();
