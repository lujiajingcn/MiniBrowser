'use strict';

/**
 * 全文索引状态 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 检测可见的本地 PDF webview，展示全文索引状态：
 *    未建立 / 后台构建中（带百分比）/ 已就绪（页数、字数、图片页数）
 *  - 点击徽标可手动触发构建/重建，展开后能看到简要说明
 *
 * 约束：与 annotations-ui.js / reading-progress-ui.js 一致，样式和 DOM 全内联，
 * 不改 index.html / styles.css / renderer.js / agent-panel.js（工作树里有他人 WIP）。
 */

(function () {
  if (window.__mbBookIndexUI) return;
  window.__mbBookIndexUI = true;

  const API = window.electronAPI;
  if (!API || !API.bookIndexStatus) return; // 老环境/诊断窗口没有桥接，静默退出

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
  let currentWebview = null;
  let currentKey = '';
  let currentFilePath = '';
  let currentStatus = null;
  let pollTimer = 0;

  // ---------------- DOM & 样式 ----------------
  const STYLE_ID = 'mb-book-index-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-book-index-root{position:fixed;right:16px;bottom:16px;z-index:2147482985;',
      'font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '#mb-book-index-root.hidden{display:none}',
      '#mb-book-index-chip{background:#fff;border:1px solid #d0d7de;border-radius:16px;',
      'box-shadow:0 3px 12px rgba(0,0,0,.12);padding:5px 11px;cursor:pointer;white-space:nowrap;',
      'display:flex;align-items:center;gap:6px}',
      '#mb-book-index-chip .dot{width:7px;height:7px;border-radius:50%;background:#8c959f;flex:none}',
      '#mb-book-index-chip.building .dot{background:#bf8700}',
      '#mb-book-index-chip.ready .dot{background:#1a7f37}',
      '#mb-book-index-chip .txt{color:#57606a}',
      '#mb-book-index-bar{height:3px;background:#eaeef2;border-radius:2px;overflow:hidden;margin-top:5px;display:none}',
      '#mb-book-index-bar>i{display:block;height:100%;background:#bf8700;width:0;transition:width .3s}',
      '#mb-book-index-info{border:1px solid #d0d7de;border-radius:8px;background:#fff;',
      'box-shadow:0 4px 18px rgba(0,0,0,.14);padding:9px 11px;margin-bottom:6px;max-width:300px;',
      'color:#57606a;cursor:default}',
      '#mb-book-index-info.hidden,#mb-book-index-bar.hidden{display:none}',
      '#mb-book-index-info b{color:#1f2328}',
      '@media(prefers-color-scheme:dark){',
      '#mb-book-index-chip,#mb-book-index-info{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-book-index-chip .txt,#mb-book-index-info{color:#8b949e}',
      '#mb-book-index-info b{color:#e6edf3}',
      '#mb-book-index-bar{background:#30363d}',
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
    root.id = 'mb-book-index-root';
    root.className = 'hidden';
    root.innerHTML = [
      '<div id="mb-book-index-info" class="hidden"></div>',
      '<div id="mb-book-index-chip">',
      '<span class="dot"></span><span class="txt">全文索引</span>',
      '</div>',
      '<div id="mb-book-index-bar" class="hidden"><i></i></div>'
    ].join('');
    (document.body || document.documentElement).appendChild(root);
    return root;
  }

  const root = buildUI();
  const chip = root.querySelector('#mb-book-index-chip');
  const info = root.querySelector('#mb-book-index-info');
  const bar = root.querySelector('#mb-book-index-bar');

  // ---------------- webview 检测 ----------------
  function isRealWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    try {
      if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false;
    } catch (_) { /* ignore */ }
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
    // 全文索引服务当前激活的本地文档（PDF 与文本类文档）；网页和后台标签一律不显示。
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
      setChip('building', '全文索引 ' + pct + '%');
      bar.classList.remove('hidden');
      bar.querySelector('i').style.width = pct + '%';
      info.classList.add('hidden');
    } else if (status === 'ready') {
      const ocr = st.ocr || { done: 0, total: 0, pending: 0 };
      const ocrRunning = ocr.pending > 0;
      setChip('ready', ocrRunning ? ('全文索引 已就绪 · OCR ' + ocr.done + '/' + ocr.total) : '全文索引 已就绪');
      bar.classList.add('hidden');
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
      info.innerHTML = tip;
    } else {
      setChip('', '全文索引 未建立');
      bar.classList.add('hidden');
      info.innerHTML = '全文索引未建立。点击开始构建（后台进行，不影响阅读）。';
    }
    root.classList.remove('hidden');
  }

  // 过期响应防护：poll 在 await 期间用户可能切了标签并触发新一轮 poll，
  // 旧响应迟到会无条件 remove('hidden')，把已隐藏的徽标带着旧文档状态
  // 重新显示出来（dictionary-ui.js 对同类问题有 reqSeq 守卫，这里同口径）。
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
      const st = await API.bookIndexStatus({ docKey: key, filePath: currentFilePath });
      if (seq !== pollSeq) return; // 已有更新一轮 poll，丢弃过期响应
      if (!st || st.ok === false) {
        currentStatus = st;
        setChip('', '全文索引 不可用');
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
        await API.bookIndexEnsure({ docKey: currentKey, filePath: currentFilePath });
        poll();
      } catch (_) { /* ignore */ }
    }
  });

  // 标签切换或同一标签跳到网页时立刻隐藏；轮询作为兜底。
  LD.subscribe(() => { poll().catch(() => {}); });
  pollTimer = setInterval(() => { poll().catch(() => {}); }, POLL_MS);
  poll();

  window.mbBookIndexUI = {
    refresh: () => poll(),
    getKey: () => currentKey
  };
})();
