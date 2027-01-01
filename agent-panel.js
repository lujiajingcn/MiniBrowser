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
  let selMenuText = ''; // 对话消息里当前选中的文本（浮动菜单的动作对象）
  let preparing = false; // 正在预读选中链接正文，尚未发出 agentChat 请求
  // 输入法组合状态：部分中文输入法在「候选词确认」那次 Enter 上并不设置
  // isComposing / keyCode 229，若当成发送会把正在输入的文字清空，
  // 表现就是「输入框没法正常输入内容」。用 composition 事件 + 极短宽限兜住。
  let composing = false;
  let lastCompositionEnd = 0;
  let answerEl = null;
  let reasoningWrap = null; // 当前回合的「思考过程」折叠块（流式 reasoning_content）
  let reasoningBody = null;
  const pendingApprovalCards = new Map(); // token -> 卡片状态，用于主进程回传/取消时同步 UI
  // 输入框默认提示：录音时临时换成「正在聆听…」，结束后还原。
  const INPUT_PLACEHOLDER = '提问…（Enter 发送，Shift+Enter 换行）\n鼠标双击弹出常用提问';
  // 语音输入状态（方案 A：发送键旁的麦克风）。
  // recording = 正在采集；busy = 正在转写；cfg = 语音识别配置的脱敏视图。
  const asr = { recording: false, busy: false, cfg: null, startedAt: 0, tickTimer: null, inherit: null };

  // 历史对话交互状态：多选模式、选中集合、重命名中的项、弹出的操作菜单
  let multiSelect = false;
  const selectedIds = new Set();
  let renamingId = '';
  let openMenu = null;

  // 网页端登录模式的对话内容：网页端不走模型接口，这里自己攒一份，
  // 好在结束后落到「历史对话」里（否则网页端聊完就没了）。
  let webMessages = [];

  // 网页端这一轮的收尾原因（hook / dom-idle / dom / timeout）：写进会话文件，
  // 下次出问题时能直接看出是「模型压根没输出工具块」还是「我们提前收尾了」。
  let webEndReason = '';
  // 网页端这一轮的原始响应负载（hook 抓到的 SSE 原文），交给主进程落盘排查。
  let webRaw = '';

  // 历史对话列表的收起/展开状态：记住在 localStorage，下次启动保持上次的形态。
  const HISTORY_COLLAPSE_KEY = 'mb_agent_history_collapsed';
  let historyCollapsed = false;

  // 网页端模式的工具调用轮数上限（与 API 模式的工具轮次上限对齐）。
  const WEB_MAX_ROUNDS = 25;

  // 常用提问：双击输入框弹出；支持在列表里删除、把当前输入加入列表。
  // 用户增删后存 localStorage，下次启动保持（没有存过时用默认两条）。
  const DEFAULT_QUICK_PROMPTS = [
    '总结当前页面中的内容',
    '当前页面中的重点有哪些'
  ];
  const QUICK_PROMPTS_KEY = 'mb_agent_quick_prompts';

  function loadQuickPrompts() {
    try {
      const raw = localStorage.getItem(QUICK_PROMPTS_KEY);
      if (raw == null) return DEFAULT_QUICK_PROMPTS.slice();
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return DEFAULT_QUICK_PROMPTS.slice();
      const out = [];
      for (const v of arr) {
        const text = String(v == null ? '' : v).trim();
        if (text && out.indexOf(text) < 0) out.push(text);
      }
      return out;
    } catch (_) {
      // 隐私模式或数据损坏：回退默认，不让面板启动失败。
      return DEFAULT_QUICK_PROMPTS.slice();
    }
  }

  function saveQuickPrompts() {
    try {
      localStorage.setItem(QUICK_PROMPTS_KEY, JSON.stringify(quickPrompts));
    } catch (_) { /* ignore */ }
  }

  let quickPrompts = loadQuickPrompts();

  const el = {};

  // 常用提问浮层：双击输入框时向上弹出，不占布局高度。
  let promptMenuEl = null;

  function hidePromptMenu() {
    if (promptMenuEl) promptMenuEl.classList.add('hidden');
  }

  function showPromptMenu() {
    if (!promptMenuEl) return;
    promptMenuEl.classList.remove('hidden');
    // 默认向上弹；输入框上方空间不足时翻到下方，避免被侧栏顶部裁掉。
    const host = promptMenuEl.parentElement;
    if (!host) return;
    const need = promptMenuEl.offsetHeight + 6;
    promptMenuEl.classList.toggle('ag-prompt-below', host.getBoundingClientRect().top < need);
  }

  function togglePromptMenu() {
    if (!promptMenuEl) return;
    if (!promptMenuEl.classList.contains('hidden')) { hidePromptMenu(); return; }
    showPromptMenu();
  }

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** 选中一条常用提问：写入输入框，光标放到末尾，等用户确认后发送。 */
  function fillPrompt(text) {
    el.input.value = text;
    syncSendState();
    hidePromptMenu();
    el.input.focus();
    if (typeof el.input.setSelectionRange === 'function') {
      el.input.setSelectionRange(text.length, text.length);
    }
  }

  /** 重画常用提问列表（增删后立即生效）。 */
  function renderPromptMenu() {
    if (!promptMenuEl) return;
    promptMenuEl.innerHTML = '';
    if (!quickPrompts.length) {
      promptMenuEl.appendChild(h('div', 'ag-prompt-empty',
        '暂无常用提问：输入内容后点输入框右侧的星标按钮添加'));
      return;
    }
    quickPrompts.forEach((text) => {
      const row = h('div', 'ag-prompt-row');
      const item = h('button', 'ag-prompt-item', text);
      item.type = 'button';
      item.title = text;
      item.setAttribute('role', 'option');
      // mousedown 阻止默认：否则输入框先失焦，菜单可能在 click 到达前就被「外部点击」收起。
      item.addEventListener('mousedown', (e) => e.preventDefault());
      item.addEventListener('click', () => fillPrompt(text));

      const del = h('button', 'ag-prompt-del');
      del.type = 'button';
      del.title = '删除这条常用提问';
      del.setAttribute('aria-label', '删除常用提问：' + text);
      del.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
        '<use href="#i-close"></use></svg>';
      del.addEventListener('mousedown', (e) => e.preventDefault());
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeQuickPrompt(text);
      });

      row.append(item, del);
      promptMenuEl.appendChild(row);
    });
  }

  function removeQuickPrompt(text) {
    const i = quickPrompts.indexOf(text);
    if (i < 0) return;
    quickPrompts.splice(i, 1);
    saveQuickPrompts();
    renderPromptMenu();
  }

  /** 把输入框当前内容加入常用提问；已存在时移到最前，不产生重复项。 */
  function addQuickPrompt() {
    const text = String(el.input.value || '').trim();
    if (!text) return;
    const i = quickPrompts.indexOf(text);
    if (i >= 0) quickPrompts.splice(i, 1);
    quickPrompts.unshift(text);
    saveQuickPrompts();
    renderPromptMenu();
    // 弹出列表，让用户看到刚加入的条目（输入框保留原内容，可继续编辑后发送）。
    showPromptMenu();
  }

  /**
   * 长说明默认折叠：正文收进 <details>，点「说明」才展开。
   * 设置面板里原本平铺着几段上百字的说明，折起来才看得清字段。
   */
  function noteBlock(text) {
    const wrap = h('details', 'ag-note-fold');
    wrap.append(h('summary', 'ag-note-fold-sum', '说明'));
    wrap.appendChild(h('p', 'ag-note muted', text));
    return wrap;
  }

  function buildDom() {
    body.innerHTML = '';
    const root = h('div', 'ag-root');
    body.appendChild(root);

    const toolbar = h('div', 'ag-toolbar');
    const newBtn = h('button', 'ag-btn');
    newBtn.title = '新建对话';
    newBtn.setAttribute('aria-label', '新建对话');
    newBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-plus"></use></svg>';
    const setBtn = h('button', 'ag-btn');
    setBtn.title = '智能体设置';
    setBtn.setAttribute('aria-label', '智能体设置');
    setBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-settings"></use></svg>';
    // 常驻状态标识：当前登录方式（API Key / 网页端），不用打开设置就能看到。
    const authBadge = h('span', 'ag-auth-badge apikey', 'API Key');
    authBadge.title = '当前登录方式：API Key（点齿轮打开设置）';
    toolbar.append(newBtn, setBtn, authBadge);
    root.appendChild(toolbar);

    // 历史会话列表（常驻可见）：替代原下拉框，每条显示标题 / 相对时间 / 摘要。
    const history = h('div', 'ag-history');
    const historyHead = h('div', 'ag-history-head');
    const historyCount = h('span', 'ag-history-count', '');
    // 右上角「收起/展开」按钮：只收起列表本身，标题栏始终留在原地。
    const historyToggle = h('button', 'ag-history-toggle');
    historyToggle.type = 'button';
    historyToggle.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-chevron-up"></use></svg>';
    const historyHeadRight = h('span', 'ag-history-head-right');
    historyHeadRight.append(historyCount, historyToggle);
    historyHead.append(h('span', '', '历史对话'), historyHeadRight);
    const historyList = h('div', 'ag-history-list');
    history.append(historyHead, historyList);
    root.appendChild(history);

    // 多选模式下的批量操作条（默认隐藏，紧跟在历史列表之后）
    const batchBar = h('div', 'ag-batch-bar hidden');
    [
      ['all', '全选'], ['pin', '置顶'], ['unpin', '取消置顶'],
      ['delete', '删除'], ['done', '完成']
    ].forEach(([act, label]) => {
      const b = h('button', 'ag-batch-btn' + (act === 'delete' ? ' danger' : ''), label);
      b.type = 'button';
      b.dataset.act = act;
      batchBar.appendChild(b);
    });
    el.batchBar = batchBar;
    root.appendChild(batchBar);

    // ---------- 智能体设置：独立弹窗 ----------
    // 原先把 30 多项设置平铺在侧栏里，一条长滚动看不到全貌。
    // 现在搬到独立弹窗：左侧分类导航，右侧只显示当前分类的字段；
    // 每个分类自己保存，导航项上直接写出当前状态摘要。
    const dlgMask = h('div', 'ag-dlg-mask hidden');
    const dlg = h('div', 'ag-dlg');
    const dlgHead = h('div', 'ag-dlg-head');
    const dlgTitleBox = h('div', 'ag-dlg-titlebox');
    dlgTitleBox.append(h('strong', 'ag-dlg-title', '智能体设置'),
      h('span', 'ag-dlg-sub', '各分类独立保存'));
    const dlgClose = h('button', 'ag-dlg-close');
    dlgClose.type = 'button';
    dlgClose.title = '关闭设置';
    dlgClose.setAttribute('aria-label', '关闭设置');
    dlgClose.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-close"></use></svg>';
    dlgHead.append(dlgTitleBox, dlgClose);
    const dlgMain = h('div', 'ag-dlg-main');
    const dlgNav = h('nav', 'ag-dlg-nav');
    dlgNav.setAttribute('aria-label', '设置分类');
    const dlgPanes = h('div', 'ag-dlg-panes');
    dlgMain.append(dlgNav, dlgPanes);
    dlg.append(dlgHead, dlgMain);
    dlgMask.appendChild(dlg);
    // 弹窗挂在 body 上（不在 .ag-root 里），.hidden 的作用域规则要单独给一条。
    const oldMask = document.querySelector('.ag-dlg-mask');
    if (oldMask) oldMask.remove();
    document.body.appendChild(dlgMask);

    // 分类导航：左侧一项对应右侧一个详情区。
    const DLG_CATS = [
      ['model', '模型接口', '登录方式、接口地址、模型与密钥'],
      ['prompt', '角色与技能', '角色、技能与委派（仅 API Key 模式生效）'],
      ['perm', '权限与隐私', '权限模式、免确认工具、视觉输入与知识库'],
      ['web', '网页交互', '智能体在网页里能做什么'],
      ['asr', '语音识别', '麦克风语音输入用的识别服务'],
      ['ext', '扩展', 'MCP server 与工作区']
    ];
    const dlgNavItems = {};
    const dlgPaneBodies = {};
    for (const [catId, catLabel, catDesc] of DLG_CATS) {
      const item = h('button', 'ag-dlg-nav-item');
      item.type = 'button';
      item.dataset.cat = catId;
      item.append(h('span', 'ag-dlg-nav-title', catLabel), h('span', 'ag-dlg-nav-sum', ''));
      dlgNav.appendChild(item);
      dlgNavItems[catId] = { btn: item, sum: item.querySelector('.ag-dlg-nav-sum') };
      const pane = h('section', 'ag-dlg-pane');
      pane.dataset.cat = catId;
      const paneHead = h('div', 'ag-dlg-pane-head');
      paneHead.append(h('h3', 'ag-dlg-pane-title', catLabel),
        h('span', 'ag-dlg-pane-sub', catDesc));
      const paneBody = h('div', 'ag-dlg-pane-body');
      pane.append(paneHead, paneBody);
      dlgPanes.appendChild(pane);
      dlgPaneBodies[catId] = paneBody;
    }
    const paneModel = dlgPaneBodies.model;
    const panePrompt = dlgPaneBodies.prompt;
    const panePerm = dlgPaneBodies.perm;
    const paneWeb = dlgPaneBodies.web;
    const paneAsr = dlgPaneBodies.asr;
    const paneExt = dlgPaneBodies.ext;

    // 登录方式：1) API Key（默认）  2) 网页端登录
    const modeRow = h('label', 'ag-row ag-mode-row');
    modeRow.append(h('span', 'ag-label', '登录方式'));
    const modeSel = h('select', 'ag-input ag-mode-select');
    modeSel.title = '智能体接入方式：API Key 或网页端登录';
    modeSel.setAttribute('aria-label', '登录方式');
    modeSel.appendChild(new Option('API Key', 'apikey'));
    modeSel.appendChild(new Option('网页端登录', 'web'));
    modeRow.appendChild(modeSel);
    paneModel.appendChild(modeRow);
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
    // 密钥状态常驻行：与下面的 status 拆成两个节点，
    // 「保存 / 测试连接」的提示不会再把「是否已配置密钥」冲掉。
    const keyStatus = h('div', 'ag-key-status', '');
    const pageRow = h('label', 'ag-check');
    const pageChk = h('input');
    pageChk.type = 'checkbox';
    pageRow.append(pageChk, h('span', '', '允许附带当前页正文（内容会发给模型）'));
    const titleRow = h('label', 'ag-check');
    const titleChk = h('input');
    titleChk.type = 'checkbox';
    titleRow.append(titleChk, h('span', '', '自动生成会话标题（会额外调用一次模型）'));
    const status = h('div', 'ag-config-status', '');
    const actions = h('div', 'ag-config-actions');
    const saveBtn = h('button', 'ag-btn primary', '保存');
    const testBtn = h('button', 'ag-btn', '测试连接');
    // 清除密钥：表单留空只会「不修改」，删掉已保存的密钥必须有一个显式入口。
    const keyClearBtn = h('button', 'ag-btn danger', '清除密钥');
    keyClearBtn.type = 'button';
    keyClearBtn.title = '删除本机保存的 API key（不可恢复，之后需要重新填写）';
    actions.append(saveBtn, testBtn, keyClearBtn);
    // 原来的「高级」折叠区拆进 4 个分类（角色技能 / 权限隐私 / 网页交互 / 扩展），
    // 每个分类自己保存，不再共用一个「保存高级设置」。
    const advancedScopeNote = h('div', 'ag-note muted', '');
    const advancedStatus = h('div', 'ag-config-status', '');

    const roleRow = h('div', 'ag-row');
    roleRow.append(h('span', 'ag-label', '角色'));
    const roleSel = h('select', 'ag-input');
    roleRow.appendChild(roleSel);

    const roleNameRow = h('div', 'ag-row');
    roleNameRow.append(h('span', 'ag-label', '新角色名'));
    const roleNameInput = h('input', 'ag-input');
    roleNameInput.placeholder = '如：代码审查员';
    roleNameRow.appendChild(roleNameInput);
    const rolePromptInput = h('textarea', 'ag-input');
    rolePromptInput.rows = 2;
    rolePromptInput.placeholder = '角色系统提示词（该角色回答问题时的身份与工作方法）';
    const roleBtns = h('div', 'ag-config-actions');
    const roleAddBtn = h('button', 'ag-btn-mini', '添加角色');
    const roleDelBtn = h('button', 'ag-btn-mini danger', '删除所选');
    roleBtns.append(roleAddBtn, roleDelBtn);

    const skillHead = h('div', 'ag-subhead', '技能');
    const skillNote = noteBlock('勾选后启用；系统提示只列索引，模型需要时调用 load_skill 加载正文。');
    const skillList = h('div', 'ag-skill-list');

    const delegateRow = h('label', 'ag-check');
    const delegateChk = h('input');
    delegateChk.type = 'checkbox';
    delegateRow.append(delegateChk,
      h('span', '', '允许委派子任务给其他角色（会额外调用模型，每次最多 3 次）'));

    // 个人知识库隐私开关：关闭后不下发 kb_search / kb_read，提示词也不提知识库
    const kbRow = h('label', 'ag-check');
    kbRow.title = '关闭后智能体看不到也调用不了个人知识库工具（kb_search / kb_read）';
    const kbChk = h('input');
    kbChk.type = 'checkbox';
    kbRow.append(kbChk,
      h('span', '', '允许智能体读取个人知识库（kb_search / kb_read，只读；匹配到的收藏/笔记片段会发给模型）'));

    // P1：权限模式 / 始终允许工具 / 视觉输入 / 网页交互白名单模式
    const permRow = h('div', 'ag-row');
    permRow.append(h('span', 'ag-label', '权限模式'));
    const permSel = h('select', 'ag-input');
    permSel.title = '副作用工具的确认策略';
    [['ask', '询问（副作用工具逐个确认）'], ['auto', '自动（全部直接执行）'], ['readonly', '只读（禁止副作用工具）']]
      .forEach(([v, label]) => permSel.appendChild(new Option(label, v)));
    permRow.appendChild(permSel);

    const allowedRow = h('div', 'ag-row');
    allowedRow.append(h('span', 'ag-label', '始终允许'));
    const allowedInput = h('input', 'ag-input');
    allowedInput.placeholder = '免确认的工具名，逗号分隔：write_file,capture_window';
    allowedRow.appendChild(allowedInput);

    const visionRow = h('div', 'ag-row');
    visionRow.append(h('span', 'ag-label', '视觉输入'));
    const visionSel = h('select', 'ag-input');
    visionSel.title = '是否把截图/图片回传给模型';
    [['auto', '自动（按模型名判断）'], ['on', '开启（模型支持看图）'], ['off', '关闭（只返回图片路径）']]
      .forEach(([v, label]) => visionSel.appendChild(new Option(label, v)));
    visionRow.appendChild(visionSel);

    const webModeRow = h('div', 'ag-row');
    webModeRow.append(h('span', 'ag-label', '网页交互'));
    const webModeSel = h('select', 'ag-input');
    webModeSel.title = 'web_interact 的域名策略';
    [['open', '开放（不校验域名）'], ['allowlist', '白名单（仅允许配置的域名）']]
      .forEach(([v, label]) => webModeSel.appendChild(new Option(label, v)));
    webModeRow.appendChild(webModeSel);

    const webDomainsRow = h('div', 'ag-row');
    webDomainsRow.append(h('span', 'ag-label', '交互域名'));
    const webDomainsInput = h('input', 'ag-input');
    webDomainsInput.placeholder = 'allowlist 模式生效：weibo.com, *.weibo.com';
    webDomainsRow.appendChild(webDomainsInput);

    const webInteractNote = noteBlock(
      '默认 open 模式——智能体生成的代码会在当前网页直接执行（含 fetch / 点击 / 存储），无确认；' +
      '切成 allowlist 后需命中下方「交互域名」白名单才允许执行。');

    const mcpHead = h('div', 'ag-subhead', 'MCP server');
    const mcpNote = noteBlock('stdio，JSON 数组；修改后保存会自动重连，已配置的 env/cwd 会保留。');
    const mcpInput = h('textarea', 'ag-input ag-code');
    mcpInput.rows = 3;
    mcpInput.spellcheck = false;
    mcpInput.placeholder = '[{"id":"fs","command":"node","args":["mcp-server.js"],"enabled":true}]';
    const mcpStatus = h('div', 'ag-config-status', '');
    const mcpSyncBtn = h('button', 'ag-btn-mini', '重连 MCP');

    const workspaceHead = h('div', 'ag-subhead', '工作区');
    const workspaceNote = noteBlock('文件工具只能访问这个目录。');
    const workspacePath = h('div', 'ag-workspace-path', '');

    // 每个分类一个保存入口：改哪类就点哪类的保存，互不牵连。
    const advancedActions = h('div', 'ag-config-actions');
    const advancedSaveBtn = h('button', 'ag-btn-mini', '保存扩展设置');
    advancedActions.append(advancedSaveBtn);

    const promptActions = h('div', 'ag-config-actions');
    const promptSaveBtn = h('button', 'ag-btn primary', '保存角色与技能');
    promptActions.append(promptSaveBtn);
    const promptStatus = h('div', 'ag-config-status', '');
    const promptScopeNote = h('div', 'ag-note muted', '');

    const permActions = h('div', 'ag-config-actions');
    const permSaveBtn = h('button', 'ag-btn primary', '保存权限与隐私');
    permActions.append(permSaveBtn);
    const permStatus = h('div', 'ag-config-status', '');

    const webInteractActions = h('div', 'ag-config-actions');
    const webInteractSaveBtn = h('button', 'ag-btn primary', '保存网页交互');
    webInteractActions.append(webInteractSaveBtn);
    const webInteractStatus = h('div', 'ag-config-status', '');

    // 角色 / 技能 / 委派只在 API Key 模式生效：用 fieldset 包起来，
    // 网页端模式下整体 disabled（原生禁用内部控件），CSS 里同步置灰。
    const promptSettings = h('fieldset', 'ag-prompt-settings');
    promptSettings.append(roleRow, roleNameRow, rolePromptInput, roleBtns,
      skillHead, skillNote, skillList, delegateRow);

    // 语音识别：独立的识别服务（接口 / 模型 / 协议 / 密钥），与智能体的模型接口无关。
    const asrHead = h('div', 'ag-subhead', '识别服务');
    const asrEnableRow = h('label', 'ag-check');
    const asrEnableChk = h('input');
    asrEnableChk.type = 'checkbox';
    asrEnableRow.append(asrEnableChk,
      h('span', '', '启用语音输入（录音会在停止后整段发到所配置的识别服务）'));
    const asrInheritRow = h('label', 'ag-check');
    const asrInheritChk = h('input');
    asrInheritChk.type = 'checkbox';
    asrInheritRow.append(asrInheritChk,
      h('span', '', '复用智能体的接口与 API key（同一把密钥同时用于对话和语音识别）'));
    const asrInheritHint = h('div', 'ag-note muted', '');
    const asrPresetRow = h('div', 'ag-row');
    asrPresetRow.append(h('span', 'ag-label', '服务商'));
    const asrPresetSel = h('select', 'ag-input');
    asrPresetRow.appendChild(asrPresetSel);
    const asrBaseRow = h('label', 'ag-row');
    asrBaseRow.append(h('span', 'ag-label', '接口地址'));
    const asrBaseInput = h('input', 'ag-input');
    asrBaseInput.type = 'text';
    asrBaseInput.spellcheck = false;
    asrBaseInput.placeholder = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    asrBaseRow.appendChild(asrBaseInput);
    const asrModelRow = h('label', 'ag-row');
    asrModelRow.append(h('span', 'ag-label', '模型'));
    const asrModelInput = h('input', 'ag-input');
    asrModelInput.type = 'text';
    asrModelInput.spellcheck = false;
    asrModelInput.placeholder = 'qwen3-asr-flash';
    asrModelRow.appendChild(asrModelInput);
    const asrModeRow = h('div', 'ag-row');
    asrModeRow.append(h('span', 'ag-label', '协议'));
    const asrModeSel = h('select', 'ag-input');
    asrModeSel.title = '识别服务的接口形态：OpenAI 兼容的 /audio/transcriptions，或 Qwen 兼容的 /chat/completions';
    [['openai', 'OpenAI 兼容'], ['qwen', 'Qwen 兼容'], ['deepseek', 'DeepSeek 官方']].forEach((pair) => {
      asrModeSel.appendChild(new Option(pair[1], pair[0]));
    });
    asrModeRow.appendChild(asrModeSel);
    const asrKeyRow = h('label', 'ag-row');
    asrKeyRow.append(h('span', 'ag-label', 'API key'));
    const asrKeyInput = h('input', 'ag-input');
    asrKeyInput.type = 'password';
    asrKeyInput.autocomplete = 'off';
    asrKeyInput.placeholder = '留空表示不修改';
    asrKeyRow.appendChild(asrKeyInput);
    const asrKeyStatus = h('div', 'ag-key-status', '');
    const asrLangRow = h('div', 'ag-row');
    asrLangRow.append(h('span', 'ag-label', '语言'));
    const asrLangSel = h('select', 'ag-input');
    [['zh', '中文'], ['en', '英文'], ['ja', '日文'], ['ko', '韩文'], ['auto', '自动']].forEach((pair) => {
      asrLangSel.appendChild(new Option(pair[1], pair[0]));
    });
    asrLangRow.appendChild(asrLangSel);
    const asrActions = h('div', 'ag-config-actions');
    const asrSaveBtn = h('button', 'ag-btn primary', '保存语音设置');
    const asrTestBtn = h('button', 'ag-btn', '测试识别');
    const asrClearKeyBtn = h('button', 'ag-btn danger', '清除密钥');
    asrActions.append(asrSaveBtn, asrTestBtn, asrClearKeyBtn);
    const asrStatus = h('div', 'ag-config-status', '');
    const asrNote = noteBlock(
      '默认复用智能体那把 API key：DeepSeek / OpenAI / 硅基流动 / 百炼都自带语音识别，' +
      '不需要再填一遍密钥；服务商不支持时再单独填。麦克风只在按下时采集，' +
      '停止后整段音频才发往识别服务；识别结果只填进输入框，发送与否仍由你决定。');
    // 分类内的字段分布：右侧详情区一次只显示当前分类的字段。
    panePrompt.append(promptScopeNote, promptSettings, promptActions, promptStatus);
    panePerm.append(permRow, allowedRow, visionRow, kbRow, permActions, permStatus);
    paneWeb.append(webModeRow, webDomainsRow, webInteractNote,
      webInteractActions, webInteractStatus);
    paneAsr.append(asrHead, asrEnableRow, asrInheritRow, asrInheritHint,
      asrPresetRow, asrBaseRow, asrModelRow, asrModeRow,
      asrKeyRow, asrKeyStatus, asrLangRow, asrActions, asrStatus, asrNote);
    paneExt.append(advancedScopeNote, mcpHead, mcpNote, mcpInput, mcpStatus, mcpSyncBtn,
      workspaceHead, workspaceNote, workspacePath, advancedActions, advancedStatus);

    // API Key 模式：内容与原来完全一致。
    const apiPane = h('div', 'ag-pane');
    apiPane.append(presetRow, baseRow, modelRow, keyRow, keyStatus, pageRow, titleRow, status, actions);
    paneModel.appendChild(apiPane);

    // 网页端登录模式：选择服务商 → 打开网页登录 → 检测登录状态。
    const webPane = h('div', 'ag-pane hidden');
    const providerRow = h('label', 'ag-row');
    providerRow.append(h('span', 'ag-label', '服务商'));
    const providerSel = h('select', 'ag-input');
    providerSel.title = '选择网页端登录的服务商';
    providerSel.setAttribute('aria-label', '服务商');
    const webProviders = (window.MBWebProviders && window.MBWebProviders.listProviders) 
      ? window.MBWebProviders.listProviders() : [];
    for (const p of webProviders) providerSel.appendChild(new Option(p.label, p.id));
    providerRow.appendChild(providerSel);
    const webPageRow = h('label', 'ag-check');
    const webPageChk = h('input');
    webPageChk.type = 'checkbox';
    webPageRow.append(webPageChk, h('span', '', '附带当前页正文（内容会发给网页端）'));
    const webStatus = h('div', 'ag-config-status', '');
    const webActions = h('div', 'ag-config-actions');
    const webLoginBtn = h('button', 'ag-btn primary', '打开网页登录');
    const webProbeBtn = h('button', 'ag-btn', '检测登录状态');
    const webLogoutBtn = h('button', 'ag-btn', '退出登录');
    webActions.append(webLoginBtn, webProbeBtn, webLogoutBtn);
    const webHint = noteBlock(
      '网页端登录：先用浏览器登录该服务商的网页版，智能体直接复用这个登录态对话，不用 API key。' +
      '网页端模式由网页自身回答：角色 / 技能 / 委派不生效；MCP 与工作区仍然可用（见「扩展」分类）。');
    webPane.append(providerRow, webPageRow, webActions, webStatus, webHint);
    paneModel.appendChild(webPane);

    const context = h('div', 'ag-context hidden');
    const contextText = h('span', 'ag-context-text', '');
    const contextClear = h('button', 'ag-btn-mini', '清除');
    context.append(contextText, contextClear);
    root.appendChild(context);

    // P1：任务清单（todo_write 工具驱动）与 token 用量展示。
    const todoPanel = h('div', 'ag-todo hidden');
    root.appendChild(todoPanel);
    const usageLine = h('div', 'ag-usage hidden', '');
    root.appendChild(usageLine);

    const messages = h('div', 'ag-messages');
    root.appendChild(messages);

    // 对话消息内选中文本后的浮动菜单（复制 / 添加到对话 / 收藏）。
    // 挂到 body 并用 fixed 定位：不依赖 root 的 position，避免影响其它子元素。
    const selMenu = h('div', 'ag-sel-menu hidden');
    const selCopy = h('button', 'ag-sel-item', '复制');
    selCopy.type = 'button';
    const selAdd = h('button', 'ag-sel-item', '添加到对话');
    selAdd.type = 'button';
    const selFav = h('button', 'ag-sel-item', '收藏');
    selFav.type = 'button';
    selFav.title = '收藏到文字收藏（独立保存，删除对话不会删除）';
    selMenu.append(selCopy, selAdd, selFav);
    body.appendChild(selMenu);
    const selToast = h('div', 'ag-sel-toast hidden', '');
    body.appendChild(selToast);

    const composer = h('div', 'ag-composer');
    const input = h('textarea', 'ag-input');
    input.rows = 3;
    input.placeholder = INPUT_PLACEHOLDER;
    input.spellcheck = false;
    // 发送/停止按钮浮在输入框右下角，和常见聊天框一致；图标按钮不占额外一行。
    const inputWrap = h('div', 'ag-input-wrap');
    // 常用提问：平时不占布局，双击输入框时在输入框上方弹出。
    const promptMenu = h('div', 'ag-prompt-menu hidden');
    promptMenu.setAttribute('role', 'listbox');
    promptMenu.setAttribute('aria-label', '常用提问');
    promptMenuEl = promptMenu;
    renderPromptMenu();
    const cActions = h('div', 'ag-composer-actions');
    // 输入框有内容时出现在发送按钮左侧：把当前提问存为常用提问。
    // 用星标而不是加号：聊天输入区的加号是附件/上传的通用符号，容易误认。
    const addPromptBtn = h('button', 'ag-add-prompt-btn hidden');
    addPromptBtn.type = 'button';
    addPromptBtn.title = '存为常用提问';
    addPromptBtn.setAttribute('aria-label', '存为常用提问');
    addPromptBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-star"></use></svg>';
    // 语音输入：麦克风与发送键并排。点一下开始录，再点一下停止并转写，
    // 识别结果填进输入框——发送与否仍由用户决定（不改智能体的权限模型）。
    const micBtn = h('button', 'ag-mic-btn');
    micBtn.type = 'button';
    micBtn.title = '语音输入';
    micBtn.setAttribute('aria-label', '语音输入');
    micBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-mic"></use></svg>';
    const sendBtn = h('button', 'ag-send-btn primary');
    sendBtn.type = 'button';
    sendBtn.title = '发送';
    sendBtn.setAttribute('aria-label', '发送');
    sendBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-send"></use></svg>';
    const stopBtn = h('button', 'ag-stop-btn hidden');
    stopBtn.type = 'button';
    stopBtn.title = '停止生成';
    stopBtn.setAttribute('aria-label', '停止生成');
    stopBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-stop"></use></svg>';
    cActions.append(addPromptBtn, micBtn, sendBtn, stopBtn);
    // 录音态浮层：音量条 + 计时，浮在输入框上方，不占布局、不写进输入框内容。
    const asrLive = h('div', 'ag-asr-live hidden');
    const asrLevelBar = h('div', 'ag-asr-level');
    const asrLevelFill = h('i');
    asrLevelBar.appendChild(asrLevelFill);
    const asrLiveText = h('span', 'ag-asr-live-text', '');
    asrLive.append(asrLevelBar, asrLiveText);
    inputWrap.append(input, cActions, promptMenu, asrLive);
    composer.append(inputWrap);
    root.appendChild(composer);

    Object.assign(el, {
      toolbar, newBtn, setBtn, authBadge, history, historyHead, historyCount, historyList,
      historyToggle, historyHeadRight,
      dlgMask, dlg, dlgHead, dlgClose, dlgNav, dlgPanes, dlgNavItems, dlgPaneBodies,
      modeSel, apiPane, webPane, providerSel, webPageChk, webStatus,
      webLoginBtn, webProbeBtn, webLogoutBtn,
      presetSel, baseInput, modelInput, keyInput, keyStatus, keyClearBtn, pageChk, titleChk, status, saveBtn, testBtn,
      advancedScopeNote, advancedSaveBtn, advancedStatus,
      promptActions, promptSaveBtn, promptStatus, promptScopeNote,
      permActions, permSaveBtn, permStatus,
      webInteractActions, webInteractSaveBtn, webInteractStatus,
      promptSettings,
      roleSel, roleNameInput, rolePromptInput, roleAddBtn, roleDelBtn,
      skillList, delegateChk, kbChk, webInteractNote, mcpInput, mcpStatus, mcpSyncBtn, workspacePath,
      permSel, allowedInput, visionSel, webModeSel, webDomainsInput,
      todoPanel, usageLine,
      context, contextText, contextClear,
      messages, promptMenu, input, addPromptBtn, sendBtn, stopBtn,
      micBtn, asrLive, asrLevelFill, asrLiveText,
      asrEnableChk, asrInheritChk, asrInheritHint, asrPresetSel, asrBaseInput, asrModelInput, asrKeyInput,
      asrKeyStatus, asrLangSel, asrModeSel, asrSaveBtn, asrTestBtn, asrClearKeyBtn, asrStatus,
      selMenu, selCopy, selAdd, selFav, selToast
    });
  }

  /** 渲染任务清单（todo_write 工具）：完成/进行中/待办三种状态 + 计数。 */
  function renderTodos(list) {
    if (!el.todoPanel) return;
    const items = Array.isArray(list) ? list : [];
    el.todoPanel.innerHTML = '';
    if (!items.length) {
      el.todoPanel.classList.add('hidden');
      return;
    }
    const done = items.filter((t) => t && t.status === 'completed').length;
    el.todoPanel.appendChild(h('div', 'ag-todo-head', '任务清单 · ' + done + '/' + items.length));
    for (const t of items) {
      const status = t && (t.status === 'completed' || t.status === 'in_progress') ? t.status : 'pending';
      const row = h('div', 'ag-todo-item ' + status);
      const mark = status === 'completed' ? '✓' : (status === 'in_progress' ? '◐' : '○');
      row.append(h('span', 'ag-todo-mark', mark), h('span', 'ag-todo-text', String((t && t.content) || '')));
      el.todoPanel.appendChild(row);
    }
    el.todoPanel.classList.remove('hidden');
  }

  /** 展示会话累计 token 用量（来自主进程 usage 事件 / 会话落盘）。 */
  function renderUsage(u) {
    if (!el.usageLine) return;
    if (!u || typeof u !== 'object' || !(Number(u.totalTokens) > 0)) {
      el.usageLine.classList.add('hidden');
      el.usageLine.textContent = '';
      return;
    }
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    el.usageLine.textContent = '本会话累计 tokens：输入 ' + fmt(u.promptTokens) +
      ' / 输出 ' + fmt(u.completionTokens) + ' / 合计 ' + fmt(u.totalTokens) +
      (u.calls ? '（' + u.calls + ' 次调用）' : '');
    el.usageLine.classList.remove('hidden');
  }

  function appendReasoning(text) {
    const chunk = String(text || '');
    if (!chunk) return;
    if (!reasoningWrap) {
      reasoningWrap = h('details', 'ag-reasoning');
      const sum = h('summary', 'ag-reasoning-sum', '思考过程');
      reasoningBody = h('pre', 'ag-reasoning-body', '');
      reasoningWrap.append(sum, reasoningBody);
      const ansWrap = answerEl && answerEl.closest ? answerEl.closest('.ag-msg') : null;
      if (ansWrap && ansWrap.parentNode) ansWrap.parentNode.insertBefore(reasoningWrap, ansWrap);
      else el.messages.appendChild(reasoningWrap);
    }
    reasoningBody.textContent += chunk;
    el.messages.scrollTop = el.messages.scrollHeight;
  }

  function note(text, kind, container) {
    const target = container || el.messages;
    const n = h('div', 'ag-note' + (kind ? ' ' + kind : ''), text);
    target.appendChild(n);
    if (target === el.messages) target.scrollTop = target.scrollHeight;
    return n;
  }

  // ---------- 对话里的产物入口 ----------
  // 只有「会生成文件」的工具结果才在对话里列为产物；名单与提取规则由 artifact-tools.js
  // 统一提供（index.html 在本脚本之前加载，挂到 window.MBArtifactTools）。
  const artifactToolsApi = (typeof window !== 'undefined' && window.MBArtifactTools) || null;

  function artifactPathOf(name, content) {
    if (!artifactToolsApi) return '';
    let result = null;
    try { result = JSON.parse(String(content || '')); } catch (_) { return ''; }
    return artifactToolsApi.artifactPathOf(name, result);
  }

  function baseNameOf(p) {
    const s = String(p || '').replace(/\\/g, '/');
    return s.slice(s.lastIndexOf('/') + 1) || s;
  }

  function openArtifact(rawPath) {
    const ui = window.mbAgentArtifactsUI;
    if (ui && typeof ui.showArtifact === 'function') ui.showArtifact(rawPath);
    else note('产物面板尚未就绪，无法打开：' + rawPath, 'muted');
  }

  function shortSummary(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  /** 实时 tool 事件 → 折叠卡片数据。 */
  function toolInfoFromEvent(ev) {
    const ok = !!ev.ok;
    const detail = String(ev.detail || '').replace(/\s+/g, ' ').trim();
    return {
      name: String(ev.name || ''),
      ok,
      summary: detail || (ok ? '已执行' : '执行失败'),
      full: String(ev.fullDetail || ev.detail || '').trim() || (ok ? '已执行' : '执行失败'),
      actionTitle: String(ev.actionTitle || ''),
      actionDetail: String(ev.actionDetail || ''),
      artifact: ok && ev.artifact ? String(ev.artifact) : ''
    };
  }

  /** 历史会话里的 tool 消息 → 折叠卡片数据（解析落盘的完整结果）。 */
  function toolInfoFromMessage(m) {
    const name = String(m.name || '');
    const content = String(m.content || '');
    let result = null;
    try { result = JSON.parse(content); } catch (_) { /* 非 JSON：原样展示 */ }
    let ok = true;
    let full = '';
    let actionTitle = '';
    let actionDetail = '';
    if (result && typeof result === 'object') {
      ok = result.ok !== false;
      if (!ok) {
        full = String(result.error || '执行失败');
      } else {
        const cand = result.note || result.opened ||
          (typeof result.text === 'string' ? result.text : '') ||
          (name === 'read_current_page' ? (result.pageText || result.selection || '') : '') ||
          result.path || result.file || result.selection || '';
        full = String(cand || '已执行');
      }
      actionTitle = String(result.actionTitle || '');
      actionDetail = String(result.actionDetail || '');
    } else {
      full = content || '已执行';
    }
    full = full.slice(0, 4000);
    return {
      name,
      ok,
      summary: shortSummary(full) || (ok ? '已执行' : '执行失败'),
      full,
      actionTitle,
      actionDetail,
      artifact: artifactPathOf(name, content)
    };
  }

  /**
   * 对话里的一条工具调用/执行结果：默认只显示一行摘要，点击展开查看
   * 调用动作与完整结果；产物工具保留右侧一键打开入口。
   */
  function toolItem(info, container) {
    const target = container || el.messages;
    const item = h('div', 'ag-tool-item' + (info.ok ? '' : ' failed'));
    item.dataset.tool = info.name || '';
    const line = h('div', 'ag-tool-line');
    const head = h('button', 'ag-tool-head ag-note');
    head.type = 'button';
    head.setAttribute('aria-expanded', 'false');
    head.title = '点击展开/折叠工具详情';
    const chevron = h('span', 'ag-tool-chevron');
    chevron.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-chevron-down"></use></svg>';
    const status = h('span', 'ag-tool-status');
    const nameEl = h('span', 'ag-tool-name', info.name || '工具');
    const summaryEl = h('span', 'ag-tool-summary', info.summary || (info.ok ? '已执行' : '执行失败'));
    head.append(chevron, status, nameEl, summaryEl);
    line.appendChild(head);
    if (info.artifact) {
      const artBtn = h('button', 'ag-artifact-link ag-tool-artifact');
      artBtn.type = 'button';
      artBtn.title = (info.name ? info.name + ' · ' : '') + info.artifact +
        '\n点击在右侧产物面板查看';
      artBtn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
        '<use href="#i-artifacts"></use></svg><span></span>';
      const label = artBtn.querySelector('span');
      if (label) label.textContent = baseNameOf(info.artifact) || '未命名产物';
      artBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openArtifact(info.artifact);
      });
      line.appendChild(artBtn);
    }
    const detail = h('div', 'ag-tool-detail hidden');
    detail.appendChild(h('div', 'ag-tool-meta',
      '工具：' + (info.name || '') + ' · ' + (info.ok ? '执行成功' : '执行失败')));
    if (info.actionDetail || (info.actionTitle && info.actionTitle.indexOf('执行工具：') !== 0)) {
      const action = [info.actionTitle, info.actionDetail].filter(Boolean).join(' — ');
      detail.appendChild(h('div', 'ag-tool-meta', '动作：' + action));
    }
    if (info.artifact) {
      detail.appendChild(h('div', 'ag-tool-meta', '产物：' + info.artifact));
    }
    detail.appendChild(h('div', 'ag-tool-detail-label', '执行结果'));
    detail.appendChild(h('pre', 'ag-tool-result', info.full || info.summary || ''));
    const setExpanded = (expanded) => {
      head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      item.classList.toggle('expanded', expanded);
      detail.classList.toggle('hidden', !expanded);
      if (expanded && target === el.messages) target.scrollTop = target.scrollHeight;
    };
    head.addEventListener('click', () => setExpanded(detail.classList.contains('hidden')));
    item.append(line, detail);
    target.appendChild(item);
    if (target === el.messages) target.scrollTop = target.scrollHeight;
    return item;
  }

  /** 危险工具确认卡片：显示要执行的动作，提供允许/拒绝两个按钮。 */
  function approvalCard(ev) {
    const wrap = h('div', 'ag-approval');
    const title = h('div', 'ag-approval-title', '需要确认：' + (ev.title || ev.name || '工具调用'));
    const detail = h('div', 'ag-approval-detail', String(ev.detail || ev.name || ''));
    const actions = h('div', 'ag-approval-actions');
    const allowBtn = h('button', 'ag-btn primary', '允许本次任务');
    const denyBtn = h('button', 'ag-btn', '拒绝');
    allowBtn.type = 'button';
    denyBtn.type = 'button';
    actions.append(allowBtn, denyBtn);
    const hint = h('div', 'ag-approval-hint',
      '允许后，本次任务后续的工具调用会直接连续执行，不再逐次确认；可随时点「停止」中断。');
    wrap.append(title, detail, hint, actions);
    el.messages.appendChild(wrap);
    el.messages.scrollTop = el.messages.scrollHeight;

    // 两个标志必须分开，缺一不可：
    //   answered —— 用户点过按钮，只允许回传一次（防重复 IPC）；
    //   closed   —— 卡片已有最终结论，之后的更新一律忽略。
    // 以前只有一个 settled，用户一点「允许」就置位，主进程回传的
    // approval-result 和本轮结束时 finishStream 的收尾都被它挡掉，
    // 卡片永远停在「已允许，正在执行…」，看上去就像卡在写文件。
    let answered = false;
    let closed = false;
    const show = (label) => {
      allowBtn.disabled = true;
      denyBtn.disabled = true;
      actions.textContent = label;
    };
    const answer = (approved, label) => {
      if (answered || closed) return;
      answered = true;
      show(label);
      if (api.agentApprovalResponse) api.agentApprovalResponse(ev.token, approved);
    };
    // 主进程回传（拒绝/超时/取消）与工具结果都走这里；final=true 表示结论已定。
    const settle = (label, final) => {
      if (closed) return;
      show(label);
      if (final) {
        closed = true;
        pendingApprovalCards.delete(ev.token);
      }
    };
    allowBtn.addEventListener('click', () => answer(true, '已允许，正在执行…'));
    denyBtn.addEventListener('click', () => answer(false, '已拒绝'));
    // awaiting：已批准、正在等工具结果（tool 事件不带 token，靠它来认领）。
    pendingApprovalCards.set(ev.token, { name: String(ev.name || ''), awaiting: false, settle });
    return wrap;
  }

  function renderWelcome() {
    el.messages.innerHTML = '';
  }

  /** 把时间戳格式化成具体时间：统一为 YYYY-MM-DD HH:MM。 */
  function fmtTime(ts) {
    const t = Number(ts) || 0;
    if (!t) return '';
    const d = new Date(t);
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function closeSessionMenu() {
    if (openMenu && openMenu.parentNode) openMenu.parentNode.removeChild(openMenu);
    openMenu = null;
  }

  /**
   * 同步历史列表的界面状态：列表显隐、批量操作条、收起/展开按钮的图标与提示。
   * 列表收起时批量操作条也一并隐藏——它操作的是列表里的条目，列表不在时留着没有意义。
   */
  function syncHistoryUi() {
    if (!el.historyList || !el.historyToggle) return;
    el.historyList.classList.toggle('hidden', historyCollapsed);
    el.batchBar.classList.toggle('hidden', historyCollapsed || !multiSelect);
    el.history.classList.toggle('collapsed', historyCollapsed);
    const use = el.historyToggle.querySelector('use');
    if (use) use.setAttribute('href', historyCollapsed ? '#i-chevron-down' : '#i-chevron-up');
    const label = historyCollapsed ? '展开历史对话' : '收起历史对话';
    el.historyToggle.title = label;
    el.historyToggle.setAttribute('aria-label', label);
    el.historyToggle.setAttribute('aria-expanded', historyCollapsed ? 'false' : 'true');
  }

  /** 切换历史列表的收起/展开，并记住状态（下次启动保持上次的形态）。 */
  function setHistoryCollapsed(on) {
    historyCollapsed = !!on;
    try {
      localStorage.setItem(HISTORY_COLLAPSE_KEY, historyCollapsed ? '1' : '0');
    } catch (_) {
      /* 隐私模式下 localStorage 可能不可用，忽略即可 */
    }
    syncHistoryUi();
  }

  // ---------- 设置弹窗：分类切换与状态摘要 ----------

  /** 当前选中的设置分类。 */
  let settingsCat = 'model';

  /** 切到某个分类：左侧导航高亮，右侧只显示该分类的详情区。 */
  function selectSettingsCategory(id) {
    if (!el.dlgPaneBodies || !el.dlgPaneBodies[id]) return;
    settingsCat = id;
    for (const [catId, item] of Object.entries(el.dlgNavItems)) {
      const on = catId === id;
      item.btn.classList.toggle('active', on);
      item.btn.setAttribute('aria-current', on ? 'true' : 'false');
    }
    for (const pane of el.dlgPanes.querySelectorAll('.ag-dlg-pane')) {
      pane.classList.toggle('hidden', pane.dataset.cat !== id);
    }
    // 技能 / MCP 是异步拉的，切到那两个分类时重新拉一次，免得显示旧状态。
    if (id === 'prompt') refreshSkills((cfg && cfg.enabledSkills) || []);
    if (id === 'ext') refreshMcpStatus();
  }

  /** 导航项上的状态摘要：不展开也能看出当前配置成什么样。 */
  function syncSettingsSummaries() {
    if (!el.dlgNavItems) return;
    const setSum = (id, text) => {
      const item = el.dlgNavItems[id];
      if (item && item.sum) item.sum.textContent = text;
    };
    const isWeb = currentAuthMode() === 'web';
    if (isWeb) {
      setSum('model', currentWebVendor() || '未选服务商');
    } else {
      setSum('model', (currentApiVendor() || '未配置接口') +
        (keyState.hasKey ? ' · 已配密钥' : ' · 未配密钥'));
    }
    const roles = (cfg && cfg.roles) || [];
    const activeRole = roles.find((r) => r && r.id === (cfg && cfg.activeRole));
    const skillCount = ((cfg && cfg.enabledSkills) || []).length;
    setSum('prompt', (activeRole ? activeRole.name : '默认助手') + ' · 技能 ' + skillCount);
    const permLabel = { ask: '逐个确认', auto: '自动执行', readonly: '只读' };
    setSum('perm', (permLabel[el.permSel.value] || el.permSel.value) +
      ' · 知识库' + (el.kbChk.checked ? '开' : '关'));
    setSum('web', el.webModeSel.value === 'allowlist'
      ? ('白名单 · ' + ((cfg && cfg.webInteractDomains) || []).length + ' 个域名')
      : '开放');
    const asrLabel = el.asrPresetSel.options.length
      ? el.asrPresetSel.options[el.asrPresetSel.selectedIndex].text : '';
    setSum('asr', el.asrEnableChk.checked ? (asrLabel || '已启用') : '未启用');
    setSum('ext', 'MCP ' + ((cfg && cfg.mcpServers) || []).length +
      ' · 工作区' + ((cfg && cfg.workspaceRoot) ? '已设置' : '未设置'));
  }

  /** 打开设置弹窗；cat 指定落到哪个分类。 */
  async function openSettingsDialog(cat) {
    if (!el.dlgMask) return;
    if (cat) settingsCat = cat;
    el.dlgMask.classList.remove('hidden');
    selectSettingsCategory(settingsCat);
    // 打开时强制重读一次配置（fresh=true 让主进程丢掉内存缓存），
    // 只刷新密钥状态，不覆盖用户正在编辑的其它字段。
    if (api.agentConfigGet) {
      try { applyKeyState(await api.agentConfigGet(true)); } catch (_) { /* 读不到就保持当前显示 */ }
    }
    // 智能体的接口 / 密钥可能刚改过，打开设置时把语音识别那块一起刷新。
    await loadAsrInheritInfo();
    await loadAsrConfig(true);
    fillAsrForm(asr.cfg);
    refreshSkills((cfg && cfg.enabledSkills) || []);
    refreshMcpStatus();
    syncSettingsSummaries();
  }

  /** 关闭设置弹窗：顺手清掉没保存的明文密钥。 */
  function closeSettingsDialog() {
    if (!el.dlgMask) return;
    el.dlgMask.classList.add('hidden');
    el.keyInput.value = '';
  }

  /** 输入框为空（含纯空白）时禁用发送图标，避免发出空消息。 */
  function syncSendState() {
    if (!el.sendBtn || !el.input) return;
    const hasText = !!el.input.value.trim();
    el.sendBtn.disabled = !hasText;
    // 有内容才显示「加入常用提问」按钮；生成中/预读正文时收起，避免和停止按钮挤在一起。
    if (el.addPromptBtn) {
      el.addPromptBtn.classList.toggle('hidden', !hasText || !!streamingId || preparing);
    }
  }

  // ---------- 语音输入（麦克风 → 识别 → 填入输入框） ----------

  /** 刷新语音识别配置（脱敏视图）。 */
  async function loadAsrConfig(fresh) {
    if (!api.asrConfigGet) return null;
    try {
      asr.cfg = await api.asrConfigGet(!!fresh);
    } catch (_) {
      asr.cfg = null;
    }
    return asr.cfg;
  }

  /** 把配置画到「语音识别」表单上。 */
  function fillAsrForm(c) {
    if (!c || !el.asrBaseInput) return;
    el.asrPresetSel.innerHTML = '';
    for (const p of c.presets || []) el.asrPresetSel.appendChild(new Option(p.label, p.id));
    const known = Array.from(el.asrPresetSel.options).map((o) => o.value);
    el.asrPresetSel.value = known.indexOf(c.provider) >= 0 ? c.provider : '';
    el.asrBaseInput.value = c.baseUrl || '';
    el.asrModelInput.value = c.model || '';
    el.asrModeSel.value = ['openai', 'qwen', 'deepseek'].indexOf(c.mode) >= 0 ? c.mode : 'openai';
    el.asrEnableChk.checked = !!c.enabled;
    el.asrInheritChk.checked = c.inheritAgent !== false;
    el.asrKeyInput.value = '';
    const langs = Array.from(el.asrLangSel.options).map((o) => o.value);
    el.asrLangSel.value = langs.indexOf(c.language) >= 0 ? c.language : 'zh';
    syncAsrKeyUi(c);
    syncAsrModelState();
    syncAsrInheritUi(asr.inherit);
  }

  /** 语音识别密钥的状态行（措辞与智能体那套一致）。 */
  function syncAsrKeyUi(c) {
    if (!el.asrKeyStatus) return;
    if (c && c.keyUnreadable) {
      el.asrKeyStatus.textContent = '⚠ 本机保存过语音识别密钥，但已无法解密，请重新填写并保存。';
      el.asrKeyStatus.className = 'ag-key-status warn';
    } else if (c && c.hasKey) {
      el.asrKeyStatus.textContent = '● 已配置语音识别密钥 ' + ((c && c.keyPreview) || '****') +
        (c.keyPlain ? '（警告：本机不支持加密，密钥以明文保存）' : '（已加密保存在本机）');
      el.asrKeyStatus.className = c.keyPlain ? 'ag-key-status warn' : 'ag-key-status ok';
    } else if (el.asrInheritChk && el.asrInheritChk.checked && asr.inherit && asr.inherit.hasAgentKey) {
      el.asrKeyStatus.textContent = '● 已复用智能体的密钥 ' + ((asr.inherit.agentKeyPreview) || '****') +
        '（同一把密钥，不在本机重复保存）';
      el.asrKeyStatus.className = 'ag-key-status ok';
    } else {
      el.asrKeyStatus.textContent = '尚未配置语音识别密钥：填写后点「保存语音设置」。';
      el.asrKeyStatus.className = 'ag-key-status unset';
    }
  }

  /** 录音浮层内容：音量条 + 计时。 */
  function setAsrLive(text, level) {
    if (el.asrLiveText) el.asrLiveText.textContent = text || '';
    if (el.asrLevelFill && typeof level === 'number') {
      const pct = Math.max(0, Math.min(100, Math.round(level * 320)));
      el.asrLevelFill.style.width = pct + '%';
    }
  }

  function showAsrLive(on) {
    if (el.asrLive) el.asrLive.classList.toggle('hidden', !on);
  }

  /** 识别结果并入输入框：保留用户已写的内容，识别文本追加在后面。 */
  function insertRecognizedText(text) {
    const t = String(text || '').trim();
    if (!t) return;
    const cur = el.input.value.replace(/\s+$/, '');
    el.input.value = cur ? (cur + ' ' + t) : t;
    el.input.focus();
    syncSendState();
  }

  /** 打开设置（麦克风还没配置时用）：直接落到「语音识别」分类。 */
  function openSettingsPanel() {
    openSettingsDialog('asr');
  }

  /** 点麦克风：开始 / 停止录音。 */
  async function toggleMic() {
    if (asr.busy) return;
    if (asr.recording) {
      stopMic();
      return;
    }
    if (!api.asrTranscribe) {
      note('当前环境不支持语音输入。', 'error');
      return;
    }
    const cap = window.MBAsrCapture;
    if (!cap || !cap.supported()) {
      note('当前环境不支持麦克风采集。', 'error');
      return;
    }
    const c = asr.cfg || await loadAsrConfig();
    if (!c || !c.enabled) {
      note('语音输入未启用：请在智能体设置里打开「语音识别」并填好接口与密钥。', 'muted');
      openSettingsPanel();
      return;
    }
    // 复用模式下用的是智能体那把 key，判断可用性要把那边一起算上。
    const inheritInfo = asr.inherit || await loadAsrInheritInfo();
    const hasUsableKey = !!c.hasKey ||
      !!(c.inheritAgent && inheritInfo && inheritInfo.hasAgentKey);
    if (!hasUsableKey) {
      note('语音识别还没有可用的 API key：填一把，或勾选「复用智能体的接口与 API key」。', 'muted');
      openSettingsPanel();
      return;
    }
    try {
      await cap.start({
        onLevel: (level) => setAsrLive('', level)
      });
    } catch (e) {
      note('无法开始录音：' + ((e && e.message) || e), 'error');
      return;
    }
    asr.recording = true;
    asr.startedAt = Date.now();
    el.micBtn.classList.add('recording');
    el.micBtn.title = '停止录音';
    el.micBtn.setAttribute('aria-label', '停止录音');
    el.input.placeholder = '正在聆听…（再点一次麦克风结束，Esc 取消）';
    hidePromptMenu();
    showAsrLive(true);
    setAsrLive('正在聆听…', 0);
    if (asr.tickTimer) clearInterval(asr.tickTimer);
    asr.tickTimer = setInterval(() => {
      const sec = Math.round((Date.now() - asr.startedAt) / 1000);
      setAsrLive('正在聆听 · ' + sec + ' 秒', null);
      const limit = (asr.cfg && asr.cfg.maxSeconds) || 60;
      if (sec >= limit) stopMic();
    }, 500);
  }

  /** 停止录音 → 转写 → 文本填入输入框。 */
  async function stopMic() {
    if (!asr.recording) return;
    asr.recording = false;
    if (asr.tickTimer) {
      clearInterval(asr.tickTimer);
      asr.tickTimer = null;
    }
    el.micBtn.classList.remove('recording');
    el.micBtn.title = '语音输入';
    el.micBtn.setAttribute('aria-label', '语音输入');
    el.input.placeholder = INPUT_PLACEHOLDER;
    const cap = window.MBAsrCapture;
    let data = null;
    try {
      data = cap ? cap.stop() : null;
    } catch (_) {
      data = null;
    }
    showAsrLive(false);
    if (!data || !data.pcmBase64) return;
    asr.busy = true;
    showAsrLive(true);
    setAsrLive('识别中…', 0);
    try {
      const r = await api.asrTranscribe({
        pcmBase64: data.pcmBase64,
        sampleRate: data.sampleRate,
        channels: data.channels
      });
      if (r && r.ok) {
        const text = String(r.text || '').trim();
        if (text) insertRecognizedText(text);
        else note('没有识别到内容，靠近麦克风再说一遍试试。', 'muted');
      } else {
        note('语音识别失败：' + ((r && r.error) || '未知错误'), 'error');
      }
    } catch (e) {
      note('语音识别失败：' + ((e && e.message) || e), 'error');
    } finally {
      asr.busy = false;
      showAsrLive(false);
    }
  }

  /** 放弃这次录音：不识别、不上传。 */
  function cancelMic() {
    if (!asr.recording) return;
    asr.recording = false;
    if (asr.tickTimer) {
      clearInterval(asr.tickTimer);
      asr.tickTimer = null;
    }
    const cap = window.MBAsrCapture;
    try { if (cap) cap.cancel(); } catch (_) { /* ignore */ }
    el.micBtn.classList.remove('recording');
    el.micBtn.title = '语音输入';
    el.micBtn.setAttribute('aria-label', '语音输入');
    el.input.placeholder = INPUT_PLACEHOLDER;
    showAsrLive(false);
  }

  function renderSessions() {
    closeSessionMenu();
    el.historyList.innerHTML = '';
    el.historyCount.textContent = sessions.length ? '(' + sessions.length + ')' : '';
    // 历史对话被全部删除后列表为空：自动退出多选并清空勾选，
    // 否则批量操作条（全选 / 置顶 / 取消置顶 / 删除 / 完成）会残留在空列表下方。
    if (!sessions.length) {
      multiSelect = false;
      selectedIds.clear();
    }
    syncHistoryUi();
    if (!sessions.length) {
      el.historyList.appendChild(h('div', 'ag-history-empty', '暂无历史对话'));
      return;
    }
    for (const s of sessions) {
      const item = h('div', 'ag-history-item' +
        (s.id === currentId ? ' active' : '') + (s.pinned ? ' pinned' : '') +
        (multiSelect && selectedIds.has(s.id) ? ' selected' : ''));
      item.dataset.id = s.id;

      // 多选模式下左侧显示勾选框
      if (multiSelect) {
        const chk = h('input', 'ag-history-check');
        chk.type = 'checkbox';
        chk.checked = selectedIds.has(s.id);
        chk.dataset.id = s.id;
        item.appendChild(chk);
      }

      // 主点击区（标题 + 时间/摘要），重命名时换成输入框
      const main = h('div', 'ag-history-main');
      main.dataset.id = s.id;
      main.title = (s.title || '新对话') + (s.preview ? ' — ' + s.preview : '');
      if (renamingId === s.id) {
        const input = h('input', 'ag-history-rename-input');
        input.type = 'text';
        input.value = s.title || '新对话';
        input.dataset.id = s.id;
        main.appendChild(input);
      } else {
        const title = h('span', 'ag-history-item-title', (s.pinned ? '📌 ' : '') + (s.title || '新对话'));
        const meta = h('span', 'ag-history-item-meta');
        // 来源标记：区分这条对话是 API Key 还是网页端登录产生的。
        const isWeb = s.source === 'web';
        const source = h('span', 'ag-history-source ' + (isWeb ? 'web' : 'apikey'),
          isWeb ? '网页端' : 'API Key');
        source.title = isWeb ? '来自网页端登录的对话' : '来自 API Key 的对话';
        meta.append(source, document.createTextNode(
          ' ' + fmtTime(s.updatedAt) + (s.preview ? ' · ' + s.preview : '')));
        main.append(title, meta);
      }
      item.appendChild(main);

      // 最右侧「···」按钮
      const more = h('button', 'ag-history-more', '···');
      more.type = 'button';
      more.title = '更多操作';
      more.dataset.id = s.id;
      item.appendChild(more);

      el.historyList.appendChild(item);
    }
    // 若有正在重命名的项，聚焦输入框
    if (renamingId) {
      const input = el.historyList.querySelector('.ag-history-rename-input');
      if (input) { input.focus(); input.select(); }
    }
  }

  async function refreshSessions() {
    if (!api.agentSessionsList) return;
    try {
      sessions = (await api.agentSessionsList()) || [];
      // 清理已不存在的会话 ID，避免批量置顶/删除作用到已被删掉的对话上
      const alive = new Set(sessions.map((s) => s.id));
      for (const id of Array.from(selectedIds)) {
        if (!alive.has(id)) selectedIds.delete(id);
      }
      renderSessions();
    } catch (_) {
      /* 会话列表读取失败不阻断对话 */
    }
  }

  function findSession(id) {
    return sessions.find((s) => s.id === id) || null;
  }

  // 弹出单条会话的操作菜单（重命名 / 置顶 / 分享 / 多选 / 删除）
  function openSessionMenu(anchor, id) {
    closeSessionMenu();
    const s = findSession(id);
    if (!s) return;
    const menu = h('div', 'ag-session-menu');
    const defs = [
      ['重命名', 'rename'],
      [s.pinned ? '取消置顶' : '置顶', 'pin'],
      ['分享（导出 Markdown）', 'export'],
      ['多选', 'multiselect'],
      ['删除', 'delete']
    ];
    for (const [label, act] of defs) {
      const b = h('button', 'ag-session-menu-item' + (act === 'delete' ? ' danger' : ''), label);
      b.type = 'button';
      b.dataset.act = act;
      b.dataset.id = id;
      menu.appendChild(b);
    }
    document.body.appendChild(menu);
    // 定位在按钮附近，避免超出视口
    const r = anchor.getBoundingClientRect();
    const mw = 168;
    const mh = menu.offsetHeight || 150;
    let left = r.left - 4;
    let top = r.bottom + 4;
    if (left + mw > window.innerWidth) left = window.innerWidth - mw - 8;
    if (top + mh > window.innerHeight) top = r.top - mh - 4;
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
    openMenu = menu;
  }

  async function doRename(id) {
    renamingId = id;
    renderSessions();
  }

  async function commitRename(id, value) {
    renamingId = '';
    const title = String(value || '').trim();
    if (!title || !api.agentSessionRename) { renderSessions(); return; }
    try {
      const r = await api.agentSessionRename(id, title);
      if (r && r.ok) await refreshSessions();
      else note('重命名失败：' + ((r && r.error) || '未知错误'), 'error');
    } catch (e) {
      note('重命名失败：' + ((e && e.message) || e), 'error');
      renderSessions();
    }
  }

  async function doPin(id, pinned) {
    if (!api.agentSessionPin) return;
    try {
      const r = await api.agentSessionPin(id, pinned);
      if (r && r.ok) await refreshSessions();
      else note('置顶操作失败：' + ((r && r.error) || '未知错误'), 'error');
    } catch (e) {
      note('置顶操作失败：' + ((e && e.message) || e), 'error');
    }
  }

  async function doExport(id) {
    if (!api.agentSessionExport) return;
    try {
      const r = await api.agentSessionExport(id);
      if (r && r.ok) note('已导出 Markdown：' + r.path, 'muted');
      else if (!r || !r.canceled) note('导出失败：' + ((r && r.error) || '未知错误'), 'error');
    } catch (e) {
      note('导出失败：' + ((e && e.message) || e), 'error');
    }
  }

  async function doDeleteOne(id) {
    if (!api.agentSessionDelete) return;
    if (!window.confirm('删除该对话？会话文件会移入回收站。')) return;
    try {
      const r = await api.agentSessionDelete(id);
      if (r && r.ok) {
        if (id === currentId) { currentId = ''; renderWelcome(); }
        selectedIds.delete(id);
        notifyQaMarksChanged(); // 会话删了：文档里属于它的问答标记一并撤掉
        await refreshSessions();
      } else {
        note('删除失败：' + ((r && r.error) || '未知错误'), 'error');
      }
    } catch (e) {
      note('删除失败：' + ((e && e.message) || e), 'error');
    }
  }

  function toggleMultiSelect(on) {
    multiSelect = !!on;
    if (!multiSelect) selectedIds.clear();
    renderSessions();
  }

  async function htmlOf(text) {
    if (api.agentRenderMarkdown) {
      try {
        return await api.agentRenderMarkdown(text);
      } catch (_) { /* 降级为纯文本 */ }
    }
    return null;
  }

  /** 有选区锚点的用户消息：气泡下方挂「定位原文」按钮，点击回跳文档对应位置。 */
  function attachLocateBtn(wrap, anchor) {
    if (!wrap || !anchor || typeof anchor !== 'object') return;
    const start = Number(anchor.start);
    const end = Number(anchor.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    wrap.classList.add('ag-msg-has-locate');
    const page = Number(anchor.page) > 0 ? Math.floor(Number(anchor.page)) : 0;
    const btn = h('button', 'ag-locate-btn', '定位原文' + (page ? ' · 第 ' + page + ' 页' : ''));
    btn.type = 'button';
    const quote = String(anchor.text || '').replace(/\s+/g, ' ').trim();
    btn.title = '在文档中定位并高亮这段原文' + (quote ? '：' + quote.slice(0, 80) : '');
    btn.addEventListener('click', async () => {
      if (btn.dataset.busy === '1') return;
      btn.dataset.busy = '1';
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = '定位中…';
      let r = null;
      try {
        r = window.mbAgentHost && typeof window.mbAgentHost.locateAnchor === 'function'
          ? await window.mbAgentHost.locateAnchor(anchor)
          : { ok: false, error: '当前环境不支持定位原文' };
      } catch (e) {
        r = { ok: false, error: (e && e.message) || String(e) };
      }
      delete btn.dataset.busy;
      btn.disabled = false;
      btn.textContent = label;
      if (r && r.ok) {
        note(r.rough ? '已定位到大致位置（原文内容可能有变化）' : (r.note || '已定位到原文'), 'muted');
      } else {
        note('定位失败：' + ((r && r.error) || '未知原因'), 'error');
      }
    });
    wrap.appendChild(btn);
  }

  function bubble(role, text, asHtml, container, meta) {
    const target = container || el.messages;
    const wrap = h('div', 'ag-msg ' + role);
    // 历史消息的原始下标：文档内问答标记点进来时据此滚动到对应气泡。
    if (meta && Number.isFinite(meta.index)) wrap.setAttribute('data-msg-index', String(meta.index));
    const content = h('div', 'ag-msg-body');
    if (asHtml) content.innerHTML = text;
    else content.textContent = text;
    wrap.appendChild(content);
    if (role === 'user' && meta && meta.anchor) attachLocateBtn(wrap, meta.anchor);
    target.appendChild(wrap);
    if (target === el.messages) target.scrollTop = target.scrollHeight;
    return content;
  }

  // 流式回答按「轮次」分气泡：模型先说一段话、调用工具、再接着说下一段，
  // 每段文字和新出现的工具结果/确认卡片必须按发生顺序交替排列，而不是把
  // 整轮所有文字塞进同一个气泡、再把所有工具行堆在下面。
  // 工具/确认事件到来时收尾当前气泡并置空，下一段 delta 会新建气泡接着排。
  const STREAM_PLACEHOLDERS = ['思考中…', '正在通过网页端思考…'];

  function isPlaceholderText(text) {
    return STREAM_PLACEHOLDERS.indexOf(String(text || '').trim()) >= 0;
  }

  function ensureAnswerBubble(placeholder) {
    if (!answerEl) answerEl = bubble('assistant', placeholder || '');
    return answerEl;
  }

  /** 收尾当前流式助手气泡：有正文就渲染 Markdown，只有占位符就移除空气泡。 */
  function closeAnswerBubble() {
    const target = answerEl;
    answerEl = null;
    if (!target) return;
    const raw = String(target.textContent || '');
    if (!raw.trim() || isPlaceholderText(raw)) {
      const wrap = target.closest ? target.closest('.ag-msg') : null;
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      return;
    }
    // Markdown 渲染是异步的：失败时保留纯文本，不影响后续气泡顺序。
    htmlOf(raw).then((html) => { if (html) target.innerHTML = html; }).catch(() => {});
  }

  /** 在当前流式气泡末尾追加文本；上一段已被收尾时另起气泡。 */
  function appendAnswerDelta(text) {
    const chunk = String(text || '');
    if (!chunk) return;
    const target = ensureAnswerBubble('');
    if (isPlaceholderText(target.textContent)) target.textContent = '';
    target.textContent += chunk;
    el.messages.scrollTop = el.messages.scrollHeight;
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
      renderTodos(Array.isArray(s.todos) ? s.todos : []);
      renderUsage(s.usage || null);
      // 网页端模式的对话也接上：继续提问时沿用同一份内容。
      // tool 消息必须一起带上：网页端会话落盘时用它，丢掉的话下次保存会把
      // 「执行产物」面板依赖的工具记录抹掉，历史产物就再也扫不到了。
      webMessages = (s.messages || [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'tool'))
        .map((m) => {
          const out = { role: m.role, content: String(m.content || '') };
          if (m.role === 'tool' && m.name) out.name = m.name;
          if (m.at) out.at = m.at;
          // 本地文档选区锚点：续写/再落盘时保留（网页端模式的「定位原文」依赖它）。
          if (m.role === 'user' && m.anchor && typeof m.anchor === 'object') out.anchor = m.anchor;
          // assistant 的 tool_calls / webEnd 也要带上：saveRawSession 依赖它们
          // 原样落盘，加载时丢掉的话一次续写就把工具记录抹掉了。
          if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
            out.toolCalls = m.toolCalls;
          }
          if (m.webEnd) out.webEnd = m.webEnd;
          return out;
        });
      el.messages.innerHTML = '';
      // 历史已完整落盘，但超长会话一次渲染几千条会卡。默认只渲染最近 200 条，
      // 顶部留「加载更早」按钮按需 prepend——历史一条不丢，打开也不卡。
      const allMsgs = s.messages || [];
      const HISTORY_PAGE = 200;
      let shown = allMsgs.length;
      const renderOne = async (m, container, index) => {
        // 原始下标写到气泡 data-msg-index：文档内问答标记点进来按它定位气泡。
        const idx = Number.isFinite(index) ? index : undefined;
        if (m.role === 'user') {
          bubble('user', m.displayText || m.content || '', false, container, { anchor: m.anchor, index: idx });
        } else if (m.role === 'assistant') {
          const text = String(m.content || '');
          const hasToolCalls = Array.isArray(m.toolCalls) && m.toolCalls.length > 0;
          // 只调用工具的中间轮次没有正文：跳过空占位气泡，紧跟其后的工具行
          // 已经表达这一步，避免历史里又出现文字/工具分组错位。
          if (!text.trim() && hasToolCalls) return;
          const html = text ? await htmlOf(text) : null;
          bubble('assistant', html || text || '(空回答)', !!html, container, { index: idx });
        } else if (m.role === 'tool') {
          toolItem(toolInfoFromMessage(m), container);
        }
      };
      let countTip = null;
      const olderBtn = h('button', 'ag-load-older');
      olderBtn.type = 'button';
      olderBtn.textContent = '加载更早的消息';
      olderBtn.addEventListener('click', () => {
        if (shown <= 0) return;
        const start = Math.max(0, shown - HISTORY_PAGE);
        const page = allMsgs.slice(start, shown);
        const frag = document.createDocumentFragment();
        const tmp = h('div');
        (async () => {
          for (let i = 0; i < page.length; i++) {
            tmp.innerHTML = '';
            await renderOne(page[i], tmp, start + i);
            while (tmp.firstChild) frag.appendChild(tmp.firstChild);
          }
          el.messages.insertBefore(frag, olderBtn.nextSibling);
          shown = start;
          olderBtn.textContent = shown > 0 ? '加载更早的消息（还有 ' + shown + ' 条）' : '';
          if (shown <= 0) { olderBtn.remove(); countTip.remove(); }
          el.messages.scrollTop = 4;
        })();
      });
      if (allMsgs.length > HISTORY_PAGE) {
        countTip = h('div', 'ag-note muted', '仅显示最近 ' + HISTORY_PAGE + ' 条，共 ' + allMsgs.length + ' 条');
        el.messages.appendChild(countTip);
        el.messages.appendChild(olderBtn);
        // shown 是「已渲染窗口的最旧消息下标」，首屏渲染的是最后 HISTORY_PAGE 条。
        // 原实现写成 allMsgs.length（总条数）→ 首点「加载更早」会再取一遍最后 200 条，
        // 气泡成对重复；这里按窗口起点初始化。
        shown = Math.max(0, allMsgs.length - HISTORY_PAGE);
      }
      const firstShown = Math.max(0, allMsgs.length - HISTORY_PAGE);
      for (let i = firstShown; i < allMsgs.length; i++) await renderOne(allMsgs[i], undefined, i);
      if (!el.messages.children.length) renderWelcome();
      el.messages.scrollTop = el.messages.scrollHeight;
      renderSessions();
    } catch (e) {
      note('读取会话失败：' + ((e && e.message) || e), 'error');
    }
  }

  /** 轮询等待条件成立（最多 ms 毫秒）。 */
  function waitUntil(cond, ms) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        let ok = false;
        try { ok = !!cond(); } catch (_) { ok = false; }
        if (ok || Date.now() - t0 >= ms) { resolve(ok); return; }
        setTimeout(tick, 40);
      };
      tick();
    });
  }

  /**
   * 定位到会话里的一条消息（文档内问答标记点击用）。
   * 历史默认只渲染最近 200 条：目标更早时自动点「加载更早」直到气泡出现；
   * 新发出的气泡没经过历史渲染（没有 data-msg-index），按提问文字兜底并整页重读。
   */
  async function openMessage(sessionId, index, question) {
    if (window.setSidebarCollapsed) {
      try { window.setSidebarCollapsed(false); } catch (_) { /* ignore */ }
    }
    const sid = String(sessionId || '');
    if (!sid) return { ok: false, error: '缺少会话标识' };
    const idx = Number(index);
    if (currentId !== sid) {
      await loadChat(sid);
      if (currentId !== sid) return { ok: false, error: '对应的历史会话不存在（可能已删除）' };
    }
    const findIdx = () => {
      if (!Number.isFinite(idx)) return null;
      const nodes = el.messages.querySelectorAll('.ag-msg[data-msg-index]');
      for (const n of nodes) {
        if (Number(n.getAttribute('data-msg-index')) === idx) return n;
      }
      return null;
    };
    const findByQuestion = () => {
      const q = String(question || '').replace(/\s+/g, ' ').trim();
      if (!q) return null;
      const probe = q.slice(0, 120);
      const nodes = el.messages.querySelectorAll('.ag-msg.user');
      for (let i = nodes.length - 1; i >= 0; i--) {
        const txt = String(nodes[i].textContent || '').replace(/\s+/g, ' ').trim();
        if (txt === q || (probe.length >= 8 && txt.indexOf(probe) >= 0)) return nodes[i];
      }
      return null;
    };
    let target = findIdx();
    let guard = 0;
    while (!target && guard++ < 100) {
      const olderBtn = el.messages.querySelector('.ag-load-older');
      if (!olderBtn) break;
      const beforeCount = el.messages.querySelectorAll('.ag-msg').length;
      const beforeText = String(olderBtn.textContent || '');
      olderBtn.click();
      // 「加载更早」是异步分页（每页 200 条，渲染完才插入/更新按钮文案）：
      // 等按钮文案变化、按钮消失或气泡数增加，避免连点把同一页加载两遍。
      await waitUntil(() => {
        const b = el.messages.querySelector('.ag-load-older');
        if (!b) return true;
        if (String(b.textContent || '') !== beforeText) return true;
        return el.messages.querySelectorAll('.ag-msg').length > beforeCount;
      }, 2500);
      target = findIdx();
    }
    // 本次刚发出的气泡没有下标：先按文字找；找不到且不在流式中则整页重读历史一次。
    if (!target) target = findByQuestion();
    if (!target && !streamingId) {
      await loadChat(sid);
      target = findIdx() || findByQuestion();
    }
    if (!target) return { ok: false, error: '未在对话中找到这条提问' };
    try { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {
      try { target.scrollIntoView(); } catch (_) { /* ignore */ }
    }
    target.classList.add('ag-msg-flash');
    setTimeout(() => { try { target.classList.remove('ag-msg-flash'); } catch (_) { /* ignore */ } }, 1800);
    return { ok: true };
  }

  // 文档内问答标记点击入口（qa-mark-ui.js 调用）。
  window.mbAgentOpenMessage = openMessage;

  /** 会话里的问答锚点有变化（新提问落盘 / 删除会话）：通知文档侧刷新标记。 */
  function notifyQaMarksChanged() {
    try { window.dispatchEvent(new CustomEvent('mb-qa-markers-changed')); } catch (_) { /* ignore */ }
  }

  function finishStream() {
    streamingId = '';
    answerEl = null;
    reasoningWrap = null;
    reasoningBody = null;
    // 一轮结束：还没结论的确认卡片统一收尾，避免按钮留在可点击状态误导用户。
    // 已批准但没等到工具结果的不能写「未执行」——工具可能已经跑完了。
    for (const card of pendingApprovalCards.values()) {
      card.settle(card.awaiting ? '已允许，本轮已结束' : '本轮已结束，未执行', true);
    }
    pendingApprovalCards.clear();
    el.sendBtn.classList.remove('hidden');
    el.stopBtn.classList.add('hidden');
    el.input.disabled = false;
    syncSendState();
  }

  function setStreaming(id) {
    streamingId = id;
    el.sendBtn.classList.add('hidden');
    el.stopBtn.classList.remove('hidden');
    el.input.disabled = false;
    syncSendState();
  }

  /** 对话消息内选中文本后，在选区上方弹出浮动菜单（复制 / 添加到对话）。 */
  function showSelMenu() {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { hideSelMenu(); return; }
    const text = String(sel.toString() || '').trim();
    if (!text) { hideSelMenu(); return; }
    // 只处理对话消息正文里的选区：两端都必须落在 .ag-msg-body 内。
    const inBody = (node) => {
      const n = node && node.nodeType === 3 ? node.parentElement : node;
      return !!(n && n.closest && n.closest('.ag-msg-body'));
    };
    if (!inBody(sel.anchorNode) || !inBody(sel.focusNode)) { hideSelMenu(); return; }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    selMenuText = text;
    el.selMenu.classList.remove('hidden');
    // 先显示再量尺寸（hidden 时宽度为 0）；定位在选区上方居中，夹在视口内。
    const menuW = el.selMenu.offsetWidth || 180;
    const menuH = el.selMenu.offsetHeight || 34;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    let left = rect.left + rect.width / 2 - menuW / 2;
    let top = rect.top - menuH - 6;
    if (top < 4) top = rect.bottom + 6; // 上方放不下就移到选区下方
    left = Math.max(4, Math.min(left, vw - menuW - 4));
    top = Math.max(4, Math.min(top, vh - menuH - 4));
    el.selMenu.style.left = left + 'px';
    el.selMenu.style.top = top + 'px';
  }

  function hideSelMenu() {
    selMenuText = '';
    if (el.selMenu) el.selMenu.classList.add('hidden');
  }

  let selToastTimer = null;
  function showSelToast(text) {
    if (!el.selToast) return;
    el.selToast.textContent = text;
    el.selToast.classList.remove('hidden');
    clearTimeout(selToastTimer);
    selToastTimer = setTimeout(() => el.selToast.classList.add('hidden'), 1800);
  }

  /** 复制文本到剪贴板；navigator.clipboard 不可用时降级到隐藏 textarea + execCommand。 */
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* 降级 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) { return false; }
  }

  /**
   * 把文本粘贴进输入框：插到当前光标处（输入框为空则直接填入），
   * 光标停在插入内容之后，用户可接着改写再发送。
   */
  function pasteIntoInput(text) {
    const ta = el.input;
    if (!ta) return;
    const val = String(ta.value || '');
    const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : val.length;
    const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : val.length;
    const before = val.slice(0, start);
    const after = val.slice(end);
    // 前后都有内容时补一个换行，避免和已有文字粘成一坨；空框或紧挨空白则不补。
    const sep = (before && after && !/\s$/.test(before) && !/^\s/.test(after)) ? '\n' : '';
    ta.value = before + sep + text + after;
    const caret = before.length + sep.length + text.length;
    ta.focus();
    if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(caret, caret);
    // 派发 input 事件，让发送按钮等依赖输入内容的 UI 同步更新。
    try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    syncSendState();
  }

  function updateContextChip(text, meta) {
    pendingSelection = String(text || '');
    if (pendingSelection) {
      const preview = '选中内容：' + pendingSelection.replace(/\s+/g, ' ').slice(0, 40);
      const m = meta || window.mbAgentPendingMeta;
      // 提示条上标出会随消息一起发给模型的来源链接，让用户看得见「带上了什么」。
      const sourceUrl = (m && (m.selectionUrl || m.url)) || '';
      el.contextText.textContent = preview + (sourceUrl ? ' · 来源 ' + shortenUrl(sourceUrl) : '');
      el.contextText.title = sourceUrl ? ('选中文字链接：' + (m.selectionUrl || '无') + '\n当前网页：' + (m.url || '无')) : preview;
      el.context.classList.remove('hidden');
    } else {
      el.context.classList.add('hidden');
    }
  }

  function shortenUrl(u) {
    const s = String(u || '').replace(/^https?:\/\//, '').replace(/^www\./, '');
    return s.length > 42 ? s.slice(0, 42) + '…' : s;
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
    // 右键「在智能体中解释选中内容」时写入的来源信息（当前网页 URL /
    // 选中文字所在链接 URL / 标题）。必须在这里合并，否则之前写好却从未读取，
    // 来源信息到不了模型。getContext() 的字段优先，pendingMeta 作为补充。
    const meta = window.mbAgentPendingMeta;
    if (meta && typeof meta === 'object') {
      for (const k of ['url', 'title', 'selectionUrl']) {
        if (!ctx[k] && meta[k]) ctx[k] = meta[k];
      }
      if (!ctx.selection && meta.selection) ctx.selection = meta.selection;
      // 本地文档选区锚点：随问题一起送去落盘与「定位原文」。
      if (!ctx.anchor && meta.anchor && typeof meta.anchor === 'object') ctx.anchor = meta.anchor;
    }
    if (pendingSelection) ctx.selection = pendingSelection;
    // 用户在信息流标题等链接上选中文字时，把该链接的正文也读出来一起给模型，
    // 否则模型只有一句标题、只能泛泛而谈（截图里「没找到相关信息」即此因）。
    // 隐藏 webview 读取失败/超时不影响其余上下文，只写 linkTextError 让模型如实说明。
    if (ctx.selectionUrl && window.mbAgentHost && window.mbAgentHost.readUrl) {
      let link = null;
      try {
        link = await window.mbAgentHost.readUrl(ctx.selectionUrl);
      } catch (e) {
        link = { error: '读取选中链接失败：' + ((e && e.message) || String(e)) };
      }
      if (link && link.text) ctx.linkText = link.text;
      if (link && link.title && !ctx.linkTitle) ctx.linkTitle = link.title;
      if (link && link.error) ctx.linkTextError = link.error;
    }
    return ctx;
  }

  async function send() {
    if (streamingId || preparing) return;
    const text = el.input.value.trim();
    if (!text) return;
    // 网页端登录模式：不走模型接口，直接在网页版会话里提问。
    if (currentAuthMode() === 'web') {
      await sendViaWeb(text);
      return;
    }
    if (!api.agentChat) {
      note('当前环境不支持智能体接口（preload 未就绪）', 'error');
      return;
    }
    const requestId = 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    // gatherContext 可能要隐藏 webview 读取选中链接正文（最长 12 秒）。
    // 这段时间锁住输入并显示提示，避免界面假死或重复提交；此时还没有
    // agentChat 请求，不能进 setStreaming（否则「停止」会作用于不存在的请求）。
    const willReadLink = !!(window.mbAgentPendingMeta && window.mbAgentPendingMeta.selectionUrl);
    let waitingNote = null;
    if (willReadLink) {
      preparing = true;
      el.input.disabled = true;
      el.sendBtn.classList.add('hidden');
      syncSendState();
      waitingNote = note('正在读取选中链接的正文…', 'muted');
    }
    let context;
    try {
      context = await gatherContext();
      // 把预读结果直接显示在面板上（几秒后淡出），不依赖 DevTools——后者在
      // 无框透明窗口下反复出问题，且 console.debug 会被默认级别过滤。
      if (willReadLink) {
        const linkLen = context && context.linkText ? context.linkText.length : 0;
        const linkTitle = context && context.linkTitle ? String(context.linkTitle).slice(0, 30) : '';
        const err = context && context.linkTextError ? String(context.linkTextError).slice(0, 60) : '';
        const summary = linkLen > 0
          ? '已读取选中链接正文 ' + linkLen + ' 字' + (linkTitle ? '（' + linkTitle + '）' : '')
          : '选中链接正文读取为空' + (err ? '：' + err : '');
        console.log('[mb] 预读结果', { linkLen, linkTitle, error: err });
        const resultNote = note(summary, linkLen > 0 ? 'muted' : 'error');
        setTimeout(() => { if (resultNote && resultNote.parentNode) resultNote.parentNode.removeChild(resultNote); }, 6000);
      }
    } finally {
      if (willReadLink) {
        preparing = false;
        el.input.disabled = false;
        el.sendBtn.classList.remove('hidden');
        syncSendState();
        if (waitingNote && waitingNote.parentNode) waitingNote.parentNode.removeChild(waitingNote);
      }
    }
    // 本地文档选区定位信息：气泡下挂「定位原文」，随问题一起进上下文落盘。
    const askAnchor = context && context.anchor && typeof context.anchor === 'object' ? context.anchor : null;
    bubble('user', text, false, null, { anchor: askAnchor });
    el.input.value = '';
    syncSendState();
    updateContextChip('');
    // 来源信息已随本次请求发出，清掉避免污染后续手动输入的问题。
    window.mbAgentPendingMeta = null;
    window.mbAgentPendingSelection = '';
    setStreaming(requestId);
    answerEl = bubble('assistant', '思考中…');

    try {
      const r = await api.agentChat({
        requestId,
        sessionId: currentId || undefined,
        text,
        context
      });
      if (r && r.ok) {
        notifyQaMarksChanged(); // 本次提问（带锚点）已落盘：文档侧刷新问答标记
        if (r.sessionId && r.sessionId !== currentId) {
          currentId = r.sessionId;
          refreshSessions();
        }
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
    // MCP 客户端事件（ready / notification）不带 requestId，按 kind 识别：
    // 就绪时刷新 MCP 状态显示，然后直接返回，不再被下面的 requestId 过滤掉。
    if (ev && ev.kind === 'mcp') {
      if (ev.type === 'ready') refreshMcpStatus();
      return;
    }
    // 标题可能在回答完成后才总结出来，不绑定 requestId；收到就刷新历史列表。
    if (ev && ev.type === 'title') { refreshSessions(); return; }
    if (!ev || !ev.requestId || ev.requestId !== streamingId) return;
    if (ev.type === 'todos') {
      renderTodos(ev.todos);
      return;
    }
    if (ev.type === 'usage') {
      renderUsage(ev.usage);
      return;
    }
    if (ev.type === 'reasoning') {
      appendReasoning(ev.text);
      return;
    }
    if (ev.type === 'status') {
      // 只在当前气泡还没正文时显示占位；已有正文（例如委派子任务时）不能被覆盖。
      if (!answerEl) ensureAnswerBubble('思考中…');
      else if (isPlaceholderText(answerEl.textContent) || !String(answerEl.textContent || '').trim()) {
        if (ev.phase === 'retry') answerEl.textContent = ev.message || '模型请求失败，准备重试…';
        else if (ev.phase === 'delegate' && ev.role) answerEl.textContent = '委派给「' + ev.role + '」思考中…';
        else answerEl.textContent = '思考中…';
      }
    } else if (ev.type === 'delta') {
      // 上一段文字若已随工具/确认事件收尾，这里会新建气泡按顺序接在后面。
      appendAnswerDelta(ev.text);
    } else if (ev.type === 'approval') {
      // 确认卡片是执行过程的一环：先把前面的说明文字收尾，卡片才会排在它后面。
      closeAnswerBubble();
      reasoningWrap = null;
      reasoningBody = null;
      approvalCard(ev);
    } else if (ev.type === 'approval-result') {
      const card = pendingApprovalCards.get(ev.token);
      if (card) {
        if (ev.approved) {
          // 批准 ≠ 完成：工具此刻才开始执行。卡片留在待定表里，
          // 等随后的 tool 事件给出最终结论，否则会一直停在「正在执行」。
          card.awaiting = true;
          card.settle('已允许，正在执行…', false);
        } else {
          card.settle(ev.reason === 'timeout' ? '等待超时，已取消' :
            ev.reason === 'cancelled' ? '已取消' : '已拒绝', true);
        }
      }
    } else if (ev.type === 'tool') {
      // 工具调用/结果紧跟在请求它的那段文字之后，然后另起气泡接下一轮回答。
      closeAnswerBubble();
      reasoningWrap = null;
      reasoningBody = null;
      // 工具信息默认折叠成一行摘要，点击展开查看动作与完整结果。
      toolItem(toolInfoFromEvent(ev));
      // 工具结果到了：把还在等结果的那张确认卡片收尾。tool 事件不带 token，
      // 但审批与工具执行是串行的，优先按工具名认领，退而取最早的一张。
      let waiting = null;
      for (const c of pendingApprovalCards.values()) {
        if (!c.awaiting) continue;
        if (c.name && ev.name && c.name === ev.name) { waiting = c; break; }
        if (!waiting) waiting = c;
      }
      if (waiting) waiting.settle(ev.ok ? '已执行' : '执行失败', true);
    } else if (ev.type === 'done') {
      if (ev.usage) renderUsage(ev.usage);
      const text = ev.text || '';
      htmlOf(text).then((html) => {
        // 最终回答沿用最后一段流式气泡；没有就先建一个，保证它排在最后一步之后。
        const target = answerEl || (text || html ? ensureAnswerBubble('') : null);
        if (target) {
          if (html) target.innerHTML = html;
          else target.textContent = text || '(空回答)';
        }
        finishStream();
        refreshSessions();
      });
    } else if (ev.type === 'error' || ev.type === 'cancelled') {
      const target = ensureAnswerBubble('');
      target.textContent = (ev.type === 'cancelled' ? '已取消。' : '错误：') + (ev.message || '');
      finishStream();
    }
  }

  // ---------- 三期：角色 / 技能 / MCP ----------

  // 技能列表是否已成功渲染：没渲染出来时保存不能覆盖 enabledSkills，
  // 否则一次普通保存就会把用户勾选的技能静默清空。
  let skillsListed = false;

  function fillRoles(roles, activeId) {
    el.roleSel.innerHTML = '';
    el.roleSel.appendChild(new Option('默认助手', 'default'));
    for (const r of roles) el.roleSel.appendChild(new Option(r.name || r.id, r.id));
    el.roleSel.value = roles.some((r) => r.id === activeId) ? activeId : 'default';
  }

  function refreshSkills(enabledIds) {
    el.skillList.innerHTML = '';
    // 先标记为「未渲染」：加载中或失败时都不能拿它去覆盖 enabledSkills。
    skillsListed = false;
    if (!api.agentSkillsList) {
      el.skillList.appendChild(h('div', 'ag-note muted', '技能列表不可用'));
      return;
    }
    api.agentSkillsList().then((list) => {
      el.skillList.innerHTML = '';
      skillsListed = true;
      if (!list || !list.length) {
        el.skillList.appendChild(h('div', 'ag-note muted',
          '未发现技能。把 SKILL.md 放到 %APPDATA%\\MiniBrowser\\AgentSkills\\<名称>\\ 下即可。'));
        return;
      }
      for (const s of list) {
        const row = h('label', 'ag-check');
        const chk = h('input');
        chk.type = 'checkbox';
        chk.checked = enabledIds.includes(s.id);
        chk.dataset.skillId = s.id;
        row.append(chk, h('span', '', s.name + (s.description ? ' — ' + s.description : '')));
        el.skillList.appendChild(row);
      }
    }).catch(() => {
      el.skillList.textContent = '技能列表加载失败';
    });
  }

  function refreshMcpStatus() {
    if (!api.agentMcpStatus) return;
    api.agentMcpStatus().then((list) => {
      if (!list || !list.length) {
        el.mcpStatus.textContent = '';
        return;
      }
      el.mcpStatus.textContent = list.map((s) =>
        (s.id + '：' + (s.ready ? '已连接（' + s.tools.length + ' 个工具）' : '未连接' +
          (s.stderr ? ' — ' + s.stderr.slice(-80) : '')))).join('；');
    }).catch(() => {});
  }

  // 各分类的补丁：每个分类只写自己那几个字段，
  // 改一类不会顺手把另一类的未保存改动一起写进去。

  /** 角色 / 技能 / 委派。 */
  function patchPromptSettings(patch) {
    patch.activeRole = el.roleSel.value || 'default';
    patch.allowDelegation = el.delegateChk.checked;
    // 只有技能列表确实渲染出来了才回写勾选结果；否则保留配置文件里的原值。
    if (skillsListed) {
      patch.enabledSkills = Array.from(el.skillList.querySelectorAll('input[data-skill-id]'))
        .filter((chk) => chk.checked)
        .map((chk) => chk.dataset.skillId);
    }
    return patch;
  }

  /** 权限模式 / 免确认工具 / 视觉输入 / 知识库。 */
  function patchPermissions(patch) {
    if (el.permSel) patch.permissionMode = el.permSel.value || 'ask';
    if (el.kbChk) patch.knowledgeBaseEnabled = el.kbChk.checked;
    if (el.allowedInput) {
      patch.allowedTools = el.allowedInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    }
    if (el.visionSel) patch.vision = el.visionSel.value || 'auto';
    return patch;
  }

  /** 网页交互的域名策略。 */
  function patchWebInteract(patch) {
    if (el.webModeSel) patch.webInteractMode = el.webModeSel.value || 'open';
    if (el.webDomainsInput) {
      patch.webInteractDomains = el.webDomainsInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    }
    return patch;
  }

  /** MCP server 列表；JSON 非法时返回 null 并在状态行报错。 */
  function patchMcpServers(patch) {
    try {
      const servers = JSON.parse(el.mcpInput.value.trim() || '[]');
      if (!Array.isArray(servers)) throw new Error('不是数组');
      patch.mcpServers = servers;
    } catch (e) {
      el.mcpStatus.textContent = 'MCP 配置不是合法 JSON 数组：' + e.message;
      el.mcpStatus.className = 'ag-config-status warn';
      return null;
    }
    return patch;
  }

  /** 最近一次从主进程拿到的密钥状态（只有脱敏字段，不含明文）。 */
  // loaded：配置还没拉回来之前，徽标不许先喊「未配置密钥」，否则启动瞬间会闪一下红。
  let keyState = { hasKey: false, keyPreview: '', keyPlain: false, keyUnreadable: false, loaded: false };

  /**
   * 记录密钥状态并刷新「状态行 + 输入框提示 + 工具栏徽标」。
   * 只用脱敏字段，不碰输入框里用户正在输入的内容。
   */
  function applyKeyState(c) {
    keyState = {
      hasKey: !!(c && c.hasKey),
      keyPreview: (c && c.keyPreview) || '',
      keyPlain: !!(c && c.keyPlain),
      keyUnreadable: !!(c && c.keyUnreadable),
      loaded: true
    };
    syncKeyUi();
  }

  /** 把 keyState 画到界面上：常驻状态行、输入框 placeholder、清除按钮可用性、徽标。 */
  function syncKeyUi() {
    const preview = keyState.keyPreview || '****';
    if (keyState.keyUnreadable) {
      el.keyStatus.textContent =
        '⚠ 本机保存过密钥，但已无法解密（换过机器 / 用户目录，或系统加密不可用）。请重新填写并保存。';
      el.keyStatus.className = 'ag-key-status warn';
      el.keyInput.placeholder = '原密钥已无法读取，请重新填写';
    } else if (keyState.hasKey) {
      el.keyStatus.textContent = keyState.keyPlain
        ? '● 已配置密钥 ' + preview + '（警告：本机不支持加密，密钥以明文保存）'
        : '● 已配置密钥 ' + preview + '（已加密保存在本机，界面不显示明文）';
      el.keyStatus.className = keyState.keyPlain ? 'ag-key-status warn' : 'ag-key-status ok';
      el.keyInput.placeholder = '已保存：' + preview + '，留空不修改';
    } else {
      el.keyStatus.textContent = '尚未配置密钥：填写后点「保存」，或改用上方的「网页端登录」。';
      el.keyStatus.className = 'ag-key-status unset';
      el.keyInput.placeholder = '留空表示不修改';
    }
    // 没有任何可清除的东西时，「清除密钥」置灰，避免误以为点它能改状态。
    el.keyClearBtn.disabled = !keyState.hasKey && !keyState.keyUnreadable;
    syncAuthBadge();
  }

  /** 模型名输入框的状态：DeepSeek 官方语音识别不需要模型名。 */
  function syncAsrModelState() {
    const isDeepseek = el.asrModeSel.value === 'deepseek';
    el.asrModelInput.disabled = isDeepseek;
    el.asrModelInput.placeholder = isDeepseek ? 'DeepSeek 语音识别不需要模型名' : 'qwen3-asr-flash / whisper-1';
    if (isDeepseek) el.asrModelInput.value = '';
  }

  /** 「复用智能体配置」的界面状态：能不能复用、复用的是什么。 */
  function syncAsrInheritUi(info) {
    if (!el.asrInheritChk) return;
    const inherited = !!el.asrInheritChk.checked;
    el.asrBaseInput.disabled = inherited;
    el.asrKeyInput.disabled = inherited;
    // 复用模式下没有单独保存的密钥，「清除密钥」没有意义。
    if (el.asrClearKeyBtn) el.asrClearKeyBtn.disabled = inherited;
    if (inherited) {
      el.asrBaseInput.placeholder = (info && info.agentBaseUrl) || '（智能体还没有配置接口）';
      el.asrKeyInput.placeholder = (info && info.hasAgentKey)
        ? ('已复用：' + ((info && info.agentKeyPreview) || '****'))
        : '（智能体还没有配置密钥）';
    } else {
      el.asrBaseInput.placeholder = 'https://api.deepseek.com/v1';
      el.asrKeyInput.placeholder = '留空表示不修改';
    }
    if (!el.asrInheritHint) return;
    if (!info || !info.agentBaseUrl) {
      el.asrInheritHint.textContent = '智能体还没有配置模型接口：先在上面填好接口与 API key，这里就能一键复用。';
      return;
    }
    const cap = info.capability || {};
    if (cap.supported) {
      el.asrInheritHint.textContent = '当前模型服务商「' + (cap.label || info.agentBaseUrl) + '」自带语音识别：' +
        (cap.reason || '') + '。勾选后语音识别直接用智能体那把 key，不用再填一遍。';
    } else if (cap.unsupported) {
      el.asrInheritHint.textContent = '当前模型服务商不提供语音识别接口（' + (cap.reason || '') +
        '），语音识别需要单独配置一家识别服务。';
    } else {
      el.asrInheritHint.textContent = (cap.reason || '') + ' 可以勾选复用先试，不通再单独配置。';
    }
  }

  /** 拉取智能体当前的接口 / 密钥状态，以及「这个接口能不能顺带做语音识别」。 */
  async function loadAsrInheritInfo() {
    if (!api.asrInheritInfo) return null;
    try {
      const info = await api.asrInheritInfo();
      asr.inherit = info;
      syncAsrInheritUi(info);
      return info;
    } catch (_) {
      return null;
    }
  }

  function fillConfig(c) {
    if (!c) return;
    cfg = c;
    // 登录方式：API Key（默认）/ 网页端登录；服务商取配置里的值。
    const known = Array.from(el.providerSel.options).map((o) => o.value);
    el.providerSel.value = known.indexOf(c.webProvider) >= 0 ? c.webProvider : (known[0] || '');
    el.webPageChk.checked = !!c.includePage;
    applyAuthMode(c.authMode === 'web' ? 'web' : 'apikey', false);
    el.baseInput.value = c.baseUrl || '';
    el.modelInput.value = c.model || '';
    el.keyInput.value = '';
    applyKeyState(c);
    el.pageChk.checked = !!c.includePage;
    el.titleChk.checked = c.autoTitle !== false;
    // 三期字段（旧版本配置没有这些字段时给出安全默认）
    el.delegateChk.checked = !!c.allowDelegation;
    if (el.permSel) el.permSel.value = c.permissionMode || 'ask';
    if (el.kbChk) el.kbChk.checked = c.knowledgeBaseEnabled !== false;
    if (el.allowedInput) el.allowedInput.value = (c.allowedTools || []).join(', ');
    if (el.visionSel) el.visionSel.value = c.vision || 'auto';
    if (el.webModeSel) el.webModeSel.value = c.webInteractMode === 'allowlist' ? 'allowlist' : 'open';
    if (el.webDomainsInput) el.webDomainsInput.value = (c.webInteractDomains || []).join(', ');
    el.workspacePath.textContent = c.workspaceRoot || '（未设置）';
    el.mcpInput.value = JSON.stringify(c.mcpServers || [], null, 2);
    fillRoles(c.roles || [], c.activeRole || 'default');
    refreshSkills(c.enabledSkills || []);
    refreshMcpStatus();
    el.presetSel.innerHTML = '';
    el.presetSel.appendChild(new Option('自定义…', ''));
    for (const p of c.presets || []) el.presetSel.appendChild(new Option(p.label, p.id));
    // 密钥相关提示全部交给常驻的 keyStatus 行；status 只留给「保存 / 测试连接」的结果。
    el.status.textContent = '';
    el.status.className = 'ag-config-status';
    syncAuthBadge();
  }

  /** 当前登录方式：'apikey'（默认）或 'web'。 */
  function currentAuthMode() {
    return el.modeSel && el.modeSel.value === 'web' ? 'web' : 'apikey';
  }

  /** 网页端当前服务商的简称（未知时返回空串）。 */
  function currentWebVendor() {
    const id = el.providerSel ? el.providerSel.value : '';
    const prov = (window.MBWebProviders && window.MBWebProviders.getProvider)
      ? window.MBWebProviders.getProvider(id) : null;
    if (!prov) return '';
    return prov.short || prov.label || '';
  }

  /**
   * API 模式当前的厂商名：优先取预设名（去掉「（本地）」这类括注），
   * 选「自定义」时用接口地址的主机名兜底 —— 比空着更有信息量。
   */
  function currentApiVendor() {
    const id = el.presetSel ? el.presetSel.value : '';
    const p = (cfg && cfg.presets || []).find((x) => x.id === id);
    if (p && p.id !== 'custom') return String(p.label || '').replace(/[（(].*$/, '').trim();
    try {
      return new URL(String(el.baseInput ? el.baseInput.value : '')).hostname || '';
    } catch (_) { return ''; }
  }

  /** 把工具栏的状态标识同步为当前登录方式 + 厂商。 */
  function syncAuthBadge() {
    if (!el.authBadge) return;
    const isWeb = currentAuthMode() === 'web';
    const vendor = isWeb ? currentWebVendor() : currentApiVendor();
    const base = isWeb ? '网页端' : 'API Key';
    // API Key 模式下把密钥状态也带进徽标：不开设置就能看出配没配。
    let keyNote = '';
    let keyClass = '';
    if (!isWeb && keyState.loaded) {
      if (keyState.keyUnreadable) {
        keyNote = '（密钥无法解密）';
        keyClass = 'warn';
      } else if (!keyState.hasKey) {
        keyNote = '（未配置密钥）';
        keyClass = 'unset';
      }
    }
    // 有厂商时显示「API·DeepSeek / 网页端·千问」，没有就只显示登录方式。
    el.authBadge.textContent = (vendor ? base + '·' + vendor : base) + keyNote;
    el.authBadge.classList.toggle('web', isWeb);
    el.authBadge.classList.toggle('apikey', !isWeb);
    el.authBadge.classList.toggle('unset', keyClass === 'unset');
    el.authBadge.classList.toggle('warn', keyClass === 'warn');
    el.authBadge.title = '当前登录方式：' + base + (vendor ? '（' + vendor + '）' : '') +
      keyNote + '（点齿轮打开设置）';
    el.authBadge.setAttribute('aria-label', el.authBadge.title);
  }

  /** 角色 / 技能 / 委派只在 API Key 模式生效：网页端下禁用并置灰。 */
  function syncPromptSettings() {
    if (!el.promptSettings) return;
    const disabled = currentAuthMode() === 'web';
    el.promptSettings.disabled = disabled;
    el.promptSettings.classList.toggle('disabled', disabled);
    el.promptSettings.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }

  /** 适用范围说明：网页端模式下明确标注哪些项不生效。 */
  function syncAdvancedScope() {
    const isWeb = currentAuthMode() === 'web';
    if (el.advancedScopeNote) {
      el.advancedScopeNote.textContent = isWeb
        ? '网页端登录：MCP / 工作区同样生效。'
        : 'MCP / 工作区均对当前登录方式生效。';
    }
    if (el.promptScopeNote) {
      el.promptScopeNote.textContent = isWeb
        ? '网页端登录：角色 / 技能 / 委派不生效（仅 API Key 模式可用）。'
        : '';
    }
  }

  /** 切换登录方式面板；persist=true 时把选择写进配置文件。 */
  function applyAuthMode(mode, persist) {
    const isWeb = mode === 'web';
    el.modeSel.value = isWeb ? 'web' : 'apikey';
    el.apiPane.classList.toggle('hidden', isWeb);
    el.webPane.classList.toggle('hidden', !isWeb);
    syncAdvancedScope();
    syncPromptSettings();
    syncAuthBadge();
    if (persist && api.agentConfigSet) {
      api.agentConfigSet({ authMode: isWeb ? 'web' : 'apikey' }).catch(() => {});
    }
  }

  /** 检测网页端登录状态。 */
  async function refreshWebStatus() {
    const host = window.mbAgentHost;
    if (!host || !host.webChat) {
      el.webStatus.textContent = '网页端登录不可用';
      el.webStatus.className = 'ag-config-status warn';
      return;
    }
    el.webStatus.textContent = '正在检测登录状态…';
    el.webStatus.className = 'ag-config-status';
    let r = null;
    try {
      r = await host.webChat.probe(el.providerSel.value);
    } catch (e) {
      r = { ok: false, error: (e && e.message) || String(e) };
    }
    if (!r || !r.ok) {
      el.webStatus.textContent = '检测失败：' + ((r && r.error) || '未知错误');
      el.webStatus.className = 'ag-config-status warn';
      return;
    }
    if (r.loggedIn) {
      el.webStatus.textContent = '已登录：' + (r.title || el.providerSel.value);
      el.webStatus.className = 'ag-config-status ok';
    } else {
      // 把探测实际看到的页面与两个判据一起写出来：只说「未登录」时，
      // 分不清是页面没登录、没找到输入框，还是登录按钮没消失。
      const seen = '（实际页面：' + (r.url || '未知') + '；输入框' + (r.hasInput ? '有' : '无') +
        '，登录按钮' + (r.hasLoginButton ? '有' : '无') + '）';
      el.webStatus.textContent = '未登录：点「打开网页登录」完成登录后，再点「检测登录状态」。' + seen;
      el.webStatus.className = 'ag-config-status warn';
    }
  }

  /** 把当前页上下文拼进网页端问题里（网页端没有工具调用，只能靠提问带上）。 */
  function buildWebQuestion(text, ctx) {
    const c = ctx || {};
    const parts = [];
    if (c.url) parts.push('当前网页：' + (c.title || '') + '（' + c.url + '）');
    if (c.pageText) parts.push('当前网页正文（已截断）：\n' + String(c.pageText).slice(0, 6000));
    if (c.anchor && Number(c.anchor.page) > 0) parts.push('我选中的文字位于第 ' + Math.floor(Number(c.anchor.page)) + ' 页');
    if (c.selection) parts.push('我选中的文字：\n' + String(c.selection).slice(0, 2000));
    if (!parts.length) return text;
    return parts.join('\n\n') + '\n\n【我的问题】\n' + text;
  }

  /** 网页端回答收尾：渲染 Markdown、结束流式状态、落盘到历史对话。 */
  function finishWebAnswer(text, timedOut) {
    const body = String(text || '');
    webMessages.push({ role: 'assistant', content: body, webEnd: webEndReason || '' });
    htmlOf(body).then((html) => {
      // 最终回答沿用最后一段流式气泡；没有（例如上一轮工具收尾后没收到 delta）就新建。
      const target = answerEl || (body ? ensureAnswerBubble('') : null);
      if (target) {
        if (html) target.innerHTML = html;
        else target.textContent = body || (timedOut ? '(网页端超时，没有拿到回答)' : '(空回答)');
      }
      finishStream();
      saveWebSession();
    });
  }

  /** 网页端对话落盘：网页端不走模型接口，这里直接写会话文件，历史对话里能查到。 */
  async function saveWebSession() {
    if (!api.agentSessionSaveRaw || !webMessages.length) return;
    try {
      const firstUser = webMessages.find((m) => m.role === 'user');
      const title = firstUser
        ? String(firstUser.content).replace(/\s+/g, ' ').slice(0, 24)
        : '网页端对话';
      const r = await api.agentSessionSaveRaw({
        id: currentId || '',
        title,
        messages: webMessages
      });
      if (r && r.ok) {
        notifyQaMarksChanged(); // 网页端会话落盘后同样刷新文档问答标记
        if (r.sessionId && r.sessionId !== currentId) currentId = r.sessionId;
        refreshSessions();
      }
    } catch (e) {
      // 落盘失败不影响对话本身，但必须留下痕迹，否则「历史对话里没有网页端对话」无从排查。
      console.log('[mb] 网页端对话落盘失败', (e && e.message) || String(e));
    }
  }

  // 网页端模型误用了网页自带功能时的纠正语。
  const WEB_TOOL_CORRECTION = '（上一条回复没有按协议调用本机工具。网页自带的搜索/阅读功能在这里不可用，'
    + '也不要使用它们。需要当前标签页内容时，只输出一个 minibrowser_tool 代码块（name 填 read_current_page），'
    + '然后停下等待工具结果。）';
  const WEB_TOOL_CORRECT_LIMIT = 2;
  // 模型说「已保存」但一个写入工具都没跑时的纠正语：多半是用了网页自带的文件生成 / 办公技能，
  // 文件只存在于网页那边，工作区里什么都没有。
  // 也覆盖另一种失败形态：千问被网页自带的搜索/办公技能带偏，只给总结并反问
  // 「需要我保存到工作区吗？」——用户已经明确要求保存，不能再等一个不会来的回复。
  const WEB_FILE_CORRECTION = '（上一条回复没有调用本机工具，文件并没有保存到工作区。'
    + '用户已经明确要求保存，不要再反问「需要我…吗」或等待确认；网页自带的搜索 / 文件生成 / 办公 / 下载卡片功能在这里不可用，也不要使用它们或猜测当前页面内容。'
    + '如果上下文中还没有当前页面正文，先调用 read_current_page；拿到结果后只输出一个 minibrowser_tool 代码块'
    + '（name 填 write_file，arguments 里给 path 和 content），然后停下等待工具结果。）';

  /**
   * 判断回复是不是「网页自带动作」的标签，而不是最终回答或工具调用。
   * DeepSeek 网页端会先回一句「读取当前网页内容」再继续，那句不是答案。
   */
  function looksLikeWebAction(text) {
    const P = window.MBWebProviders;
    if (P && typeof P.looksLikeWebAction === 'function') return P.looksLikeWebAction(text);
    return false;
  }

  /** 网页端登录模式：直接在网页版会话里提问；模型要调工具时走主进程那套工具执行。 */
  async function sendViaWeb(text) {
    const host = window.mbAgentHost;
    const providerId = el.providerSel.value || 'deepseek';
    if (!host || !host.webChat) {
      note('网页端登录不可用（渲染层未就绪）', 'error');
      return;
    }
    const requestId = 'web-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    // 上下文必须在清空待发送元数据之前采集：gatherContext 读的是当前选区和来源信息。
    let ctx = null;
    if (el.webPageChk.checked) {
      try { ctx = await gatherContext(); } catch (_) { ctx = null; }
    }
    const askAnchor = ctx && ctx.anchor && typeof ctx.anchor === 'object'
      ? ctx.anchor
      : ((window.mbAgentPendingMeta && window.mbAgentPendingMeta.anchor) || null);
    bubble('user', text, false, null, { anchor: askAnchor });
    el.input.value = '';
    syncSendState();
    updateContextChip('');
    window.mbAgentPendingMeta = null;
    window.mbAgentPendingSelection = '';
    setStreaming(requestId);
    answerEl = bubble('assistant', '正在通过网页端思考…');
    webMessages.push(Object.assign({ role: 'user', content: text }, askAnchor ? { anchor: askAnchor } : {}));

    let question = text;
    if (ctx) question = buildWebQuestion(text, ctx);

    // 工具提示词：网页版聊天没有 system 提示位，只能拼在本次会话的第一条消息前面。
    let prompt = '';
    if (api.agentWebPrompt) {
      try {
        const pr = await api.agentWebPrompt();
        if (pr && pr.ok) prompt = String(pr.prompt || '');
      } catch (_) { prompt = ''; }
    }

    // 用户这次是不是要「保存成文件」；用来识别没调用写入工具（谎报完成或只反问）。
    const wantsFile = /保存|存为|存成|写入|导出/.test(text) &&
      /文件|文档|表格|json|markdown|\.md\b|\.txt\b|\.csv\b|excel|ppt|word/i.test(text);
    let wroteFile = false;
    // 本次任务是否已统一授权：网页端每轮工具调用会新开一次 webTurn，
    // 把授权状态带过去，后续需要确认的工具调用直接连续执行。
    let taskApproved = false;
    // 本轮被「停止」打断过：webChat.send 被中止时返回空串，必须立即收场——
    // 空回复若继续走 agentWebTurn 会被判为 final，命中纠正分支后 continue，
    // 下一轮 webChatSend 会把 sess.aborted 复位并重新发给网页端（循环停不下来）。
    let turnAborted = false;

    for (let round = 0; round < WEB_MAX_ROUNDS; round++) {
      let full = '';
      let reply = '';
      const payload = (round === 0 && prompt) ? (prompt + '\n\n' + question) : question;
      try {
        reply = await host.webChat.send(providerId, payload, {
          onDelta: (d, fullText) => {
            // 整段覆盖而不是追加：网页端回答可能是整体重写，追加会叠出重复文本。
            // 上一轮工具已收尾气泡时这里新建，保证过程按顺序分气泡排列。
            full = typeof fullText === 'string' ? fullText : (full + d);
            const target = ensureAnswerBubble('');
            if (isPlaceholderText(target.textContent)) target.textContent = '';
            target.textContent = full;
            el.messages.scrollTop = el.messages.scrollHeight;
          },
          onAborted: () => {
            turnAborted = true;
            ensureAnswerBubble('').textContent = '已取消。';
            finishStream();
          },
          onEnd: (reason) => { webEndReason = reason || ''; },
          onRaw: (raw) => { webRaw = String(raw || ''); }
        });
      } catch (e) {
        ensureAnswerBubble('').textContent = '网页端对话失败：' + ((e && e.message) || String(e));
        finishStream();
        return;
      }
      reply = String(reply || full || '');

      // 用户已点「停止」（onAborted 触发过、send 返回了空串）：立即收场，
      // 不再进 agentWebTurn / 纠正轮——否则空回复被判 final 后循环会继续
      // 向网页端重发，且期间审批卡片因 requestId 变化不再显示。
      if (turnAborted) return;

      // 交给主进程：解析工具调用 → 执行（含用户确认）→ 返回要回填的结果。
      // 与 API Key 模式共用同一套工具实现，所以网页端也能读当前页 / 搜索 / 开标签 / 存收藏。
      let turn = null;
      try {
        turn = await api.agentWebTurn({ requestId, text: reply, raw: webRaw, taskApproved });
      } catch (e) {
        turn = { ok: false, error: (e && e.message) || String(e) };
      }
      if (!turn || !turn.ok) {
        ensureAnswerBubble('').textContent = '网页端对话失败：' + ((turn && turn.error) || '未知错误');
        finishStream();
        return;
      }
      if (turn.taskApproved) taskApproved = true;
      // 用户点了「停止」：主进程把正在等待的确认按取消处理，这一轮直接收场。
      if (turn.aborted) {
        ensureAnswerBubble('').textContent = '已取消。';
        finishStream();
        return;
      }
      if (turn.final) {
        // 模型可能用了网页自带的功能（DeepSeek 网页端会先回一句「读取当前网页内容」），
        // 那既不是最终答案也没调用我们的工具 —— 纠正一次，让它按协议输出工具块。
        if (round < WEB_TOOL_CORRECT_LIMIT && looksLikeWebAction(reply)) {
          question = text + '\n\n' + WEB_TOOL_CORRECTION;
          closeAnswerBubble();
          note('网页端模型改用了网页自带的功能，已让它改用本机工具', 'muted');
          continue;
        }
        // 用户要的是「保存成文件」，模型却说「已完成」，而本轮一个写入工具都没跑过：
        // 先纠正一次；纠正完还是这样，就必须明说文件没保存，不能让用户以为存好了。
        const claimsSaved = /已完成|已保存|已生成|保存成功|已写入/.test(reply) &&
          /文件|json|markdown|文档|表格/i.test(reply);
        // 关键：不能只在「模型声称已保存」时才纠正。
        // 千问常只回一句「需要我把这份总结保存到工作区吗？」——既没保存，也没声称完成；
        // 如果因此跳过纠正，就只剩一句红字提醒，用户的任务实际没有执行。
        if (wantsFile && !wroteFile && round < WEB_TOOL_CORRECT_LIMIT) {
          question = text + '\n\n' + WEB_FILE_CORRECTION;
          closeAnswerBubble();
          note(claimsSaved
            ? '模型没有调用写入工具，文件并未保存，已让它改用 write_file'
            : '模型没有调用写入工具（只追问、未执行保存），已要求它直接调用 write_file', 'muted');
          continue;
        }
        if (wantsFile && !wroteFile) {
          note('注意：本轮没有执行任何写入工具，文件并未保存到工作区。', 'error');
        }
        finishWebAnswer(reply);
        return;
      }
      // 有工具调用：主进程已通过事件发出工具记录与确认卡片（工具事件已收尾
      // 上一段文字气泡）；这里把工具结果回填给网页端，进入下一轮。
      for (const r of (turn.results || [])) {
        if (!r || !r.name) continue;
        if (r.ok && (r.name === 'write_file' || r.name === 'edit_file' || r.name === 'save_text_clip')) wroteFile = true;
        // 网页端会话原本只存 user/assistant，导致「执行产物」面板扫不到网页端
        // 生成的文件（对话里点了会提示未找到）。工具结果与 API 模式一样入库。
        webMessages.push({
          role: 'tool',
          name: r.name,
          content: typeof r.content === 'string'
            ? r.content
            : JSON.stringify(r.content == null ? {} : r.content),
          at: Date.now()
        });
      }
      // 立即落盘一次：产物面板扫描的是磁盘上的会话文件，不落盘还看不到刚写的文件。
      await saveWebSession();
      closeAnswerBubble();
      question = String(turn.text || '');
      note('已回传工具结果，等待网页端继续回答…', 'muted');
    }
    ensureAnswerBubble('').textContent = '网页端工具调用轮次用尽。';
    finishStream();
  }

  function wire() {
    // ---- 对话消息内选区浮动菜单 ----
    // mouseup 后延迟一帧，等浏览器完成选区快照；用 mousedown 判定避免与拖选冲突。
    el.messages.addEventListener('mouseup', () => setTimeout(showSelMenu, 0));
    el.messages.addEventListener('scroll', hideSelMenu);
    // 点浮动菜单本身不要清空选区（否则按钮 click 时拿不到文本），用已缓存的 selMenuText。
    el.selMenu.addEventListener('mousedown', (e) => e.preventDefault());
    el.selCopy.addEventListener('click', async () => {
      if (!selMenuText) return;
      const ok = await copyText(selMenuText);
      showSelToast(ok ? '已复制' : '复制失败');
      hideSelMenu();
    });
    el.selAdd.addEventListener('click', async () => {
      if (!selMenuText) return;
      const text = selMenuText;
      // 1) 复制粘贴到输入框：选中的文字进输入框，用户可接着改写再发送。
      //    顺带写入剪贴板，等同于一次「复制粘贴」，方便粘到别处。
      await copyText(text);
      pasteIntoInput(text);
      // 2) 上下文提示条保留：文本仍作为 ctx.selection 随下一条消息发给模型。
      //    不自动发送——用户可先改问题再发。
      updateContextChip(text);
      hideSelMenu();
      showSelToast('已粘贴到输入框');
    });
    // 收藏：写入独立于会话文件的 TextClips/ 记录（同时进入个人知识库），
    // 因此删除对话只删 AgentSessions 里的会话文件，不会影响已收藏的内容。
    el.selFav.addEventListener('click', async () => {
      if (!selMenuText) return;
      const text = selMenuText;
      hideSelMenu();
      if (!api.saveTextClip) {
        showSelToast('当前环境不支持收藏');
        return;
      }
      // 标题尽量带上会话所属文档/标题，方便在文字收藏与知识库里辨认来源
      const s = findSession(currentId);
      const baseTitle = s
        ? String(s.docTitle || s.title || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        : '';
      const title = baseTitle ? ('智能体对话收藏 · ' + baseTitle) : '智能体对话收藏';
      const url = s && s.docKey && /^https?:\/\//i.test(String(s.docKey)) ? String(s.docKey) : '';
      try {
        const r = await api.saveTextClip({ text, title, url });
        if (r && r.ok) showSelToast('已收藏到文字收藏');
        else showSelToast('收藏失败：' + ((r && r.error) || '未知错误'));
      } catch (e) {
        showSelToast('收藏失败：' + ((e && e.message) || e));
      }
    });
    // 点击菜单外部时收起（排除菜单自身与消息区里的拖选）。
    document.addEventListener('mousedown', (e) => {
      if (el.selMenu.classList.contains('hidden')) return;
      if (el.selMenu.contains(e.target)) return;
      hideSelMenu();
    });

    el.newBtn.addEventListener('click', () => {
      currentId = '';
      webMessages = [];
      renderTodos([]);
      renderUsage(null);
      renderSessions();
      renderWelcome();
    });
    // 整个标题栏（含右侧图标）都可切换显隐；图标按钮的 click 会冒泡到这里，
    // 因此只在父级监听一次，避免点图标时切换两下。
    el.historyHead.addEventListener('click', () => {
      setHistoryCollapsed(!historyCollapsed);
    });
    el.historyList.addEventListener('click', (e) => {
      // 多选勾选框：不触发打开会话
      const chk = e.target.closest('.ag-history-check');
      if (chk) {
        const id = chk.dataset.id;
        if (chk.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        const row = chk.closest('.ag-history-item');
        if (row) row.classList.toggle('selected', chk.checked);
        return;
      }
      // 重命名输入框：点击不冒泡打开会话
      if (e.target.closest('.ag-history-rename-input')) return;
      // 「···」按钮：打开操作菜单
      const more = e.target.closest('.ag-history-more');
      if (more) {
        e.stopPropagation();
        openSessionMenu(more, more.dataset.id);
        return;
      }
      const item = e.target.closest('.ag-history-item');
      if (!item || !item.dataset.id) return;
      if (multiSelect) {
        // 多选模式下点击整行 = 切换勾选
        const id = item.dataset.id;
        const on = !selectedIds.has(id);
        if (on) selectedIds.add(id); else selectedIds.delete(id);
        item.classList.toggle('selected', on);
        const chk = item.querySelector('.ag-history-check');
        if (chk) chk.checked = on;
        return;
      }
      if (item.dataset.id !== currentId) loadChat(item.dataset.id);
    });
    // 重命名输入框：回车提交，失焦提交，Esc 取消
    el.historyList.addEventListener('keydown', (e) => {
      const input = e.target.closest('.ag-history-rename-input');
      if (!input) return;
      if (e.key === 'Enter') { e.preventDefault(); commitRename(input.dataset.id, input.value); }
      else if (e.key === 'Escape') { e.preventDefault(); renamingId = ''; renderSessions(); }
    });
    el.historyList.addEventListener('focusout', (e) => {
      const input = e.target.closest('.ag-history-rename-input');
      if (input && renamingId === input.dataset.id) commitRename(input.dataset.id, input.value);
    });

    // 操作菜单点击：分发到对应操作
    document.addEventListener('click', (e) => {
      // 知识库引用链接 [标题](mb-kb://entry/<id>)：打开知识库面板并定位到该条目，
      // 不让浏览器把它当作外部协议导航。
      const kbLink = e.target && e.target.closest ? e.target.closest('a.mb-kb-ref') : null;
      if (kbLink) {
        e.preventDefault();
        e.stopPropagation();
        const href = String(kbLink.getAttribute('href') || '');
        const m = /^mb-kb:\/\/entry\/(.+)$/i.exec(href);
        let kbId = m ? m[1] : '';
        try { kbId = decodeURIComponent(kbId); } catch (_) { /* 保留原串 */ }
        if (kbId && window.mbKnowledgeBaseUI && typeof window.mbKnowledgeBaseUI.openEntry === 'function') {
          window.mbKnowledgeBaseUI.openEntry(kbId);
        }
        return;
      }
      const mi = e.target.closest('.ag-session-menu-item');
      if (mi) {
        const id = mi.dataset.id;
        const act = mi.dataset.act;
        closeSessionMenu();
        if (act === 'rename') doRename(id);
        else if (act === 'pin') {
          const s = findSession(id);
          if (s) doPin(id, !s.pinned);
        }
        else if (act === 'export') doExport(id);
        else if (act === 'multiselect') { toggleMultiSelect(true); if (id) selectedIds.add(id); renderSessions(); }
        else if (act === 'delete') doDeleteOne(id);
        return;
      }
      // 点击空白处关闭菜单
      if (openMenu && !e.target.closest('.ag-history-more')) closeSessionMenu();
    });
    window.addEventListener('resize', closeSessionMenu);

    // 批量操作条
    el.batchBar.addEventListener('click', async (e) => {
      const b = e.target.closest('.ag-batch-btn');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'done') { toggleMultiSelect(false); return; }
      if (act === 'all') {
        const all = sessions.every((s) => selectedIds.has(s.id));
        selectedIds.clear();
        if (!all) sessions.forEach((s) => selectedIds.add(s.id));
        renderSessions();
        return;
      }
      const ids = Array.from(selectedIds);
      if (!ids.length) { note('请先勾选要操作的对话', 'muted'); return; }
      if (act === 'pin' || act === 'unpin') {
        if (!api.agentSessionPinBatch) return;
        try {
          const r = await api.agentSessionPinBatch(ids, act === 'pin');
          if (r && r.ok) { note('已' + (act === 'pin' ? '置顶' : '取消置顶') + ' ' + (r.changed || 0) + ' 个对话', 'muted'); await refreshSessions(); }
          else note('批量操作失败：' + ((r && r.error) || '未知错误'), 'error');
        } catch (err) {
          note('批量操作失败：' + ((err && err.message) || err), 'error');
        }
      } else if (act === 'delete') {
        if (!api.agentSessionDeleteBatch) return;
        if (!window.confirm('删除选中的 ' + ids.length + ' 个对话？会话文件会移入回收站。')) return;
        try {
          const r = await api.agentSessionDeleteBatch(ids);
          if (r && r.ok) {
            if (selectedIds.has(currentId)) { currentId = ''; renderWelcome(); }
            note('已删除 ' + (r.changed || 0) + ' 个对话', 'muted');
            notifyQaMarksChanged();
            await refreshSessions();
          } else note('批量删除失败：' + ((r && r.error) || '未知错误'), 'error');
        } catch (err) {
          note('批量删除失败：' + ((err && err.message) || err), 'error');
        }
      }
    });
    // 齿轮：打开 / 关闭独立设置弹窗。
    el.setBtn.addEventListener('click', async () => {
      if (!el.dlgMask) return;
      if (el.dlgMask.classList.contains('hidden')) await openSettingsDialog();
      else closeSettingsDialog();
    });
    // 登录方式切换：API Key（默认）/ 网页端登录
    el.modeSel.addEventListener('change', () => {
      applyAuthMode(el.modeSel.value, true);
      if (currentAuthMode() === 'web') refreshWebStatus();
      syncSettingsSummaries();
    });
    el.providerSel.addEventListener('change', () => {
      el.webStatus.textContent = '';
      el.webStatus.className = 'ag-config-status';
      if (api.agentConfigSet) api.agentConfigSet({ webProvider: el.providerSel.value }).catch(() => {});
      refreshWebStatus();
      syncAuthBadge();
    });
    el.webLoginBtn.addEventListener('click', () => {
      const host = window.mbAgentHost;
      if (!host || !host.webChat) {
        el.webStatus.textContent = '网页端登录不可用';
        el.webStatus.className = 'ag-config-status warn';
        return;
      }
      const r = host.webChat.openLogin(el.providerSel.value);
      if (r && r.ok) {
        el.webStatus.textContent = '已打开网页登录页：在那个标签页完成登录，回来点「检测登录状态」。';
        el.webStatus.className = 'ag-config-status';
      } else {
        el.webStatus.textContent = '打开失败：' + ((r && r.error) || '未知错误');
        el.webStatus.className = 'ag-config-status warn';
      }
    });
    el.webProbeBtn.addEventListener('click', () => { refreshWebStatus(); });
    el.webLogoutBtn.addEventListener('click', async () => {
      const host = window.mbAgentHost;
      if (!host || !host.webChat) return;
      el.webStatus.textContent = '正在退出登录…';
      const r = await host.webChat.logout(el.providerSel.value);
      el.webStatus.textContent = r && r.cleared
        ? '已退出登录（该站点的登录态已清除）。'
        : '已关闭网页端会话（站点 cookie 可能仍保留）。';
      el.webStatus.className = 'ag-config-status';
    });
    // 「附带当前页正文」两个模式共用同一项配置，改一处同步另一处。
    el.webPageChk.addEventListener('change', () => {
      el.pageChk.checked = el.webPageChk.checked;
      if (api.agentConfigSet) api.agentConfigSet({ includePage: el.webPageChk.checked }).catch(() => {});
    });
    el.pageChk.addEventListener('change', () => {
      el.webPageChk.checked = el.pageChk.checked;
    });
    // 三期：角色增删改 / MCP 手动重连
    el.roleAddBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      // 网页端模式下这块已置灰禁用，这里再兜一层，避免脚本/回车等方式绕过。
      if (currentAuthMode() === 'web') return;
      const name = el.roleNameInput.value.trim();
      const prompt = el.rolePromptInput.value.trim();
      if (!name || !prompt) {
        el.advancedStatus.textContent = '请填写角色名与系统提示词';
        el.advancedStatus.className = 'ag-config-status warn';
        return;
      }
      const id = 'role-' + Date.now().toString(36);
      const roles = ((cfg && cfg.roles) || []).concat([{ id, name, systemPrompt: prompt, skills: [] }]);
      const patch = { roles, activeRole: id };
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.roleNameInput.value = '';
        el.rolePromptInput.value = '';
        el.promptStatus.textContent = '已添加角色：' + name;
        el.promptStatus.className = 'ag-config-status';
        syncSettingsSummaries();
      } else {
        el.promptStatus.textContent = '添加失败：' + ((r && r.error) || '未知错误');
        el.promptStatus.className = 'ag-config-status warn';
      }
    });
    el.roleDelBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      if (currentAuthMode() === 'web') return;
      const id = el.roleSel.value;
      if (id === 'default') return;
      const roles = ((cfg && cfg.roles) || []).filter((r) => r.id !== id);
      const patch = { roles, activeRole: 'default' };
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.promptStatus.textContent = '已删除角色';
        el.promptStatus.className = 'ag-config-status';
        syncSettingsSummaries();
      } else {
        el.promptStatus.textContent = '删除失败：' + ((r && r.error) || '未知错误');
        el.promptStatus.className = 'ag-config-status warn';
      }
    });
    el.mcpSyncBtn.addEventListener('click', async () => {
      if (!api.agentMcpSync) return;
      el.mcpStatus.textContent = '正在重连 MCP…';
      const list = await api.agentMcpSync();
      el.mcpStatus.textContent = (list || []).map((s) =>
        s.id + '：' + (s.ok ? '已连接（' + s.tools.length + ' 工具）' : '失败 — ' + s.error)).join('；') || '无 MCP server';
    });
    // 扩展分类独立保存：这里只落盘 MCP server 列表。
    el.advancedSaveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = {};
      if (patchMcpServers(patch) === null) return;
      el.advancedStatus.textContent = '正在保存…';
      el.advancedStatus.className = 'ag-config-status';
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.advancedStatus.textContent = '已保存扩展设置。';
        el.advancedStatus.className = 'ag-config-status ok';
        syncSettingsSummaries();
      } else {
        el.advancedStatus.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.advancedStatus.className = 'ag-config-status warn';
      }
    });
    // 角色与技能 / 权限与隐私 / 网页交互：三个分类各自保存，互不影响。
    el.promptSaveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = patchPromptSettings({});
      el.promptStatus.textContent = '正在保存…';
      el.promptStatus.className = 'ag-config-status';
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.promptStatus.textContent = '已保存角色与技能设置。';
        el.promptStatus.className = 'ag-config-status ok';
        syncSettingsSummaries();
      } else {
        el.promptStatus.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.promptStatus.className = 'ag-config-status warn';
      }
    });
    el.permSaveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = patchPermissions({});
      el.permStatus.textContent = '正在保存…';
      el.permStatus.className = 'ag-config-status';
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.permStatus.textContent = '已保存权限与隐私设置。';
        el.permStatus.className = 'ag-config-status ok';
        syncSettingsSummaries();
      } else {
        el.permStatus.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.permStatus.className = 'ag-config-status warn';
      }
    });
    el.webInteractSaveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = patchWebInteract({});
      el.webInteractStatus.textContent = '正在保存…';
      el.webInteractStatus.className = 'ag-config-status';
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.webInteractStatus.textContent = '已保存网页交互设置。';
        el.webInteractStatus.className = 'ag-config-status ok';
        syncSettingsSummaries();
      } else {
        el.webInteractStatus.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.webInteractStatus.className = 'ag-config-status warn';
      }
    });
    // 弹窗：分类切换 / 关闭按钮 / 点遮罩关闭 / Esc 关闭。
    for (const [catId, item] of Object.entries(el.dlgNavItems)) {
      item.btn.addEventListener('click', () => selectSettingsCategory(catId));
    }
    el.dlgClose.addEventListener('click', closeSettingsDialog);
    el.dlgMask.addEventListener('mousedown', (e) => {
      if (e.target === el.dlgMask) closeSettingsDialog();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!el.dlgMask || el.dlgMask.classList.contains('hidden')) return;
      e.preventDefault();
      closeSettingsDialog();
    });
    el.presetSel.addEventListener('change', () => {
      const p = (cfg && cfg.presets || []).find((x) => x.id === el.presetSel.value);
      if (!p) { syncAuthBadge(); return; }
      el.baseInput.value = p.baseUrl;
      el.modelInput.value = p.model;
      syncAuthBadge();
      syncSettingsSummaries();
    });
    // 自定义接口地址时，徽标跟着主机名实时更新
    el.baseInput.addEventListener('input', syncAuthBadge);
    el.saveBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      const patch = {
        baseUrl: el.baseInput.value,
        model: el.modelInput.value,
        includePage: el.pageChk.checked,
        autoTitle: el.titleChk.checked
      };
      if (el.keyInput.value) patch.apiKey = el.keyInput.value;
      const r = await api.agentConfigSet(patch);
      if (r && r.ok) {
        fillConfig(r.config);
        el.keyInput.value = '';
        el.status.textContent = '已保存。';
        syncSettingsSummaries();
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
        includePage: el.pageChk.checked,
        autoTitle: el.titleChk.checked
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
    // 清除密钥：表单留空只会「不修改」，删除必须走这个显式入口（后端支持传空串清空）。
    el.keyClearBtn.addEventListener('click', async () => {
      if (!api.agentConfigSet) return;
      if (!window.confirm('清除本机保存的 API key？清除后需要重新填写才能继续使用 API Key 模式。')) return;
      el.status.textContent = '正在清除密钥…';
      el.status.className = 'ag-config-status';
      const r = await api.agentConfigSet({ apiKey: '' });
      if (r && r.ok) {
        el.keyInput.value = '';
        applyKeyState(r.config);
        el.status.textContent = '已清除本机保存的密钥。';
        el.status.className = 'ag-config-status ok';
      } else {
        el.status.textContent = '清除失败：' + ((r && r.error) || '未知错误');
        el.status.className = 'ag-config-status warn';
      }
    });
    el.contextClear.addEventListener('click', () => updateContextChip(''));
    // 星标按钮：当前输入存为常用提问；mousedown 阻止默认以保持输入框焦点。
    el.addPromptBtn.addEventListener('mousedown', (e) => e.preventDefault());
    el.addPromptBtn.addEventListener('click', addQuickPrompt);
    el.input.addEventListener('dblclick', togglePromptMenu);
    // 点面板其它位置时收起；点浮层内部不收起（否则选不中）。
    document.addEventListener('mousedown', (e) => {
      if (promptMenuEl && !promptMenuEl.classList.contains('hidden') &&
          !promptMenuEl.contains(e.target)) {
        hidePromptMenu();
      }
    }, true);
    el.input.addEventListener('input', syncSendState);
    el.sendBtn.addEventListener('click', send);
    el.micBtn.addEventListener('click', () => { toggleMic(); });
    // 语音识别设置：复用智能体密钥 / 预设联动 / 保存 / 测试 / 清除密钥
    el.asrInheritChk.addEventListener('change', () => {
      const info = asr.inherit;
      if (el.asrInheritChk.checked && info) {
        const cap = info.capability || {};
        if (info.agentBaseUrl) el.asrBaseInput.value = info.agentBaseUrl;
        if (cap.mode) el.asrModeSel.value = cap.mode;
        if (cap.mode === 'deepseek') el.asrModelInput.value = '';
        else if (cap.model) el.asrModelInput.value = cap.model;
      }
      syncAsrModelState();
      syncAsrInheritUi(info);
      syncAsrKeyUi(asr.cfg);
    });
    el.asrPresetSel.addEventListener('change', () => {
      const id = el.asrPresetSel.value;
      const list = (asr.cfg && asr.cfg.presets) || [];
      const p = list.find((x) => x.id === id);
      if (!p) return;
      el.asrBaseInput.value = p.baseUrl || '';
      el.asrModelInput.value = p.model || '';
      el.asrModeSel.value = ['openai', 'qwen', 'deepseek'].indexOf(p.mode) >= 0 ? p.mode : 'openai';
      syncAsrModelState();
      el.asrStatus.textContent = '';
    });
    el.asrSaveBtn.addEventListener('click', async () => {
      if (!api.asrConfigSet) return;
      const inherited = !!el.asrInheritChk.checked;
      const patch = {
        enabled: el.asrEnableChk.checked,
        inheritAgent: inherited,
        provider: el.asrPresetSel.value || 'custom',
        baseUrl: el.asrBaseInput.value,
        model: el.asrModelInput.value,
        mode: el.asrModeSel.value || 'openai',
        language: el.asrLangSel.value || 'zh'
      };
      // 复用模式下不提交密钥：请求时直接用智能体那把，这里再存一份反而会过期。
      if (!inherited && el.asrKeyInput.value) patch.apiKey = el.asrKeyInput.value;
      el.asrStatus.textContent = '正在保存…';
      el.asrStatus.className = 'ag-config-status';
      const r = await api.asrConfigSet(patch);
      if (r && r.ok) {
        asr.cfg = r.config;
        fillAsrForm(r.config);
        el.asrStatus.textContent = '语音设置已保存。';
        el.asrStatus.className = 'ag-config-status ok';
      } else {
        el.asrStatus.textContent = '保存失败：' + ((r && r.error) || '未知错误');
        el.asrStatus.className = 'ag-config-status warn';
      }
    });
    el.asrTestBtn.addEventListener('click', async () => {
      if (!api.asrTest) return;
      const patch = {
        baseUrl: el.asrBaseInput.value,
        model: el.asrModelInput.value,
        mode: el.asrModeSel.value || 'openai',
        language: el.asrLangSel.value || 'zh'
      };
      if (el.asrKeyInput.value) patch.apiKey = el.asrKeyInput.value;
      el.asrStatus.textContent = '正在测试…';
      el.asrStatus.className = 'ag-config-status';
      const r = await api.asrTest(patch);
      if (r && r.ok) {
        el.asrStatus.textContent = '连接正常' + (r.note ? '：' + r.note : '');
        el.asrStatus.className = 'ag-config-status ok';
      } else {
        el.asrStatus.textContent = '连接失败：' + ((r && r.error) || '未知错误');
        el.asrStatus.className = 'ag-config-status warn';
      }
    });
    el.asrClearKeyBtn.addEventListener('click', async () => {
      if (!api.asrConfigSet) return;
      if (!window.confirm('清除本机保存的语音识别密钥？清除后需要重新填写才能继续用语音输入。')) return;
      const r = await api.asrConfigSet({ apiKey: '' });
      if (r && r.ok) {
        asr.cfg = r.config;
        fillAsrForm(r.config);
        el.asrStatus.textContent = '已清除语音识别密钥。';
        el.asrStatus.className = 'ag-config-status ok';
      } else {
        el.asrStatus.textContent = '清除失败：' + ((r && r.error) || '未知错误');
        el.asrStatus.className = 'ag-config-status warn';
      }
    });
    el.stopBtn.addEventListener('click', () => {
      if (!streamingId) return;
      // 网页端模式没有主进程请求，改为中断网页端轮询。
      if (currentAuthMode() === 'web') {
        const host = window.mbAgentHost;
        if (host && host.webChat) host.webChat.abort(el.providerSel.value);
        // 主进程里可能正卡在工具确认卡片上：一并通知，否则会一直挂到审批超时。
        if (api.agentStop) api.agentStop(streamingId);
        return;
      }
      if (!api.agentStop) return;
      api.agentStop(streamingId);
    });
    el.input.addEventListener('compositionstart', () => { composing = true; });
    el.input.addEventListener('compositionend', () => {
      composing = false;
      lastCompositionEnd = Date.now();
    });
    el.input.addEventListener('keydown', (e) => {
      // 中文/日文等输入法组合期间：Enter 是用来选字的，绝不能当「发送」。
      // isComposing / keyCode 229 覆盖大多数输入法；composing 与宽限窗口覆盖
      // 「候选词确认时 compositionend 已经结束，但 Enter 才到达」的实现。
      if (composing || e.isComposing || e.keyCode === 229) return;
      // 录音中按 Esc：放弃这次录音（不识别、不上传）。
      if (e.key === 'Escape' && asr.recording) {
        e.preventDefault();
        cancelMic();
        return;
      }
      if (e.key === 'Escape' && promptMenuEl && !promptMenuEl.classList.contains('hidden')) {
        e.preventDefault();
        hidePromptMenu();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (Date.now() - lastCompositionEnd < 80) return;
        e.preventDefault();
        hidePromptMenu();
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
      api.onAgentOpenTab(({ url, mode }) => {
        if (window.mbAgentHost && window.mbAgentHost.openTab) window.mbAgentHost.openTab(url, { mode });
      });
    }
    // search_web：用隐藏 webview 跑多引擎搜索并解析出结构化条目，
    // 不打开可见标签、不打断当前浏览。
    if (api.onAgentSearchRequest) {
      api.onAgentSearchRequest(async ({ token, query, kind }) => {
        let payload = {
          url: '', title: '', text: '', results: [],
          error: '当前环境不支持后台搜索'
        };
        if (window.mbAgentHost && window.mbAgentHost.readSearch) {
          try {
            payload = (await window.mbAgentHost.readSearch(query, kind)) || payload;
          } catch (e) {
            payload = {
              url: '', title: '', text: '', results: [],
              error: '后台搜索失败：' + ((e && e.message) || String(e))
            };
          }
        }
        if (api.agentSearchResponse) api.agentSearchResponse(token, payload);
      });
    }
    // control_document：执行主进程下发的文档控制命令（跳页/缩放/查找/切标签/开文件），
    // 具体动作由 renderer.js 的 mbAgentHost.docCommand 统一调度。
    if (api.onAgentDocCommand) {
      api.onAgentDocCommand(async ({ token, args }) => {
        let result = { ok: false, error: '当前环境不支持文档控制' };
        if (window.mbAgentHost && window.mbAgentHost.docCommand) {
          try {
            result = (await window.mbAgentHost.docCommand(args)) || result;
          } catch (e) {
            result = { ok: false, error: '文档控制执行失败：' + ((e && e.message) || String(e)) };
          }
        }
        if (api.agentDocCommandResponse) api.agentDocCommandResponse(token, result);
      });
    }
  }

  /**
   * 供 renderer.js 右键菜单 / 文档划词卡片调用：展开侧边栏、带上选区与来源链接并预填问题。
   * opts.autoSend 为 true 时预填后立即发送（文档划词卡片「在智能体中解释」）。
   */
  window.mbAgentAsk = function (selection, meta, opts) {
    const text = String(selection || '').trim();
    if (!text) return;
    if (window.setSidebarCollapsed) window.setSidebarCollapsed(false);
    const ctx = Object.assign({}, meta || {}, { selection: text });
    window.mbAgentPendingMeta = ctx;
    window.mbAgentPendingSelection = text;
    updateContextChip(text, ctx);
    el.input.value = '请解释下面这段网页文字：\n' + text.slice(0, 4000);
    syncSendState();
    el.input.focus();
    // 默认只预填，让用户能先改问题再发送；文档划词卡片传 autoSend 时直接发送。
    if (opts && opts.autoSend) send();
  };

  buildDom();
  wire();
  selectSettingsCategory(settingsCat);
  syncAuthBadge();
  syncSendState();
  // 恢复上次的历史列表收起状态（默认展开）。
  try {
    historyCollapsed = localStorage.getItem(HISTORY_COLLAPSE_KEY) === '1';
  } catch (_) {
    historyCollapsed = false;
  }
  syncHistoryUi();
  renderWelcome();
  if (api.agentConfigGet) {
    api.agentConfigGet().then((c) => {
      fillConfig(c);
      // 语音识别配置独立一份，启动时一起拉回来
      // （先拿智能体的接口 / 密钥状态，再填表单，继承开关才知道能不能用）。
      loadAsrInheritInfo().then(loadAsrConfig).then(fillAsrForm);
      // 网页端登录模式：启动时顺手检测一次登录状态。
      if (currentAuthMode() === 'web') refreshWebStatus();
    }).catch(() => {});
  }
  refreshSessions();
})();
