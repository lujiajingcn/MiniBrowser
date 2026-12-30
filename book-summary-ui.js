'use strict';

/**
 * 摘要缓存状态 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：检测可见的本地 PDF webview，展示摘要缓存状态：
 *   未建立 / 后台生成中（带百分比）/ 已就绪（块数、模型/抽取式）
 * 点击徽标可手动触发生成/重建。
 *
 * 约束：与 book-index-ui.js 同款，样式和 DOM 全内联，不改任何他人 WIP 文件。
 * 位置放在右下角偏左，避开 book-index 徽标（right:16px）与左下角进度卡片。
 */

(function () {
  if (window.__mbBookSummaryUI) return;
  window.__mbBookSummaryUI = true;

  const API = window.electronAPI;
  if (!API || !API.bookSummaryStatus) return;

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

  const POLL_MS = 1600;
  let currentWebview = null;
  let currentKey = '';
  let currentFilePath = '';
  let currentStatus = null;
  let pollTimer = 0;

  // ---------------- DOM & 样式 ----------------
  const STYLE_ID = 'mb-book-summary-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-book-summary-root{position:fixed;right:172px;bottom:16px;z-index:2147482984;',
      'font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '#mb-book-summary-root.hidden{display:none}',
      '#mb-book-summary-chip{background:#fff;border:1px solid #d0d7de;border-radius:16px;',
      'box-shadow:0 3px 12px rgba(0,0,0,.12);padding:5px 11px;cursor:pointer;white-space:nowrap;',
      'display:flex;align-items:center;gap:6px}',
      '#mb-book-summary-chip .dot{width:7px;height:7px;border-radius:50%;background:#8c959f;flex:none}',
      '#mb-book-summary-chip.building .dot{background:#8250df}',
      '#mb-book-summary-chip.ready .dot{background:#1a7f37}',
      '#mb-book-summary-chip .txt{color:#57606a}',
      '#mb-book-summary-bar{height:3px;background:#eaeef2;border-radius:2px;overflow:hidden;margin-top:5px;display:none}',
      '#mb-book-summary-bar>i{display:block;height:100%;background:#8250df;width:0;transition:width .3s}',
      '#mb-book-summary-info{border:1px solid #d0d7de;border-radius:8px;background:#fff;',
      'box-shadow:0 4px 18px rgba(0,0,0,.14);padding:9px 11px;margin-bottom:6px;max-width:300px;',
      'color:#57606a;cursor:default}',
      '#mb-book-summary-info.hidden,#mb-book-summary-bar.hidden{display:none}',
      '#mb-book-summary-info b{color:#1f2328}',
      '@media(prefers-color-scheme:dark){',
      '#mb-book-summary-chip,#mb-book-summary-info{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-book-summary-chip .txt,#mb-book-summary-info{color:#8b949e}',
      '#mb-book-summary-info b{color:#e6edf3}',
      '#mb-book-summary-bar{background:#30363d}',
      '}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildUI() {
    injectStyle();
    const root = document.createElement('div');
    root.id = 'mb-book-summary-root';
    root.className = 'hidden';
    root.innerHTML = [
      '<div id="mb-book-summary-info" class="hidden"></div>',
      '<div id="mb-book-summary-chip">',
      '<span class="dot"></span><span class="txt">摘要</span>',
      '</div>',
      '<div id="mb-book-summary-bar" class="hidden"><i></i></div>'
    ].join('');
    (document.body || document.documentElement).appendChild(root);
    return root;
  }

  const root = buildUI();
  const chip = root.querySelector('#mb-book-summary-chip');
  const info = root.querySelector('#mb-book-summary-info');
  const bar = root.querySelector('#mb-book-summary-bar');

  // ---------------- webview 检测 ----------------
  function isRealWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    try { if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false; } catch (_) { /* ignore */ }
    return true;
  }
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
      u.hash = ''; u.search = '';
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
    // 摘要服务当前激活的本地文档（PDF 与文本类文档）；网页和后台标签一律不显示。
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
    let s = String(fileUrl || '').split('#')[0].split('?')[0].replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch (_) { /* ignore */ }
    s = s.replace(/^\/+/, '').replace(/\//g, '\\');
    return s;
  }

  // ---------------- 渲染 ----------------
  function setChip(cls, text) {
    chip.className = cls;
    chip.querySelector('.txt').textContent = text;
  }

  function renderStatus(st) {
    currentStatus = st;
    const status = st && st.status;
    if (status === 'building') {
      const pct = Math.round((Number(st.progress) || 0) * 100);
      setChip('building', '摘要 ' + pct + '%');
      bar.classList.remove('hidden');
      bar.querySelector('i').style.width = pct + '%';
      info.classList.add('hidden');
    } else if (status === 'ready') {
      setChip('ready', '摘要 已就绪');
      bar.classList.add('hidden');
      const stats = st.stats || {};
      const mode = (st.hasDigest) ? '含整书概览' : '仅分块摘要';
      const tip = '已缓存 <b>' + (stats.blockCount || 0) + '</b> 个分块摘要（' + mode + '）' +
        '<br>问「总结这本书 / 第几章讲什么」时，智能体会优先读缓存，零模型成本。' +
        '<br>文件未变化不会重复生成；点击可手动重建。';
      info.innerHTML = tip;
    } else if (status === 'stale') {
      setChip('', '摘要 待更新');
      bar.classList.add('hidden');
      info.innerHTML = '文档已变化，摘要将在下次提问时增量更新（仅重算变动的分块）。点击可立即重建。';
    } else {
      setChip('', '摘要 未建立');
      bar.classList.add('hidden');
      info.innerHTML = '摘要未建立。点击后台生成（不影响阅读）；需要全文索引先就绪。';
    }
    root.classList.remove('hidden');
  }

  // 过期响应防护：poll 在 await 期间用户可能切了标签并触发新一轮 poll，
  // 旧响应迟到会无条件 remove('hidden')，把已隐藏的徽标带着旧文档状态
  // 重新显示出来（与 book-index-ui.js / dictionary-ui.js 同口径的守卫）。
  let pollSeq = 0;
  async function poll() {
    const seq = ++pollSeq;
    const wv = activeWebview();
    if (!wv) {
      currentWebview = null;
      currentKey = '';
      currentStatus = null;
      info.classList.add('hidden');
      bar.classList.add('hidden');
      root.classList.add('hidden');
      return;
    }
    const url = safeUrl(wv);
    const key = normalizeKey(url);
    if (key !== currentKey) {
      currentKey = key;
      currentWebview = wv;
      currentFilePath = toFilePath(url);
      info.classList.add('hidden');
    }
    try {
      const st = await API.bookSummaryStatus({ docKey: key, filePath: currentFilePath });
      if (seq !== pollSeq) return; // 已有更新一轮 poll，丢弃过期响应
      if (!st || st.ok === false) {
        currentStatus = st;
        setChip('', '摘要 不可用');
        root.classList.remove('hidden');
        return;
      }
      renderStatus(st);
    } catch (_) { /* 单次失败不影响后续轮询 */ }
  }

  // ---------------- 交互 ----------------
  chip.addEventListener('click', async () => {
    if (!currentKey) return;
    info.classList.toggle('hidden');
    if (!info.classList.contains('hidden') && (!currentStatus || currentStatus.status !== 'ready')) {
      try {
        await API.bookSummaryBuild({ docKey: currentKey, filePath: currentFilePath });
        poll();
      } catch (_) { /* ignore */ }
    }
  });

  LD.subscribe(() => { poll().catch(() => {}); });
  pollTimer = setInterval(() => { poll().catch(() => {}); }, POLL_MS);
  poll();

  window.mbBookSummaryUI = {
    refresh: () => poll(),
    getKey: () => currentKey
  };
})();
