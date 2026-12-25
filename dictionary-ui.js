'use strict';

/**
 * 划词翻译 / 词典 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 数据来源：复用 guest 侧 webview-preload.js 的 `mb-anno-selection` 选区上报
 * （选中文字 mouseup 时带 anchor.text + 坐标发来），无需改 guest 代码。
 *
 * 行为：
 *  - 选中英文单词 → 自动离线查词，弹卡片：音标 / 释义 / 词性 / 词形 / 考试标签
 *  - 选中的是中文或长句/段落，或离线查不到 → 显示「AI 翻译」按钮（走 agent-core 兜底）
 *  - 卡片带发音（speechSynthesis）、复制释义
 *  - 样式与 DOM 全内联，不改 index.html / styles.css / renderer.js
 *
 * 约束：无 Node 能力，只经 window.electronAPI 访问 IPC；隐藏 webview 不参与。
 */
(function () {
  if (window.__mbDictionaryUI) return;
  window.__mbDictionaryUI = true;

  const API = window.electronAPI;
  if (!API || !API.dictLookup) return; // 老环境/诊断窗口没有桥接，静默退出

  const LD = window.MbLocalDocUI || {
    isLocalDocumentUrl: (u) => /^(mb-view:|file:)/i.test(String(u || '')),
    activeWebview: () => document.querySelector('webview.active') || document.querySelector('webview'),
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  // ---------------- DOM & 样式 ----------------
  const STYLE_ID = 'mb-dict-ui-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-dict-card{position:fixed;z-index:2147483001;width:340px;max-height:min(70vh,520px);overflow:auto;',
      'background:#fff;color:#1f2328;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.22);',
      'font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;padding:12px 14px;display:none}',
      '#mb-dict-card.mb-dict-show{display:block}',
      '#mb-dict-card .mb-dict-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;border-bottom:1px solid #eaeef2;padding-bottom:8px;margin-bottom:8px}',
      '#mb-dict-card .mb-dict-word{font-size:20px;font-weight:650;color:#0969da}',
      '#mb-dict-card .mb-dict-ph{color:#57606a;font-family:"Segoe UI",sans-serif;font-size:13px}',
      '#mb-dict-card .mb-dict-spk{border:0;background:#ddf4ff;color:#0969da;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px}',
      '#mb-dict-card .mb-dict-spk:hover{background:#b6e3ff}',
      '#mb-dict-card .mb-dict-tags{margin-left:auto;color:#8250df;font-size:11px}',
      '#mb-dict-card .mb-dict-entry{margin:6px 0}',
      '#mb-dict-card .mb-dict-def{white-space:pre-wrap;word-break:break-word}',
      '#mb-dict-card .mb-dict-sentence{white-space:pre-wrap;word-break:break-word;color:#24292f;line-height:1.6;max-height:180px;overflow:auto}',
      '#mb-dict-card .mb-dict-via{color:#8c959f;font-size:11px;margin-top:4px}',
      '#mb-dict-card .mb-dict-sug{color:#57606a;font-size:12px}',
      '#mb-dict-card .mb-dict-sug a{color:#0969da;cursor:pointer;margin-right:8px}',
      '#mb-dict-card .mb-dict-actions{display:flex;gap:6px;margin-top:10px;padding-top:8px;border-top:1px solid #eaeef2;flex-wrap:wrap}',
      '#mb-dict-card .mb-dict-actions button{border:1px solid #d0d7de;background:#f6f8fa;border-radius:6px;padding:4px 9px;cursor:pointer;color:#24292f;font-size:12px}',
      '#mb-dict-card .mb-dict-actions button:hover{background:#eaeef2}',
      '#mb-dict-card .mb-dict-actions button.mb-dict-fav-done{background:#dafbe1;border-color:#4ac26b;color:#1a7f37}',
      '#mb-dict-card .mb-dict-ai{margin-top:8px;padding:8px;background:#fff8c5;border-radius:6px;display:none;white-space:pre-wrap;word-break:break-word}',
      '#mb-dict-card .mb-dict-close{position:absolute;top:6px;right:8px;border:0;background:transparent;color:#8c959f;cursor:pointer;font-size:16px;line-height:1}',
      '#mb-dict-card .mb-dict-close:hover{color:#24292f}',
      '#mb-dict-card .mb-dict-loading{color:#57606a;font-style:italic}'
    ].join('');
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }
  injectStyle();

  const card = document.createElement('div');
  card.id = 'mb-dict-card';
  card.innerHTML =
    '<button class="mb-dict-close" title="关闭">×</button>' +
    '<div class="mb-dict-body"></div>';
  (document.body || document.documentElement).appendChild(card);
  const body = card.querySelector('.mb-dict-body');
  const closeBtn = card.querySelector('.mb-dict-close');

  // ---------------- 状态 ----------------
  let currentText = '';
  let reqSeq = 0; // 防止旧请求的异步结果覆盖新选区
  let currentResult = null; // 最近一次查词结果（收藏单词时附带音标/释义）
  let currentAiTranslation = ''; // 当前词/句最近一次「AI 翻译」的结果（收藏时给未收录词兜底）
  let currentAnchor = null; // 当前单词在正文中的位置锚点（点读/划词上报）
  let currentDoc = null;    // 当前卡片所属文档 { url, docKey, docTitle }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * 选区是不是「句子/短语」而不是单个英文单词。
   *
   * 离线词库按单词查（stripWord 后不带空格，且 ≤64 字），句子直接送查词只会
   * 得到「未收录」或「查询词为空或过长」；这类选区应改走 AI 翻译/解释菜单。
   */
  const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
  function isSentenceSelection(text) {
    const s = String(text || '').trim();
    if (!s) return false;
    if (s.length > 64) return true;
    if (/\s/.test(s)) return true;
    if (CJK_RE.test(s)) return true;
    return false;
  }

  function placeAt(x, anchorY) {
    const pad = 12;
    const w = 340;
    const h = card.offsetHeight || 200;
    let left = x;
    if (left + w + pad > window.innerWidth) left = window.innerWidth - w - pad;
    if (left < pad) left = pad;
    // 标注工具栏在选区正下方（y+12..y+42），词典卡片优先放上方，天然错开。
    let top = anchorY - h - 12;
    if (top < pad) {
      // 上方空间不足 → 放下方并下移，躲避标注工具栏
      top = anchorY + 56;
    }
    if (top + h + pad > window.innerHeight) top = Math.max(pad, window.innerHeight - h - pad);
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }

  function hide() {
    card.classList.remove('mb-dict-show');
  }

  /**
   * guest（webview）坐标 → 宿主坐标。
   *
   * guest 上报的是**页面 CSS 像素**；页面被宿主放大后（setZoomLevel），
   * guest 的 1 CSS px 在宿主上占 zoom 倍的像素 —— 直接相加会让词典卡偏到
   * 左上角。换算细节见 guest-coords.js。
   */
  function guestPoint(wv, x, y, guestDpr) {
    const gc = window.MbGuestCoords;
    if (gc && typeof gc.toHost === 'function') return gc.toHost(wv, x, y, guestDpr);
    let rect = { left: 0, top: 0 };
    try {
      if (wv && typeof wv.getBoundingClientRect === 'function') rect = wv.getBoundingClientRect() || rect;
    } catch (_) { /* ignore */ }
    return { x: (rect.left || 0) + (Number(x) || 0), y: (rect.top || 0) + (Number(y) || 0) };
  }

  function speak(text, lang) {
    try {
      if (!window.speechSynthesis) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text || ''));
      u.lang = lang || 'en-US';
      u.rate = 0.9;
      window.speechSynthesis.speak(u);
    } catch (_) { /* 发音不可用不影响查词 */ }
  }

  function copy(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
    } catch (_) { /* ignore */ }
  }

  /** 解析当前文档的稳定身份：docKey 口径与标注 / 阅读进度一致。 */
  function docInfoOf(wv) {
    if (!wv) return null;
    let url = '';
    try { url = String(wv.getURL() || ''); } catch (_) { url = ''; }
    let docKey = '';
    if (LD && typeof LD.docKeyOf === 'function') {
      try { docKey = String(LD.docKeyOf(url) || ''); } catch (_) { docKey = ''; }
    }
    if (!docKey) {
      try {
        const u = new URL(url);
        u.hash = '';
        docKey = u.href;
      } catch (_) {
        docKey = String(url || '').split('#')[0];
      }
    }
    let docTitle = '';
    try { docTitle = String(wv.title || ''); } catch (_) { docTitle = ''; }
    if (!docTitle) {
      try { docTitle = decodeURIComponent(String(url || '').split('/').pop() || ''); } catch (_) { /* ignore */ }
    }
    return { url, docKey, docTitle: docTitle.slice(0, 200) };
  }

  function setLookupContext(wv, anchor) {
    currentAnchor = anchor && typeof anchor === 'object' ? anchor : null;
    let targetWv = wv || null;
    if (!targetWv && LD && typeof LD.activeWebview === 'function') {
      try { targetWv = LD.activeWebview(); } catch (_) { targetWv = null; }
    }
    currentDoc = docInfoOf(targetWv);
  }

  async function doFavorite() {
    const btn = body.querySelector('.mb-dict-fav');
    if (!btn || btn.dataset.busy === '1') return;
    const word = String(currentText || '').trim();
    if (!word) return;
    if (!API.wordbookAdd) {
      btn.textContent = '收藏失败';
      btn.title = '当前版本不支持单词本';
      return;
    }
    btn.dataset.busy = '1';
    btn.textContent = '收藏中…';
    const r = currentResult;
    const first = r && r.entries && r.entries[0];
    let translation = '';
    if (r && r.found && Array.isArray(r.entries)) {
      translation = r.entries.map((e) => (e && e.translation) || '').filter(Boolean).join('\n');
    } else if (currentAiTranslation) {
      // 离线词库未收录：用户点过「AI 翻译」后收藏，把 AI 翻译结果记进这条收藏，
      // 否则收藏的单词在单词本里没有释义（点读/划词共用此卡片，行为保持一致）。
      translation = currentAiTranslation;
    }
    const doc = currentDoc || {};
    const payload = {
      word,
      phonetic: (first && first.phonetic) || '',
      translation,
      tags: (first && first.tags) || [],
      docKey: doc.docKey || '',
      docTitle: doc.docTitle || '',
      // 单词在文本中的位置：start/end + 前后文 + 标题/页码，口径同文档标注
      anchor: currentAnchor || null
    };
    try {
      const res = await API.wordbookAdd(payload);
      if (res && res.ok) {
        if (res.duplicate && !res.updated) {
          btn.textContent = '已在单词本';
          btn.title = '这个位置的单词已经在单词本里了';
        } else {
          // duplicate 但 updated：这条收藏原本没有释义，本次把查询/AI 翻译结果补记进去了
          btn.textContent = '已收藏 ✓';
          btn.title = res.duplicate
            ? '已在单词本，本次已把释义补记进这条收藏'
            : '已收藏到单词本（已记录单词在文本中的位置）';
        }
        btn.classList.add('mb-dict-fav-done');
      } else {
        btn.textContent = '收藏失败';
        btn.title = (res && res.error) || '收藏失败';
        delete btn.dataset.busy;
        setTimeout(() => {
          if (btn.textContent === '收藏失败') btn.textContent = '收藏单词';
        }, 2000);
      }
    } catch (e) {
      btn.textContent = '收藏失败';
      btn.title = '收藏失败：' + ((e && e.message) || String(e));
      delete btn.dataset.busy;
      setTimeout(() => {
        if (btn.textContent === '收藏失败') btn.textContent = '收藏单词';
      }, 2000);
    }
  }

  /**
   * 「在智能体中解释」附带的上下文：当前文档地址/标题 + 选区文本锚点。
   * 锚点随问答消息落盘，侧栏里的「定位原文」据此跳回文档对应位置。
   */
  function askMetaOfSelection(text) {
    const doc = currentDoc || {};
    const meta = {};
    if (doc.url) meta.url = doc.url;
    if (doc.docTitle) meta.title = doc.docTitle;
    const a = currentAnchor && typeof currentAnchor === 'object' ? currentAnchor : null;
    if (a) {
      meta.anchor = Object.assign({}, a, {
        docKey: doc.docKey || '',
        docTitle: doc.docTitle || '',
        text: String(text || a.text || '')
      });
    }
    return meta;
  }

  /** 句子选区：不查词，复用卡片上的「AI 翻译 / 在智能体中解释」两个动作。 */
  function renderSentenceCard(text, seq) {
    if (seq !== reqSeq) return;
    currentResult = null;
    currentAiTranslation = '';
    body.innerHTML = '';
    const quote = document.createElement('div');
    quote.className = 'mb-dict-sentence';
    quote.textContent = text;
    body.appendChild(quote);

    const actions = document.createElement('div');
    actions.className = 'mb-dict-actions mb-dict-sentence-actions';
    const aiBtn = document.createElement('button');
    aiBtn.textContent = 'AI 翻译';
    aiBtn.addEventListener('click', () => doTranslate());
    actions.appendChild(aiBtn);
    const askBtn = document.createElement('button');
    askBtn.textContent = '在智能体中解释';
    askBtn.addEventListener('click', () => {
      if (window.mbAgentAsk) window.mbAgentAsk(currentText, askMetaOfSelection(currentText), { autoSend: true });
    });
    actions.appendChild(askBtn);
    body.appendChild(actions);

    card.classList.add('mb-dict-show');
    placeAt(card._x || 0, card._anchorY || 0);
  }

  // 渲染离线查词结果
  function renderLookup(r, seq) {
    if (seq !== reqSeq) return;
    currentResult = r && typeof r === 'object' ? r : null;
    body.innerHTML = '';

    // 接口失败/参数错误（{ok:false}，如查询词超 64 字、词库加载失败）不能当
    // 「未收录」展示——旧实现只看 r.found，把真实原因伪装成查无此词。
    if (r && r.ok === false) {
      const sug = document.createElement('div');
      sug.className = 'mb-dict-sug';
      sug.textContent = '查词失败：' + String(r.error || '未知错误');
      body.appendChild(sug);
      return;
    }

    const head = document.createElement('div');
    head.className = 'mb-dict-head';
    const word = document.createElement('span');
    word.className = 'mb-dict-word';
    word.textContent = currentText;
    head.appendChild(word);

    const first = r.entries && r.entries[0];
    if (first && first.phonetic) {
      const ph = document.createElement('span');
      ph.className = 'mb-dict-ph';
      ph.textContent = '/' + first.phonetic + '/';
      head.appendChild(ph);
      const spk = document.createElement('button');
      spk.className = 'mb-dict-spk';
      spk.textContent = '🔊';
      spk.title = '朗读';
      spk.addEventListener('click', () => speak(currentText, 'en-US'));
      head.appendChild(spk);
    }
    if (first && first.tags && first.tags.length) {
      const tags = document.createElement('span');
      tags.className = 'mb-dict-tags';
      tags.textContent = first.tags.join(' · ').toUpperCase();
      head.appendChild(tags);
    }
    body.appendChild(head);

    if (r.found) {
      for (const e of r.entries) {
        const div = document.createElement('div');
        div.className = 'mb-dict-entry';
        const def = document.createElement('div');
        def.className = 'mb-dict-def';
        def.textContent = e.translation;
        div.appendChild(def);
        body.appendChild(div);
      }
      if (r.via === 'lemma') {
        const via = document.createElement('div');
        via.className = 'mb-dict-via';
        via.textContent = '（词形还原自 ' + (r.sw || '') + '）';
        body.appendChild(via);
      }
    } else {
      const sug = document.createElement('div');
      sug.className = 'mb-dict-sug';
      if (r.suggestions && r.suggestions.length) {
        sug.appendChild(document.createTextNode('未收录，你是不是想查：'));
        for (const s of r.suggestions) {
          const a = document.createElement('a');
          a.textContent = s;
          a.addEventListener('click', () => doLookup(s));
          sug.appendChild(a);
        }
      } else {
        sug.textContent = '离线词库未收录，可用下方 AI 翻译。';
      }
      body.appendChild(sug);
    }

    addActions(r.found);
    card.classList.add('mb-dict-show');
    placeAt(card._x || 0, card._anchorY || 0);
  }

  function addActions(found) {
    const actions = document.createElement('div');
    actions.className = 'mb-dict-actions';
    if (found) {
      const copyBtn = document.createElement('button');
      copyBtn.textContent = '复制释义';
      copyBtn.addEventListener('click', () => {
        const txt = Array.prototype.map.call(
          body.querySelectorAll('.mb-dict-def'), (d) => d.textContent
        ).join('\n');
        copy(txt);
      });
      actions.appendChild(copyBtn);
    }
    const aiBtn = document.createElement('button');
    aiBtn.textContent = 'AI 翻译';
    aiBtn.addEventListener('click', () => doTranslate());
    actions.appendChild(aiBtn);
    const askBtn = document.createElement('button');
    askBtn.textContent = '在智能体中解释';
    askBtn.addEventListener('click', () => {
      // 文档划词卡片的「在智能体中解释」：写入输入框后直接发送，
      // 省去用户再点一次发送；右键菜单入口仍保持只预填不自动发。
      if (window.mbAgentAsk) window.mbAgentAsk(currentText, askMetaOfSelection(currentText), { autoSend: true });
    });
    actions.appendChild(askBtn);
    const favBtn = document.createElement('button');
    favBtn.className = 'mb-dict-fav';
    favBtn.textContent = '收藏单词';
    favBtn.title = '收藏到单词本（记录单词在文本中的位置）';
    favBtn.addEventListener('click', () => doFavorite());
    actions.appendChild(favBtn);
    body.appendChild(actions);
  }

  async function doTranslate() {
    const seq = reqSeq;
    let ai = body.querySelector('.mb-dict-ai');
    if (!ai) {
      ai = document.createElement('div');
      ai.className = 'mb-dict-ai';
      body.appendChild(ai);
    }
    ai.style.display = 'block';
    ai.className = 'mb-dict-ai mb-dict-loading';
    ai.textContent = '翻译中…';
    try {
      const r = await API.dictTranslate(currentText);
      if (seq !== reqSeq) return;
      ai.className = 'mb-dict-ai';
      if (r && r.ok) {
        currentAiTranslation = String(r.translation || '');
        ai.textContent = r.translation || '（无结果）';
      } else {
        currentAiTranslation = '';
        ai.textContent = '翻译失败：' + ((r && r.error) || '未配置模型');
      }
    } catch (e) {
      if (seq !== reqSeq) return;
      ai.className = 'mb-dict-ai';
      currentAiTranslation = '';
      ai.textContent = '翻译失败：' + ((e && e.message) || String(e));
    }
    placeAt(card._x || 0, card._anchorY || 0);
  }

  async function doLookup(word, opts) {
    currentText = word;
    currentResult = null;
    currentAiTranslation = ''; // 换词后上一次的 AI 翻译不再属于当前收藏
    const seq = ++reqSeq;
    body.innerHTML = '<div class="mb-dict-loading">查词中…</div>';
    card.classList.add('mb-dict-show');
    placeAt(card._x || 0, card._anchorY || 0);
    let r = null;
    try {
      r = await API.dictLookup(word);
      renderLookup(r, seq);
    } catch (e) {
      if (seq !== reqSeq) return;
      body.innerHTML = '<div class="mb-dict-sug">查词失败：' + escapeHtml((e && e.message) || String(e)) + '</div>';
    }
    // 回传查询结果：点读据此决定「查到才朗读」（查不到就别出声，
    // 否则用户点了词只听到读音却等不到释义，会以为功能坏了）。
    // 只回传**当前这次**的结果：用户连点两个词时，先发的那次已经过期，
    // 拿它去朗读会出现「卡片显示 B、嘴里念 A」。
    if (seq === reqSeq && opts && typeof opts.onResult === 'function') {
      try { opts.onResult(r); } catch (_) { /* 调用方异常不影响卡片 */ }
    }
  }

  /**
   * 在指定的屏幕坐标处查词（点读用）。
   *
   * 与划词查词共用同一张卡片，区别只在坐标来源：划词是「选区矩形上方」，
   * 点读是「单词被点中的那个点」。
   */
  function lookupAt(word, x, y, opts) {
    const w = String(word || '').trim();
    if (!w) return;
    card._x = Number(x) || 0;
    card._anchorY = Number(y) || 0;
    // opts 由点读 UI 传入：anchor = 单词在正文中的位置，wv = 所属文档
    setLookupContext(opts && opts.wv, opts && opts.anchor);
    doLookup(w, opts);
  }

  // ---------------- 选区处理 ----------------
  function onSelection(wv, payload) {
    // 网页 / 后台标签的划词不弹词典卡片。
    if (!isActiveLocalDoc(wv)) { hide(); return; }
    const anchor = payload && payload.anchor;
    const text = anchor && typeof anchor.text === 'string' ? anchor.text.trim() : '';
    if (!text) { hide(); return; }
    // 只处理「短」选中：单词/短语直接查；长句段落也允许，但离线词库会落空走 AI。
    if (text.length > 200) { hide(); return; }
    // 坐标换算：guest 上报的是页面 CSS px，页面被 setZoomLevel 放大过时
    // 它与宿主 px 不是一回事（直接相加会让卡片偏到左上角）。见 guest-coords.js。
    const pt = guestPoint(wv, payload.x, payload.y, payload.dpr);
    card._x = pt.x;
    card._anchorY = pt.y;
    // 划词锚点来自 mb-anno-selection（已含 start/end/prefix/suffix/heading）
    setLookupContext(wv, anchor);
    // 句子不送离线词库（否则会弹「查询词为空或过长」），直接展示 AI 翻译/解释菜单
    if (isSentenceSelection(text)) {
      currentText = text;
      const seq = ++reqSeq;
      renderSentenceCard(text, seq);
      return;
    }
    doLookup(text);
  }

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

  function isActiveLocalDoc(wv) {
    if (!wv || !isRealWebview(wv)) return false;
    if (!LD.isLocalDocumentUrl(safeUrl(wv))) return false;
    if (!document.querySelector('webview.active')) return true; // 单 webview 诊断页
    return LD.activeWebview() === wv;
  }

  // ---------------- webview 绑定 ----------------
  const boundWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  const seenWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

  function onGuestMessage(wv, e) {
    const ch = e.channel;
    if (ch === 'mb-anno-selection') onSelection(wv, (e.args && e.args[0]) || {});
    else if (ch === 'mb-page-pointer-down') {
      // 网页内容区在独立 guest 进程里，点击不会冒泡到外壳 document，
      // 上面那个 document mousedown 监听器收不到，卡片就关不掉。
      // webview-preload 每次左键 mousedown 都会转发这个通道，借此收起卡片；
      // 若这次按下是为了重新划词，mouseup 后的新选区会再把卡片弹出来。
      // 点标注工具栏/卡片本身都是外壳 DOM，不会走到这里。
      hide();
    } else if (ch === 'mb-context-menu' || ch === 'mb-video-context-menu') {
      // 文档内容区右键：右键菜单由宿主绘制，与词典卡片同屏会互相遮挡；
      // 收起卡片，只保留右键菜单。
      hide();
    } else if (ch === 'mb-anno-selection-clear') {
      // 不立刻 hide：用户点标注工具栏发 mousedown 也会触发 clear，
      // 但词典卡片应保留直到用户点别处。这里仅在选区真正为空时才隐藏由 onSelection 处理。
    }
  }

  function bindWebview(wv) {
    if (!isRealWebview(wv) || !wv.addEventListener) return;
    if (boundWvs && boundWvs.has(wv)) return;
    if (boundWvs) boundWvs.add(wv);
    wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e));
    // 只有激活标签的导航才收起卡片；后台标签加载不应打断当前文档的划词。
    const hideIfActive = () => {
      const active = document.querySelector('webview.active');
      if (!active || active === wv) hide();
    };
    wv.addEventListener('did-navigate', hideIfActive);
    wv.addEventListener('did-finish-load', hideIfActive);
  }

  function bindAllWebviews() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (seenWvs && seenWvs.has(wv)) continue;
      if (seenWvs) seenWvs.add(wv);
      bindWebview(wv);
    }
  }
  try {
    const mo = new MutationObserver(bindAllWebviews);
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }
  bindAllWebviews();

  // 切到网页或后台标签时立刻收起词典卡片。
  LD.subscribe((state) => {
    if (!state || !state.local) hide();
  });

  closeBtn.addEventListener('click', hide);
  // 点击卡片外部关闭
  document.addEventListener('mousedown', (e) => {
    if (card.classList.contains('mb-dict-show') && !card.contains(e.target)) hide();
  }, true);
  // 宿主区域 / 卡片自身右键也收起：右键只保留右键菜单。
  document.addEventListener('contextmenu', () => {
    if (card.classList.contains('mb-dict-show')) hide();
  }, true);

  window.mbDictionaryUI = {
    lookup: (w) => doLookup(w),
    // 点读用：在指定坐标查词，并可回传结果（onResult）
    lookupAt,
    // 朗读：点读查到释义后自动念词，与卡片上的 🔊 按钮同一套发音参数
    speak: (text, lang) => speak(text, lang),
    hide,
    getText: () => currentText
  };
})();
