'use strict';

/**
 * agent-web-providers.js 的纯逻辑单测（无 Electron / 无网络 / 无真实浏览器）。
 *
 * 重点不是「函数能调用」，而是**注入 guest 的那段脚本真的能跑**：
 * 这里用一个最小假 DOM（元素 / 选择器匹配 / 事件）把脚本喂进去，
 * 验证「找输入框 → 填值 → 点发送 → 读回答 → 探测登录态」整条链路。
 *
 * 运行：node test-agent-web-providers.js
 */

const assert = require('node:assert/strict');
const W = require('./agent-web-providers.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('  FAIL ' + name);
    console.error('       ' + ((e && e.stack) || String(e)));
    process.exitCode = 1;
  }
}

// ---------- 最小假 DOM ----------

function matchSimple(el, sel) {
  sel = String(sel || '').trim();
  if (!sel) return false;
  let idx = 0;
  const tag = /^([a-zA-Z][\w-]*)/.exec(sel);
  if (tag) {
    if (el.tagName !== tag[1].toUpperCase()) return false;
    idx = tag[1].length;
  }
  const tail = sel.slice(idx);
  const re = /\.([\w-]+)|\[([\w-]+)(?:([*^$~]?=)("[^"]*"|'[^']*'|[^\]]*))?\]/g;
  let m;
  while ((m = re.exec(tail)) !== null) {
    if (m[1]) {
      const cls = String(el.className || '');
      if (cls.split(/\s+/).filter(Boolean).indexOf(m[1]) < 0) return false;
    } else if (m[2]) {
      const name = m[2];
      const op = m[3];
      const raw = m[4] === undefined ? '' : m[4];
      const val = raw.replace(/^["']|["']$/g, '');
      // 真实 DOM 里 class 是普通属性，这里按 className 解析。
      const attr = name === 'class' ? el.className : el.attrs[name];
      if (op === undefined) {
        if (attr === undefined) return false;
      } else if (op === '=') {
        if (String(attr) !== val) return false;
      } else if (op === '*=') {
        if (String(attr === undefined ? '' : attr).indexOf(val) < 0) return false;
      } else if (op === '~=') {
        if (String(attr === undefined ? '' : attr).split(/\s+/).filter(Boolean).indexOf(val) < 0) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

function mkText(value) {
  return { nodeType: 3, nodeValue: String(value == null ? '' : value), childNodes: [] };
}

function mkEl(tag, opts) {
  const o = opts || {};
  const el = {
    nodeType: 1,
    tagName: String(tag || 'div').toUpperCase(),
    attrs: Object.assign({}, o.attrs || {}),
    className: o.className || '',
    childNodes: [],
    parentNode: null,
    disabled: !!o.disabled,
    readOnly: !!o.readOnly,
    isContentEditable: !!o.isContentEditable,
    rect: o.rect || { top: 600, left: 20, width: 600, height: 40, bottom: 640 },
    style: { display: o.display || 'block', visibility: o.visibility || 'visible' },
    events: [],
    clicks: 0
  };
  // 子节点在 decorate() 之后再挂：decorate 才补上 appendChild。
  el._pendingChildren = (o.children || []).map((k) => (typeof k === 'string' ? mkText(k) : k));
  return el;
}

// 补齐 guest 脚本用到的方法与属性。
function decorate(el) {
  el.getAttribute = (n) => {
    if (n === 'class') return el.className;
    return el.attrs[n] === undefined ? null : el.attrs[n];
  };
  el.getBoundingClientRect = () => el.rect;
  el.focus = () => { el.focused = true; };
  el.click = () => { el.clicks++; };
  el.dispatchEvent = (ev) => { el.events.push(ev); return true; };
  el.appendChild = (node) => {
    node.parentNode = el;
    el.childNodes.push(node);
    return node;
  };
  el.removeChild = (node) => {
    const i = el.childNodes.indexOf(node);
    if (i >= 0) el.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  };
  Object.defineProperty(el, 'textContent', {
    get() {
      let s = '';
      for (const c of el.childNodes) {
        s += c.nodeType === 3 ? c.nodeValue : c.textContent;
      }
      return s;
    },
    set(v) {
      el.childNodes = [];
      if (v !== '') el.appendChild(mkText(v));
    }
  });
  Object.defineProperty(el, 'innerText', { get() { return el.textContent; } });
  Object.defineProperty(el, 'value', {
    get() { return el._value || ''; },
    set(v) { el._value = String(v == null ? '' : v); }
  });
  el.matches = (sel) => matchSimple(el, sel);
  el.querySelectorAll = (sel) => {
    const out = [];
    for (const part of String(sel || '').split(',')) {
      collect(el, part.trim(), out);
    }
    return out;
  };
  el.querySelector = (sel) => {
    const all = el.querySelectorAll(sel);
    return all.length ? all[0] : null;
  };
  el.cloneNode = () => {
    // 副本必须同样是「装饰过」的元素：guest 的 extractText 要在副本上
    // querySelectorAll + removeChild，缺方法会被 try/catch 吞掉并退回原始文本。
    const copy = decorate(mkEl(el.tagName, {
      attrs: el.attrs,
      className: el.className,
      rect: el.rect,
      display: el.style.display,
      visibility: el.style.visibility
    }));
    for (const c of el.childNodes) {
      copy.appendChild(c.nodeType === 3 ? mkText(c.nodeValue) : c.cloneNode(true));
    }
    return copy;
  };
  for (const k of el._pendingChildren || []) el.appendChild(k);
  return el;
}

function collect(root, sel, out) {
  for (const c of root.childNodes) {
    if (c.nodeType !== 1) continue;
    if (matchSimple(c, sel)) out.push(c);
    collect(c, sel, out);
  }
}

function mkDoc(elements) {
  const doc = {
    body: null,
    title: '假页面',
    querySelectorAll: (sel) => {
      const out = [];
      for (const part of String(sel || '').split(',')) {
        const s = part.trim();
        if (!s) continue;
        for (const el of elements) {
          if (matchSimple(el, s)) out.push(el);
          const inner = el.querySelectorAll(s);
          for (const x of inner) if (out.indexOf(x) < 0) out.push(x);
        }
      }
      return out;
    },
    querySelector: (sel) => {
      const all = doc.querySelectorAll(sel);
      return all.length ? all[0] : null;
    }
  };
  return doc;
}

class FakeEvent {
  constructor(type, opts) {
    this.type = type;
    Object.assign(this, opts || {});
  }
}

const FakeTextArea = { prototype: {} };
Object.defineProperty(FakeTextArea.prototype, 'value', {
  get() { return this._value || ''; },
  set(v) { this._value = String(v == null ? '' : v); }
});
const FakeInput = { prototype: {} };
Object.defineProperty(FakeInput.prototype, 'value', {
  get() { return this._value || ''; },
  set(v) { this._value = String(v == null ? '' : v); }
});

function runGuest(providerId, mode, arg, elements) {
  const script = mode === 'send'
    ? W.buildSendScript(providerId, arg)
    : mode === 'read'
      ? W.buildReadScript(providerId, arg)
      : mode === 'ready'
        ? W.buildReadyScript(providerId)
        : W.buildProbeScript(providerId);
  const doc = mkDoc(elements);
  const win = {
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (n) => n.style || { display: 'block', visibility: 'visible' },
    HTMLTextAreaElement: FakeTextArea,
    HTMLInputElement: FakeInput
  };
  const loc = { href: 'https://example.test/chat' };
  const fn = new Function(
    'document', 'window', 'location', 'Event', 'InputEvent', 'KeyboardEvent',
    'HTMLTextAreaElement', 'HTMLInputElement',
    'return ' + script
  );
  return fn(doc, win, loc, FakeEvent, FakeEvent, FakeEvent, FakeTextArea, FakeInput);
}

console.log('[agent-web-providers] 开始单测');

test('服务商清单：DeepSeek / 千问 / Kimi 三项，字段齐全', () => {
  const list = W.listProviders();
  assert.equal(list.length, 3);
  const ids = list.map((p) => p.id).sort();
  assert.deepEqual(ids, ['deepseek', 'kimi', 'qwen']);
  for (const p of list) {
    assert.ok(p.label, p.id + ' 缺少显示名');
    assert.ok(/^https:\/\//.test(p.url), p.id + ' 的地址不是 http(s)');
    assert.ok(p.domain && p.domain.indexOf('.') > 0, p.id + ' 缺少清 cookie 用的域名');
    assert.ok(Array.isArray(p.guest.inputSelectors) && p.guest.inputSelectors.length);
    assert.ok(Array.isArray(p.guest.answerSelectors) && p.guest.answerSelectors.length);
  }
});

test('服务商地址与「退出登录」清的域名一致', () => {
  // domain 用于退出登录时清站点数据，跟 url 主机名不一致就会清错站（千问迁移时踩过）。
  for (const p of W.listProviders()) {
    const host = new URL(p.url).hostname;
    assert.equal(p.domain, host, p.id + ' 的 domain 必须等于 url 的主机名');
  }
});

test('Kimi 使用迁移后的新域名 www.kimi.com（旧站只做 302）', () => {
  const p = W.getProvider('kimi');
  assert.equal(new URL(p.url).hostname, 'www.kimi.com');
  assert.equal(p.domain, 'www.kimi.com');
});

test('getProvider：按 id 取服务商，未知 id 返回 null', () => {
  assert.equal(W.getProvider('deepseek').label, 'DeepSeek');
  assert.equal(W.getProvider('nope'), null);
  assert.equal(W.getProvider(''), null);
});

test('生成的脚本语法合法且自包含（不引用外部变量）', () => {
  for (const p of W.listProviders()) {
    for (const code of [
      W.buildSendScript(p.id, '你好'),
      W.buildReadScript(p.id, '你好'),
      W.buildProbeScript(p.id)
    ]) {
      assert.ok(code.length > 100);
      // 能被 Function 构造出来 = 语法合法
      assert.doesNotThrow(() => new Function('return ' + code), p.id + ' 脚本语法错误');
      // 自包含：脚本里只能出现 guest 函数自身的局部名
      assert.ok(code.indexOf('function guestRun') >= 0);
    }
  }
});

test('未知服务商：构建脚本直接抛错', () => {
  assert.throws(() => W.buildSendScript('nope', 'x'));
});

test('已登录页面：探测到输入框、没有登录按钮', () => {
  const input = decorate(mkEl('textarea', {
    attrs: { placeholder: '给 DeepSeek 发消息' },
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const r = runGuest('deepseek', 'probe', '', [input]);
  assert.equal(r.ok, true);
  assert.equal(r.hasInput, true);
  assert.equal(r.hasLoginButton, false);
});

test('未登录页面：能识别出登录按钮', () => {
  const login = decorate(mkEl('button', { className: 'login-btn', attrs: { title: '登录' } }));
  const r = runGuest('deepseek', 'probe', '', [login]);
  assert.equal(r.hasLoginButton, true);
  assert.equal(r.hasInput, false);
});

test('发送：找到输入框、写入问题、点发送按钮', () => {
  const input = decorate(mkEl('textarea', {
    attrs: { placeholder: '给 DeepSeek 发消息' },
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const send = decorate(mkEl('button', {
    attrs: { 'aria-label': '发送' },
    rect: { top: 700, left: 640, width: 32, height: 32, bottom: 732 }
  }));
  const r = runGuest('deepseek', 'send', '今天天气怎么样', [input, send]);
  assert.equal(r.ok, true);
  assert.equal(r.via, 'button');
  assert.equal(input.value, '今天天气怎么样');
  assert.equal(send.clicks, 1);
});

test('发送：找不到输入框时明确报错，不静默失败', () => {
  const r = runGuest('deepseek', 'send', '你好', []);
  assert.equal(r.ok, false);
  assert.ok(String(r.error).indexOf('输入框') >= 0);
});

test('发送：没有发送按钮时回退用 Enter', () => {
  const input = decorate(mkEl('textarea', {
    attrs: { placeholder: '给 DeepSeek 发消息' },
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const r = runGuest('deepseek', 'send', '你好', [input]);
  assert.equal(r.ok, true);
  assert.equal(r.via, 'enter');
  assert.ok(input.events.some((e) => e.type === 'keydown' && e.key === 'Enter'));
});

test('ready：DOM 有字但发送按钮被禁用 → 标记 buttonDisabled（首页编辑器不认粘贴的病灶）', () => {
  const input = decorate(mkEl('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true', placeholder: '向千问提问' },
    children: ['总结当前页面中的内容'],
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const send = decorate(mkEl('button', {
    disabled: true,
    attrs: { 'aria-label': '发送消息' },
    rect: { top: 700, left: 640, width: 32, height: 32, bottom: 732 }
  }));
  const r = runGuest('qwen', 'ready', '', [input, send]);
  assert.equal(r.ok, true);
  assert.equal(r.hasText, true);
  assert.equal(r.buttonFound, true);
  assert.equal(r.buttonDisabled, true);
});

test('ready：按钮可用 / 输入框为空时不误报', () => {
  const input = decorate(mkEl('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true', placeholder: '向千问提问' },
    children: ['总结当前页面中的内容'],
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const send = decorate(mkEl('button', {
    attrs: { 'aria-label': '发送消息' },
    rect: { top: 700, left: 640, width: 32, height: 32, bottom: 732 }
  }));
  const r = runGuest('qwen', 'ready', '', [input, send]);
  assert.equal(r.ok, true);
  assert.equal(r.buttonFound, true);
  assert.equal(r.buttonDisabled, false);
  const empty = decorate(mkEl('div', {
    isContentEditable: true,
    attrs: { contenteditable: 'true', placeholder: '向千问提问' },
    rect: { top: 700, left: 20, width: 600, height: 50, bottom: 750 }
  }));
  const e = runGuest('qwen', 'ready', '', [empty]);
  assert.equal(e.ok, true);
  assert.equal(e.hasText, false);
});

test('读回答：取最后一条回答正文', () => {
  const old = decorate(mkEl('div', { className: 'ds-markdown', children: ['上一轮的回答'] }));
  const now = decorate(mkEl('div', { className: 'ds-markdown', children: ['这是本轮的回答'] }));
  const r = runGuest('deepseek', 'read', '问题', [old, now]);
  assert.equal(r.ok, true);
  assert.equal(r.text, '这是本轮的回答');
  assert.equal(r.generating, false);
});

test('读回答：排除用户自己那条提问，回退到真正的回答', () => {
  const ask = decorate(mkEl('div', { className: 'ds-markdown', children: ['今天天气怎么样'] }));
  const real = decorate(mkEl('div', { className: 'ds-markdown', children: ['晴，26 度'] }));
  const r = runGuest('deepseek', 'read', '今天天气怎么样', [ask, real]);
  assert.equal(r.text, '晴，26 度');
});

test('读回答：回答里引用了问题，不会被当成提问丢掉', () => {
  const ask = decorate(mkEl('div', { className: 'ds-markdown', children: ['今天天气怎么样'] }));
  const real = decorate(mkEl('div', { className: 'ds-markdown', children: ['收到：今天天气怎么样，晴 26 度'] }));
  const r = runGuest('deepseek', 'read', '今天天气怎么样', [ask, real]);
  assert.equal(r.text, '收到：今天天气怎么样，晴 26 度');
});

test('读回答：正文里的「深度思考」块被剔除', () => {
  const answer = decorate(mkEl('div', {
    className: 'ds-markdown',
    children: [
      decorate(mkEl('div', { className: 'ds-thinking', children: ['我在思考……'] })),
      '最终答案'
    ]
  }));
  const r = runGuest('deepseek', 'read', 'q', [answer]);
  assert.equal(r.text, '最终答案');
  assert.ok(r.text.indexOf('思考') < 0);
});

test('读回答：出现「停止生成」按钮时判定为仍在生成', () => {
  const answer = decorate(mkEl('div', { className: 'ds-markdown', children: ['正在写'] }));
  const stop = decorate(mkEl('button', { attrs: { 'aria-label': '停止生成' } }));
  const r = runGuest('deepseek', 'read', 'q', [answer, stop]);
  assert.equal(r.generating, true);
});

test('读回答：页面结构不匹配时返回空而不是报错', () => {
  const r = runGuest('deepseek', 'read', 'q', []);
  assert.equal(r.ok, true);
  assert.equal(r.found, false);
  assert.equal(r.text, '');
});

test('diffText：追加式增长只给出新增部分', () => {
  assert.deepEqual(W.diffText('', '你好'), { delta: '你好', full: '你好' });
  assert.deepEqual(W.diffText('你好', '你好呀'), { delta: '呀', full: '你好呀' });
  assert.deepEqual(W.diffText('你好呀', '你好呀'), { delta: '', full: '你好呀' });
});

test('diffText：内容被整体改写时整段替换', () => {
  const r = W.diffText('旧答案', '新答案');
  assert.equal(r.full, '新答案');
  assert.equal(r.delta, '新答案');
});

test('isChatApiUrl：千问首页的辅助接口不能被当成聊天请求', () => {
  // 真机证据（12-17 web-page.log）：这三条 POST 都 200，但都是页面初始化辅助接口。
  // 宽泛的 /chat|completion/ 会把前两条当成聊天请求 —— 自救被永久跳过、签名误报。
  assert.equal(W.isChatApiUrl('https://member.qianwen.com/api/member/level/query?biz_id=ai_qwen&chat_client=h5&device=pc'), false);
  assert.equal(W.isChatApiUrl('https://aide.qianwen.com/assistant/api/main/chat/effect/helper/get?biz_id=ai_qwen&chat_client=h5'), false);
  assert.equal(W.isChatApiUrl('https://qwen-live.qianwen.com/api/web/v1/user/voice/helper/query?chid=abc&biz_id=ai_qwen'), false);
  // 真正的聊天补全接口必须认出来（千问 /api/v2/chat、DeepSeek/Kimi 的补全路径）
  assert.equal(W.isChatApiUrl('https://chat2.qianwen.com/api/v2/chat?biz_id=ai_qwen&chat_client=h5&nonce=1&timestamp=2'), true);
  assert.equal(W.isChatApiUrl('https://chat2.qianwen.com/api/v2/chat/hang?biz_id=ai_qwen&chat_client=h5'), true);
  assert.equal(W.isChatApiUrl('https://chat.deepseek.com/api/v0/chat/completion?token=x'), true);
  assert.equal(W.isChatApiUrl('https://www.kimi.com/apiv2/kimi/chat?robot=x'), true);
  assert.equal(W.isChatApiUrl('https://api.openai.com/v1/chat/completions'), true);
  assert.equal(W.isChatApiUrl(''), false);
  assert.equal(W.isChatApiUrl(null), false);
});

test('detectWebRisk：千问 HTTP 200 的 FAIL_SYS_USER_VALIDATE 不能当正常回答', () => {
  const body = JSON.stringify({
    ret: ['FAIL_SYS_USER_VALIDATE', 'RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试'],
    data: { url: 'https://chat2.qianwen.com:443//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha' }
  });
  const r = W.detectWebRisk(body, { status: 200, bxpunish: '1' });
  assert.equal(r.blocked, true);
  assert.equal(r.code, 'FAIL_SYS_USER_VALIDATE');
  assert.equal(r.reason, '哎哟喂,被挤爆啦,请稍后重试');
  assert.ok(r.verifyUrl.indexOf('_____tmd_____') >= 0);
  assert.equal(r.status, 200);
  // 只看响应头也能识别：有些 SDK 会吞掉 body，轮询只能看到 bxpunish。
  assert.equal(W.detectWebRisk('{}', { status: 200, bxpunish: '1' }).blocked, true);
  assert.equal(W.detectWebRisk('<html><title>验证码拦截</title><div id="baxia-punish"></div></html>', {}).blocked, true);
});

test('detectWebRisk：正常 SSE / 普通 JSON 回答不会被误判', () => {
  const sse = 'data: {"choices":[{"delta":{"content":"被挤爆啦，请稍后重试"}}]}\n\ndata: [DONE]\n';
  assert.equal(W.detectWebRisk(sse, { status: 200, bxpunish: '' }).blocked, false);
  assert.equal(W.detectWebRisk('{"answer":"正常回答"}', { status: 200 }).blocked, false);
  assert.equal(W.detectWebRisk('', {}).blocked, false);
});

test('读回答：页面出现千问滑块验证 iframe 时必须报告 captcha', () => {
  const frame = decorate(mkEl('iframe', {
    attrs: { src: 'https://chat2.qianwen.com//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha' },
    rect: { top: 290, left: 390, width: 420, height: 320, bottom: 610 }
  }));
  const r = runGuest('qwen', 'read', '问题', [frame]);
  assert.equal(r.ok, true);
  assert.equal(r.captcha, true);
  const plain = decorate(mkEl('div', { className: 'ds-markdown', children: ['正常回答'] }));
  assert.equal(runGuest('qwen', 'read', '问题', [plain]).captcha, false);
  // 验证通过后 TMD 可能把 iframe 隐藏但留在 DOM 里；不能因此一直判成“还在验证”。
  const hiddenFrame = decorate(mkEl('iframe', {
    attrs: { src: 'https://chat2.qianwen.com//api/v2/chat/_____tmd_____/punish?x5step=2&action=captcha' },
    rect: { top: 0, left: 0, width: 0, height: 0, bottom: 0 }
  }));
  const after = runGuest('qwen', 'read', '问题', [hiddenFrame, plain]);
  assert.equal(after.captcha, false);
});

test('hook 源码：语法合法且带 state.risk 风控容器', () => {
  const src = W.buildHookSource();
  assert.ok(src.indexOf('detectWebRisk') >= 0 || src.indexOf('FAIL_SYS_USER_VALIDATE') >= 0);
  assert.ok(src.indexOf('risk: null') >= 0);
  assert.doesNotThrow(() => new Function('return ' + src));
});

test('回复捕获：SSE 增量（OpenAI / DeepSeek 风格）拼成完整回复', () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"你好"}}]}',
    'data: {"choices":[{"delta":{"content":"，世界"}}]}',
    'data: [DONE]'
  ].join('\n');
  const r = W.extractReplyFromBody(sse);
  assert.equal(r.text, '你好，世界');
  assert.equal(r.done, true);
});

test('回复捕获：整段消息（Kimi 风格 message.content）以替换方式取值', () => {
  const sse = [
    'data: {"choices":[{"message":{"content":"第一段"}}]}',
    'data: {"choices":[{"message":{"content":"第一段第二段"}}]}'
  ].join('\n');
  const r = W.extractReplyFromBody(sse);
  assert.equal(r.text, '第一段第二段');
});

test('回复捕获：非 SSE 的整段 JSON 也能取出文本', () => {
  const r = W.extractReplyFromBody(JSON.stringify({ choices: [{ message: { content: '纯 JSON 回复' } }] }));
  assert.equal(r.text, '纯 JSON 回复');
});

test('回复捕获：取不到文本时返回空而不是报错', () => {
  assert.equal(W.extractReplyFromBody('data: {"foo":1}').text, '');
  assert.equal(W.extractReplyFromBody('not json').text, '');
});

test('pickPayloadText：区分增量与整段', () => {
  assert.deepEqual(W.pickPayloadText({ choices: [{ delta: { content: 'x' } }] }), { text: 'x', mode: 'delta' });
  assert.deepEqual(W.pickPayloadText({ content: 'y' }), { text: 'y', mode: 'full' });
  assert.deepEqual(W.pickPayloadText({}), { text: '', mode: '' });
});

test('hook 源码：语法合法且带状态容器与复位入口', () => {
  const src = W.buildHookSource();
  assert.ok(src.length > 500);
  assert.doesNotThrow(() => new Function('return ' + src), 'hook 源码语法错误');
  assert.ok(src.indexOf('__mbWebChat') >= 0);
  assert.ok(src.indexOf('reset') >= 0);
});

test('读回答：网页已渲染的代码块会还原成围栏形式（工具块才认得出）', () => {
  const code = decorate(mkEl('code', {
    className: 'language-minibrowser_tool',
    children: ['{"name": "read_current_page", "arguments": {}}']
  }));
  const pre = decorate(mkEl('pre', { children: [code] }));
  const head = decorate(mkEl('div', {
    className: 'code-head',
    children: [
      decorate(mkEl('span', { className: 'code-lang', children: ['minibrowser_tool'] })),
      decorate(mkEl('button', { children: ['复制'] })),
      decorate(mkEl('button', { children: ['下载'] }))
    ]
  }));
  const answer = decorate(mkEl('div', { className: 'ds-markdown', children: [head, pre] }));
  const r = runGuest('deepseek', 'read', '问题', [answer]);
  const FENCE = String.fromCharCode(96, 96, 96);
  assert.ok(r.text.indexOf(FENCE + 'minibrowser_tool') >= 0, '代码块没有还原出围栏：' + r.text);
  assert.ok(r.text.indexOf('{"name": "read_current_page"') >= 0, '代码内容丢失：' + r.text);
  // 网页自己的「复制」「下载」按钮不是回答内容
  assert.equal(r.text.indexOf('复制'), -1, '按钮文字混进正文：' + r.text);
  assert.equal(r.text.indexOf('下载'), -1, '按钮文字混进正文：' + r.text);
});
test('动作标签判定：只认网页自带动作那种短句，不认正常回答和工具块', () => {
  assert.equal(W.looksLikeWebAction('读取当前网页内容'), true);
  assert.equal(W.looksLikeWebAction('正在搜索：微博'), true);
  assert.equal(W.looksLikeWebAction('好的，我把这条微博保存成 json 了。'), false);
  assert.equal(W.looksLikeWebAction(''), false);
  assert.equal(W.looksLikeWebAction('```minibrowser_tool' + '\n' + '{"name": "read_current_page"}' + '\n```'), false);
});

test('回复捕获：DeepSeek 新格式（v 字段增量）能拼成完整回复并识别结束', () => {
  const sse = [
    "data: {\"v\":\"我\"}",
    "data: {\"v\":\"已经\"}",
    "data: {\"v\":\"读到\"}",
    "data: {\"p\":\"response\",\"o\":\"BATCH\",\"v\":[{\"p\":\"accumulated_token_usage\",\"v\":2458},{\"p\":\"quasi_status\",\"v\":\"FINISHED\"}]}",
    "data: {\"p\":\"response/status\",\"o\":\"SET\",\"v\":\"FINISHED\"}",
    "event: close",
    "data: {\"click_behavior\":\"none\",\"auto_resume\":false}"
  ].join('\n');
  const r = W.extractReplyFromBody(sse);
  assert.equal(r.text, '我已经读到');
  assert.equal(r.done, true, '状态事件里的 FINISHED 没被当成流结束');
});

test('pickPayloadText：DeepSeek 状态 / 批量事件不能当正文', () => {
  assert.deepEqual(W.pickPayloadText({"v":"片段"}), { text: '片段', mode: 'delta' });
  assert.deepEqual(W.pickPayloadText({"p":"response/status","o":"SET","v":"FINISHED"}), { text: '', mode: '' });
  assert.deepEqual(W.pickPayloadText({"p":"response","o":"BATCH","v":[{"p":"quasi_status","v":"FINISHED"}]}), { text: '', mode: '' });
  assert.deepEqual(W.pickPayloadText({"v":""}), { text: '', mode: '' });
});

test('hook：埋点 / 事件上报地址不会被当成聊天请求', () => {
  const src = W.buildHookSource();
  const win = {
    fetch: function () {
      return Promise.resolve({
        clone: function () {
          return { body: null, text: function () { return Promise.resolve(''); } };
        }
      });
    },
    dispatchEvent: function () {}
  };
  function XHR() {}
  XHR.prototype = { open: function () {}, send: function () {} };
  const fn = new Function('window', 'location', 'XMLHttpRequest', 'TextDecoder', 'CustomEvent', 'return ' + src);
  fn(win, { href: 'https://chat.deepseek.com/a/chat/s/abc' }, XHR, function () {}, function () {});
  win.fetch('/api/v0/event/report', { method: 'POST' });
  win.fetch('/api/v0/chat/completion', { method: 'POST' });
  const state = win.__mbWebChat;
  assert.ok(state, 'hook 没有挂上状态容器');
  const keys = Object.keys(state.bufs);
  assert.equal(keys.some((k) => k.indexOf('event/report') >= 0), false, '埋点地址被当成了聊天请求：' + keys.join(','));
  assert.equal(keys.some((k) => k.indexOf('chat/completion') >= 0), true, '聊天地址没被识别：' + keys.join(','));
});

test('hook：chat2-api 的会话辅助接口不能因域名含 chat 被当成聊天接口', () => {
  const src = W.buildHookSource();
  const win = {
    fetch: function () {
      return Promise.resolve({
        status: 200,
        headers: { get: function () { return ''; } },
        clone: function () { return { body: null, text: function () { return Promise.resolve(''); } }; }
      });
    },
    dispatchEvent: function () {}
  };
  function XHR() {}
  XHR.prototype = { open: function () {}, send: function () {} };
  const fn = new Function('window', 'location', 'XMLHttpRequest', 'TextDecoder', 'CustomEvent', 'return ' + src);
  fn(win, { href: 'https://www.qianwen.com/chat/x' }, XHR, function () {}, function () {});
  win.fetch('https://chat2-api.qianwen.com/api/v1/session/read?biz_id=ai_qwen&chat_client=h5', { method: 'POST' });
  win.fetch('https://chat2.qianwen.com/api/v2/chat?biz_id=ai_qwen&chat_client=h5', { method: 'POST' });
  const keys = Object.keys(win.__mbWebChat.bufs);
  assert.equal(keys.some((k) => k.indexOf('/session/read') >= 0), false, '会话接口被当成了聊天请求：' + keys.join(','));
  assert.equal(keys.some((k) => k.indexOf('/api/v2/chat?') >= 0), true, '真正的聊天接口没被识别：' + keys.join(','));
});

test('pickPayloadText：带 fragments 路径的 APPEND 片段是正文（不能丢）', () => {
  assert.deepEqual(W.pickPayloadText({"p":"response/fragments/-1/content","o":"APPEND","v":"min"}), { text: 'min', mode: 'delta' });
  assert.deepEqual(W.pickPayloadText({"v":{"response":{"message_id":2,"status":"WIP","fragments":[{"id":2,"type":"RESPONSE","content":"```"}]}}}), { text: '```', mode: 'delta' });
  assert.deepEqual(W.pickPayloadText({"p":"response/fragments/-1/think_content","o":"APPEND","v":"思考"}), { text: '', mode: '' });
});

test('回复捕获：真实 DeepSeek 形状（快照 + APPEND + 裸 v）开头不丢字', () => {
  const sse = [
    "event: ready",
    "data: {\"request_message_id\":1,\"response_message_id\":2}",
    "data: {\"v\":{\"response\":{\"message_id\":2,\"status\":\"WIP\",\"fragments\":[{\"id\":2,\"type\":\"RESPONSE\",\"content\":\"```\"}]}}}",
    "data: {\"p\":\"response/fragments/-1/content\",\"o\":\"APPEND\",\"v\":\"min\"}",
    "data: {\"v\":\"ib\"}",
    "data: {\"v\":\"rowser_tool\"}",
    "data: {\"v\":\"\\n\"}",
    "data: {\"p\":\"response/status\",\"o\":\"SET\",\"v\":\"FINISHED\"}"
  ].join('\n');
  const r = W.extractReplyFromBody(sse);
  assert.equal(r.text, '```minibrowser_tool\n');
  assert.equal(r.done, true);
});

console.log('[agent-web-providers] 通过 ' + passed + ' 项');
