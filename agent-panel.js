'use strict';

/**
 * 智能体侧边栏面板（渲染进程，宿主 DOM）。
 *
 * 只做三件事：展示会话/消息、收集输入与上下文、把主进程推来的流式事件画出来。
 * 网络 / 密钥 / 落盘 / 工具执行全在 agent-core.js，本文件不接触任何敏感数据。
 *
 * 依赖：index.html 在本文件之前加载 renderer.js（它提供 window.mbAgentHost 桥）。
 */

(function () {
  const api = window.electronAPI || {};
  const body = document.getElementById('sidebar-body');
  if (!body) return;

  let cfg = null;
  let sessions = [];
  let currentId = '';
  let streamingId = '';
  let pendingSelection = '';
  let answerEl = null;

  const el = {};

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function buildDom() {
    body.innerHTML = '';
    const root = h('div', 'ag-root');
    body.appendChild(root);

    const toolbar = h('div', 'ag-toolbar');
    const newBtn = h('button', 'ag-btn', '新建');
    newBtn.title = '新建对话';
    const sessionSel = h('select', 'ag-select');
    sessionSel.title = '切换对话';
    const delBtn = h('button', 'ag-btn', '删除');
    delBtn.title = '删除当前对话';
    const setBtn = h('button', 'ag-btn', '设置');
    setBtn.title = '接口与模型设置';
    toolbar.append(newBtn, sessionSel, delBtn, setBtn);
    root.appendChild(toolbar);

    const config = h('div', 'ag-config hidden');
    const presetRow = h('label', 'ag-row');
    presetRow.append(h('span', 'ag-label', '预设'));
    const presetSel = h('select', 'ag-input');
    presetRow.appendChild(presetSel);
    const baseRow = h('label', 'ag-row');
    baseRow.append(h('span', 'ag-label', '接口地址'));
    const baseInput = h('input', 'ag-input');
    baseInput.type = 'text';
    baseInput.spellcheck = false;
    baseInput.placeholder = 'https://api.deepseek.com/v1';
    baseRow.appendChild(baseInput);
    const modelRow = h('label', 'ag-row');
    modelRow.append(h('span', 'ag-label', '模型'));
    const modelInput = h('input', 'ag-input');
    modelInput.type = 'text';
    modelInput.spellcheck = false;
    modelRow.appendChild(modelInput);
    const keyRow = h('label', 'ag-row');
    keyRow.append(h('span', 'ag-label', 'API key'));
    const keyInput = h('input', 'ag-input');
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.placeholder = '留空表示不修改';
    keyRow.appendChild(keyInput);
    const pageRow = h('label', 'ag-check');
    const pageChk = h('input');
    pageChk.type = 'checkbox';
    pageRow.append(pageChk, h('span', '', '允许附带当前页正文（内容会发给模型）'));
    const status = h('div', 'ag-config-status', '');
    const actions = h('div', 'ag-config-actions');
    const saveBtn = h('button', 'ag-btn primary', '保存');
    const testBtn = h('button', 'ag-btn', '测试连接');
    actions.append(saveBtn, testBtn);
    config.append(presetRow, baseRow, modelRow, keyRow, pageRow, status, actions);
    root.appendChild(config);

    const context = h('div', 'ag-context hidden');
    const contextText = h('span', 'ag-context-text', '');
    const contextClear = h('button', 'ag-btn-mini', '清除');
    context.append(contextText, contextClear);
    root.appendChild(context);

    const messages = h('div', 'ag-messages');
    root.appendChild(messages);

    const composer = h('div', 'ag-composer');
    const input = h('textarea', 'ag-input');
    input.rows = 3;
    input.placeholder = '提问…（Enter 发送，Shift+Enter 换行）';
    input.spellcheck = false;
    const cActions = h('div', 'ag-composer-actions');
    const sendBtn = h('button', 'ag-btn primary', '发送');
    const stopBtn = h('button', 'ag-btn hidden', '停止');
    cActions.append(sendBtn, stopBtn);
    composer.append(input, cActions);
    root.appendChild(composer);

    Object.assign(el, {
      toolbar, newBtn, sessionSel, delBtn, setBtn,
      config, presetSel, baseInput, modelInput, keyInput, pageChk, status, saveBtn, testBtn,
      context, contextText, contextClear,
      messages, input, sendBtn, stopBtn
    });
  }

  function note(text, kind) {
    const n = h('div', 'ag-note' + (kind ? ' ' + kind : ''), text);
    el.messages.appendChild(n);
    el.messages.scrollTop = el.messages.scrollHeight;
    return n;
  }

  function renderWelcome() {
    el.messages.innerHTML = '';
    note('MiniBrowser 智能体已就绪。可询问当前网页、搜索资料或保存文字收藏。', 'muted');
  }

  function renderSessions() {
    el.sessionSel.innerHTML = '';
    if (!sessions.length) {
      el.sessionSel.appendChild(new Option('新对话', ''));
      return;
    }
    for (const s of sessions) {
      el.sessionSel.appendChild(new Option(s.title + (s.preview ? ' — ' + s.preview : ''), s.id));
    }
    if (currentId && sessions.some((s) => s.id === currentId)) el.sessionSel.value = currentId;
    else el.sessionSel.value = '';
  }

  async function refreshSessions() {
    if (!api.agentSessionsList) return;
    try {
      sessions = (await api.agentSessionsList()) || [];
      renderSessions();
    } catch (_) {
      /* 会话列表读取失败不阻断对话 */
    }
  }

  async function htmlOf(text) {
    if (api.agentRenderMarkdown) {
      try {
        return await api.agentRenderMarkdown(text);
      } catch (_) { /* 降级为纯文本 */ }
    }
    return null;
  }

  function bubble(role, text, asHtml) {
    const wrap = h('div', 'ag-msg ' + role);
    const content = h('div', 'ag-msg-body');
    if (asHtml) content.innerHTML = text;
    else content.textContent = text;
    wrap.appendChild(content);
    el.messages.appendChild(wrap);
    el.messages.scrollTop = el.messages.scrollHeight;
    return content;
  }

  async function loadChat(id) {
    if (!api.agentSessionLoad || !id) {
      currentId = '';
      renderWelcome();
      return;
    }
    try {
      const s = await api.agentSessionLoad(id);
      if (!s) return;
      currentId = s.id;
      el.messages.innerHTML = '';
      for (const m of s.messages || []) {
        if (m.role === 'user') bubble('user', m.displayText || m.content || '');
        else if (m.role === 'assistant') {
          const html = m.content ? await htmlOf(m.content) : null;
          bubble('assistant', html || m.content || '(工具调用)', !!html);
        } else if (m.role === 'tool') {
          note('工具 ' + (m.name || '') + '：' + String(m.content || '').slice(0, 80), 'muted');
        }
      }
      if (!el.messages.children.length) renderWelcome();
      el.messages.scrollTop = el.messages.scrollHeight;
      renderSessions();
    } catch (e) {
      note('读取会话失败：' + ((e && e.message) || e), 'error');
    }
  }

  function finishStream() {
    streamingId = '';
    answerEl = null;
    el.sendBtn.classList.remove('hidden');
    el.stopBtn.classList.add('hidden');
    el.input.disabled = false;
  }

  function setStreaming(id) {
    streamingId = id;
    el.sendBtn.classList.add('hidden');
    el.stopBtn.classList.remove('hidden');
    el.input.disabled = false;
  }

  function updateContextChip(text) {
    pendingSelection = String(text || '');
    if (pendingSelection) {
      el.contextText.textContent = '选中内容：' + pendingSelection.replace(/\s+/g, ' ').slice(0, 40);
      el.context.classList.remove('hidden');
    } else {
      el.context.classList.add('hidden');
    }
  }

  async function gatherContext() {
    let ctx = {};
    if (window.mbAgentHost && window.mbAgentHost.getContext) {
      try {
        ctx = (await window.mbAgentHost.getContext()) || {};
      } catch (_) {
        ctx = {};
      }
    }
    if (pendingSelection) ctx.selection = pendingSelection;
    return ctx;
  }

  async function send() {
    if (streamingId) return;
    const text = el.input.value.trim();
    if (!text) return;
    if (!api.agentChat) {
      note('当前环境不支持智能体接口（preload 未就绪）', 'error');
      return;
    }
    const requestId = 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const context = await gatherContext();
    bubble('user', text);
    el.input.value = '';
    updateContextChip('');
    setStreaming(requestId);
    answerEl = bubble('assistant', '思考中…');

    try {
      const r = await api.agentChat({
        requestId,
        sessionId: currentId || undefined,
        text,
        context
      });
      if (r && r.ok && r.sessionId && r.sessionId !== currentId) {
        currentId = r.sessionId;
        refreshSessions();
      } else if (!r || !r.ok) {
        if (answerEl) answerEl.textContent = '发送失败：' + ((r && r.error) || '未知错误');
        finishStream();
      }
    } catch (e) {
      if (answerEl) answerEl.textContent = '发送失败：' + ((e && e.message) || String(e));
      finishStream();
    }
  }

  function onAgentEvent(ev) {
    if (!ev || !ev.requestId || ev.requestId !== streamingId) return;
    const target = answerEl;
    if (ev.type === 'status') {
      if (target) target.textContent = '思考中…';
    } else if (ev.type === 'delta') {
      if (target) {
        if (target.textContent === '思考中…') target.textContent = '';
        target.textContent += ev.text || '';
      }
      el.messages.scrollTop = el.messages.scrollHeight;
    } else if (ev.type === 'tool') {
      note((ev.ok ? '工具 ' : '工具失败 ') + (ev.name || '') + '：' +
        String(ev.detail || '').replace(/\s+/g, ' ').slice(0, 80), 'muted');
    } else if (ev.type === 'done') {
      const text = ev.text || '';
      htmlOf(text).then((html) => {
        if (target) {
          if (html) target.innerHTML = html;
          else target.textContent = text || '(空回答)';
        }
        finishStream();
        refreshSessions();
      });
    } else if (ev.type === 'error' || ev.type === 'cancelled') {
      if (target) {
        target.textContent = (ev.type === 'cancelled' ? '已取消。' : '错误：') + (ev.message || '');
      }
      finishStream();
    }
  }

  function fillConfig(c) {
    if (!c) return;
    cfg = c;
    el.baseInput.value = c.baseUrl || '';
    el.modelInput.value = c.model || '';
    el.keyInput.value = '';
    el.keyInput.placeholder = c.hasKey ? ('已保存：' + (c.keyPreview || '****') + '，留空不修改') : '留空表示不修改';
    el.pageChk.checked = !!c.includePage;
    el.presetSel.innerHTML = '';
    el.presetSel.appendChild(new Option('自定义…', ''));
    for (const p of c.presets || []) el.presetSel.appendChild(new Option(p.label, p.id));
    if (c.keyPlain) {
      el.status.textContent = '警告：系统不支持加密，密钥以明文保存在本机。';
      el.status.className = 'ag-config-status warn';
    } else {
      el.status.textContent = c.hasKey ? '密钥已加密保存在本机，界面不会显示明文。' : '';
      el.status.className = 'ag-config-status';
    }
  }

  function wire() {
    el.newBtn.addEventListener('click', () => {
      currentId = '';
      renderSessions();
      renderWelcome();
    });
    el.delBtn.addEventListener('click', async () => {
      if (!currentId || !api.agentSessionDelete) return;
      if (!window.confirm('删除当前对话？会话文件会移入回收站。')) return;
      const r = await api.agentSessionDelete(currentId);
      if (r && r.ok) {
        currentId = '';
        await refreshSessions();
        renderWelcome();
      } else {
        note('删除失败：' + ((r && r.error) || '未知错误'), 'error');
      }
    });
    el.sessionSel.addEventListener('change', () => loadChat(el.sessionSel.value));
    el.setBtn.addEventListener('click', () => el.config.classList.toggle('hidden'));
    el.presetSel.addEventListener('change', () => {
      const p = (cfg && cfg.presets || []).find((x) => x.id === el.presetSel.value);
      if (!p) return;
      el.baseInput.value = p.baseUrl;
      el.modelInput.value = p.model;
    });
    el.saveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = {
        baseUrl: el.baseInput.value,
        model: el.modelInput.value,
        includePage: el.pageChk.checked
      };
      if (el.keyInput.value) patch.apiKey = el.keyInput.value;
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.keyInput.value = '';
        el.status.textContent = '已保存。';
      } else {
        el.status.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.status.className = 'ag-config-status warn';
      }
    });
    el.testBtn.addEventListener('click', async () => {
      if (!api.agentTest) return;
      // 测试用表单当前值（含尚未保存的 key），不必先点保存；不落盘。
      const patch = {
        baseUrl: el.baseInput.value,
        model: el.modelInput.value,
        includePage: el.pageChk.checked
      };
      if (el.keyInput.value) patch.apiKey = el.keyInput.value;
      el.status.textContent = '正在连接…';
      const r = await api.agentTest(patch);
      if (r && r.ok) {
        el.status.textContent = '连接成功：' + (r.model || '') + ' / ' + (r.reply || '');
        el.status.className = 'ag-config-status ok';
      } else {
        el.status.textContent = '连接失败：' + ((r && r.error) || '未知错误');
        el.status.className = 'ag-config-status warn';
      }
    });
    el.contextClear.addEventListener('click', () => updateContextChip(''));
    el.sendBtn.addEventListener('click', send);
    el.stopBtn.addEventListener('click', () => {
      if (!streamingId || !api.agentStop) return;
      api.agentStop(streamingId);
    });
    el.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    });

    if (api.onAgentEvent) api.onAgentEvent(onAgentEvent);
    if (api.onAgentContextRequest) {
      api.onAgentContextRequest(async ({ token }) => {
        let ctx = {};
        if (window.mbAgentHost && window.mbAgentHost.getContext) {
          try { ctx = (await window.mbAgentHost.getContext()) || {}; } catch (_) { ctx = {}; }
        }
        if (pendingSelection) ctx.selection = pendingSelection;
        if (api.agentContextResponse) api.agentContextResponse(token, ctx);
      });
    }
    if (api.onAgentOpenTab) {
      api.onAgentOpenTab(({ url }) => {
        if (window.mbAgentHost && window.mbAgentHost.openTab) window.mbAgentHost.openTab(url);
      });
    }
  }

  /** 供 renderer.js 右键菜单调用：展开侧边栏、带上选区并直接提问。 */
  window.mbAgentAsk = function (selection, meta) {
    const text = String(selection || '').trim();
    if (!text) return;
    if (window.setSidebarCollapsed) window.setSidebarCollapsed(false);
    updateContextChip(text);
    el.input.value = '请解释下面这段网页文字：\n' + text.slice(0, 4000);
    const ctx = Object.assign({}, meta || {}, { selection: text });
    window.mbAgentPendingSelection = text;
    el.input.focus();
    // 带上来源信息，但让用户能先改问题再发送：这里只预填，不自动发。
    window.mbAgentPendingMeta = ctx;
  };

  buildDom();
  wire();
  renderWelcome();
  if (api.agentConfigGet) {
    api.agentConfigGet().then(fillConfig).catch(() => {});
  }
  refreshSessions();
})();
