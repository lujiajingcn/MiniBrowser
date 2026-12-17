'use strict';

/**
 * 网页端登录（DeepSeek / 千问 / Kimi）的纯逻辑模块。
 *
 * 为什么不走 API key：网页端登录态拿不到官方 API 凭据，
 * 所以「网页端登录」= 直接复用浏览器里已登录的网页版会话，
 * 在一个常驻的隐藏 webview 里发送问题、读取回答。
 *
 * 本文件只放「可确定性地测试」的部分：
 *  - 各服务商的门面地址与页面特征选择器
 *  - 注入到 guest 页面执行的脚本（发送 / 读回答 / 探测登录态）
 *  - 增量文本差分
 *
 * 依赖：UMD 包装，Node 里 require 单测，浏览器里 <script> 直接用
 *       window.MBWebProviders。
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBWebProviders = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 选择器只描述「页面特征」，命中不了时由 guest 脚本里的通用兜底逻辑接管，
  // 所以站点改版时通常只需要调整这里的顺序，而不是重写脚本。
  const PROVIDERS = [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      short: 'DeepSeek',
      url: 'https://chat.deepseek.com/',
      domain: 'chat.deepseek.com',
      guest: {
        inputSelectors: [
          'textarea',
          'div[contenteditable="true"]'
        ],
        answerSelectors: [
          '.ds-markdown',
          '[class*="ds-markdown"]',
          '.markdown',
          '[class*="markdown"]'
        ]
      }
    },
    {
      id: 'qwen',
      label: '千问（Qwen）',
      short: '千问',
      // 千问已迁到 www.qianwen.com（旧地址 tongyi.aliyun.com/qianwen/ 现在只会 302 过去）。
      // domain 同时用于「退出登录」清站点数据，必须跟着改，否则清的是旧站。
      url: 'https://www.qianwen.com/',
      domain: 'www.qianwen.com',
      guest: {
        inputSelectors: [
          'textarea',
          'div[contenteditable="true"]'
        ],
        answerSelectors: [
          '.qk-markdown',
          '.markdown',
          '[class*="markdown"]'
        ]
      }
    },
    {
      id: 'kimi',
      label: 'Kimi',
      short: 'Kimi',
      // Kimi 网页版已迁到 www.kimi.com（旧地址 kimi.moonshot.cn 现在只会 302 过去）。
      // domain 同时用于「退出登录」清站点数据，必须跟着改，否则清的是旧站。
      // 注意：Kimi 的回复走 WebSocket + protobuf（notilo.kimi.com/im/v1/subscribe/ws），
      // fetch/XHR 的网络 hook 抓不到，只能走 DOM 兜底通道（真机验证可用）。
      url: 'https://www.kimi.com/',
      domain: 'www.kimi.com',
      guest: {
        inputSelectors: [
          'textarea',
          'div[contenteditable="true"]'
        ],
        answerSelectors: [
          '.markdown',
          '[class*="markdown"]',
          '[data-testid*="message"]'
        ]
      }
    }
  ];

  function getProvider(id) {
    const key = String(id || '');
    for (const p of PROVIDERS) {
      if (p.id === key) return p;
    }
    return null;
  }

  function listProviders() {
    return PROVIDERS.slice();
  }

  /**
   * guest 页面里跑的主函数。
   * 三个模式：
   *   send  —— 找到输入框 → 填问题 → 点发送（失败则回退 Enter）
   *   read  —— 读最后一条回答正文，并判断是否还在生成
   *   probe —— 探测是否处于已登录状态
   *
   * 所有辅助函数都定义在这一个函数内部：脚本被 toString() 后注入 guest，
   * 拿不到本模块作用域，必须自包含。
   */
  function guestRun(cfg, mode, arg) {
    const FENCE = String.fromCharCode(96, 96, 96);
    function isVisible(n) {
      let r = null;
      try { r = n.getBoundingClientRect(); } catch (e) { return false; }
      if (!r || r.width < 24 || r.height < 12) return false;
      let st = null;
      try { st = window.getComputedStyle(n); } catch (e) { st = null; }
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
      return true;
    }

    function labelOf(n) {
      const parts = [];
      if (n.getAttribute) {
        parts.push(n.getAttribute('aria-label') || '');
        parts.push(n.getAttribute('title') || '');
        parts.push(n.getAttribute('placeholder') || '');
        parts.push(n.getAttribute('data-placeholder') || '');
      }
      parts.push(n.textContent || '');
      const cls = n.className;
      if (typeof cls === 'string') parts.push(cls);
      else if (cls && typeof cls.baseVal === 'string') parts.push(cls.baseVal);
      return parts.join(' ');
    }

    // 找输入框：可见 + 靠页面下方 + 占位提示像「发消息」的那种。
    function findInput() {
      const sels = (cfg.inputSelectors || []).slice();
      sels.push('textarea', 'div[contenteditable="true"]');
      const nodes = [];
      for (let i = 0; i < sels.length; i++) {
        let list = [];
        try { list = Array.prototype.slice.call(document.querySelectorAll(sels[i])); } catch (e) { continue; }
        for (const n of list) if (nodes.indexOf(n) < 0) nodes.push(n);
      }
      const vh = window.innerHeight || 800;
      let best = null;
      let bestScore = -1;
      for (const n of nodes) {
        if (n.disabled || n.readOnly) continue;
        if (!isVisible(n)) continue;
        const label = labelOf(n);
        let score = 0;
        if (/消息|提问|发送|对话|告诉|写下|ask|message|send|chat|anything/i.test(label)) score += 50;
        if (n.tagName === 'TEXTAREA') score += 12;
        if (n.isContentEditable) score += 10;
        let r = null;
        try { r = n.getBoundingClientRect(); } catch (e) { continue; }
        const bottom = r.bottom + (window.scrollY || 0);
        if (bottom > vh * 0.4) score += 20;
        score += Math.min(15, (bottom / Math.max(1, vh)) * 15);
        if (score > bestScore) { bestScore = score; best = n; }
      }
      return best;
    }

    // React 受控组件必须用原型上的 setter 写值，否则 state 不更新。
    function setValue(el, text) {
      try { el.focus(); } catch (e) { /* 忽略 */ }
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        let setter = null;
        try { setter = Object.getOwnPropertyDescriptor(proto, 'value').set; } catch (e) { setter = null; }
        if (setter) setter.call(el, text);
        else el.value = text;
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 忽略 */ }
        try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 忽略 */ }
      } else {
        el.textContent = text;
        try {
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        } catch (e) {
          try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) { /* 忽略 */ }
        }
      }
    }

    // allowDisabled：把「存在但被禁用」的发送按钮也找出来 —— 输入没进到编辑器模型里时
    // 按钮就是禁用的，这时必须告诉调用方，否则只会看到「发送成功」却什么都没发出去。
    function findSendButton(input, allowDisabled) {
      let scope = null;
      try { scope = input.closest ? input.closest('form') : null; } catch (e) { scope = null; }
      if (!scope) {
        let p = input.parentElement;
        for (let i = 0; i < 5 && p; i++) p = p.parentElement;
        scope = p || document;
      }
      let nodes = [];
      try {
        // 有的站点（Kimi）发送按钮是个纯图标 div：没有 role、没有 aria-label、没有文案，
        // 只靠 class（send-button-container）区分。只搜 button/[role=button] 会漏掉它，
        // 合成回车不生效时整条发送链就断了。这里按「类名明确是发送按钮」补充候选，
        // 不用泛化的 [class*="send"]（会误命中 send-loading 这类装饰元素）。
        nodes = Array.prototype.slice.call(scope.querySelectorAll(
          'button,[role="button"],[class*="send-button"],[class*="sendButton"],' +
          '[class*="submit-button"],[class*="submitButton"],[class*="icon-send"]'
        ));
      } catch (e) {
        nodes = [];
      }
      let best = null;
      let bestScore = 0;
      let ir = null;
      try { ir = input.getBoundingClientRect(); } catch (e) { ir = null; }
      for (const b of nodes) {
        // div 没有 disabled 属性，禁用态体现在 class（如 send-button-container disabled）。
        const cls = typeof b.className === 'string' ? b.className : '';
        const disabled = !!b.disabled
          || (b.getAttribute && b.getAttribute('aria-disabled') === 'true')
          || /(^|\s)disabled(\s|$)/i.test(cls);
        if (disabled && !allowDisabled) continue;
        if (!isVisible(b)) continue;
        // labelOf 会把 className 也拼进来：send-button-container 这类类名本身就带 send。
        const label = labelOf(b);
        let score = 0;
        if (/发送|提交|提问|send|submit/i.test(label)) score += 60;
        if (score === 0) continue;
        if (ir) {
          try {
            const r = b.getBoundingClientRect();
            const d = Math.abs((r.top + r.height / 2) - (ir.top + ir.height / 2))
              + Math.abs((r.left + r.width / 2) - (ir.left + ir.width / 2));
            score += Math.max(0, 30 - d / 20);
          } catch (e) { /* 忽略 */ }
        }
        if (score > bestScore) { bestScore = score; best = b; }
      }
      return bestScore > 0 ? best : null;
    }

    // 代码块里的原始代码（网页渲染后 <pre> 里通常还包着 <code>）。
    function codeBlockBody(pre) {
      let code = null;
      try { code = pre.querySelector('code'); } catch (e) { code = null; }
      const src = code || pre;
      let t = String((src && src.textContent) || '').replace(/\r/g, '');
      t = t.replace(/^\n+/, '').replace(/\n+$/, '');
      return t;
    }

    // 代码块的语言标签：<code class="language-xxx">，或组件头部的语言名。
    function codeBlockLang(pre) {
      let lang = '';
      try {
        const code = pre.querySelector('code');
        if (code) {
          const m = String(code.className || '').match(/language-([A-Za-z0-9_+#.-]+)/);
          if (m) lang = m[1];
        }
      } catch (e) { lang = ''; }
      if (!lang) {
        let nodes = [];
        try {
          const scope = pre.parentNode || pre;
          nodes = Array.prototype.slice.call(scope.querySelectorAll('[class*="lang"],[class*="Lang"]'));
        } catch (e) { nodes = []; }
        for (const n of nodes) {
          const t = String(n.textContent || '').trim();
          if (t && t.length <= 24 && /^[A-Za-z0-9_+#.-]+$/.test(t)) { lang = t; break; }
        }
      }
      return lang;
    }

    // 取元素的可读正文：剔除脚本、样式与「深度思考」折叠块。
    function extractText(node) {
      let clone = null;
      try { clone = node.cloneNode(true); } catch (e) { clone = null; }
      if (!clone) return String(node.innerText || node.textContent || '').trim();
      let bad = [];
      try {
        // button 是网页自己的控件（代码块的「复制」「下载」），不是回答内容
        bad = Array.prototype.slice.call(
          clone.querySelectorAll('script,style,noscript,template,button,[role="button"],[class*="thinking"],[class*="reasoning"],[class*="思考"]')
        );
      } catch (e) { bad = []; }
      for (let i = 0; i < bad.length; i++) {
        try { if (bad[i].parentNode) bad[i].parentNode.removeChild(bad[i]); } catch (e) { /* 忽略 */ }
      }
      const out = [];
      (function walk(n) {
        if (n.nodeType === 3) { out.push(n.nodeValue); return; }
        if (n.nodeType !== 1) return;
        const tag = n.tagName;
        if (tag === 'PRE') {
          // 网页端把三个反引号的围栏渲染成了组件，DOM 里只剩代码文本，
          // 围栏没了就认不出工具块 —— 这里还原成带围栏的 markdown。
          const body = codeBlockBody(n);
          if (body) out.push('\n' + FENCE + codeBlockLang(n) + '\n' + body + '\n' + FENCE + '\n');
          return;
        }
        const block = /^(P|DIV|LI|H1|H2|H3|H4|H5|H6|TR|UL|OL|BLOCKQUOTE|SECTION|ARTICLE|HEADER)$/.test(tag);
        if (block && out.length) out.push('\n');
        for (let i = 0; i < n.childNodes.length; i++) walk(n.childNodes[i]);
        if (block) out.push('\n');
      })(clone);
      return out.join('').replace(/\n{3,}/g, '\n\n').trim();
    }

    function collectAnswers() {
      const sels = (cfg.answerSelectors || []).slice();
      const nodes = [];
      for (let i = 0; i < sels.length; i++) {
        let list = [];
        try { list = Array.prototype.slice.call(document.querySelectorAll(sels[i])); } catch (e) { continue; }
        for (const n of list) if (nodes.indexOf(n) < 0) nodes.push(n);
      }
      return nodes;
    }

    // 排除「用户自己那条提问」：只有整条文本和问题完全一致才算。
    // 早先用「包含问题就算提问」来排除，结果把「收到：你的问题」这种
    // 引用了问题的正常回答也一起丢掉了 —— 网页端回答经常复述问题。
    function isEcho(text, question) {
      const q = String(question == null ? '' : question).replace(/\s+/g, ' ').trim();
      const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
      return !!q && t === q;
    }

    // 通用兜底：所有像「消息 / markdown / 回复」的块，取最后一个非用户提问的。
    function fallbackAnswer(question) {
      let nodes = [];
      try {
        nodes = Array.prototype.slice.call(
          document.querySelectorAll('[class*="markdown"],[class*="message"],[class*="Message"],[class*="response"],[data-testid*="message"]')
        );
      } catch (e) {
        nodes = [];
      }
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (!isVisible(n)) continue;
        const t = extractText(n);
        if (!t) continue;
        if (isEcho(t, question)) continue;
        return t;
      }
      return '';
    }

    function readAnswer(question) {
      const nodes = collectAnswers();
      const q = String(question == null ? '' : question).replace(/\s+/g, ' ').trim();
      let fallback = '';
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (!isVisible(n)) continue;
        const t = extractText(n);
        if (!t) continue;
        if (isEcho(t, question)) continue;
        // 优先返回「没有复述问题」的那条：回答里引用问题不算复述。
        if (!q || t.replace(/\s+/g, ' ').trim().indexOf(q) < 0) return t;
        if (!fallback) fallback = t;
      }
      return fallback || fallbackAnswer(question);
    }

    function isGenerating() {
      let btns = [];
      try {
        btns = Array.prototype.slice.call(document.querySelectorAll('button,[role="button"]'));
      } catch (e) {
        btns = [];
      }
      for (const b of btns) {
        if (!isVisible(b)) continue;
        const label = labelOf(b);
        if (/停止生成|停止回答|中止生成|stop generating|stop response/i.test(label)) return true;
      }
      // 图标式停止按钮：Kimi 生成中发送按钮本身变成 class="send-button-container stop"，
      // 没有文案也没有 aria，靠标签永远认不出来。只认独立 class token（[class~=stop]），
      // 不做子串匹配，避免命中 stopped/stopwatch 这类无关类名。
      let stops = [];
      try {
        stops = Array.prototype.slice.call(
          document.querySelectorAll('[class~="stop"],[class*="stop-button"],[class*="stopButton"]')
        );
      } catch (e) {
        stops = [];
      }
      for (const b of stops) {
        if (isVisible(b)) return true;
      }
      return false;
    }

    // 页面里是否出现了风控滑块 / 验证码。
    // 千问被风控时，原聊天请求的 Promise 可能永远不 settle（网络 hook 看不到响应），
    // 但页面会立刻插入一个 chat2.qianwen.com/.../_____tmd_____/punish 的 iframe；
    // 这条 DOM 证据是比「等 4 分钟抓不到回答」更早、也更可靠的判据。
    function hasRiskChallenge() {
      let frames = [];
      try {
        frames = Array.prototype.slice.call(document.querySelectorAll('iframe'));
      } catch (e) { frames = []; }
      for (let i = 0; i < frames.length; i++) {
        // 验证通过后 TMD 往往只是把 iframe 隐藏/收起，DOM 里还会残留同一个 src。
        // 只看 src 会一直判成「验证仍存在」，导致遮罩永远不关闭；必须要求真的可见。
        if (!isVisible(frames[i])) continue;
        let src = '';
        try {
          src = String((frames[i].getAttribute && frames[i].getAttribute('src')) || frames[i].src || '');
        } catch (e) { src = ''; }
        if (/_____tmd_____|action=captcha|baxia[^"']*punish/i.test(src)) return true;
      }
      let boxes = [];
      try {
        boxes = Array.prototype.slice.call(document.querySelectorAll(
          '[id="nocaptcha"],[class*="baxia-punish"],[class*="nc-container"],[class*="captcha-slider"]'
        ));
      } catch (e) { boxes = []; }
      for (const b of boxes) {
        if (!isVisible(b)) continue;
        try {
          const st = window.getComputedStyle(b);
          if (st && String(st.opacity) === '0') continue;
        } catch (e) { /* 忽略 */ }
        return true;
      }
      return false;
    }

    function hasLoginEntry() {
      let nodes = [];
      try {
        nodes = Array.prototype.slice.call(document.querySelectorAll('button,a,[role="button"]'));
      } catch (e) {
        nodes = [];
      }
      // 逐个来源单独判断：把 aria-label / title / 文案拼成一个字符串再锚定匹配，
      // 只要按钮里还带 class 名就永远匹配不上。
      const exact = /^(登录|登入|登录\/注册|注册|立即登录|免费登录|login|sign in|log in)$/i;
      for (const b of nodes) {
        if (!isVisible(b)) continue;
        const texts = [];
        if (b.getAttribute) {
          texts.push(b.getAttribute('aria-label') || '');
          texts.push(b.getAttribute('title') || '');
        }
        texts.push(String(b.textContent || ''));
        for (const t of texts) {
          const s = String(t || '').trim();
          if (s && exact.test(s)) return true;
        }
        // 纯图标按钮：类名里带 login / signin
        const cls = typeof b.className === 'string' ? b.className : '';
        if (/login|signin|sign-in/i.test(cls)) return true;
      }
      return false;
    }

    // 输入框里的文字（textarea 取 value，contenteditable 取 textContent）。
    // 千问这类编辑器把占位符（「向千问提问」）渲染成真实文本节点，前面还垫一个
    // 零宽字符（U+FEFF）：空编辑器因此被读成「有内容」，发送后被误判成
    // 「输入框里还留着文字、没发出去」。这里剥掉零宽字符；剩下的若恰好是
    // 占位符本身，也按空处理。
    function inputText(input) {
      if (!input) return '';
      let t;
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') t = String(input.value || '');
      else t = String(input.textContent || '');
      t = t.replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '');
      let ph = '';
      try {
        ph = String(input.getAttribute('placeholder') || input.getAttribute('data-placeholder') || '');
      } catch (e) { ph = ''; }
      if (ph && t.trim() === ph.trim()) return '';
      return t;
    }

    if (mode === 'prepare') {
      // 找到输入框并聚焦：粘贴要用真实按键事件，必须先有焦点。
      const input = findInput();
      if (!input) return { ok: false, error: '网页端未找到输入框（页面结构可能已变化）' };
      try { input.focus(); } catch (e) { /* 忽略 */ }
      // 记下输入框中心坐标：主进程粘贴前会先发一个真实鼠标点击（isTrusted），
      // 把富文本编辑器「点活」——千问首页编辑器只做 JS focus 时，粘贴只进 DOM，
      // 编辑器自己的模型收不到，发送按钮一直禁用。
      try {
        const r = input.getBoundingClientRect();
        if (r && r.width >= 24 && r.height >= 12) {
          window.__mbEditorRect = {
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2)
          };
        }
      } catch (e) { /* 忽略 */ }
      return { ok: true, value: inputText(input) };
    }

    if (mode === 'fill') {
      // 兜底填值：网页不认「真实粘贴」时用原生 setter + input 事件。
      const input = findInput();
      if (!input) return { ok: false, error: '网页端未找到输入框（页面结构可能已变化）' };
      const text = String(arg == null ? '' : arg);
      // contenteditable 富文本编辑器（千问新版就是）不能直接改 textContent：
      // 那样 DOM 里有字、编辑器自己的模型却是空的，发送按钮会一直禁用。
      // execCommand('insertText') 走的是编辑器认的 beforeinput/input 通道。
      if (input.isContentEditable && text && typeof document.execCommand === 'function') {
        try {
          input.focus();
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(input);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          const before = inputText(input);
          const ok = document.execCommand('insertText', false, text);
          if (ok && inputText(input) !== before) return { ok: true, value: inputText(input), via: 'execCommand' };
        } catch (e) { /* 落到下面的 setter 兜底 */ }
      }
      setValue(input, text);
      return { ok: true, value: inputText(input), via: 'setter' };
    }

    if (mode === 'inputValue') {
      const input = findInput();
      return { ok: true, value: inputText(input) };
    }

    if (mode === 'ready') {
      // 「DOM 里有字、页面框架却没认下」检测：发送按钮仍禁用就说明编辑器模型是空的
      // （千问首页新编辑器、页面水合未完时都会这样——粘贴只改了 DOM，没人监听 input）。
      const input = findInput();
      if (!input) return { ok: false, error: '网页端未找到输入框（页面结构可能已变化）' };
      const btn = findSendButton(input, true);
      let btnDisabled = false;
      if (btn) {
        const cls = typeof btn.className === 'string' ? btn.className : '';
        btnDisabled = !!btn.disabled
          || (btn.getAttribute && btn.getAttribute('aria-disabled') === 'true')
          || /(^|\s)disabled(\s|$)/i.test(cls);
      }
      return { ok: true, hasText: !!inputText(input), buttonFound: !!btn, buttonDisabled: btnDisabled };
    }

    if (mode === 'send') {
      const question = String(arg == null ? '' : arg);
      const input = findInput();
      if (!input) return { ok: false, error: '网页端未找到输入框（页面结构可能已变化）' };
      try { input.focus(); } catch (e) { /* 忽略 */ }
      // 正常路径是「先粘贴、再发送」，这里只在输入框还是空时补写一次。
      if (!inputText(input) && question) setValue(input, question);
      const btn = findSendButton(input);
      if (btn) {
        try {
          btn.click();
          return { ok: true, via: 'button' };
        } catch (e) { /* 回退 Enter */ }
      }
      try {
        for (const type of ['keydown', 'keypress', 'keyup']) {
          input.dispatchEvent(new KeyboardEvent(type, {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
          }));
        }
      } catch (e) { /* 忽略 */ }
      // 合成 Enter 很多编辑器不认（千问的富文本编辑器就是）。带上「发送按钮是否禁用」，
      // 调用方据此补一个真实按键事件。
      return { ok: true, via: 'enter', buttonDisabled: !!findSendButton(input, true) };
    }

    if (mode === 'read') {
      const question = String(arg == null ? '' : arg);
      const text = readAnswer(question);
      return {
        ok: true,
        text: text,
        generating: isGenerating(),
        captcha: hasRiskChallenge(),
        found: !!text
      };
    }

    if (mode === 'probe') {
      const input = findInput();
      return {
        ok: true,
        hasInput: !!input,
        hasLoginButton: hasLoginEntry(),
        url: String(location.href || ''),
        title: String(document.title || '')
      };
    }

    return { ok: false, error: '未知模式：' + String(mode) };
  }

/**
 * 从一条响应负载里找助手文本。
 * mode=delta 表示这是增量片段（要追加），mode=full 表示这是整段（要替换）。
 * 各家网页版的字段名不一样，这里按常见路径逐个试。
 */
function pickPayloadText(obj) {
  if (!obj || typeof obj !== 'object') return { text: '', mode: '' };
  // DeepSeek 网页端现在的增量格式：data: {"v":"<片段>"}。
  // 每轮回复的**第一段**正文带路径（p=response/fragments/<id>/content、o=APPEND），
  // 之后才是裸 {"v":...}；状态（response/status）与批量属性（BATCH）也带 p/o，但不是正文。
  // 只认 fragments/.../content 这条路径：think_content 是「深度思考」，不能混进正文。
  if (typeof obj.v === 'string' && obj.v) {
    const p = typeof obj.p === 'string' ? obj.p : '';
    if (!p || /^response\/fragments\/[^/]+\/content$/.test(p)) {
      return { text: obj.v, mode: 'delta' };
    }
  }
  // 回复快照 {"v":{"response":{"fragments":[{"type":"RESPONSE","content":"```"}]}}}：
  // 开头那段正文只出现在快照里（代码块的起始围栏就在这里），漏掉它工具块就没有起始围栏。
  const frags = (obj.v && obj.v.response && Array.isArray(obj.v.response.fragments))
    ? obj.v.response.fragments : null;
  if (frags) {
    let s = '';
    for (const f of frags) {
      if (f && f.type === 'RESPONSE' && typeof f.content === 'string') s += f.content;
    }
    if (s) return { text: s, mode: 'delta' };
  }
  const deltaPaths = [
    ['choices', 0, 'delta', 'content'],
    ['delta', 'content'],
    ['choices', 0, 'delta', 'reasoning_content']
  ];
  const fullPaths = [
    ['choices', 0, 'message', 'content'],
    ['message', 'content'],
    ['choices', 0, 'text'],
    ['output', 'text'],
    ['output', 'choices', 0, 'message', 'content'],
    ['content'],
    ['text'],
    ['answer'],
    ['data', 'content']
  ];
  const at = (paths) => {
    for (const p of paths) {
      let cur = obj;
      let ok = true;
      for (const seg of p) {
        if (cur == null) { ok = false; break; }
        cur = cur[seg];
      }
      if (ok && typeof cur === 'string' && cur) return cur;
    }
    return '';
  };
  const d = at(deltaPaths);
  if (d) return { text: d, mode: 'delta' };
  const f = at(fullPaths);
  if (f) return { text: f, mode: 'full' };
  return { text: '', mode: '' };
}

/** 解析一段响应体（SSE 或整段 JSON），返回助手文本。 */
function parseReplyBody(body, pick) {
  const s = String(body || '');
  let full = '';
  let sawData = false;
  const lines = s.split('\n');
  for (const raw of lines) {
    const line = String(raw || '').replace(/\r$/, '').trim();
    if (line.indexOf('data:') !== 0) continue;
    sawData = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj = null;
    try { obj = JSON.parse(payload); } catch (_) { obj = null; }
    if (!obj) continue;
    const r = pick(obj);
    if (!r || !r.text) continue;
    full = r.mode === 'delta' ? (full + r.text) : r.text;
  }
  if (!sawData) {
    let obj = null;
    try { obj = JSON.parse(s); } catch (_) { obj = null; }
    if (obj) {
      const r = pick(obj);
      if (r && r.text) full = r.mode === 'delta' ? (full + r.text) : r.text;
    }
  }
  // 流结束标记：OpenAI 风格是 [DONE]；DeepSeek 新格式是状态事件（response/status、quasi_status = FINISHED）。
  const finished = /\[DONE\]/.test(s)
    || /"p"\s*:\s*"response\/status"[^}]*"v"\s*:\s*"FINISHED"/.test(s)
    || /"p"\s*:\s*"quasi_status"[^}]*"v"\s*:\s*"FINISHED"/.test(s);
  return { text: full, done: sawData ? finished : true };
}

  /**
   * 识别「HTTP 200，但业务上被风控/验证码拦截」的聊天响应。
   *
   * 千问的真实响应（12-17 抓包验证）：
   *   HTTP/1.1 200 OK
   *   bxpunish: 1
   *   {"ret":["FAIL_SYS_USER_VALIDATE","RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试"],
   *    "data":{"url":"https://chat2.qianwen.com/.../_____tmd_____/punish?...&action=captcha"}}
   *
   * 之后页面里会出现 420×320 的滑块验证 iframe。对调用方来说这既不是回答，
   * 也不是「接口没响应」，必须单独识别，不能让网页端空等满 4 分钟。
   */
  function detectWebRisk(body, meta) {
    const m = (meta && typeof meta === 'object') ? meta : {};
    const text = String(body == null ? '' : body);
    const bx = String(m.bxpunish == null ? (m.bx == null ? '' : m.bx) : m.bxpunish).trim();
    let blocked = false;
    let code = '';
    let reason = '';
    let verifyUrl = '';

    if (/^\s*\{/.test(text)) {
      let obj = null;
      try { obj = JSON.parse(text); } catch (_) { obj = null; }
      if (obj && typeof obj === 'object') {
        const ret = Array.isArray(obj.ret)
          ? obj.ret.map((x) => String(x == null ? '' : x))
          : [];
        const dataUrl = (obj.data && typeof obj.data.url === 'string') ? obj.data.url : '';
        const codes = ret.concat([String(obj.code || ''), String(obj.errorCode || '')]).join(' ');
        if (/FAIL_SYS_USER_VALIDATE|RGV587_ERROR/i.test(codes)) {
          blocked = true;
          code = 'FAIL_SYS_USER_VALIDATE';
        }
        if (/_____tmd_____|\/punish(?:\?|$)|action=captcha/i.test(dataUrl)) {
          blocked = true;
          code = code || 'BAXIA_CAPTCHA';
          verifyUrl = dataUrl;
        }
        if (blocked) {
          const rawReason = ret.find((x) => /RGV587_ERROR/i.test(x)) ||
            ret[1] || ret[0] || obj.message || obj.msg || '';
          reason = String(rawReason)
            .replace(/^RGV587_ERROR(?:::[A-Za-z0-9_]+)*::/i, '')
            .trim() || '触发安全验证';
        }
      }
    }
    // bxpunish 是服务端风控命中的明确响应头；即使负载不是标准 JSON 也不能当正常回答。
    if (!blocked && (bx === '1' || /^bxpunish/i.test(bx))) {
      blocked = true;
      code = 'BAXIA_CAPTCHA';
      reason = '触发安全验证';
      const hit = text.match(/https?:\/\/[^\s"']*_____tmd_____[^\s"']*/);
      if (hit) verifyUrl = hit[0];
    }
    if (!blocked && /<title[^>]*>\s*验证码拦截|id=["']baxia-punish|class=["'][^"']*baxia-punish/i.test(text)) {
      blocked = true;
      code = 'BAXIA_CAPTCHA';
      reason = '触发安全验证';
    }
    if (!blocked) return { blocked: false };
    return {
      blocked: true,
      code: code || 'BAXIA_CAPTCHA',
      reason: reason || '触发安全验证',
      verifyUrl,
      status: Number(m.status) || 0
    };
  }

  /**
   * 注入网页的「网络拦截 hook」：
   * 网页版聊天是通过 fetch/XHR 发请求的，hook 住响应就能拿到完整回复文本，
   * 比从 DOM 里扒文字可靠得多（DOM 只有渲染后的 markdown，还可能带「深度思考」块）。
   * 参数 pick / parse 由 buildHookSource 注入，避免本页依赖外层作用域。
   */
function webHook(pick, parse, detectRisk) {
    if (window.__mbWebChat) return;
    // seen：本轮见过的所有 POST 地址。回复抓不到时，它能区分「消息压根没发出去」
    // 和「发出去了但接口地址 / 负载格式没被认出来」。
    const state = { last: { text: '', finished: false, at: 0 }, bufs: {}, raw: '', seen: [], net: [], risk: null };
    state.reset = function () {
      state.last = { text: '', finished: false, at: Date.now() };
      state.bufs = {};
      state.raw = '';
      state.seen = [];
      state.net = [];
      state.risk = null;
    };
    window.__mbWebChat = state;

  function publish(text, finished) {
    state.last = { text: String(text || ''), finished: !!finished, at: Date.now() };
    try {
      window.dispatchEvent(new CustomEvent('mb-web-reply', { detail: state.last }));
    } catch (_) { /* 忽略 */ }
  }

  function isChatUrl(url, method) {
    let u = String(url || '');
    if (!u) return false;
    // 页面多半用相对路径发请求（/api/v0/chat/completions）：
    // 直接按原串判断会整条漏掉，hook 抓不到原始回复，只能退回 DOM 兜底 ——
    // 而 DOM 里的代码块已被网页渲染器吃掉围栏，工具块就认不出来了。
    if (u.charAt(0) === '/') {
      try { u = new URL(u, location.href).href; } catch (e) { /* 忽略 */ }
    }
    if (!/^https?:/i.test(u)) return false;
    if (method && String(method).toUpperCase() !== 'POST') return false;
    // 只看 pathname：千问所有接口的 query 里都带 chat_client=h5，域名本身
    // 也叫 chat2-api.qianwen.com；按整串或 host+path 匹配会把
    // /session/get、/session/read、会员 / 语音 / 埋点接口都认成聊天接口，
    // 它们的响应会覆盖 state.raw、把真正的聊天负载冲掉。
    let core = '';
    try {
      const o = new URL(u);
      core = o.pathname || '';
    } catch (e) {
      const q = u.indexOf('?');
      if (q >= 0) core = u.slice(0, q);
      core = core.replace(/^https?:\/\/[^/]+/i, '');
    }
    if (!/chat|completion|conversation|message|reply|generate|response/i.test(core)) return false;
    if (/share|history|title|avatar|upload|config|setting|model\/list/i.test(core)) return false;
    // 埋点 / 事件上报的地址里也常带 chat 字样，抓回来只会污染原始负载日志。
    if (/event|report|feedback|track|beacon|metric|telemetry|helper|voice|effect|level|member|session/i.test(core)) return false;
    return true;
  }

  // 最近的 POST 及其「下落」：请求发出后一直不回来（服务端挂起 / 风控黑洞）时，
  // 光看 seen 分不出「没发出去」和「发出去了但没回音」。net 记录每个 POST 的
  // 状态码 / 字节数 / 失败原因，快照和超时报错里据此把话说死。
  function notePost(url) {
    if (state.net.length >= 30) return null;
    // 这里保留长 URL：千问的签名参数（nonce / timestamp / sign）是拼在 query 末尾的，
    // 截断到 160 字符就看不到「到底签没签上名」—— 「发出后无响应」和「根本没带签名」是两种病。
    const rec = { url: String(url || '').slice(0, 800), at: Date.now(), status: null };
    state.net.push(rec);
    return rec;
  }
  function noteBytes(url, n) {
    const u = String(url || '').slice(0, 800);
    for (let i = state.net.length - 1; i >= 0; i--) {
      if (state.net[i].url === u) { state.net[i].bytes = (state.net[i].bytes || 0) + n; return; }
    }
  }

  function noteRisk(url, body, meta) {
    let r = null;
    try { r = detectRisk(body, meta || {}); } catch (_) { r = null; }
    if (!r || !r.blocked) return false;
    const at = Date.now();
    state.risk = {
      blocked: true,
      at: at,
      url: String(url || '').slice(0, 800),
      code: String(r.code || 'BAXIA_CAPTCHA'),
      reason: String(r.reason || '触发安全验证').slice(0, 240),
      verifyUrl: String(r.verifyUrl || '').slice(0, 2000),
      status: Number(r.status) || 0
    };
    state.last = { text: '', finished: true, at: at, risk: true };
    try { window.dispatchEvent(new CustomEvent('mb-web-risk', { detail: state.risk })); } catch (_) { /* 忽略 */ }
    return true;
  }

  function consume(url, chunkText, meta) {
    const next = (state.bufs[url] || '') + chunkText;
    state.bufs[url] = next;
    noteBytes(url, chunkText.length);
    // 风控响应也是 HTTP 200 + JSON。必须在水合进 last/raw 之前截住，否则页面
    // 只会把空回答当「流结束」，轮询一直等到 4 分钟超时。
    if (noteRisk(url, next, meta)) return true;
    // 留一份原始负载：网页端模型自带动作时（DeepSeek 会先回「读取当前网页内容」），
    // 只有原始负载能看出它到底发了什么，落盘给排查用。
    state.raw = next.length > 8000 ? next.slice(next.length - 8000) : next;
    const r = parse(next, pick);
    if (r && r.text) publish(r.text, false);
    return false;
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function () {
      const p = origFetch.apply(this, arguments);
      try {
        const input = arguments[0];
        const init = arguments[1] || {};
        const url = (typeof input === 'string') ? input : ((input && input.url) || '');
        const method = init.method || (input && input.method) || 'GET';
        let rec = null;
        if (String(method).toUpperCase() === 'POST') {
          if (state.seen.length < 40) state.seen.push(String(url || '').slice(0, 160));
          rec = notePost(url);
        }
        if (rec) {
          // 请求很可能永远等不到响应（风控挂起）：只要 then/catch 一直不触发，
          // net 里这条就一直是 status=null，超时后据此能断定「发了没回」。
          p.then((res) => {
            rec.status = res.status;
            try {
              rec.ct = String(res.headers.get('content-type') || '').slice(0, 60);
              rec.bx = String(res.headers.get('bxpunish') || '').slice(0, 20);
            } catch (_) { /* 忽略 */ }
          }).catch((e) => { rec.err = String((e && e.message) || e).slice(0, 80); });
        }
        if (isChatUrl(url, method)) {
          state.bufs[url] = ''; // 新一轮：丢掉上一轮的残留
          p.then((res) => {
            try {
              const clone = res.clone();
              const reader = clone.body && clone.body.getReader ? clone.body.getReader() : null;
              if (!reader) {
                clone.text().then((t) => {
                  if (!consume(url, t, rec)) publish(state.last.text, true);
                }).catch(() => {});
                return;
              }
              const decoder = new TextDecoder();
              (function pump() {
                reader.read().then((chunk) => {
                  if (chunk.done) {
                    const tail = decoder.decode();
                    if (tail) consume(url, tail, rec);
                    if (!state.risk) publish(state.last.text, true);
                    return;
                  }
                  consume(url, decoder.decode(chunk.value, { stream: true }), rec);
                  pump();
                }).catch(() => {});
              })();
            } catch (_) { /* 忽略 */ }
          }).catch(() => {});
        }
      } catch (_) { /* 忽略 */ }
      return p;
    };
  }

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__mbUrl = url;
      this.__mbMethod = method;
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        const url = this.__mbUrl;
        let rec = null;
        if (String(this.__mbMethod || '').toUpperCase() === 'POST') {
          if (state.seen.length < 40) state.seen.push(String(url || '').slice(0, 160));
          rec = notePost(url);
        }
        if (rec) {
          this.addEventListener('load', () => {
            rec.status = this.status;
            try {
              rec.ct = String(this.getResponseHeader('content-type') || '').slice(0, 60);
              rec.bx = String(this.getResponseHeader('bxpunish') || '').slice(0, 20);
            } catch (_) { /* 忽略 */ }
          });
          this.addEventListener('error', () => { rec.err = 'error'; });
          this.addEventListener('timeout', () => { rec.err = 'timeout'; });
          this.addEventListener('abort', () => { rec.err = 'abort'; });
        }
        if (isChatUrl(url, this.__mbMethod)) {
          state.bufs[url] = '';
          this.addEventListener('load', () => {
            try {
              const body = String(this.responseText || '');
              if (!consume(url, body, rec)) publish(state.last.text, true);
            } catch (_) { /* 忽略 */ }
          });
        }
      } catch (_) { /* 忽略 */ }
      return origSend.apply(this, arguments);
    };
  } catch (_) { /* 忽略 */ }
}

/** 生成 hook 源码（注入网页主世界）。 */
function buildHookSource() {
  return '(' + webHook.toString() + ')(' + pickPayloadText.toString() + ',' +
    parseReplyBody.toString() + ',' + detectWebRisk.toString() + ');';
}
  /** 生成注入 guest 的表达式：'(' + fn + ')(' + cfg + ',' + mode + ',' + arg + ')' */
  function buildScript(providerId, mode, arg) {
    const p = getProvider(providerId);
    if (!p) throw new Error('未知的服务商：' + String(providerId));
    const cfgJson = JSON.stringify(p.guest || {});
    const modeJson = JSON.stringify(mode);
    const argJson = JSON.stringify(arg == null ? '' : arg);
    return '(' + guestRun.toString() + ')(' + cfgJson + ',' + modeJson + ',' + argJson + ')';
  }

  function buildSendScript(providerId, question) {
    return buildScript(providerId, 'send', question);
  }

  function buildReadScript(providerId, question) {
    return buildScript(providerId, 'read', question);
  }

  function buildProbeScript(providerId) {
    return buildScript(providerId, 'probe', '');
  }

  function buildPrepareScript(providerId) {
    return buildScript(providerId, 'prepare', '');
  }

  function buildFillScript(providerId, text) {
    return buildScript(providerId, 'fill', text);
  }

  function buildInputValueScript(providerId) {
    return buildScript(providerId, 'inputValue', '');
  }

  function buildReadyScript(providerId) {
    return buildScript(providerId, 'ready', '');
  }

  /**
   * 「聊天补全接口」的精确判定。不能写宽泛的 /chat|completion/：
   * 千问首页会先打一批带 chat 字样的辅助接口（member/level/query?chat_client=h5、
   * assistant/api/main/chat/effect/helper/get），宽正则会把它们误当成聊天请求 ——
   * 自救因此被跳过（以为请求已出网）、签名诊断也因此误报。
   * 判定 = 路径里有 chat / completion 段，且不是辅助接口的段。
   * 允许 chat 后面还有子路径（/api/v2/chat/hang 这类，挂起用例靠它）。
   */
  function isChatApiUrl(url) {
    const u = String(url == null ? '' : url);
    if (!/\/(chat|completion|completions)(\/|\?|$)/i.test(u)) return false;
    return !/\/(helper|effect|voice|level|member|history|title|share|config|setting|upload)(\/|\?|$)/i.test(u);
  }

  /**
   * 判断网页端回复是不是「网页自带动作」的标签，而不是最终回答或工具调用。
   * DeepSeek 网页端会先回一句「读取当前网页内容」再继续 —— 那句不是答案。
   */
  function looksLikeWebAction(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t || t.length > 40) return false;
    if (t.indexOf('minibrowser_tool') >= 0) return false;
    if (t.indexOf('```') >= 0) return false;
    return /^(读取|搜索|浏览|联网|查询|打开|访问|正在)[^\n]{0,24}$/.test(t);
  }

  /** 增量差分：网页端回答是整段刷新的，这里算出「新增的那一段」。 */
  function diffText(prev, next) {
    const a = String(prev == null ? '' : prev);
    const b = String(next == null ? '' : next);
    if (!a) return { delta: b, full: b };
    if (b === a) return { delta: '', full: b };
    if (b.indexOf(a) === 0) return { delta: b.slice(a.length), full: b };
    // 文本被整体改写（重新生成）：整段替换。
    return { delta: b, full: b };
  }

  /** Node 侧解析入口（单测用）。 */
  function extractReplyFromBody(body) {
    return parseReplyBody(body, pickPayloadText);
  }

  return {
    PROVIDERS,
    listProviders,
    getProvider,
    buildSendScript,
    buildReadScript,
    buildProbeScript,
    buildPrepareScript,
    buildFillScript,
    buildInputValueScript,
    buildReadyScript,
    buildHookSource,
    detectWebRisk,
    pickPayloadText,
    parseReplyBody,
    extractReplyFromBody,
    diffText,
    looksLikeWebAction,
    isChatApiUrl
  };
});
