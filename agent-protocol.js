'use strict';

/**
 * 智能体协议纯逻辑（不依赖 Electron / DOM，可在 Node 中直接单测）。
 *
 * 负责：
 *  - OpenAI 兼容 chat/completions 的 SSE 分帧与 delta 解析
 *  - 流式 tool_calls 的累积与参数校验（工具白名单）
 *  - 配置校验 / 密钥脱敏 / 上下文文本格式化
 *  - Markdown 回答的安全渲染（先丢原始 HTML，再限制链接协议）
 *
 * 网络、会话落盘、IPC 都在 agent-core.js；这里只放可确定性地测试的部分。
 */

const { marked } = require('./vendor/marked.js');

const DEFAULT_CONFIG = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
  includePage: false,
  maxTokens: 2048,
  temperature: 0.3,
  // 标题自动总结会额外调用一次模型；关掉后只用本地文本兜底，不产生 API 花费。
  autoTitle: true
};

// 预设只负责填 baseUrl / model；密钥始终由用户自己填，不内置任何值。
const PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needsKey: true },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needsKey: true },
  { id: 'ollama', label: 'Ollama（本地）', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5', needsKey: false },
  { id: 'custom', label: '自定义兼容接口', baseUrl: '', model: '', needsKey: true }
];

const MAX_SELECTION_CHARS = 20000;
const MAX_PAGE_CHARS = 12000;
const MAX_MESSAGE_CHARS = 60000;
const MAX_HISTORY_MESSAGES = 40;
const MAX_TOOL_ROUNDS = 5;
const TOOL_APPROVAL_TIMEOUT_MS = 60000; // 等待用户确认的上限；超时按拒绝处理，不让请求无限挂着

const SYSTEM_PROMPT = [
  '你是 MiniBrowser 浏览器侧边栏里的网页助手，使用简体中文回答，力求简洁、准确、结构化。',
  '可用工具：read_current_page（读取当前网页正文）、search_web（用必应搜索并打开新标签）、',
  'open_tab（打开指定网址）、save_text_clip（把一段文字存入浏览器的文字收藏）。',
  '需要引用当前网页内容时，先调用 read_current_page；不要凭空编造网页里没有的内容。',
  '当前页面是本地 PDF 时，read_current_page 与上下文里给出的是阅读器正在显示的那一页文字（会标明页码），',
  '并附带相邻几页的正文（标着页码）；用户问“这一段前后怎么说”时优先看相邻页。',
  '回答时以当前页内容为准，不要臆造其它页的内容。',
  '若结果提示「PDF 阅读器尚未就绪」，说明文件还在加载，请直接告诉用户等加载完成后再问，',
  '不要据此回答内容，也不要改用自己的知识冒充书中原文。',
  '若上下文里有「选中链接正文」，那是用户所选文字所属文章的全文，回答应优先依据它，',
  '不要再说“没有找到相关信息”；只有正文读取失败时才如实说明并基于选中文字本身回答。',
  '调用工具后根据返回结果继续回答；没有工具结果支撑的事实要明确说明不确定。',
  '打开外部网址与保存文字收藏属于有副作用的工具，需用户确认后才会执行；',
  '若返回「用户已拒绝」，请如实说明该操作未执行，不要重试或改换别的工具绕过确认。'
].join('');

// 工具风险分级：只读工具自动执行；有副作用（改变浏览状态或落盘）的工具需用户确认。
const TOOL_RISK = {
  read_current_page: 'safe',
  search_web: 'safe',
  open_tab: 'confirm',
  save_text_clip: 'confirm'
};

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_current_page',
      description: '读取当前活动标签页的可见正文与页面信息。用户问“这个页面讲了什么/总结/翻译本页”时使用。若当前是本地 PDF，返回阅读器正在显示的那一页的文字（带页码），并附带相邻几页的正文。',
      parameters: {
        type: 'object',
        properties: {
          neighbors: {
            type: 'integer',
            description: 'PDF 场景下额外返回相邻几页的正文（当前页前后各几页，取 0~3，默认 1）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: '用必应搜索关键词，并在浏览器里打开搜索结果标签页。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词' } },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'open_tab',
      description: '在浏览器中打开一个 http/https 网址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '完整 http(s) 网址' } },
        required: ['url'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_text_clip',
      description: '把用户指定或选中的文字保存为浏览器文字收藏（JSON 文件）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要保存的正文' },
          title: { type: 'string', description: '可选的标题' },
          url: { type: 'string', description: '可选的来源网址' }
        },
        required: ['text'],
        additionalProperties: false
      }
    }
  }
];

const ALLOWED_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));

/**
 * 工具是否需要用户确认。未知工具按「需确认」处理（fail-closed），
 * 虽然 parseToolArguments 会先拦掉未知工具，这里仍兜底避免绕过。
 */
function toolNeedsApproval(name) {
  return TOOL_RISK[String(name || '')] !== 'safe';
}

/** 审批摘要：给确认卡片显示「要做什么」，内容是纯展示，不做 HTML 拼接。 */
function describeToolAction(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'open_tab') return { title: '打开外部网址', detail: safeHttpUrl(a.url) || String(a.url || '') };
  if (name === 'save_text_clip') {
    const text = String(a.text || '');
    return {
      title: '保存到文字收藏',
      detail: (a.title ? String(a.title).slice(0, 60) + ' · ' : '') +
        text.length + ' 字' + (a.url ? ' · ' + safeHttpUrl(a.url) : '')
    };
  }
  return { title: '执行工具：' + String(name || ''), detail: '' };
}

/** 构造审批请求事件（主进程 → 渲染层）。token 用于回传时精确匹配，避免并发串台。 */
function makeApprovalRequest(requestId, callId, name, args) {
  const desc = describeToolAction(name, args);
  return {
    type: 'approval',
    requestId: String(requestId || ''),
    callId: String(callId || ''),
    token: 'appr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    name: String(name || ''),
    title: desc.title,
    detail: desc.detail,
    timeoutMs: TOOL_APPROVAL_TIMEOUT_MS
  };
}

/** 校验渲染层回传的审批结果；只接受已知 token 与布尔 approved。 */
function validateApprovalResponse(payload, expectedToken) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: '审批回传格式错误' };
  if (!expectedToken || payload.token !== expectedToken) return { ok: false, error: '审批令牌不匹配' };
  if (typeof payload.approved !== 'boolean') return { ok: false, error: '审批结果必须是布尔值' };
  return { ok: true, approved: payload.approved };
}

/** 只放行 http(s)，避免模型参数把 open_tab 变成任意协议入口。 */
function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch (_) {
    return '';
  }
}

function truncateText(text, max) {
  const s = String(text == null ? '' : text);
  const limit = Number.isFinite(max) && max > 0 ? max : MAX_PAGE_CHARS;
  return s.length > limit ? s.slice(0, limit) + '…（已截断）' : s;
}

/**
 * SSE 分帧：把上一轮残留 buffer + 新 chunk 拆成完整事件，返回未结束的尾行。
 * OpenAI 兼容接口每个事件的 data 是单行 JSON，以空行结束；这里按标准 SSE 处理。
 */
function splitSSE(buffer, chunk) {
  let text = (buffer || '') + (typeof chunk === 'string' ? chunk : String(chunk || ''));
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const rest = lines.pop() || '';
  const events = [];
  let dataLines = [];
  for (const line of lines) {
    if (line === '') {
      if (dataLines.length) {
        events.push({ data: dataLines.join('\n') });
        dataLines = [];
      }
      continue;
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  return { events, rest };
}

/** 把一个 SSE 事件翻译成结构化 delta；[DONE] 返回 {done:true}。 */
function eventToDelta(event) {
  if (!event || typeof event.data !== 'string') return null;
  const data = event.data.trim();
  if (!data) return null;
  if (data === '[DONE]') return { done: true };
  let obj;
  try {
    obj = JSON.parse(data);
  } catch (_) {
    return null; // 非 JSON 心跳/注释，忽略
  }
  const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
  if (!choice) {
    return {
      content: '',
      toolCalls: [],
      finishReason: null,
      usage: obj && obj.usage ? obj.usage : null
    };
  }
  const delta = choice.delta || {};
  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    toolCalls: Array.isArray(delta.tool_calls) ? delta.tool_calls : [],
    finishReason: choice.finish_reason || null,
    usage: obj && obj.usage ? obj.usage : null
  };
}

/** 流式 tool_calls 按 index 累积：arguments 常跨多个 chunk 分片到达。 */
function accumulateToolCalls(acc, calls) {
  const out = acc && typeof acc === 'object' ? acc : {};
  for (const c of Array.isArray(calls) ? calls : []) {
    if (!c || typeof c !== 'object') continue;
    const index = Number.isInteger(c.index) ? c.index : 0;
    const cur = out[index] || {
      index,
      id: '',
      type: 'function',
      function: { name: '', arguments: '' }
    };
    if (c.id) cur.id = String(c.id);
    if (c.type) cur.type = String(c.type);
    const f = c.function || {};
    // name 通常只在首片完整出现；若后续片是更长的前缀扩展（分片场景）则更新，
    // 但绝不拼接重复名字，避免得到 deepseek-chatdeepseek-chat。
    if (f.name) {
      const n = String(f.name);
      const old = cur.function.name;
      if (!old || (n.length > old.length && (n.startsWith(old) || old.startsWith(n)))) {
        cur.function.name = n;
      }
    }
    if (typeof f.arguments === 'string') cur.function.arguments += f.arguments;
    out[index] = cur;
  }
  return out;
}

/** 把累积结果还原成 OpenAI 格式的 tool_calls 数组。 */
function finalizeToolCalls(acc) {
  if (!acc || typeof acc !== 'object') return [];
  return Object.keys(acc)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b)
    .map((i) => {
      const t = acc[i];
      return {
        id: t.id || ('call_' + i),
        type: 'function',
        function: {
          name: t.function.name || '',
          arguments: t.function.arguments || '{}'
        }
      };
    });
}

/** 工具白名单 + 参数校验：模型给什么都不能直接送进宿主动作。 */
function parseToolArguments(name, raw) {
  if (!ALLOWED_TOOLS.has(name)) return { ok: false, error: '未知工具：' + String(name) };
  let args = {};
  try {
    const parsed = JSON.parse(typeof raw === 'string' && raw.trim() ? raw : '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch (_) {
    return { ok: false, error: '工具参数不是合法 JSON' };
  }
  if (name === 'read_current_page') {
    // 相邻页数量（0~3）：模型想多看几页时可以指定。
    let neighbors = parseInt(args.neighbors, 10);
    if (!Number.isFinite(neighbors)) neighbors = 1;
    neighbors = Math.max(0, Math.min(3, neighbors));
    return { ok: true, args: { neighbors } };
  }
  if (name === 'open_tab' || name === 'search_web') {
    if (name === 'open_tab') {
      const url = safeHttpUrl(args.url);
      if (!url) return { ok: false, error: 'open_tab 只接受 http(s) 网址' };
      return { ok: true, args: { url } };
    }
    const q = String(args.query || '').trim();
    if (!q || q.length > 200) return { ok: false, error: '搜索关键词为空或过长' };
    return { ok: true, args: { query: q } };
  }
  if (name === 'save_text_clip') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: '待保存的文字为空' };
    if (text.length > 200000) return { ok: false, error: '待保存的文字超过 20 万字上限' };
    const url = args.url ? safeHttpUrl(args.url) : '';
    return {
      ok: true,
      args: { text, title: String(args.title || '').slice(0, 80), url }
    };
  }
  return { ok: false, error: '工具未实现：' + name };
}

function maskApiKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

/** 配置补丁校验；patch.apiKey === undefined 表示“不修改密钥”。 */
function validateConfigPatch(patch, current) {
  const base = Object.assign({}, DEFAULT_CONFIG, current || {});
  const next = Object.assign({}, base);
  if (!patch || typeof patch !== 'object') return { ok: true, config: next };
  if ('baseUrl' in patch) {
    const raw = String(patch.baseUrl == null ? '' : patch.baseUrl).trim().replace(/\/+$/, '');
    if (raw && !safeHttpUrl(raw)) return { ok: false, error: '接口地址必须是 http(s) URL' };
    next.baseUrl = raw;
  }
  if ('model' in patch) {
    const m = String(patch.model == null ? '' : patch.model).trim();
    if (!m) return { ok: false, error: '模型名不能为空' };
    next.model = m;
  }
  if (patch.apiKey !== undefined && patch.apiKey !== null) {
    next.apiKey = String(patch.apiKey).trim();
  }
  if ('includePage' in patch) next.includePage = !!patch.includePage;
  if ('autoTitle' in patch) next.autoTitle = !!patch.autoTitle;
  if ('maxTokens' in patch) {
    const n = parseInt(patch.maxTokens, 10);
    if (!Number.isFinite(n) || n < 256 || n > 32000) {
      return { ok: false, error: '最大输出 token 需在 256 ~ 32000 之间' };
    }
    next.maxTokens = n;
  }
  if ('temperature' in patch) {
    const n = parseFloat(patch.temperature);
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      return { ok: false, error: 'temperature 需在 0 ~ 2 之间' };
    }
    next.temperature = n;
  }
  return { ok: true, config: next };
}

/** 把选区 / 页面信息格式化为附加在 user message 前的上下文块。 */
function formatContextBlock(ctx, opts) {
  if (!ctx || typeof ctx !== 'object') return '';
  const o = opts || {};
  const lines = ['[浏览器上下文]'];
  if (ctx.url) lines.push('页面地址：' + String(ctx.url).slice(0, 500));
  if (ctx.title) lines.push('页面标题：' + String(ctx.title).slice(0, 300));
  if (ctx.selectionUrl) lines.push('选中文字所在链接：' + String(ctx.selectionUrl).slice(0, 500));
  if (ctx.selection) lines.push('用户选中的文字：\n' + truncateText(ctx.selection, MAX_SELECTION_CHARS));
  if (ctx.linkTitle) lines.push('选中链接页面标题：' + String(ctx.linkTitle).slice(0, 300));
  if (ctx.linkText) lines.push('选中链接正文：\n' + truncateText(ctx.linkText, MAX_PAGE_CHARS));
  if (ctx.linkTextError) lines.push('（选中链接正文读取失败：' + String(ctx.linkTextError).slice(0, 200) + '）');
  if (o.pdfPage) lines.push('（PDF 文档当前第 ' + o.pdfPage + ' 页' + (o.pdfPages ? '，共 ' + o.pdfPages + ' 页' : '') + '）');
  if (o.pdfNote) lines.push('（' + String(o.pdfNote).slice(0, 200) + '）');
  if (o.pageTextError) lines.push('（当前页面正文读取失败：' + String(o.pageTextError).slice(0, 200) + '）');
  if (o.pageText) lines.push('当前页面正文：\n' + truncateText(o.pageText, MAX_PAGE_CHARS));
  if (Array.isArray(o.pdfContext)) {
    for (const c of o.pdfContext) {
      if (!c || !c.text) continue;
      lines.push('相邻第 ' + c.page + ' 页正文：\n' + truncateText(c.text, 4000));
    }
  }
  if (lines.length === 1) return '';
  return lines.join('\n') + '\n\n';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 模型回答 → 安全 HTML。
 * 关键：marked 的 html renderer 直接丢弃模型输出的原始 HTML，只保留 Markdown 生成的标签；
 * 链接/图片再过一次协议白名单，防止 javascript: 与 data:text/html 注入。
 */
function renderMarkdownSafe(source) {
  const renderer = new marked.Renderer();
  renderer.html = () => '';
  renderer.link = (href, title, text) => {
    const raw = String(href || '');
    let url = safeHttpUrl(raw);
    if (!url && (/^mailto:[^"'\s]+$/i.test(raw) || raw.startsWith('#'))) url = raw;
    if (!url) return escapeHtml(text || '');
    const t = title ? ' title="' + escapeHtml(title) + '"' : '';
    return '<a href="' + escapeHtml(url) + '"' + t +
      ' target="_blank" rel="noopener noreferrer">' + text + '</a>';
  };
  renderer.image = (href, title, text) => {
    const raw = String(href || '');
    const url = safeHttpUrl(raw) ||
      (/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(raw) ? raw : '');
    if (!url) return escapeHtml(text || '');
    return '<img src="' + escapeHtml(url) + '" alt="' + escapeHtml(text || '') + '">';
  };
  marked.setOptions({ gfm: true, breaks: false });
  const html = marked.parse(String(source || ''), { renderer });
  // 纵深防御：marked 自身不生成 on* 属性，这里兜底清掉任何漏网的事件处理器。
  return html
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '');
}

module.exports = {
  DEFAULT_CONFIG,
  PRESETS,
  SYSTEM_PROMPT,
  TOOL_DEFINITIONS,
  ALLOWED_TOOLS,
  TOOL_RISK,
  TOOL_APPROVAL_TIMEOUT_MS,
  toolNeedsApproval,
  describeToolAction,
  makeApprovalRequest,
  validateApprovalResponse,
  MAX_SELECTION_CHARS,
  MAX_PAGE_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_HISTORY_MESSAGES,
  MAX_TOOL_ROUNDS,
  safeHttpUrl,
  truncateText,
  splitSSE,
  eventToDelta,
  accumulateToolCalls,
  finalizeToolCalls,
  parseToolArguments,
  maskApiKey,
  validateConfigPatch,
  formatContextBlock,
  escapeHtml,
  renderMarkdownSafe
};
