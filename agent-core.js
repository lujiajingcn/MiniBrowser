'use strict';

/**
 * 智能体主进程模块（Electron）。
 *
 * 职责：
 *  - 独立配置 agent-config.json：baseUrl / model / key / 是否带页面正文
 *    API key 优先用 safeStorage（Windows DPAPI）加密；IPC 只回脱敏预览，绝不回明文。
 *  - 会话落盘到 <userData>/AgentSessions/*.json（会话与页面正文允许落盘，已获用户确认）
 *  - 走 Electron net.request 调 OpenAI 兼容 /chat/completions，流式解析 SSE
 *  - 工具白名单循环（最多 5 轮）：读当前页 / 开标签 / 必应搜索 / 存文字收藏
 *
 * 纯协议逻辑在 agent-protocol.js，本文件只负责 Electron / 网络 / 磁盘 / IPC。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain, net, shell, safeStorage, BrowserWindow, dialog } = require('electron');
const P = require('./agent-protocol.js');
const S = require('./agent-search.js');
const M = require('./agent-mcp.js');
const SKILL = require('./agent-skill-core.js');
const { saveTextClip } = require('./text-clips.js');
const CAPTURE = require('./agent-capture.js');
const UPLOAD = require('./agent-upload.js');
const PDF = require('./pdf-text.js');
const PDFURL = require('./pdf-url.js');
const BOOK = require('./book-index.js');
const SUMMARY = require('./book-summary.js');
const KB = require('./knowledge-base.js');
const TOOLS = require('./agent-tools-core.js');
const ARTIFACT_TOOLS_API = require('./artifact-tools.js');
const LOCALFILE = require('./local-file.js');
// 智能体书签工具：主进程直接读写 user-store 的 bookmarks 数据（不经过渲染层 IPC）。
const US = require('./user-store.js');
const BIO = require('./bookmarks-io.js');
const { McpClient } = require('./agent-mcp-client.js');

const CONFIG_NAME = 'agent-config.json';
const SESSIONS_DIR = 'AgentSessions';
const WORKSPACE_DIR = 'AgentWorkspace';
const MAX_DELEGATE_CALLS = 3;
const DELEGATE_TIMEOUT_MS = 60000;
const STREAM_TIMEOUT_MS = 120000;
const TEST_TIMEOUT_MS = 20000;
const CONTEXT_TIMEOUT_MS = 20000;
// 搜索由渲染层隐藏 webview 读取：多引擎依次回退，渲染层总预算 26 秒，
// 主进程这里留足余量，否则引擎还没试完就被主进程掐断。
const SEARCH_TIMEOUT_MS = 35000;
// 文档控制命令：渲染层跳页最多重试 6 秒（20×300ms），这里留出余量。
const DOC_COMMAND_TIMEOUT_MS = 10000;
const TITLE_TIMEOUT_MS = 15000;
const TITLE_MAX_CHARS = 24;
const TITLE_BACKFILL_BATCH = 12;

let configCache = null;
// 已保存的加密密钥解不出明文（换机器 / 换用户目录 / 系统加密不可用）：
// UI 必须能区分「从未配置」与「已保存但读不出来」，否则用户只会看到「未配置」。
let keyUnreadable = false;
let mcpClient = null; // 三期：MCP server 客户端（延迟创建，退出时 shutdown）
const activeRequests = new Map(); // requestId -> { win, req, timer, aborted }
const pendingContext = new Map(); // token -> resolve
const pendingSearches = new Map(); // token -> { finish }，等待渲染层隐藏读取搜索结果
const pendingDocCommands = new Map(); // token -> { finish }，等待渲染层执行文档控制命令
const pendingApprovals = new Map(); // token -> { finish }，等待中的工具审批
const titlingInFlight = new Set(); // 正在生成标题的 session id，避免重复请求模型
let titleBackfillRunning = false;
let sourceBackfillRunning = false;

function configFile() {
  return path.join(app.getPath('userData'), CONFIG_NAME);
}

function sessionsDir() {
  // MB_SESSIONS_DIR 仅供测试/诊断隔离会话目录，避免污染真实 userData。
  if (process.env.MB_SESSIONS_DIR) return path.resolve(process.env.MB_SESSIONS_DIR);
  return path.join(app.getPath('userData'), SESSIONS_DIR);
}

function defaultWorkspace() {
  return path.join(app.getPath('userData'), WORKSPACE_DIR);
}

function readRawConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function loadConfig() {
  if (configCache) return configCache;
  const raw = readRawConfig();
  let key = '';
  keyUnreadable = false;
  if (raw.apiKeyEnc && safeStorage.isEncryptionAvailable()) {
    try {
      key = safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, 'base64'));
    } catch (_) {
      key = '';
    }
    keyUnreadable = !key; // 加密串在，但解不出明文
  } else if (typeof raw.apiKey === 'string') {
    key = raw.apiKey; // 仅当系统无加密能力时的降级路径，UI 会提示
  } else if (raw.apiKeyEnc) {
    keyUnreadable = true; // 系统加密不可用，又没有明文降级值
  }
  configCache = Object.assign({}, P.DEFAULT_CONFIG, raw, { apiKey: key });
  if (!configCache.workspaceRoot) configCache.workspaceRoot = defaultWorkspace();
  // 技能正文是运行时产物，绝不从配置文件里读（旧版本曾误写进去）。
  delete configCache.loadedSkills;
  return configCache;
}

function saveConfig(next) {
  const toWrite = Object.assign({}, next);
  delete toWrite.apiKey;
  delete toWrite.apiKeyEnc;
  delete toWrite.loadedSkills; // 技能正文是运行时产物，不进配置文件
  if (next.apiKey && safeStorage.isEncryptionAvailable()) {
    toWrite.apiKeyEnc = safeStorage.encryptString(next.apiKey).toString('base64');
  } else if (next.apiKey) {
    toWrite.apiKey = next.apiKey;
    toWrite.apiKeyPlain = true;
  } else {
    toWrite.apiKeyPlain = false;
  }
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(toWrite, null, 2), 'utf8', { mode: 0o600 });
  configCache = Object.assign({}, next);
  // 刚写完盘：内存里的配置就是权威状态，不存在「读不出来」的密钥。
  keyUnreadable = false;
  return getPublicConfig();
}

/** 返回给渲染层的配置：密钥只有布尔值与脱敏预览。 */
function getPublicConfig() {
  const cfg = loadConfig();
  const raw = readRawConfig();
  return {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    hasKey: !!cfg.apiKey,
    keyPreview: P.maskApiKey(cfg.apiKey),
    keyPlain: !!raw.apiKeyPlain,
    // 已保存但解不开：UI 要明确提示重新填写，而不是当成「未配置」。
    keyUnreadable: !!keyUnreadable && !cfg.apiKey,
    includePage: !!cfg.includePage,
    // 登录方式与网页端服务商：网页端登录模式下不走模型接口。
    authMode: cfg.authMode === 'web' ? 'web' : 'apikey',
    webProvider: cfg.webProvider || 'deepseek',
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    autoTitle: cfg.autoTitle !== false,
    workspaceRoot: cfg.workspaceRoot || defaultWorkspace(),
    activeRole: cfg.activeRole || 'default',
    roles: Array.isArray(cfg.roles) ? cfg.roles : [],
    enabledSkills: Array.isArray(cfg.enabledSkills) ? cfg.enabledSkills : [],
    mcpServers: (Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [])
      .map((s) => ({ id: s.id, command: s.command, args: s.args, enabled: s.enabled !== false })),
    allowDelegation: !!cfg.allowDelegation,
    // 网页交互：仅下发域名模式与白名单（allowlist 模式下做 fail-closed 校验）。
    // webInteractEnabled 是旧版兼容字段，不参与执行门控，也不再下发给渲染层。
    webInteractDomains: Array.isArray(cfg.webInteractDomains) ? cfg.webInteractDomains : [],
    webInteractMode: cfg.webInteractMode === 'allowlist' ? 'allowlist' : 'open',
    permissionMode: cfg.permissionMode || 'ask',
    allowedTools: Array.isArray(cfg.allowedTools) ? cfg.allowedTools : [],
    knowledgeBaseEnabled: cfg.knowledgeBaseEnabled !== false,
    vision: cfg.vision || 'auto',
    contextBudgetTokens: Number(cfg.contextBudgetTokens) || 24000,
    presets: P.PRESETS
  };
}

// ---------- 会话落盘 ----------

function isValidSessionId(id) {
  return /^sess-\d{13}-[0-9a-f]{6}$/.test(String(id || ''));
}

function sessionFile(id) {
  return path.join(sessionsDir(), String(id) + '.json');
}

function createSession(options) {
  const o = (options && typeof options === 'object') ? options : {};
  const id = 'sess-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const now = Date.now();
  const s = {
    id, title: '新对话', titleSource: 'pending',
    // 登录方式来源：apikey / web。历史列表据此给每条对话打标。
    source: 'apikey',
    // 页面来源元数据：首条用户消息时写入；避免从 prompt 文本里反解析。
    sourceUrl: '', sourceTitle: '', sourceHost: '', sourceScanned: true,
    createdAt: now, updatedAt: now, messages: []
  };
  // 会话-文档绑定：docKey 是去 hash/query 的稳定 URL（与阅读进度/全文索引同口径）。
  // 只有明确传入时才写；老会话没有该字段，视作「全局会话」，不会被自动接管。
  if (o.docKey) {
    s.docKey = String(o.docKey).slice(0, 2048);
    if (o.docTitle) s.docTitle = String(o.docTitle).slice(0, 500);
  }
  return s;
}

/**
 * 会话的登录方式来源：apikey / web。
 * 老会话没有 source 字段，按消息特征兜底推断（网页端落盘用 ts/webEnd，API 模式用 at）。
 */
function sessionSource(s) {
  if (s && (s.source === 'apikey' || s.source === 'web')) return s.source;
  const msgs = (s && Array.isArray(s.messages)) ? s.messages : [];
  const looksWeb = msgs.some((m) => m && (m.webEnd !== undefined || m.ts !== undefined));
  return looksWeb ? 'web' : 'apikey';
}

// ---------- 会话 ↔ 文档绑定 ----------
// 同一本书/同一文档的追问应落在同一个会话，形成「某书笔记」；
// 切换文档时语境随之切换，不再把所有文档混进一条全局历史。

// 文档库模块按需加载：旧会话 docKey 归一化（副本路径 → 原文档身份）才用到，
// 诊断/单测窗口不一定装配文档库。
let docLibModule = null;
function docLibrary() {
  if (docLibModule === null) {
    try { docLibModule = require('./doc-library.js'); } catch (_) { docLibModule = false; }
  }
  return docLibModule || null;
}

/** 从 URL 查询参数取文档库副本携带的原 docKey（?mbKey=）。 */
function mbKeyOfUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.searchParams.get('mbKey') || '';
  } catch (_) { return ''; }
}

/**
 * 旧会话 docKey 归一化：文档库副本路径 → 原文档 docKey。
 * 旧版本未识别文档库副本 URL 的 ?mbKey=，把副本 file URL 写成了会话 docKey；
 * 而选区锚点（anchor.docKey）、标注、进度一直用原文档 docKey。读取时归一化，
 * 让旧会话继续接得上当前文档（问答标记、某书笔记归属不丢）。
 */
function normalizeStoredDocKey(key) {
  const k = String(key || '');
  if (!k) return '';
  if (!/DocLibrary/i.test(k)) return k;
  const lib = docLibrary();
  if (lib && typeof lib.originalDocKeyOf === 'function') {
    try {
      const orig = lib.originalDocKeyOf(k);
      if (orig) return orig;
    } catch (_) { /* 回落原值 */ }
  }
  return k;
}

/**
 * 由 URL 得到稳定 docKey：本地 PDF 统一回落 file:// 形式（与其它模块同口径）。
 * 文档库副本带 ?mbKey=原 docKey：优先沿用原文档身份，与选区锚点
 * （MbLocalDocUI.docKeyOf）/ preload.pdfDocKeyOf 一致，否则会话与问答标记对不上。
 */
function docKeyOfUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const mb = mbKeyOfUrl(s);
  if (mb) return mb;
  if (PDF.isPdfUrl(s)) {
    const mapped = PDFURL.docKeyOf(s);
    if (mapped) return mapped;
  }
  return s.split('#')[0].split('?')[0];
}

/** 会话归属的 docKey；老会话（无字段）返回空串，视作全局会话。 */
function sessionDocKey(s) {
  if (!s || typeof s !== 'object') return '';
  if (s.docKey) return normalizeStoredDocKey(String(s.docKey));
  // 兜底：早期会话虽无 docKey，但有 sourceUrl，可推断归属（只读，不改盘）。
  if (s.sourceUrl) return docKeyOfUrl(s.sourceUrl);
  return '';
}

/**
 * 为当前文档挑选会话：
 *  - 若候选 sessionId 存在且归属同一 docKey → 沿用（用户正在这条笔记里追问）
 *  - 否则找该 docKey 最近更新的会话 → 复用（切回这本书时接上原笔记）
 *  - 再否则新建一条绑定该文档的会话
 * 返回 { session, created }
 */
function sessionForDoc(candidateId, docKey, docTitle) {
  const key = String(docKey || '');
  if (!key) {
    // 没有文档上下文（如首页）：沿用候选或新建全局会话，行为与原来一致。
    const existing = candidateId && loadSession(candidateId);
    return { session: existing || createSession(), created: !existing };
  }
  const candidate = candidateId && loadSession(candidateId);
  if (candidate && sessionDocKey(candidate) === key) {
    return { session: candidate, created: false };
  }
  // 找该文档最近活跃的会话
  let best = null;
  const dir = sessionsDir();
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.json$/i.test(name)) continue;
      const id = name.replace(/\.json$/i, '');
      if (!isValidSessionId(id)) continue;
      const s = loadSession(id);
      if (!s || sessionDocKey(s) !== key) continue;
      if (!best || (s.updatedAt || 0) > (best.updatedAt || 0)) best = s;
    }
  } catch (_) { /* 目录异常时降级为新建 */ }
  if (best) {
    // 补上 docTitle（老会话可能只有 docKey 推断值），不刷新 updatedAt
    if (docTitle && !best.docTitle) { best.docTitle = String(docTitle).slice(0, 500); saveSession(best, { touch: false }); }
    return { session: best, created: false };
  }
  return { session: createSession({ docKey: key, docTitle }), created: true };
}

/** 浏览器 tab 切到某文档时，预取/建立该文档的会话（幂等）。 */
function sessionForDocApi(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const key = docKeyOfUrl(p.docKey || p.url);
  if (!key) return { ok: false, error: '缺少 docKey 或 url' };
  const r = sessionForDoc(p.sessionId, key, p.docTitle);
  // 仅在新建时落盘，避免「只是看看」就改变已有会话的 updatedAt 与列表顺序。
  if (r.created) saveSession(r.session, { touch: false });
  return {
    ok: true,
    sessionId: r.session.id,
    docKey: key,
    docTitle: r.session.docTitle || '',
    created: r.created,
    title: r.session.title || '新对话'
  };
}

function saveSession(session, opts) {
  if (!session || !isValidSessionId(session.id)) return { ok: false, error: '无效会话 ID' };
  try {
    fs.mkdirSync(sessionsDir(), { recursive: true });
    // 回填旧标题时不刷新 updatedAt，避免历史列表顺序被后台任务打乱。
    if (!opts || opts.touch !== false) session.updatedAt = Date.now();
    fs.writeFileSync(sessionFile(session.id), JSON.stringify(session, null, 2), 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function loadSession(id) {
  if (!isValidSessionId(id)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(sessionFile(id), 'utf8'));
    if (!obj || obj.id !== id || !Array.isArray(obj.messages)) return null;
    return obj;
  } catch (_) {
    return null;
  }
}

function listSessions() {
  const dir = sessionsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    return [];
  }
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/\.json$/i.test(name)) continue;
    const id = name.replace(/\.json$/i, '');
    if (!isValidSessionId(id)) continue;
    const s = loadSession(id);
    if (!s) continue;
    const lastUser = [...s.messages].reverse().find((m) => m.role === 'user');
    out.push({
      id: s.id,
      title: s.title || '新对话',
      updatedAt: s.updatedAt || 0,
      pinned: !!s.pinned,
      source: sessionSource(s),
      docKey: sessionDocKey(s),
      docTitle: s.docTitle || '',
      preview: P.truncateText((lastUser && (lastUser.displayText || lastUser.content)) || '', 40)
    });
  }
  // 置顶优先，组内按更新时间倒序。
  out.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  // 历史列表被读取时顺带在后台回填旧来源与旧标题，不阻塞 UI。
  // 先回填来源，标题总结才能用页面标题/域名区分重复提问。
  setImmediate(backfillSessionSources);
  setImmediate(backfillSessionTitles);
  return out;
}

/**
 * 列出某文档的「问答标记」：扫该文档绑定的会话，取带原文锚点的用户提问。
 * 文档侧常驻高亮与点标记回到问答都以此为准；会话是唯一真源，不另存副本。
 */
function listQaMarkers(docKey) {
  const key = docKeyOfUrl(docKey);
  if (!key) return { ok: true, docKey: '', markers: [] };
  const dir = sessionsDir();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return { ok: true, docKey: key, markers: [] };
  }
  const sessions = [];
  for (const name of names) {
    if (!/\.json$/i.test(name)) continue;
    const id = name.replace(/\.json$/i, '');
    if (!isValidSessionId(id)) continue;
    const s = loadSession(id);
    if (!s || sessionDocKey(s) !== key) continue;
    sessions.push(s);
  }
  return { ok: true, docKey: key, markers: P.collectQaMarkers(sessions) };
}

/**
 * 直接落盘一个会话（网页端登录模式专用）。
 * 网页端对话不经过模型接口，因此这里把渲染层攒好的消息直接写成会话文件，
 * 让它同样出现在「历史对话」里；id 为空时新建一个会话。
 */
function saveRawSession(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const now = Date.now();
  const id = isValidSessionId(p.id) ? p.id : createSession().id;
  const msgs = Array.isArray(p.messages) ? p.messages : [];
  const title = String(p.title || '').trim().slice(0, 60) || '网页端对话';
  // 覆盖已存在会话时必须合并保留元数据：渲染层传来的 title 恒为「首问前 24 字」
  // 的机械值，从头重建会把用户手动改名/自动总结的标题打回去，还会静默丢掉
  // pinned、docKey（某书笔记绑定）、sourceUrl、createdAt。
  const prev = isValidSessionId(p.id) ? loadSession(p.id) : null;
  const keepTitle = !!(prev && prev.title && prev.title !== '新对话' &&
    (prev.titleSource === 'manual' || prev.titleSource === 'auto'));
  const session = {
    id,
    title: keepTitle ? prev.title : title,
    titleSource: keepTitle ? prev.titleSource : 'manual',
    source: 'web',
    sourceUrl: (prev && prev.sourceUrl) || '',
    sourceTitle: (prev && prev.sourceTitle) || '',
    sourceHost: (prev && prev.sourceHost) || '',
    sourceScanned: prev ? prev.sourceScanned !== false : true,
    createdAt: (prev && prev.createdAt) || now,
    updatedAt: now,
    ...(prev && prev.pinned ? { pinned: true } : {}),
    ...(prev && prev.docKey
      ? { docKey: prev.docKey, ...(prev.docTitle ? { docTitle: prev.docTitle } : {}) }
      : {}),
    // 保留 tool 消息：网页端的「执行产物」面板靠扫描会话里的工具记录来列文件，
    // 以前这里把所有非 assistant 都写成 user，工具记录落盘即丢失。
    messages: msgs.map((m) => {
      const role = m && m.role === 'tool'
        ? 'tool' : (m && m.role === 'assistant' ? 'assistant' : 'user');
      const base = {
        role,
        content: String((m && m.content) || '').slice(0, 40000),
        ts: now
      };
      if (role === 'tool') {
        return Object.assign(base, {
          name: String((m && m.name) || '').slice(0, 100),
          // at 用于产物列表的时间排序；缺省时退回本次落盘时间。
          at: Number(m && m.at) || now
        });
      }
      const askAnchor = role === 'user' && m ? P.cleanAskAnchor(m.anchor) : null;
      return Object.assign(base, {
        displayText: String((m && m.content) || '').replace(/\s+/g, ' ').slice(0, 200),
        // 本地文档选区锚点（问答关联原文位置）：续写一次会话不能丢。
        ...(askAnchor ? { anchor: askAnchor } : {}),
        // 网页端模式的收尾原因：排查「工具块没执行」时用来区分
        // 「模型压根没输出工具块」和「我们提前收尾了」。
        ...(m && m.webEnd ? { webEnd: String(m.webEnd) } : {}),
        // assistant 的 tool_calls 原样带回：产物面板与历史渲染都依赖它，
        // 旧实现只留 content，网页端续写一次就把工具记录抹掉了。
        ...(role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length
          ? { toolCalls: m.toolCalls } : {})
      });
    })
  };
  const r = saveSession(session);
  return r.ok ? { ok: true, sessionId: id, title: session.title } : r;
}

async function deleteSession(id) {
  if (!isValidSessionId(id)) return { ok: false, error: '无效会话 ID' };
  const file = sessionFile(id);
  if (!fs.existsSync(file)) return { ok: true, id };
  try {
    await shell.trashItem(file);
    return { ok: true, id };
  } catch (e) {
    if (!fs.existsSync(file)) return { ok: true, id };
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** 重命名会话标题；标题做长度与空白清理。 */
function renameSession(id, title) {
  if (!isValidSessionId(id)) return { ok: false, error: '无效会话 ID' };
  const s = loadSession(id);
  if (!s) return { ok: false, error: '会话不存在' };
  const t = String(title == null ? '' : title).trim().slice(0, 80) || '新对话';
  s.title = t;
  s.titleSource = 'manual'; // 手动重命名后，自动总结永不覆盖
  const r = saveSession(s);
  return r.ok ? { ok: true, id, title: t } : r;
}

/**
 * 置顶 / 取消置顶。置顶标记存在会话 JSON 的 pinned 字段；
 * listSessions 会据此把置顶项排到最前（组内仍按更新时间倒序）。
 */
function pinSession(id, pinned) {
  if (!isValidSessionId(id)) return { ok: false, error: '无效会话 ID' };
  const s = loadSession(id);
  if (!s) return { ok: false, error: '会话不存在' };
  s.pinned = !!pinned;
  const r = saveSession(s);
  return r.ok ? { ok: true, id, pinned: !!pinned } : r;
}

/** 批量置顶 / 取消置顶；返回成功数量，单项失败不影响其余。 */
function pinSessions(ids, pinned) {
  const list = Array.isArray(ids) ? ids : [];
  let ok = 0;
  for (const id of list) {
    const r = pinSession(id, pinned);
    if (r.ok) ok++;
  }
  return { ok: true, changed: ok };
}

/** 批量删除；逐项移入回收站，返回成功数量。 */
async function deleteSessions(ids) {
  const list = Array.isArray(ids) ? ids : [];
  let ok = 0;
  for (const id of list) {
    const r = await deleteSession(id);
    if (r.ok) ok++;
  }
  return { ok: true, changed: ok };
}

/** 把一个会话导出为 Markdown 文件（分享 = 导出文件）。 */
function sessionToMarkdown(s) {
  const lines = ['# ' + (s.title || '新对话'), ''];
  lines.push('> 导出时间：' + new Date().toLocaleString('zh-CN'));
  const meta = s.sourceUrl ? s : sourceMetaFromSession(s);
  if (meta.sourceUrl) {
    const title = String(meta.sourceTitle || '').replace(/[\r\n]+/g, ' ').trim();
    lines.push('> 来源页面：' + (title ? title + ' — ' : '') + '<' + meta.sourceUrl + '>');
  }
  lines.push('');
  for (const m of (s.messages || [])) {
    if (m.role === 'user') {
      lines.push('## 用户', '');
      lines.push(String(m.displayText || m.content || ''));
      lines.push('');
    } else if (m.role === 'assistant') {
      lines.push('## 助手', '');
      lines.push(String(m.content || ''));
      lines.push('');
    } else if (m.role === 'tool') {
      lines.push('> 工具调用：' + String(m.name || '') + ' ' + String(m.content || '').slice(0, 120));
      lines.push('');
    }
  }
  return lines.join('\n');
}

async function exportSession(id, win) {
  if (!isValidSessionId(id)) return { ok: false, error: '无效会话 ID' };
  const s = loadSession(id);
  if (!s) return { ok: false, error: '会话不存在' };
  const safeName = (s.title || '新对话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出对话为 Markdown',
    defaultPath: safeName + '.md',
    filters: [{ name: 'Markdown 文件', extensions: ['md'] }, { name: '文本文件', extensions: ['txt'] }]
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(filePath, sessionToMarkdown(s), 'utf8');
    return { ok: true, path: filePath };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/**
 * 只裁剪「发给模型」的消息副本，绝不修改落盘的 session.messages。
 * 历史完整保留在会话文件里，UI 可翻看；模型上下文仍受 MAX_HISTORY_MESSAGES 约束。
 * 切口必须落在 user 消息（轮次起点）上：assistant(tool_calls) 与其 tool 响应是一个
 * 整体，从中间切开会产生孤儿消息，OpenAI 兼容接口整请求 400。找不到 user 边界时
 * （尾部是一整个超长轮次）退回定长切片，由 repairToolPairing 兜底。
 */
function trimMessagesForModel(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  if (msgs.length <= P.MAX_HISTORY_MESSAGES) return msgs.slice();
  const minKeep = msgs.length - P.MAX_HISTORY_MESSAGES;
  let cut = -1;
  for (let i = minKeep; i < msgs.length; i++) {
    if (msgs[i] && msgs[i].role === 'user') { cut = i; break; }
  }
  return cut > 0 ? msgs.slice(cut) : msgs.slice(-P.MAX_HISTORY_MESSAGES);
}

// 兼容旧导出名：历史上这里会就地裁剪 session.messages，现已改为不落盘裁剪。
// 保留同名函数但只读取、不改动传入对象，避免旧诊断脚本调用时报错或再删历史。
function trimHistory(session) {
  return session && Array.isArray(session.messages)
    ? trimMessagesForModel(session.messages)
    : [];
}

/**
 * 修复历史序列里 assistant(tool_calls) / tool 消息的配对，否则 OpenAI 兼容接口
 * 会以 400 拒绝整个请求，且该会话之后每次提问都失败（用户只能删会话）：
 *  - 孤儿 tool 消息（前面没有配对的 assistant tool_calls）：丢弃；
 *  - 悬空 assistant(tool_calls)（「停止」/崩溃导致 tool 消息缺失）：保留有响应的
 *    tool_calls；一个响应都没有就降级为普通 assistant（正文保留）。
 * 在发送时调用（不回写 session.messages）：幂等，且能自愈已存在的脏会话数据。
 */
function repairToolPairing(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  let i = 0;
  while (i < list.length) {
    const m = list[i];
    if (m && m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      const byId = new Map();
      for (const c of m.toolCalls) if (c && c.id) byId.set(String(c.id), c);
      const kept = [];
      let j = i + 1;
      while (j < list.length) {
        const t = list[j];
        if (t && t.role === 'tool' && byId.has(String(t.tool_call_id))) {
          kept.push(t);
          byId.delete(String(t.tool_call_id));
          j++;
        } else {
          break;
        }
      }
      if (kept.length === 0) {
        // 完全没有响应：降级为普通 assistant（保留正文），避免悬空 tool_calls
        out.push({ role: 'assistant', content: m.content || '', at: m.at });
      } else {
        const keptIds = new Set(kept.map((t) => String(t.tool_call_id)));
        out.push(Object.assign({}, m, {
          toolCalls: m.toolCalls.filter((c) => c && keptIds.has(String(c.id)))
        }));
        for (const t of kept) out.push(t);
      }
      i = j;
      continue;
    }
    if (m && m.role === 'tool') {
      // 孤儿 tool 消息：丢弃
      i++;
      continue;
    }
    out.push(m);
    i++;
  }
  return out;
}

function toLlmMessage(m, includeReasoning) {
  if (m.role === 'assistant') {
    const out = { role: 'assistant', content: m.content == null ? '' : m.content };
    if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
      out.tool_calls = m.toolCalls;
      // 推理模型（DeepSeek Reasoner 等）带工具调用时要求把上一轮 reasoning_content 回传。
      if (includeReasoning && m.reasoning) out.reasoning_content = String(m.reasoning);
    }
    return out;
  }
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content == null ? '' : m.content };
  }
  return { role: m.role === 'user' ? 'user' : 'assistant', content: m.content == null ? '' : m.content };
}

/** 当前模型/配置是否应回传 reasoning_content（避免非推理端点拒收未知字段）。 */
function shouldPassReasoning(cfg) {
  if (!cfg) return false;
  if (cfg.reasoningPassBack === true) return true;
  if (cfg.reasoningPassBack === false) return false;
  return /(reasoner|deepseek-r1|thinking)/i.test(String(cfg.model || ''));
}

// ---------- P0/P1：上下文预算、压缩、审计 ----------

const MAX_TOOL_RESULT_CHARS = 24000;
const MAX_IMAGES_PER_ROUND = 2;
const COMPACT_KEEP_TAIL = 8;

/** 把工具参数裁剪成适合写审计日志的摘要（长文本只留长度）。 */
function auditArgsSummary(args) {
  const out = {};
  const a = args && typeof args === 'object' ? args : {};
  for (const k of Object.keys(a).slice(0, 20)) {
    const v = a[k];
    if (typeof v === 'string') {
      out[k] = v.length > 200 ? (v.slice(0, 120) + '…(' + v.length + '字)') : v;
    } else if (typeof v === 'number' || typeof v === 'boolean' || v == null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = '[' + v.length + ' 项]';
    } else if (typeof v === 'object') {
      out[k] = '{…}';
    }
  }
  return out;
}

/** 追加一行工具执行审计日志（<userData>/logs/agent-audit.jsonl，2MB 轮转）。 */
function appendAudit(sessionId, name, args, result) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'agent-audit.jsonl');
    try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.writeFileSync(file, '', 'utf8'); } catch (_) { /* 首次 */ }
    const ok = !!(result && result.ok);
    const rec = {
      at: new Date().toISOString(),
      sessionId: String(sessionId || ''),
      name: String(name || ''),
      args: auditArgsSummary(args),
      ok,
      error: ok ? '' : String((result && result.error) || '').slice(0, 300)
    };
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  } catch (_) { /* 审计失败不影响主流程 */ }
}

/** 把会话消息渲染成给模型做上下文压缩的文本记录。 */
function transcriptOf(messages) {
  const lines = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue;
    if (m.role === 'user') {
      lines.push('用户：' + String(m.displayText || m.content || '').slice(0, 800));
    } else if (m.role === 'assistant') {
      const text = String(m.content || '').slice(0, 800);
      const calls = Array.isArray(m.toolCalls) && m.toolCalls.length
        ? '（调用工具：' + m.toolCalls.map((c) => (c.function && c.function.name) || '').join('、') + '）'
        : '';
      if (text || calls) lines.push('助手：' + text + calls);
    } else if (m.role === 'tool') {
      lines.push('工具 ' + String(m.name || '') + '：' + String(m.content || '').slice(0, 500));
    }
  }
  return lines.join('\n');
}

/** 选择上下文压缩的切口：保留尾部若干条，切口尽量落在 user 消息上（不拆散 tool 配对）。 */
function chooseCompactionCut(messages, start) {
  const len = Array.isArray(messages) ? messages.length : 0;
  let cut = Math.max(start, len - COMPACT_KEEP_TAIL);
  while (cut < len && messages[cut] && messages[cut].role !== 'user') cut++;
  if (cut <= start || cut >= len) cut = Math.max(start, len - 4);
  return cut;
}

/** 让模型把旧消息压成摘要；只带文本、无工具、带超时与取消联动。 */
async function summarizeForContext(cfg, existingSummary, transcript, ctrl) {
  const subCtrl = { aborted: false, req: null, timer: null };
  if (ctrl && ctrl.abortHooks) {
    const onAbort = () => abortController(subCtrl);
    ctrl.abortHooks.add(onAbort);
    try {
      return await callModel(cfg,
        [{ role: 'user', content: P.buildCompactionPrompt(existingSummary, transcript) }],
        subCtrl, () => {}, { noTools: true, maxTokens: 800, noRetry: true });
    } finally {
      ctrl.abortHooks.delete(onAbort);
      clearTimeout(subCtrl.timer);
    }
  }
  try {
    return await callModel(cfg,
      [{ role: 'user', content: P.buildCompactionPrompt(existingSummary, transcript) }],
      subCtrl, () => {}, { noTools: true, maxTokens: 800, noRetry: true });
  } finally {
    clearTimeout(subCtrl.timer);
  }
}

/**
 * 构造发给模型的完整消息列表（含上下文预算控制）：
 *  - 从 compactedUpTo 之后取消息，按条数 40 裁剪并修复 tool 配对；
 *  - 估算 token 超过 contextBudgetTokens 时，把更早的部分交给模型摘要并落盘，
 *    摘要失败则按比例硬裁，保证请求可用；
 *  - 摘要作为附加说明拼进 system prompt，不改动落盘的完整历史。
 */
async function prepareLlmMessages(cfg, session, ctrl, systemPrompt, includeReasoning, extraMessages) {
  const budget = Number(cfg.contextBudgetTokens) || 24000;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const build = (rawSlice) => {
    const repaired = repairToolPairing(rawSlice);
    let sys = systemPrompt;
    if (session.contextSummary) {
      sys += '\n\n【此前对话摘要（由系统自动压缩，供衔接上下文）】\n' + String(session.contextSummary).slice(0, 4000);
    }
    const out = [{ role: 'system', content: sys }]
      .concat(repaired.map((m) => toLlmMessage(m, includeReasoning)));
    if (Array.isArray(extraMessages) && extraMessages.length) out.push(...extraMessages);
    return out;
  };

  let start = Math.max(0, Math.min(messages.length, Number(session.compactedUpTo) || 0));
  let slice = trimMessagesForModel(messages.slice(start));
  let out = build(slice);
  let est = P.estimateMessagesTokens(out);
  if (est <= budget) return out;

  // 超预算：尝试压缩更早的对话（每轮最多一次模型摘要调用）。
  try {
    const cut = chooseCompactionCut(messages, start);
    if (cut > start) {
      const r = await summarizeForContext(cfg, session.contextSummary, transcriptOf(messages.slice(start, cut)), ctrl);
      const summary = String((r && r.content) || '').trim();
      if (summary) {
        session.contextSummary = summary;
        session.compactedUpTo = cut;
        saveSession(session);
        start = cut;
        slice = trimMessagesForModel(messages.slice(start));
        out = build(slice);
        est = P.estimateMessagesTokens(out);
      }
    }
  } catch (e) {
    if (e && e.code === 'ABORTED') throw e;
    // 摘要失败（网络/余额等）：退回硬裁剪，不阻断本轮对话。
  }

  // 仍超预算：从当前切片头部丢弃整轮（切口落在 user 边界），
  // 只影响本次请求，不改 compactedUpTo（避免把未摘要内容永久丢掉）。
  let guard = 0;
  while (est > budget && guard++ < 20 && slice.length > 2) {
    let drop = Math.max(1, Math.ceil(slice.length * 0.4));
    while (drop < slice.length && slice[drop] && slice[drop].role !== 'user') drop++;
    if (drop >= slice.length) drop = Math.max(1, slice.length - 2);
    slice = slice.slice(drop);
    out = build(slice);
    est = P.estimateMessagesTokens(out);
  }
  return out;
}

// ---------- 主进程 → 渲染层 ----------

function emit(ctrl, payload) {
  if (!ctrl || !ctrl.win || ctrl.win.webContents.isDestroyed()) return;
  try {
    ctrl.win.webContents.send('mb-agent-event', payload);
  } catch (_) {
    /* 窗口关闭竞态：忽略 */
  }
}

function sendToRenderer(win, channel, payload) {
  if (!win || win.webContents.isDestroyed()) return false;
  try {
    win.webContents.send(channel, payload);
    return true;
  } catch (_) {
    return false;
  }
}

// ---------- 三期：MCP / 技能 / 工作区 ----------

function getMcpClient() {
  if (!mcpClient) {
    mcpClient = new McpClient((ev) => {
      // MCP 事件（就绪 / 通知）广播给所有打开的窗口，供设置面板显示状态。
      // 保留原 ev.type（ready / notification），用 kind:'mcp' 与带 requestId 的对话事件区分，
      // 渲染层 onAgentEvent 按 kind 识别（不再被 requestId 过滤掉）。
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) continue;
        if (win.__mbSidebarCover) continue;
        sendToRenderer(win, 'mb-agent-event', Object.assign({}, ev, { kind: 'mcp' }));
      }
    });
  }
  return mcpClient;
}

/** 按当前配置同步 MCP server：启动新启用的、停掉移除/禁用的。返回简要状态。 */
async function syncMcpServers() {
  const cfg = loadConfig();
  const client = getMcpClient();
  const desired = (Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [])
    .filter((s) => s && s.enabled !== false);
  const wantIds = new Set(desired.map((s) => String(s.id)));
  for (const id of client.servers.keys()) {
    if (!wantIds.has(id)) client.stop(id);
  }
  const results = [];
  for (const s of desired) {
    const r = await client.start(s);
    results.push({ id: s.id, ok: r.ok, error: r.error || '', tools: (r.tools || []).map((t) => t.name) });
  }
  return results;
}

function mcpStatus() {
  return getMcpClient().listServers();
}

/**
 * 加载要注入 system prompt 的技能正文。
 * 取「全局启用项」与「所有角色声明的技能」的并集：角色专属技能必须先被加载出来，
 * 否则角色 skills 里独有的技能在注入阶段会被过滤掉，等于永远不生效。
 */
function loadedSkills(cfg) {
  return TOOLS.loadSkills(app.getPath('userData'), SKILL.collectSkillIds(cfg));
}

function workspaceRoot(cfg) {
  return (cfg && cfg.workspaceRoot) || defaultWorkspace();
}

/** 请求渲染层抓取当前 webview 的正文；webview 是独立 guest，主进程拿不到 DOM。 */
function requestRendererContext(win, ctrl) {
  return new Promise((resolve) => {
    const token = 'ctx-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    let done = false;
    // 中止钩子：用户点「停止」时立即返回，而不是干等满 CONTEXT_TIMEOUT_MS
    // （与 requestApproval / requestRendererSearch 同口径；没有它，
    // read_current_page 执行中点停止要等 20 秒超时才生效）。
    // 与 requestRendererSearch / requestRendererDocCommand / requestApproval 同口径：
    // 中止时返回 error 字段，executeTool 据此返回 ok:false，不会把取消显示/记录成成功。
    const onAbort = () => finish({ error: '已取消（用户点了停止）' });
    const timer = setTimeout(() => {
      // 渲染层整体卡死才会走到这里（正常繁忙由其内部竞速降级提前回传）。
      // 不再直接判工具失败：带上说明交给模型，让它提示用户而非直接放弃。
      finish({
        url: '', title: '', selection: '', pageText: '',
        pageTextError: '读取当前页面超时（' + (CONTEXT_TIMEOUT_MS / 1000) + ' 秒，页面可能仍在加载或较繁忙）'
      });
    }, CONTEXT_TIMEOUT_MS);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pendingContext.delete(token);
      if (ctrl && ctrl.abortHooks) ctrl.abortHooks.delete(onAbort);
      resolve(value || {});
    }
    pendingContext.set(token, finish);
    if (ctrl) {
      if (!ctrl.abortHooks) ctrl.abortHooks = new Set();
      ctrl.abortHooks.add(onAbort);
    }
    if (!sendToRenderer(win, 'mb-agent-context-request', { token })) {
      finish({ error: '无法向页面请求上下文' });
    }
  });
}

/**
 * 请求渲染层做后台联网搜索。
 * 不打开可见标签页：既保住用户当前浏览位置，也把搜索结果真正交给模型。
 *
 * 渲染层会按引擎优先级依次尝试（中文：百度 → 360 → 必应；英文：必应 → 百度 → 360），
 * 并把搜索页解析成「标题 + 链接 + 摘要」条目；这里负责把条目排成模型能直接引用的正文。
 */
function requestRendererSearch(ctrl, query, kind) {
  const q = String(query || '').trim();
  const searchKind = kind === 'video' ? 'video' : 'web';
  return new Promise((resolve) => {
    const token = 'search-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    let done = false;
    const onAbort = () => finish({ ok: false, error: '搜索已取消', query: q, url: '' });
    function finish(r) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pendingSearches.delete(token);
      if (ctrl && ctrl.abortHooks) ctrl.abortHooks.delete(onAbort);
      const raw = r || {};
      const results = S.normalizeResults(raw.results, raw.engine);
      const engineLabel = String(raw.engineLabel || raw.engine || '');
      let searchText = '';
      let searchError = '';
      if (results.length) {
        searchText = S.formatResults({
          query: q,
          engine: raw.engine,
          engineLabel: engineLabel,
          results: results
        });
      } else {
        // 没解析出条目时绝不把整页正文糊给模型——那正是「搜出来的东西跟问题无关」的根源。
        // 如实报失败，并附上各引擎的失败原因，提示模型换更短的关键词重试。
        searchError = String(raw.error || '未解析出搜索结果条目');
        const attempts = Array.isArray(raw.attempts) ? raw.attempts : [];
        if (attempts.length) {
          searchError += '（' + attempts
            .map((a) => (a.label || a.engine || '?') + '：' + (a.error || '无结果'))
            .join('；') + '）';
        }
      }
      resolve({
        ok: true,
        query: q,
        kind: searchKind,
        ...(raw.engine ? { engine: String(raw.engine) } : {}),
        ...(engineLabel ? { engineLabel: engineLabel } : {}),
        ...(raw.url ? { url: String(raw.url) } : {}),
        ...(raw.title ? { title: String(raw.title) } : {}),
        results: results,
        searchText: searchText,
        ...(searchError ? { searchError: searchError } : {}),
        note: searchError
          ? ('搜索没拿到可用结果：' + searchError)
          : ('已搜索：' + q + '（来源：' + (engineLabel || '搜索') + '，命中 ' + results.length +
             ' 条，后台读取，未打开标签页）')
      });
    }
    const timer = setTimeout(() => {
      finish({ text: '', error: '搜索结果读取超时（' + (SEARCH_TIMEOUT_MS / 1000) + ' 秒）' });
    }, SEARCH_TIMEOUT_MS);
    pendingSearches.set(token, { finish });
    if (ctrl) {
      if (!ctrl.abortHooks) ctrl.abortHooks = new Set();
      ctrl.abortHooks.add(onAbort);
    }
    if (!sendToRenderer(ctrl && ctrl.win, 'mb-agent-search-request', {
      token, query: q, kind: searchKind
    })) {
      finish({ text: '', error: '无法向页面请求搜索结果' });
    }
  });
}

/**
 * 请求渲染层执行文档控制命令（跳页/翻页/缩放/查找/切标签/打开文件）。
 * 标签与阅读器状态全在渲染层（webview 是独立 guest），主进程只负责把命令送过去并等结果。
 * open_file 的路径→URL 解析在主进程完成（与打开文件对话框同一套判定），见 executeTool。
 */
function requestRendererDocCommand(ctrl, args, timeoutMs) {
  return new Promise((resolve) => {
    const token = 'doc-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    let done = false;
    // web_interact 的 js 可能是「边滚边采集」这类耗时脚本，10 秒不够；
    // 由调用方单独放宽（executeTool 传 60000），其余文档命令仍用默认 10 秒。
    const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DOC_COMMAND_TIMEOUT_MS;
    const isWeb = args && args.action === 'web_interact';
    // 中止钩子：用户点「停止」时立即返回（与 requestApproval 同口径；
    // 否则 control_document 执行中点停止要等满超时）。
    const onAbort = () => finish({ ok: false, error: '已取消（用户点了停止）' });
    const timer = setTimeout(() => {
      finish({ ok: false, error: (isWeb ? '网页交互脚本执行超时' : '文档操作执行超时') +
        '（' + (effectiveTimeout / 1000) + ' 秒），' +
        (isWeb ? '脚本可能仍在运行，可减少采集量后重试' : '文档可能仍在加载') });
    }, effectiveTimeout);
    function finish(r) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pendingDocCommands.delete(token);
      if (ctrl && ctrl.abortHooks) ctrl.abortHooks.delete(onAbort);
      resolve(r || { ok: false, error: '文档操作无返回' });
    }
    pendingDocCommands.set(token, { finish });
    if (ctrl) {
      if (!ctrl.abortHooks) ctrl.abortHooks = new Set();
      ctrl.abortHooks.add(onAbort);
    }
    if (!sendToRenderer(ctrl && ctrl.win, 'mb-agent-doc-command', { token, args })) {
      finish({ ok: false, error: '无法下发文档操作（窗口已关闭）' });
    }
  });
}

/**
 * 等待用户对有副作用的工具做确认。
 * 三条出口：用户回传 / 超时（按拒绝）/ 请求取消或退出（按拒绝，且立即返回）。
 * 取消路径必须接上，否则用户点「停止」时这里会一直挂到超时。
 */
function requestApproval(ctrl, request, requestId) {
  return new Promise((resolve) => {
    const token = request.token;
    let done = false;
    let timer = null;
    const onAbort = () => finish({ approved: false, reason: 'cancelled' });
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pendingApprovals.delete(token);
      if (ctrl) {
        if (ctrl.approvals) ctrl.approvals.delete(token);
        if (ctrl.abortHooks) ctrl.abortHooks.delete(onAbort);
      }
      resolve(value || { approved: false, reason: 'unknown' });
    }
    pendingApprovals.set(token, finish);
    if (!ctrl) ctrl = {};
    if (!ctrl.approvals) ctrl.approvals = new Set();
    ctrl.approvals.add(token);
    // 取消钩子：stopChat / before-quit 会调用，避免等待期间一直挂到超时。
    if (!ctrl.abortHooks) ctrl.abortHooks = new Set();
    ctrl.abortHooks.add(onAbort);
    timer = setTimeout(() => finish({ approved: false, reason: 'timeout' }), P.TOOL_APPROVAL_TIMEOUT_MS);
    emit(ctrl, Object.assign({}, request, { requestId }));
  });
}

/** 记录本次任务已获用户允许：后续工具调用统一放行，并记录可复用的具体键。 */
function rememberApprovedToolCall(ctrl, name, args) {
  if (!ctrl) return;
  ctrl.taskApproved = true;
  const key = P.reusableApprovalKey(name, args);
  if (!key) return;
  if (!ctrl.approvedToolKeys) ctrl.approvedToolKeys = new Set();
  ctrl.approvedToolKeys.add(key);
}

/** MCP 工具是否声明了只读注解（readOnlyHint:true）→ 视为安全工具免确认。 */
function mcpToolReadOnly(name) {
  const info = M.parseMcpToolName(name);
  if (!info) return false;
  try {
    const client = getMcpClient();
    const srv = client && client.servers ? client.servers.get(info.serverId) : null;
    const tools = srv && Array.isArray(srv.tools) ? srv.tools : [];
    const t = tools.find((x) => x && x.name === info.toolName);
    return !!(t && t.annotations && t.annotations.readOnlyHint === true);
  } catch (_) {
    return false;
  }
}

/**
 * 统一权限决策（P1）：结合权限模式、始终允许工具、任务级授权、
 * 已允许键与 MCP 只读注解，返回 'allow' / 'ask' / 'deny'。
 */
function toolDecision(ctrl, cfg, name, args) {
  const c = cfg || {};
  return P.approvalDecision(name, args, {
    permissionMode: c.permissionMode,
    allowedTools: c.allowedTools,
    taskApproved: !!(ctrl && ctrl.taskApproved),
    approvedKeys: ctrl && ctrl.approvedToolKeys ? Array.from(ctrl.approvedToolKeys) : [],
    mcpReadOnly: mcpToolReadOnly(name)
  });
}

/** stopChat / before-quit 共用：置取消标记并触发所有正在等待的审批/请求立即返回。 */
function abortController(ctrl) {
  if (!ctrl || ctrl.aborted) return;
  ctrl.aborted = true;
  clearTimeout(ctrl.timer);
  try { if (ctrl.req) ctrl.req.abort(); } catch (_) { /* ignore */ }
  if (ctrl.abortHooks) {
    for (const hook of Array.from(ctrl.abortHooks)) {
      try { hook(); } catch (_) { /* ignore */ }
    }
  }
}

// ---------- 会话标题自动总结 ----------
// 新会话在首轮回答后生成标题；旧会话里由提问开头直接截断出来的标题在后台回填。
// 手动重命名（titleSource=manual）优先级最高，自动总结永不覆盖。

function firstUserText(session) {
  const m = session && Array.isArray(session.messages)
    ? session.messages.find((x) => x && x.role === 'user')
    : null;
  if (!m) return '';
  if (m.displayText) return String(m.displayText).trim();
  // 老数据没有 displayText 时，剥掉 [浏览器上下文] 块再取用户真正输入。
  return String(m.content || '')
    .replace(/^\[浏览器上下文\][\s\S]*?\n\n/, '')
    .trim();
}

function plainText(s) {
  return String(s == null ? '' : s)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[>#*-]+\s*/gm, '')
    .replace(/[*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function contextValue(content, key) {
  const m = String(content || '').match(new RegExp('^' + key + '：(.+)$', 'm'));
  return m ? m[1].trim() : '';
}

// URL 脱敏：去掉片段和常见鉴权/跟踪参数，保留 path 以便识别具体页面。
function sanitizeSourceUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch (_) { return ''; }
  if (!/^https?:$/i.test(u.protocol)) return '';
  u.hash = '';
  const sensitive = /^(token|access_token|auth|authorization|session|sessionid|sid|code|sig|signature|key|apikey|api_key|utm_.*)$/i;
  for (const k of Array.from(u.searchParams.keys())) {
    if (sensitive.test(k)) u.searchParams.delete(k);
  }
  return u.toString();
}

function sourceHost(raw) {
  try { return new URL(String(raw || '')).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

function sourceMetaFromContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return {};
  const url = sanitizeSourceUrl(ctx.url);
  if (!url) return {};
  return {
    sourceUrl: url,
    sourceTitle: String(ctx.title || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    sourceHost: sourceHost(url)
  };
}

/** 从首条用户消息的上下文块里恢复来源（兼容历史会话）。 */
function sourceMetaFromSession(session) {
  const first = session && Array.isArray(session.messages)
    ? session.messages.find((m) => m && m.role === 'user')
    : null;
  if (!first) return {};
  const content = String(first.content || '');
  return sourceMetaFromContext({
    url: contextValue(content, '页面地址'),
    title: contextValue(content, '页面标题')
  });
}

function titleSlice(s, max) {
  const limit = max || TITLE_MAX_CHARS;
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  // 标题不能用 P.truncateText：它会追加「…（已截断）」，放在历史列表里很难看。
  return t.length > limit ? t.slice(0, limit) : t;
}

function cleanGeneratedTitle(raw, fallback) {
  let t = String(raw == null ? '' : raw)
    .replace(/^\s*["'“‘「『`]+|["'”’」』`]+\s*$/g, '')
    .replace(/^\s*(标题|会话标题|title)\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。！？!?，,；;：:、~～]+$/, '')
    .trim();
  t = titleSlice(t);
  return t || fallback || '';
}

function fallbackTitle(session, question, answer) {
  const firstUser = Array.isArray(session.messages)
    ? session.messages.find((x) => x && x.role === 'user')
    : null;
  const content = firstUser ? String(firstUser.content || '') : '';
  const pageTitle = session.sourceTitle || contextValue(content, '页面标题');
  const url = contextValue(content, '页面地址');
  const a = plainText(answer);
  const sentence = a.split(/[。！？!?\n]/).map((x) => x.trim()).find((x) => x.length >= 6) || a;
  if (sentence) return titleSlice(sentence);
  if (pageTitle) return titleSlice(pageTitle);
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { /* ignore */ }
  if (host) return titleSlice(host + ' 页面分析');
  const q = plainText(question).replace(/^(请|帮我|分析|总结|解释)[^，。：:\n]{0,6}/, '');
  return titleSlice(q || '新对话');
}

function isQuestionDerivedTitle(session) {
  if (!session || !Array.isArray(session.messages) || !session.messages.length) return false;
  if (session.titleSource === 'manual' || session.titleSource === 'auto' || session.titleSource === 'pending') return false;
  const q = firstUserText(session);
  if (!q) return false;
  const t = String(session.title || '').trim();
  if (!t || t === '新对话') return true;
  const prefix = titleSlice(q);
  return t === prefix || q.startsWith(t) || (t.length >= 8 && prefix.startsWith(t.slice(0, 8)));
}

function callTitleModel(cfg, question, answer, source) {
  return new Promise((resolve) => {
    if (!cfg || !cfg.baseUrl) {
      resolve({ ok: false, error: '未配置接口' });
      return;
    }
    let req;
    try {
      const headers = { 'content-type': 'application/json' };
      if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
      req = net.request({
        url: String(cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions',
        method: 'POST',
        headers
      });
    } catch (e) {
      resolve({ ok: false, error: (e && e.message) || String(e) });
      return;
    }
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { req.abort(); } catch (_) { /* ignore */ }
      finish({ ok: false, error: '标题生成超时（15 秒）' });
    }, TITLE_TIMEOUT_MS);
    let raw = '';
    req.on('response', (res) => {
      res.on('data', (c) => {
        raw += c.toString('utf8');
        if (raw.length > 20000) raw = raw.slice(0, 20000);
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish({ ok: false, error: 'HTTP ' + res.statusCode });
          return;
        }
        try {
          const obj = JSON.parse(raw);
          const c = obj && obj.choices && obj.choices[0];
          const text = c ? ((c.message && c.message.content) || c.text || '') : '';
          finish({ ok: true, text: String(text) });
        } catch (_) {
          finish({ ok: false, error: '返回体不是合法 JSON' });
        }
      });
      res.on('error', (e) => finish({ ok: false, error: (e && e.message) || String(e) }));
    });
    req.on('error', (e) => finish({ ok: false, error: (e && e.message) || String(e) }));
    const system = '你是会话标题生成器。只输出一个简短中文标题，不超过16个汉字，概括这段对话的主题。不要照抄用户提问的开头，不要引号、编号、解释或标点。若提供来源页面，可用它区分不同对话，但标题主体仍是问答内容。';
    const sourceHint = source && (source.sourceTitle || source.sourceHost)
      ? '\n\n来源页面：' + [source.sourceTitle, source.sourceHost].filter(Boolean).join('（') + (source.sourceHost ? '）' : '')
      : '';
    const user = '用户问题：\n' + P.truncateText(question, 600) + '\n\n助手回答：\n' + P.truncateText(answer, 800) + sourceHint;
    req.write(JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      stream: false,
      temperature: 0.3,
      max_tokens: 32
    }));
    req.end();
  });
}

async function generateSessionTitle(session, cfg, opts) {
  if (!session || !isValidSessionId(session.id)) return null;
  if (titlingInFlight.has(session.id)) return null;
  titlingInFlight.add(session.id);
  try {
    const fresh = loadSession(session.id) || session;
    if (fresh.titleSource === 'manual' || fresh.titleSource === 'auto') return null;
    const question = firstUserText(fresh);
    const answerMsg = [...fresh.messages].reverse().find((m) => m && m.role === 'assistant' && m.content);
    const answer = plainText(answerMsg && answerMsg.content).slice(0, 1000);
    if (!question && !answer) return null;
    let title = '';
    const conf = cfg || loadConfig();
    // autoTitle=false 时只用本地文本兜底，绝不发起额外的模型调用（用户不想为标题花钱）。
    const allowModel = conf.autoTitle !== false && (!opts || !opts.localOnly);
    if (allowModel) {
      const r = await callTitleModel(conf, question, answer, fresh);
      if (r.ok) title = cleanGeneratedTitle(r.text, '');
    }
    if (!title) title = cleanGeneratedTitle(fallbackTitle(fresh, question, answer), '新对话');
    const cur = loadSession(session.id) || fresh;
    if (cur.titleSource === 'manual' || cur.titleSource === 'auto') return null;
    cur.title = title;
    cur.titleSource = 'auto';
    cur.titleAutoAt = Date.now();
    saveSession(cur, { touch: false });
    return title;
  } catch (_) {
    return null;
  } finally {
    titlingInFlight.delete(session.id);
  }
}

function broadcastTitleEvent(sessionId, title) {
  const payload = { type: 'title', sessionId, title };
  for (const win of BrowserWindow.getAllWindows()) sendToRenderer(win, 'mb-agent-event', payload);
}

async function backfillSessionSources() {
  if (sourceBackfillRunning) return;
  sourceBackfillRunning = true;
  try {
    let names = [];
    try { names = fs.readdirSync(sessionsDir()); } catch (_) { return; }
    for (const name of names) {
      if (!/\.json$/i.test(name)) continue;
      const s = loadSession(name.replace(/\.json$/i, ''));
      if (!s || s.sourceScanned) continue;
      s.sourceScanned = true;
      const meta = sourceMetaFromSession(s);
      if (meta.sourceUrl) Object.assign(s, meta);
      saveSession(s, { touch: false });
    }
  } catch (_) {
    /* 后台回填失败不影响任何前台功能 */
  } finally {
    sourceBackfillRunning = false;
  }
}

async function backfillSessionTitles() {
  if (titleBackfillRunning) return;
  titleBackfillRunning = true;
  try {
    const cfg = loadConfig();
    const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/i.test(cfg.baseUrl || '');
    if (!cfg.baseUrl || (!cfg.apiKey && !local)) return;
    let names = [];
    try { names = fs.readdirSync(sessionsDir()); } catch (_) { return; }
    let done = 0;
    for (const name of names) {
      if (!/\.json$/i.test(name)) continue;
      const s = loadSession(name.replace(/\.json$/i, ''));
      if (!isQuestionDerivedTitle(s)) continue;
      const title = await generateSessionTitle(s, cfg, { touch: false });
      if (title) {
        done++;
        broadcastTitleEvent(s.id, title);
      }
      if (done >= TITLE_BACKFILL_BATCH) break;
    }
  } catch (_) {
    /* 后台回填失败不影响任何前台功能 */
  } finally {
    titleBackfillRunning = false;
  }
}

// ---------- 网页端登录（web 模式） ----------

/**
 * 网页端的一轮：把网页端回复交给主进程。
 *
 * 网页端拿不到 OpenAI 的 tool_calls —— 模型按约定输出 minibrowser_tool 代码块，
 * 这里解析出来当工具调用处理，复用 API 模式同一套：工具白名单 / 参数校验 /
 * 风险分级 / 用户确认 / 工具执行。执行结果再回填给网页端，形成 Agent 循环。
 */
/** 把网页端这一轮的原始响应负载追加到日志文件，便于排查模型到底发了什么。 */
function logWebRaw(raw) {
  const s = String(raw || '');
  if (!s) return;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'web-chat.log');
    // 文件太大就截断，别无限增长
    try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.writeFileSync(file, '', 'utf8'); } catch (_) { /* ignore */ }
    fs.appendFileSync(file, '---- ' + new Date().toISOString() + ' ----\n' + s.slice(-8000) + '\n', 'utf8');
  } catch (_) { /* ignore */ }
}

async function handleWebTurn(win, payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const reply = String(p.text || '');
  const requestId = String(p.requestId || '');
  // 原始负载落盘：网页端模型自带动作时，只有原始负载能看出它到底发了什么。
  logWebRaw(p.raw);
  const calls = P.extractWebToolCalls(reply);
  // 没有工具调用 → 这就是最终回答。
  if (!calls.length) return { ok: true, final: true, text: reply };

  const ctrl = {
    win,
    aborted: false,
    timer: null,
    delegateCount: 0,
    // 审批等待用的是 Set（requestApproval 里是 .add / .delete）：
    // 建成 Map 会在第一次弹确认卡片时直接抛「ctrl.approvals.add is not a function」。
    approvals: new Set(),
    abortHooks: new Set(),
    approvedToolKeys: new Set(),
    // 网页端一轮工具调用对应一次 webTurn；渲染层在整段任务里记住是否已统一授权，
    // 下一次 webTurn 把 taskApproved 传回来，保证连续执行不重复确认。
    taskApproved: !!p.taskApproved
  };
  // 登记到 activeRequests：点「停止」或退出时才能把正在等待的确认立刻取消，
  // 否则会一直挂到审批超时。
  activeRequests.set(requestId, ctrl);
  ctrl.requestId = requestId;
  const cfg = loadConfig();
  const results = [];
  try {
    for (const call of calls) {
      if (ctrl.aborted) break;
      const checked = P.parseToolArguments(call.name, JSON.stringify(call.args || {}));
      let toolResult;
      if (!checked.ok) {
        toolResult = { ok: false, error: checked.error };
      } else {
        let approval = { approved: true };
        const decision = toolDecision(ctrl, cfg, call.name, checked.args);
        if (decision === 'deny') {
          toolResult = { ok: false, error: '当前为只读权限模式，已禁止执行有副作用的工具：' + call.name };
        } else {
          if (decision === 'ask') {
            const request = P.makeApprovalRequest(requestId, 'web_' + Date.now().toString(36), call.name, checked.args);
            approval = await requestApproval(ctrl, request, requestId);
            emit(ctrl, {
              type: 'approval-result', requestId, token: request.token,
              approved: !!approval.approved, reason: approval.reason || ''
            });
            if (approval.approved) rememberApprovedToolCall(ctrl, call.name, checked.args);
          }
          if (!approval.approved) {
            const why = approval.reason === 'timeout' ? '等待用户确认超时，未执行'
              : approval.reason === 'cancelled' ? '用户已取消，未执行' : '用户已拒绝执行该工具';
            toolResult = { ok: false, error: why };
          } else {
            try {
              toolResult = await executeTool(call.name, checked.args, ctrl);
            } catch (e) {
              toolResult = { ok: false, error: (e && e.message) || String(e) };
            }
          }
        }
      }
      // 图片数据不随结果回传网页端（网页端无法看图，且 base64 会撑爆文本协议）。
      if (toolResult && Array.isArray(toolResult.images)) delete toolResult.images;
      if (checked.ok) appendAudit(requestId, call.name, checked.args, toolResult);
      if (call.name === 'todo_write' && toolResult && toolResult.ok) {
        emit(ctrl, { type: 'todos', requestId, todos: toolResult.todos || [] });
      }
      const detail = toolResult.ok
        ? (call.name === 'read_current_page'
          ? P.truncateText(toolResult.pageText || toolResult.selection || '', 60)
          : '已执行')
        : (toolResult.error || '执行失败');
      const action = checked.ok ? P.describeToolAction(call.name, checked.args) : null;
      emit(ctrl, {
        type: 'tool', requestId, name: call.name, ok: !!toolResult.ok, detail,
        fullDetail: toolEventFullDetail(call.name, toolResult),
        actionTitle: action ? action.title : '',
        actionDetail: action ? action.detail : '',
        artifact: artifactPathOf(call.name, toolResult)
      });
      const capped = P.capToolResultForModel(toolResult, MAX_TOOL_RESULT_CHARS);
      results.push({ name: call.name, ok: !!toolResult.ok, content: capped.text });
    }
    return {
      ok: true,
      final: false,
      aborted: !!ctrl.aborted,
      taskApproved: !!ctrl.taskApproved,
      results,
      text: P.formatWebToolResults(results)
    };
  } finally {
    activeRequests.delete(requestId);
  }
}

// ---------- 全书视野工具 ----------

/**
 * 从渲染层拿当前标签页地址，折算成全书索引的 docKey。
 * 只有本地 PDF 才有全文索引；其它页面明确告知模型，不允许拿当前页冒充全书。
 * @returns {Promise<{ok:boolean, docKey?:string, filePath?:string, error?:string}>}
 */
async function currentBookKey(ctrl) {
  const ctx = await requestRendererContext(ctrl.win, ctrl);
  if (ctx.error) return { ok: false, error: ctx.error };
  const url = String(ctx.url || '');
  if (!PDF.isPdfUrl(url)) {
    return { ok: false, error: '当前标签页不是本地 PDF，全书检索工具只对打开的本地 PDF 有效' };
  }
  const filePath = PDF.localPathOf(url);
  if (!filePath) {
    return { ok: false, error: '当前 PDF 不是本地文件，暂不支持全书检索' };
  }
  return { ok: true, docKey: BOOK.computeDocKey(url), filePath };
}

/**
 * 等索引就绪：先懒触发后台构建，最多等约 3 秒（C++ Primer 实测全文提取约 2 秒）。
 * 超时也未就绪时返回 notReady，让工具如实告诉模型「后台构建中，请稍后再问」，
 * 而不是用手头一两页冒充全书。
 */
async function ensureBookReady(docKey, filePath, maxWaitMs) {
  const st = BOOK.getStatus(docKey, filePath);
  if (st.status === 'ready') return { ready: true, status: st.status };
  if (st.ok !== false) BOOK.ensureIndex({ docKey, filePath });
  const limit = Math.max(0, Number(maxWaitMs) || 3500);
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const cur = BOOK.getStatus(docKey, filePath);
    if (cur.status === 'ready') return { ready: true, status: cur.status };
  }
  return { ready: false, status: BOOK.getStatus(docKey, filePath).status };
}

function bookNotReadyText(status) {
  if (status === 'building') {
    return '这本书的全文索引正在后台构建（不阻塞阅读），通常需要几秒到十几秒。请稍后再问，或直接告诉我你想了解的主题，我会尽量基于当前页回答。';
  }
  return '这本书的全文索引尚未建立或不可用，暂时无法检索全书。请稍后再问，或让我基于当前页回答。';
}

// ---------- 工具白名单执行 ----------

const ARTIFACT_TOOLS = ARTIFACT_TOOLS_API.ARTIFACT_TOOLS;

/** 从工具结果里取产物路径（与 agent-panel.js / agent-artifacts.js 共用 artifact-tools.js 口径）。 */
function artifactPathOf(name, result) {
  return ARTIFACT_TOOLS_API.artifactPathOf(name, result);
}

/**
 * 工具事件里给「折叠详情」用的完整结果文本（对话行默认只显示一行摘要）。
 * 控制长度，避免把超大页面正文/文件内容整段推给渲染层。
 */
const TOOL_DETAIL_UI_MAX = 4000;
function toolEventFullDetail(name, result) {
  if (!result || typeof result !== 'object') return '';
  if (!result.ok) return String(result.error || '执行失败');
  const primary = (name === 'read_tab' && typeof result.text === 'string' && result.text) ||
    result.note || result.opened ||
    (typeof result.text === 'string' && result.text) ||
    (name === 'read_current_page' ? (result.pageText || result.selection || '') : '') ||
    result.path || result.file || result.selection || '';
  return P.truncateText(String(primary || '已执行'), TOOL_DETAIL_UI_MAX);
}

// ---------- 智能体书签工具（读写主进程 user-store 的 bookmarks 数据） ----------

const BOOKMARK_TITLE_MAX = 200;
const BOOKMARK_FOLDER_MAX_DEPTH = 20;

/**
 * 只读一次 user-store 并规整成根文件夹节点。
 * normalizeRoot 把旧版扁平数组等形态统一成 { type:'folder', title, children }，
 * 写回前必须经过它，保证落盘的书签树一定带 type / children，渲染层才能正常渲染。
 */
function readBookmarksRoot() {
  const r = US.readStore('bookmarks');
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || '读取书签失败' };
  const root = BIO.normalizeRoot(r.data);
  // normalizeRoot 对已是 folder 的节点原样返回，可能缺少 children，这里兜底补齐
  if (!root || root.type !== 'folder') return { ok: false, error: '书签数据结构异常' };
  if (!Array.isArray(root.children)) root.children = [];
  return { ok: true, root };
}

/** 解析 folder 参数（/ 分隔的路径）为层级数组；类型不对或层级异常返回参数错误。 */
function parseFolderArg(raw) {
  if (raw === undefined || raw === null) return { ok: true, segments: [] };
  if (typeof raw !== 'string') return { ok: false, error: '参数错误：folder 必须是字符串' };
  const segs = raw.split('/').map((s) => s.trim()).filter(Boolean);
  if (segs.length > BOOKMARK_FOLDER_MAX_DEPTH) {
    return { ok: false, error: '文件夹层级过深（最多 ' + BOOKMARK_FOLDER_MAX_DEPTH + ' 级）' };
  }
  if (segs.some((s) => s.length > 80)) return { ok: false, error: '文件夹名称过长（单级最多 80 字）' };
  return { ok: true, segments: segs };
}

/** 按层级查找文件夹节点；找不到返回 null。 */
function findBookmarkFolder(root, segs) {
  let cur = root;
  for (const seg of segs) {
    const list = Array.isArray(cur.children) ? cur.children : [];
    const next = list.find((c) => c && c.type === 'folder' && c.title === seg);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

/** 按层级定位文件夹，缺失的层级自动创建（对应「folder 不存在时自动创建」）。 */
function ensureBookmarkFolder(root, segs) {
  let cur = root;
  for (const seg of segs) {
    if (!Array.isArray(cur.children)) cur.children = [];
    let next = cur.children.find((c) => c && c.type === 'folder' && c.title === seg);
    if (!next) {
      next = { type: 'folder', title: seg, children: [] };
      cur.children.push(next);
    }
    cur = next;
  }
  return cur;
}

/** 收集树里全部文件夹路径（供模型了解现有分类，便于归类）。 */
function collectBookmarkFolders(node, prefix, out) {
  for (const c of (node && Array.isArray(node.children) ? node.children : [])) {
    if (!c || c.type !== 'folder') continue;
    const fp = prefix ? prefix + '/' + String(c.title || '') : String(c.title || '');
    out.push(fp);
    collectBookmarkFolders(c, fp, out);
  }
  return out;
}

/** 把书签展开成扁平列表，folder 记录所在文件夹路径（根下为 ''）。 */
function collectBookmarkItems(node, prefix, out) {
  for (const c of (node && Array.isArray(node.children) ? node.children : [])) {
    if (!c) continue;
    if (c.type === 'bookmark') {
      if (!c.url) continue;
      // 只回传 title / url / folder：树里可能带 icon 等其它字段，没必要给模型
      out.push({ title: String(c.title || ''), url: String(c.url), folder: prefix });
    } else if (c.type === 'folder') {
      const fp = prefix ? prefix + '/' + String(c.title || '') : String(c.title || '');
      collectBookmarkItems(c, fp, out);
    }
  }
  return out;
}

/** 跨文件夹全局查找 url 完全匹配的书签，返回节点、父文件夹与所在文件夹路径。 */
function locateBookmark(folderNode, url, prefix) {
  const list = folderNode && Array.isArray(folderNode.children) ? folderNode.children : [];
  for (const c of list) {
    if (!c) continue;
    if (c.type === 'bookmark') {
      if (c.url === url) return { node: c, parent: folderNode, folder: prefix };
    } else if (c.type === 'folder') {
      const fp = prefix ? prefix + '/' + String(c.title || '') : String(c.title || '');
      const found = locateBookmark(c, url, fp);
      if (found) return found;
    }
  }
  return null;
}

/** 书签地址只接受 http / https / file；返回去空白后的原地址，不合法返回空串。 */
function supportedBookmarkUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || s.length > 4000) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return '';
  } catch (_) {
    return '';
  }
  return s;
}

/**
 * 落盘并广播。写失败必须如实返回错误，不能「返回成功但没落盘」；
 * 直接调 user-store.writeStore 不经过 IPC 通知，所以这里要自己广播一次
 * （senderWc 传 null：智能体写入没有发起窗口，所有窗口都要刷新收藏夹树）。
 */
function commitBookmarksRoot(root) {
  const w = US.writeStore('bookmarks', root);
  if (!w || !w.ok) return { ok: false, error: (w && w.error) || '书签写入失败' };
  try { US.notifyStoreChanged('bookmarks', null); } catch (_) { /* 非窗口环境（单测）忽略 */ }
  return { ok: true };
}

/** list_bookmarks：只读列出书签（可按 folder 筛选）与全部文件夹路径。 */
function agentListBookmarks(args) {
  try {
    const read = readBookmarksRoot();
    if (!read.ok) return { ok: false, error: read.error };
    const root = read.root;
    const folders = collectBookmarkFolders(root, '', []);
    const fp = parseFolderArg(args && args.folder);
    if (!fp.ok) return { ok: false, error: fp.error };
    const path = fp.segments.join('/');
    let scope = root;
    if (path) {
      scope = findBookmarkFolder(root, fp.segments);
      // 筛的文件夹不存在时带上现有 folders，方便模型改用正确路径
      if (!scope) return { ok: false, error: '未找到该文件夹：' + path, total: 0, bookmarks: [], folders };
    }
    const bookmarks = collectBookmarkItems(scope, path, []);
    const out = { ok: true, total: bookmarks.length, bookmarks, folders };
    if (path) out.folder = path;
    return out;
  } catch (e) {
    return { ok: false, error: '读取书签失败：' + ((e && e.message) || String(e)) };
  }
}

/** add_bookmark：同 URL 去重；folder 不存在则逐级创建；title 省略用 url 兜底。 */
function agentAddBookmark(args) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.url !== 'string' || !a.url.trim()) return { ok: false, error: '参数错误：缺少 url（必填字符串）' };
    const url = supportedBookmarkUrl(a.url);
    if (!url) return { ok: false, error: '不支持的地址' };
    if (a.title !== undefined && a.title !== null && typeof a.title !== 'string') {
      return { ok: false, error: '参数错误：title 必须是字符串' };
    }
    const fp = parseFolderArg(a.folder);
    if (!fp.ok) return { ok: false, error: fp.error };
    const read = readBookmarksRoot();
    if (!read.ok) return { ok: false, error: read.error };
    const root = read.root;
    // 查重与写入基于同一次读取结果，不重复读盘（避免两次读之间被渲染层改过而互相覆盖）
    const existing = locateBookmark(root, url, '');
    if (existing) {
      return {
        ok: false,
        error: '已存在',
        existing: { title: String(existing.node.title || ''), folder: existing.folder }
      };
    }
    const target = ensureBookmarkFolder(root, fp.segments);
    const title = (typeof a.title === 'string' && a.title.trim())
      ? a.title.trim().slice(0, BOOKMARK_TITLE_MAX)
      : url;
    target.children.push({ type: 'bookmark', title, url });
    const w = commitBookmarksRoot(root);
    if (!w.ok) return w;
    const folder = fp.segments.join('/');
    return {
      ok: true,
      bookmark: { title, url, folder },
      note: '已添加书签：' + title + (folder ? '（文件夹 ' + folder + '）' : '（根目录）')
    };
  } catch (e) {
    return { ok: false, error: '添加书签失败：' + ((e && e.message) || String(e)) };
  }
}

/** update_bookmark：按 url 全局定位，只改传入字段；folder 变化时移动（目标不存在则创建）。 */
function agentUpdateBookmark(args) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.url !== 'string' || !a.url.trim()) return { ok: false, error: '参数错误：缺少 url（必填字符串）' };
    const url = a.url.trim();
    const hasTitle = a.title !== undefined && a.title !== null;
    const hasFolder = a.folder !== undefined && a.folder !== null;
    if (hasTitle && typeof a.title !== 'string') return { ok: false, error: '参数错误：title 必须是字符串' };
    if (!hasTitle && !hasFolder) return { ok: false, error: '参数错误：title 与 folder 至少提供一个' };
    let targetSegs = null;
    if (hasFolder) {
      const fp = parseFolderArg(a.folder);
      if (!fp.ok) return { ok: false, error: fp.error };
      targetSegs = fp.segments;
    }
    const read = readBookmarksRoot();
    if (!read.ok) return { ok: false, error: read.error };
    const root = read.root;
    const found = locateBookmark(root, url, '');
    if (!found) return { ok: false, error: '未找到该书签' };
    const node = found.node;
    const prevFolder = found.folder;
    let newFolder = prevFolder;
    if (hasTitle) node.title = a.title.trim().slice(0, BOOKMARK_TITLE_MAX);
    if (hasFolder) {
      newFolder = targetSegs.join('/');
      if (newFolder !== prevFolder) {
        // 先确保目标文件夹已创建，再把书签从原位置摘除并追加过去，
        // 中途不出错才不会留下「原处已删、新处没有」的丢书签状态
        const target = ensureBookmarkFolder(root, targetSegs);
        const list = found.parent.children;
        const idx = list.indexOf(node);
        if (idx < 0) return { ok: false, error: '未找到该书签' };
        list.splice(idx, 1);
        target.children.push(node);
      }
    }
    const w = commitBookmarksRoot(root);
    if (!w.ok) return w;
    return {
      ok: true,
      bookmark: { title: String(node.title || ''), url: node.url, folder: newFolder },
      note: '已更新书签：' + (String(node.title || '') || node.url) + '（文件夹 ' + (newFolder || '根目录') + '）'
    };
  } catch (e) {
    return { ok: false, error: '修改书签失败：' + ((e && e.message) || String(e)) };
  }
}

/** remove_bookmark：按 url 删除书签；所在文件夹变空也保留，不顺手删用户文件夹结构。 */
function agentRemoveBookmark(args) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.url !== 'string' || !a.url.trim()) return { ok: false, error: '参数错误：缺少 url（必填字符串）' };
    const url = a.url.trim();
    const read = readBookmarksRoot();
    if (!read.ok) return { ok: false, error: read.error };
    const root = read.root;
    const found = locateBookmark(root, url, '');
    if (!found) return { ok: false, error: '未找到该书签' };
    const list = found.parent.children;
    const idx = list.indexOf(found.node);
    if (idx < 0) return { ok: false, error: '未找到该书签' };
    const removed = {
      title: String(found.node.title || ''),
      url: String(found.node.url || ''),
      folder: found.folder
    };
    list.splice(idx, 1);
    const w = commitBookmarksRoot(root);
    if (!w.ok) return w;
    return { ok: true, removed, note: '已删除书签：' + (removed.title || removed.url) };
  } catch (e) {
    return { ok: false, error: '删除书签失败：' + ((e && e.message) || String(e)) };
  }
}

async function executeTool(name, args, ctrl) {
  const cfg = loadConfig();
  // 隐私开关兜底：即使模型从历史/提示词里复述出工具名，关闭后也拒绝读取个人知识库
  if (cfg.knowledgeBaseEnabled === false && (name === 'kb_search' || name === 'kb_read')) {
    return { ok: false, error: '个人知识库访问已在智能体设置中关闭（打开「允许读取个人知识库」后才可使用）' };
  }
  if (name === 'read_current_page') {
    const ctx = await requestRendererContext(ctrl.win, ctrl);
    if (ctx.error) return { ok: false, error: ctx.error };
    let pdfInfo = null;
    // PDF（Chromium 内置阅读器）：正文画在插件画布里，DOM 里读不到，
    // 这里交给主进程用 pdf.js 按「阅读器当前页」取文字。
    if ((ctx.isPdf || PDF.isPdfUrl(ctx.url)) && !ctx.pageText) {
      // 模型可以要更多相邻页（0~3），默认前后各 1 页。
      // 不能用 || 1 吞掉显式的 0：模型传 neighbors:0 意为「只要当前页」（省 token/省 OCR），
      // 校验层（agent-protocol 的 parseToolArguments）刻意保留 0，执行层必须同口径。
      const nn = parseInt(args && args.neighbors, 10);
      const neighbors = Math.max(0, Math.min(3, Number.isFinite(nn) ? nn : 1));
      const pdf = await PDF.readCurrentPageText(ctx.url, { neighbors });
      if (pdf.ok) {
        ctx.pageText = pdf.text || '';
        delete ctx.pageTextError;
        pdfInfo = {
          page: pdf.page,
          total: pdf.total,
          note: pdf.note || '',
          context: pdf.context || []
        };
        // 扫描版 / 图片页：正文来自系统 OCR，提醒模型可能有识别误差。
        if (pdf.ocr) {
          pdfInfo.note = (pdfInfo.note ? pdfInfo.note + '；' : '') +
            '本页无文字层，正文由 OCR 识别得到，个别字词可能不准';
        }
        if (pdf.pageUnknown) {
          // 阅读器还没就绪（PDF 仍在加载）：只说明情况，不谎报页码，
          // 也不能拿第 1 页（封面）的空白冒充当前页。
          ctx.pageTextError = pdf.pageError;
        } else if (!ctx.pageText && pdf.emptyReason) {
          // 当前页确实没有可提取文字（封面/图片页）时如实说明，
          // 免得模型把「空白」当成「内容为空」。
          ctx.pageTextError = pdf.emptyReason;
        }
      } else {
        ctx.pageTextError = pdf.error;
      }
    }
    const out = {
      ok: true,
      url: String(ctx.url || ''),
      title: String(ctx.title || ''),
      selection: P.truncateText(ctx.selection || '', P.MAX_SELECTION_CHARS),
      pageText: P.truncateText(ctx.pageText || '', P.MAX_PAGE_CHARS),
      // 正文读取失败但 URL/标题/选区仍可用时如实告知模型，避免它编造正文。
      ...(ctx.pageTextError ? { pageTextError: String(ctx.pageTextError) } : {})
    };
    if (pdfInfo) {
      if (pdfInfo.page > 0) out.pdfPage = pdfInfo.page;
      if (pdfInfo.total > 0) out.pdfPages = pdfInfo.total;
      if (pdfInfo.note) out.note = pdfInfo.note;
      // 相邻页正文：一并给模型，省得它自己翻页。
      if (pdfInfo.context && pdfInfo.context.length) out.pdfContext = pdfInfo.context;
    }
    return out;
  }
  if (name === 'book_outline') {
    const key = await currentBookKey(ctrl);
    if (!key.ok) return { ok: false, error: key.error };
    const ready = await ensureBookReady(key.docKey, key.filePath);
    if (!ready.ready) return { ok: true, notReady: true, text: bookNotReadyText(ready.status) };
    const r = BOOK.bookOutline(key.docKey);
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      title: r.title,
      totalPages: r.totalPages,
      chars: r.chars,
      imagePages: r.imagePages,
      outline: r.outline,
      note: '目录由页首标题推断，可能不完整；可据此用 read_book_pages 分段阅读，或用 search_book 检索关键词。'
    };
  }
  if (name === 'search_book') {
    const key = await currentBookKey(ctrl);
    if (!key.ok) return { ok: false, error: key.error };
    const ready = await ensureBookReady(key.docKey, key.filePath);
    if (!ready.ready) return { ok: true, notReady: true, text: bookNotReadyText(ready.status) };
    const r = BOOK.searchBook(key.docKey, args.query, args.limit);
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      query: r.query,
      totalPages: r.totalPages,
      totalHits: r.totalHits,
      results: r.results,
      note: '命中页给出的是关键词附近的片段；需要完整上下文时用 read_book_pages 读该页及其相邻页。'
    };
  }
  if (name === 'search_library') {
    // 跨文档库全文检索（book-search-all.js）：纯本地只读，聚合 BookIndex 全部索引（含 OCR 文本）
    const r = require('./book-search-all.js').searchAll(args.query);
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      query: r.query,
      docsScanned: r.docsScanned,
      totalHits: r.totalHits,
      docs: r.docs,
      note: 'docs 里是各文档的命中页与片段；需要某页的完整上下文时，让用户打开该文档后用 read_book_pages 读该页范围。'
    };
  }
  if (name === 'kb_search') {
    // 个人知识库（文字收藏 + 文档标注 + 用户标签/笔记）：纯本地只读检索，不需要渲染层参与。
    return KB.agentSearch(args);
  }
  if (name === 'kb_read') {
    return KB.agentRead(args.id, { chunk: args.chunk });
  }
  if (name === 'read_book_pages') {
    const key = await currentBookKey(ctrl);
    if (!key.ok) return { ok: false, error: key.error };
    const ready = await ensureBookReady(key.docKey, key.filePath);
    if (!ready.ready) return { ok: true, notReady: true, text: bookNotReadyText(ready.status) };
    const r = BOOK.readBookPages(key.docKey, args.start, args.end);
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      start: r.start,
      end: r.end,
      totalPages: r.totalPages,
      text: r.text,
      ...(r.note ? { note: r.note } : {})
    };
  }
  if (name === 'book_digest') {
    const key = await currentBookKey(ctrl);
    if (!key.ok) return { ok: false, error: key.error };
    const ready = await ensureBookReady(key.docKey, key.filePath);
    if (!ready.ready) return { ok: true, notReady: true, text: bookNotReadyText(ready.status) };
    // 摘要依赖全文索引；未建则后台触发，等一小会儿，仍没有就如实告知。
    const ss = SUMMARY.getStatus(key.docKey, key.filePath);
    if (ss.status === 'none' || ss.status === 'stale') {
      SUMMARY.ensureSummary({ docKey: key.docKey, filePath: key.filePath });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
        const cur = SUMMARY.getStatus(key.docKey, key.filePath);
        if (cur.status === 'ready') break;
        if (Date.now() >= deadline) {
          return { ok: true, notReady: true, text: '整书摘要正在后台生成（不阻塞阅读），请稍后再问；期间可以先用 book_outline / search_book 回答。' };
        }
      }
    }
    const r = SUMMARY.getDigest(key.docKey);
    if (!r.ok) return { ok: true, notReady: true, text: r.error || '整书摘要尚未就绪' };
    return {
      ok: true,
      title: r.title,
      totalPages: r.totalPages,
      digest: r.digest,
      digestMode: r.digestMode,
      builtAt: r.builtAt,
      stats: r.stats,
      chapters: r.chapters,
      note: '摘要由后台预先生成并缓存；抽取式摘要（extractive）是未配置模型时的原文节选，细节请对照原页。'
    };
  }
  if (name === 'book_summary') {
    const key = await currentBookKey(ctrl);
    if (!key.ok) return { ok: false, error: key.error };
    const ready = await ensureBookReady(key.docKey, key.filePath);
    if (!ready.ready) return { ok: true, notReady: true, text: bookNotReadyText(ready.status) };
    const ss = SUMMARY.getStatus(key.docKey, key.filePath);
    if (ss.status === 'none' || ss.status === 'stale') {
      SUMMARY.ensureSummary({ docKey: key.docKey, filePath: key.filePath });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
        const cur = SUMMARY.getStatus(key.docKey, key.filePath);
        if (cur.status === 'ready') break;
        if (Date.now() >= deadline) {
          return { ok: true, notReady: true, text: '分块摘要正在后台生成，请稍后再问；期间可以先用 read_book_pages 读原文。' };
        }
      }
    }
    const r = SUMMARY.getBlockSummary(key.docKey, args);
    if (!r.ok) return { ok: true, notReady: true, text: r.error || '分块摘要尚未就绪' };
    return {
      ok: true,
      totalPages: r.totalPages,
      blocks: r.blocks,
      ...(r.note ? { note: r.note } : {})
    };
  }
  if (name === 'search_web') {
    // 搜索不再打开可见标签：渲染层隐藏 webview 跑多引擎搜索、解析出结构化条目后回传，
    // 用户浏览位置不变，模型拿到的也不再是一条裸 URL 或一坨与问题无关的整页正文。
    return requestRendererSearch(ctrl, args.query, args.kind);
  }
  if (name === 'open_tab') {
    // 本地文件/PDF 目标：在对应平台解析成阅读器/转换页 URL，PDF 可带 #page=N。
    if (args.localPath) {
      const filePath = path.resolve(String(args.localPath));
      let st = null;
      try { st = fs.statSync(filePath); } catch (_) { /* 不存在走统一错误 */ }
      if (!st || !st.isFile()) {
        return { ok: false, error: '文件不存在或不可读：' + filePath };
      }
      const resolved = LOCALFILE.resolveLocalPathToTab(filePath);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      let url = resolved.url;
      const page = Math.max(0, Math.floor(Number(args.page) || 0));
      if (page > 0) {
        if (!/\.pdf$/i.test(filePath)) return { ok: false, error: 'page 参数仅支持本地 PDF 文件' };
        url = String(url).split('#')[0] + '#page=' + page;
      }
      const sent = sendToRenderer(ctrl.win, 'mb-agent-open-tab', {
        url, mode: 'page', name: resolved.name
      });
      return sent
        ? {
          ok: true,
          opened: url,
          note: '已在新标签页打开：' + resolved.name + (page > 0 ? '（第 ' + page + ' 页）' : '')
        }
        : { ok: false, error: '无法打开新标签（窗口已关闭）' };
    }
    const url = args.url;
    // 同地址已开着则直接切过去，避免重复开标签；mode 保留 page 供旧渲染端兼容。
    const sent = sendToRenderer(ctrl.win, 'mb-agent-open-tab', { url, mode: 'page' });
    return sent
      ? { ok: true, opened: url, note: '已打开：' + url }
      : { ok: false, error: '无法打开新标签（窗口已关闭）' };
  }
  if (name === 'control_document') {
    // open_file：本地路径 → 可打开的 URL 要在主进程解析（classifyFile /
    // contentConvert / PDFURL 都在这边），解析完以 open_url 下发渲染层开标签。
    if (args.action === 'open_file') {
      const filePath = path.resolve(String(args.path || '').trim());
      let st = null;
      try { st = fs.statSync(filePath); } catch (_) { /* 不存在走统一错误 */ }
      if (!st || !st.isFile()) {
        return { ok: false, error: '文件不存在或不可读：' + filePath };
      }
      const resolved = LOCALFILE.resolveLocalPathToTab(filePath);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const r = await requestRendererDocCommand(ctrl, {
        action: 'open_url', url: resolved.url, name: resolved.name
      });
      if (r.ok) r.note = '已打开：' + resolved.name;
      return r;
    }
    return requestRendererDocCommand(ctrl, args);
  }
  if (name === 'web_interact') {
    // 域名白名单模式（webInteractMode='allowlist'）时校验当前标签 host；
    // 默认 open 保持既有行为（用户已选择完全取消限制）。两种情况都写审计。
    if (cfg.webInteractMode === 'allowlist') {
      const ctx = await requestRendererContext(ctrl.win, ctrl);
      if (ctx.error) return { ok: false, error: ctx.error };
      // allowlist 模式本身即代表启用白名单校验（不再依赖旧的 webInteractEnabled 开关）；
      // 白名单为空时 isWebInteractHostAllowed 按 fail-closed 返回 false。
      const allowed = P.isWebInteractHostAllowed(
        String(ctx.url || ''),
        Array.isArray(cfg.webInteractDomains) ? cfg.webInteractDomains : [],
        true
      );
      if (!allowed) {
        return {
          ok: false,
          error: '当前网址不在网页交互白名单内（请在高级设置里确认「网页交互」为白名单模式并填写「交互域名」：' +
            String(ctx.url || '').slice(0, 120) + '）'
        };
      }
    }
    // requestRendererDocCommand 带中止钩子（用户点「停止」能立即返回）。
    // 单独放宽到 60 秒：逐屏采集脚本常含多次滚动+等待，10 秒会被掐断。
    return requestRendererDocCommand(ctrl, {
      action: 'web_interact',
      interact: args
    }, 60000);
  }
  if (name === 'paste_image') {
    // 图片进剪贴板 + 在 guest 里模拟一次真实 Ctrl+V：
    // 微博这类只认「用户手动选文件 / 粘贴」的上传组件，走这条路才收得到图。
    return requestRendererDocCommand(ctrl, {
      action: 'paste_image',
      path: args.path,
      selector: args.selector
    });
  }
  if (name === 'upload_file') {
    // 把本地文件挂到网页的文件输入框：真正的赋值由主进程用 CDP 完成（DOM.setFileInputFiles），
    // 渲染层负责定位当前标签页的 guest —— guest 里用 DataTransfer 注入不可靠。
    return requestRendererDocCommand(ctrl, {
      action: 'upload_file',
      selector: args.selector,
      path: args.path
    });
  }
  if (name === 'capture_window') {
    // 截「整个应用窗口」只能在主进程做：guest 拿不到应用外壳（标签栏/地址栏/智能体侧边栏），
    // 宿主的 capturePage() 截的是整窗合成画面，<webview> 的网页画面已包含在内。
    const win = ctrl && ctrl.win;
    if (!win) return { ok: false, error: '窗口已关闭，无法截图' };
    const r = await CAPTURE.captureAppWindow(win, { workspaceRoot: workspaceRoot(cfg) });
    if (r.ok && r.file) attachImageFromFile(r, r.file, 'image/png', cfg);
    return r;
  }
  if (name === 'screenshot_tab' || name === 'screenshot_element') {
    const request = { action: name };
    if (args.note) request.note = args.note;
    if (name === 'screenshot_element') request.selector = args.selector;
    const r = await requestRendererDocCommand(ctrl, request, 15000);
    if (!r || !r.ok) return r || { ok: false, error: '截图失败' };
    const checked = dataUrlToPng(r.dataUrl);
    if (!checked.ok) return checked;
    const saved = CAPTURE.savePngBuffer(workspaceRoot(cfg), checked.buffer, {});
    if (!saved.ok) return saved;
    const out = {
      ok: true,
      path: saved.path,
      file: saved.file,
      bytes: saved.bytes,
      width: Number(r.width) || 0,
      height: Number(r.height) || 0,
      title: String(r.title || '').slice(0, 200),
      note: (name === 'screenshot_tab' ? '已截取当前标签页画面' : '已截取元素画面（' + String(args.selector || '').slice(0, 80) + '）') +
        '，PNG 已保存：' + saved.file
    };
    if (P.visionEnabled(cfg)) out.images = [{ mime: 'image/png', base64: checked.base64 }];
    else out.note += '（当前模型未启用视觉输入，仅返回文件路径）';
    return out;
  }
  if (name === 'view_image') {
    const r = TOOLS.readImage(workspaceRoot(cfg), args.path);
    if (!r.ok) return r;
    const out = {
      ok: true,
      path: r.path,
      bytes: r.bytes,
      mime: r.mime,
      note: '已读取图片：' + r.path + '（' + r.mime + '，' + r.bytes + ' 字节）'
    };
    if (P.visionEnabled(cfg)) out.images = [{ mime: r.mime, base64: r.base64 }];
    else out.note = '当前模型未启用视觉输入（仅返回文件信息）：' + r.path;
    return out;
  }
  if (name === 'list_tabs' || name === 'read_tab' || name === 'dom_snapshot' || name === 'network_log') {
    const request = Object.assign({ action: name }, args || {});
    const timeout = name === 'read_tab' || name === 'dom_snapshot' ? 15000 : 8000;
    return requestRendererDocCommand(ctrl, request, timeout);
  }
  if (name === 'save_text_clip') {
    return saveTextClip(args);
  }
  if (name === 'todo_write') {
    const todos = Array.isArray(args.todos) ? args.todos : [];
    const done = todos.filter((t) => t && t.status === 'completed').length;
    return { ok: true, todos, note: '已更新任务清单：共 ' + todos.length + ' 项，已完成 ' + done + ' 项' };
  }
  if (name === 'load_skill') {
    // 只允许加载当前生效的技能：与 buildSystemPrompt 同一口径
    // （角色声明了技能就只看角色技能，否则看全局启用项），不能靠猜 id 读未启用技能。
    const role = (Array.isArray(cfg.roles) ? cfg.roles : []).find((r) => r && r.id === cfg.activeRole);
    const skillIds = role && Array.isArray(role.skills) && role.skills.length
      ? role.skills
      : (Array.isArray(cfg.enabledSkills) ? cfg.enabledSkills : []);
    const skill = TOOLS.loadSkills(app.getPath('userData'), skillIds).find((s) => s && s.id === args.id);
    if (!skill) return { ok: false, error: '技能不存在或未启用：' + args.id };
    return {
      ok: true,
      id: skill.id,
      name: skill.name,
      description: skill.description || '',
      text: skill.body,
      note: '已加载技能说明：' + skill.name
    };
  }
  // 三期：本地文件工具（相对工作区路径，写入已由审批链拦过）
  if (name === 'list_dir') return TOOLS.listDir(workspaceRoot(cfg), args.path);
  if (name === 'read_file') {
    return TOOLS.readFile(workspaceRoot(cfg), args.path, { offset: args.offset, limit: args.limit });
  }
  if (name === 'write_file') return TOOLS.writeFile(workspaceRoot(cfg), args.path, args.content);
  if (name === 'edit_file') {
    return TOOLS.editFile(workspaceRoot(cfg), args.path, args.old_string, args.new_string, !!args.replace_all);
  }
  if (name === 'grep_workspace') {
    return TOOLS.grepWorkspace(workspaceRoot(cfg), {
      query: args.query, path: args.path, regex: !!args.regex, limit: args.limit
    });
  }
  // 智能体书签工具：主进程直读写 user-store 的 bookmarks 数据，不依赖渲染层
  if (name === 'list_bookmarks') return agentListBookmarks(args);
  if (name === 'add_bookmark') return agentAddBookmark(args);
  if (name === 'update_bookmark') return agentUpdateBookmark(args);
  if (name === 'remove_bookmark') return agentRemoveBookmark(args);
  // 三期：MCP 动态工具（工具名 mcp__<server>__<tool>）
  const mcpInfo = M.parseMcpToolName(name);
  if (mcpInfo) {
    return getMcpClient().callTool(mcpInfo.serverId, mcpInfo.toolName, args);
  }
  return { ok: false, error: '未实现的工具：' + name };
}

/** 给工具结果挂上回传给视觉模型的图片（不影响 JSON 序列化：发送前会剥离 images）。 */
function attachImageFromFile(result, filePath, mime, cfg) {
  if (!result || !result.ok) return result;
  if (!P.visionEnabled(cfg)) {
    result.note = (result.note ? result.note + '；' : '') + '当前模型未启用视觉输入，仅返回文件路径';
    return result;
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return result;
    result.images = [{ mime: mime || 'image/png', base64: fs.readFileSync(filePath).toString('base64') }];
  } catch (_) { /* 读图失败只影响看图，不影响工具结果 */ }
  return result;
}

/** 校验渲染层回传的 dataUrl 并解出 PNG buffer。 */
function dataUrlToPng(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, error: '截图结果不是有效的 PNG dataUrl' };
  let buffer;
  try { buffer = Buffer.from(m[1].replace(/\s+/g, ''), 'base64'); } catch (_) {
    return { ok: false, error: '截图数据解码失败' };
  }
  if (!buffer.length || buffer.length > 20 * 1024 * 1024) {
    return { ok: false, error: '截图数据为空或超过 20MB 上限' };
  }
  return { ok: true, buffer, base64: m[1].replace(/\s+/g, '') };
}

// ---------- 流式模型调用 ----------

function abortError() {
  const e = new Error('已取消');
  e.code = 'ABORTED';
  return e;
}

/** 合并多段/多次调用返回的 usage（OpenAI 兼容字段名）。 */
function mergeUsage(acc, u) {
  const a = acc || { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  if (!u || typeof u !== 'object') return a;
  const p = Number(u.prompt_tokens) || 0;
  const c = Number(u.completion_tokens) || 0;
  const t = Number(u.total_tokens) || (p + c);
  return {
    promptTokens: a.promptTokens + p,
    completionTokens: a.completionTokens + c,
    totalTokens: a.totalTokens + t
  };
}

/**
 * @param opts 可选：{ tools, model, systemPrompt, noTools, noRetry, onReasoning, onRetry }。
 *   delegate 子调用会用不同 systemPrompt 与空 tools，避免子智能体再嵌套工具循环。
 *
 * P0 增强：
 *  - 429/5xx/网络错误/未收到数据即超时：指数退避重试（最多 3 次），已收到部分流后不重试；
 *  - 透传 reasoning_content（推理模型）；
 *  - 统计 usage 返回给调用方（会话级累计展示）。
 */
function callModel(cfg, messages, ctrl, onDelta, opts) {
  const o = opts || {};
  const url = String(cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  let body;
  try {
    const payload = {
      model: o.model || cfg.model,
      messages: o.systemPrompt
        ? [{ role: 'system', content: o.systemPrompt }].concat(messages)
        : messages,
      stream: true,
      temperature: cfg.temperature,
      // 调用方可传 o.maxTokens 收紧单次上限（翻译/摘要按内容长度定），缺省用全局配置。
      // 旧实现忽略 o.maxTokens：划词翻译/书籍摘要的 intended 上限全部失效，
      // 实际按全局 maxTokens 走——成本与延迟失控，全局配得过小时还会意外截断。
      max_tokens: o.maxTokens || cfg.maxTokens
    };
    // 划词翻译等轻量单次调用传 noTools:true，完全不带 tools 字段
    // （部分 OpenAI 兼容端点不接受 tools: []），也不注入默认工具集。
    if (!o.noTools) {
      payload.tools = o.tools || P.TOOL_DEFINITIONS;
      payload.tool_choice = 'auto';
    }
    body = JSON.stringify(payload);
  } catch (e) {
    return Promise.reject(e);
  }
  const maxAttempts = o.noRetry ? 1 : 3;

  const attemptOnce = () => new Promise((resolve, reject) => {
    let req;
    try {
      req = net.request({ url, method: 'POST', headers });
    } catch (e) {
      const err = new Error('请求构造失败：' + ((e && e.message) || String(e)));
      err.retryable = true;
      reject(err);
      return;
    }
    ctrl.req = req;
    let settled = false;
    let buffer = '';
    let content = '';
    let reasoning = '';
    let toolAcc = {};
    let usage = null;
    let gotAnyData = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(ctrl.timer);
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(ctrl.timer);
      resolve({ content, reasoning, toolCalls: P.finalizeToolCalls(toolAcc), usage });
    };
    const armTimer = () => {
      clearTimeout(ctrl.timer);
      ctrl.timer = setTimeout(() => {
        if (ctrl.aborted) return;
        const err = new Error('模型响应超时（' + (STREAM_TIMEOUT_MS / 1000) + ' 秒无新数据）');
        err.retryable = !gotAnyData;
        fail(err);
        try { req.abort(); } catch (_) { /* ignore */ }
      }, STREAM_TIMEOUT_MS);
    };
    armTimer();

    req.on('response', (res) => {
      const status = res.statusCode;
      if (status < 200 || status >= 300) {
        let err = '';
        res.on('data', (c) => {
          err += c.toString('utf8');
          if (err.length > 4000) err = err.slice(0, 4000);
        });
        res.on('end', () => {
          const e = new Error('接口返回 HTTP ' + status + '：' + err.slice(0, 500));
          e.statusCode = status;
          e.retryable = P.isRetryableHttpStatus(status);
          try {
            e.retryAfter = res.headers && (res.headers['retry-after'] || res.headers['Retry-After']);
          } catch (_) { /* ignore */ }
          fail(e);
        });
        res.on('error', (e2) => {
          const e = new Error('读取响应失败：' + ((e2 && e2.message) || String(e2)));
          e.retryable = !gotAnyData;
          fail(e);
        });
        return;
      }
      res.on('data', (chunk) => {
        armTimer();
        const parsed = P.splitSSE(buffer, chunk);
        buffer = parsed.rest;
        for (const ev of parsed.events) {
          const d = P.eventToDelta(ev);
          if (!d) continue;
          gotAnyData = true;
          if (d.usage) usage = mergeUsage(usage, d.usage);
          if (d.reasoning) {
            reasoning += d.reasoning;
            if (typeof o.onReasoning === 'function') {
              try { o.onReasoning(d.reasoning); } catch (_) { /* ignore */ }
            }
          }
          if (d.done) {
            finish();
            return;
          }
          if (d.content) {
            content += d.content;
            onDelta(d.content);
          }
          if (d.toolCalls.length) toolAcc = P.accumulateToolCalls(toolAcc, d.toolCalls);
        }
      });
      res.on('end', () => finish());
      res.on('error', (e) => {
        const err = new Error('读取响应失败：' + ((e && e.message) || String(e)));
        err.retryable = !gotAnyData;
        fail(err);
      });
    });
    req.on('error', (e) => {
      const err = new Error('网络请求失败：' + ((e && e.message) || String(e)));
      err.retryable = !gotAnyData;
      fail(err);
    });
    req.on('abort', () => {
      if (ctrl.aborted) { fail(abortError()); return; }
      const err = new Error('请求已中断');
      err.retryable = !gotAnyData;
      fail(err);
    });
    req.write(body);
    req.end();
  });

  return (async () => {
    let attempt = 0;
    for (;;) {
      if (ctrl && ctrl.aborted) throw abortError();
      try {
        return await attemptOnce();
      } catch (e) {
        if (!e || e.code === 'ABORTED' || !e.retryable || attempt >= maxAttempts - 1) throw e;
        const delay = P.retryDelayMs(attempt, e.retryAfter);
        attempt++;
        if (typeof o.onRetry === 'function') {
          try { o.onRetry(attempt, e, delay); } catch (_) { /* ignore */ }
        }
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  })();
}

/**
 * 划词翻译的 AI 兜底：把一段文本翻译成中文，返回简洁纯文本。
 * 复用 callModel 但不带工具，不入会话历史，不依赖网页端登录。
 * 离线词库查不到、或用户选中长句/段落时由 IPC 层调用。
 */
async function translateText(text, opts) {
  const o = opts || {};
  const cfg = loadConfig();
  if (!cfg.baseUrl) throw new Error('未配置模型接口');
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/i.test(cfg.baseUrl || '');
  if (!cfg.apiKey && !local) throw new Error('未配置 API key');
  const src = String(text || '').trim().slice(0, 4000);
  if (!src) return '';
  const system = [
    '你是翻译助手。把用户给的文本翻译成中文。',
    '只输出译文，不要解释、不要加引号、不要复述原文。',
    '若原文已是中文，则保持不变。专有名词可保留原文。'
  ].join('\n');
  const ctrl = {};
  const r = await callModel(
    cfg,
    [{ role: 'user', content: src }],
    ctrl,
    () => {},
    { noTools: true, systemPrompt: system, maxTokens: Math.max(256, Math.min(2048, src.length * 2)) }
  );
  return String((r && r.content) || '').trim();
}

/**
 * 摘要缓存的轻量摘要调用（book-summary.js 通过 setDeps 注入）。
 * kind='block' 生成分块摘要，kind='digest' 把各块摘要汇总成整书概览。
 * 复用 callModel 但不带工具、不入会话历史；未配置模型时抛错，由 book-summary 退抽取式兜底。
 */
async function summarizeBookText(text, kind) {
  const cfg = loadConfig();
  if (!cfg.baseUrl) throw new Error('未配置模型接口');
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/i.test(cfg.baseUrl || '');
  if (!cfg.apiKey && !local) throw new Error('未配置 API key');
  const src = String(text || '').trim();
  if (!src) return '';
  const system = kind === 'digest'
    ? [
      '你是读书助手。下面是一本 PDF 各章节的摘要。',
      '请把它们整合成一份连贯的整书概览：先说全书主题，再按逻辑顺序概述主要内容和结论。',
      '用中文，500 字以内，只输出概览正文，不要标题、不要解释、不要编造摘要里没有的内容。'
    ].join('\n')
    : [
      '你是读书助手。下面是某本书连续若干页的正文。',
      '请用中文写一段摘要：抓住核心观点、关键概念、重要结论和专有名词。',
      '300 字以内，忠实原文，只输出摘要正文，不要标题、不要解释。'
    ].join('\n');
  const ctrl = {};
  const r = await callModel(
    cfg,
    [{ role: 'user', content: src }],
    ctrl,
    () => {},
    { noTools: true, systemPrompt: system, maxTokens: kind === 'digest' ? 900 : 600 }
  );
  return String((r && r.content) || '').trim();
}

// 把轻量摘要函数注入 book-summary（函数声明已提升，可安全放在模块顶层）。
SUMMARY.setDeps({ bookIndex: BOOK, summarize: summarizeBookText });

// 子智能体可用的只读工具子集（不能写文件、不能确认类副作用、不能嵌套委派）。
const DELEGATE_TOOL_NAMES = new Set([
  'read_current_page', 'search_book', 'read_book_pages', 'book_outline', 'book_digest', 'book_summary',
  'kb_search', 'kb_read', 'search_library',
  'search_web', 'list_dir', 'read_file', 'list_tabs', 'read_tab', 'dom_snapshot', 'network_log',
  'grep_workspace', 'load_skill'
]);

/**
 * delegate_to_agent：把子任务交给指定角色，用独立 system prompt + 只读工具子集
 * 跑一个小型工具循环（最多 4 轮）。每次 runAgentLoop 最多 MAX_DELEGATE_CALLS 次。
 */
async function runDelegate(cfg, roleId, task, ctrl, requestId) {
  const role = (Array.isArray(cfg.roles) ? cfg.roles : []).find((r) => r && r.id === roleId);
  if (!role) return { ok: false, error: '角色不存在：' + String(roleId) };
  if (ctrl.delegateCount >= MAX_DELEGATE_CALLS) {
    return { ok: false, error: '本次对话的子智能体调用已达 ' + MAX_DELEGATE_CALLS + ' 次上限' };
  }
  ctrl.delegateCount = (ctrl.delegateCount || 0) + 1;
  emit(ctrl, { type: 'status', requestId, phase: 'delegate', role: role.name });
  const skills = loadedSkills(cfg).filter((s) => role.skills && role.skills.includes(s.id));
  // 子智能体没有渐进加载的上下文，直接把角色技能的完整正文附上。
  const skillsText = skills.length
    ? '\n\n' + skills.map((s) => '【技能：' + String(s.name || s.id) + '】\n' + s.body).join('\n\n---\n\n')
    : '';
  const system = '【角色：' + String(role.name || role.id) + '】\n' + role.systemPrompt + skillsText +
    '\n\n这是主智能体委派的子任务。你可以调用只读工具（读页面/读文件/搜索/查标签等）获取信息，' +
    '但不能修改文件、不能操作网页交互或再委派。拿到足够信息后直接给出结论，不要重复寒暄。';
  const tools = P.filterToolsForConfig(
    P.TOOL_DEFINITIONS.filter((t) => t && t.function && DELEGATE_TOOL_NAMES.has(t.function.name)), cfg);
  const subCtrl = {
    win: ctrl && ctrl.win, aborted: false, req: null, timer: null,
    approvals: new Set(), abortHooks: new Set(), approvedToolKeys: new Set()
  };
  // 主请求取消时，子调用也要中断（复用 abort 钩子集）。
  if (!ctrl.abortHooks) ctrl.abortHooks = new Set();
  const onAbort = () => abortController(subCtrl);
  ctrl.abortHooks.add(onAbort);
  // 子调用整体超时上限：到点中断子请求并如实报错，不让整轮对话挂死。
  let timedOut = false;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    abortController(subCtrl);
  }, DELEGATE_TIMEOUT_MS);
  try {
    const messages = [{ role: 'user', content: String(task).slice(0, 20000) }];
    let lastText = '';
    for (let round = 0; round < 4; round++) {
      if (subCtrl.aborted) throw abortError();
      const r = await callModel(cfg, messages, subCtrl, () => {}, { tools, systemPrompt: system });
      lastText = String((r && r.content) || '');
      if (!r || !r.toolCalls || !r.toolCalls.length) {
        return { ok: true, role: String(role.name || role.id), text: lastText };
      }
      const assistantMsg = {
        role: 'assistant', content: r.content || '', tool_calls: r.toolCalls
      };
      if (r.reasoning) assistantMsg.reasoning_content = r.reasoning;
      messages.push(assistantMsg);
      for (const call of r.toolCalls) {
        const name = call && call.function && call.function.name;
        const checked = P.parseToolArguments(name, call && call.function ? call.function.arguments : '{}');
        let tr;
        if (!checked.ok) {
          tr = { ok: false, error: checked.error };
        } else if (!DELEGATE_TOOL_NAMES.has(name)) {
          tr = { ok: false, error: '子智能体只能调用只读工具：' + name };
        } else {
          try {
            tr = await executeTool(name, checked.args, subCtrl);
          } catch (e) {
            tr = { ok: false, error: (e && e.message) || String(e) };
          }
        }
        if (tr && Array.isArray(tr.images)) delete tr.images;
        const capped = P.capToolResultForModel(tr, MAX_TOOL_RESULT_CHARS);
        messages.push({ role: 'tool', tool_call_id: call.id, content: capped.text });
      }
    }
    // 4 轮内没收敛：要求模型基于已有信息给出结论（不再带工具）。
    const final = await callModel(cfg, messages.concat([
      { role: 'user', content: '请基于已获取的信息直接给出结论，不要再调用工具。' }
    ]), subCtrl, () => {}, { noTools: true, systemPrompt: system });
    return { ok: true, role: String(role.name || role.id), text: String((final && final.content) || lastText) };
  } catch (e) {
    if (timedOut) {
      return { ok: false, error: '子智能体调用超时（' + Math.round(DELEGATE_TIMEOUT_MS / 1000) + ' 秒）' };
    }
    if (e && e.code === 'ABORTED') return { ok: false, error: '子智能体调用已取消' };
    return { ok: false, error: '子智能体调用失败：' + ((e && e.message) || String(e)) };
  } finally {
    ctrl.abortHooks.delete(onAbort);
    clearTimeout(subCtrl.timer);
    clearTimeout(timeoutTimer);
    abortController(subCtrl);
  }
}

// 同一轮多个工具调用可并行执行的只读工具集合（互不依赖、无副作用、不改页面状态）。
const PARALLEL_SAFE_TOOLS = new Set([
  'read_current_page', 'search_book', 'read_book_pages', 'book_outline', 'book_digest', 'book_summary',
  'kb_search', 'kb_read', 'search_library',
  'search_web', 'list_dir', 'read_file', 'list_tabs', 'read_tab', 'dom_snapshot', 'network_log',
  'view_image', 'grep_workspace', 'load_skill'
]);

async function runAgentLoop(cfg, session, ctrl, requestId) {
  // 技能正文挂在这份副本上，不要写回 cfg —— cfg 就是 loadConfig() 的缓存对象，
  // 写回去会被 saveConfig 一起落盘（配置文件会越滚越大）。
  const promptCfg = Object.assign({}, cfg, { loadedSkills: loadedSkills(cfg) });
  const systemPrompt = P.buildSystemPrompt(promptCfg);
  const tools = P.filterToolsForConfig(P.allToolDefinitions(getMcpClient().dynamicTools()), cfg);
  const includeReasoning = shouldPassReasoning(cfg);
  ctrl.delegateCount = 0;
  ctrl.requestId = requestId;
  ctrl.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };
  let pendingImages = [];

  const addUsage = (u) => {
    if (!u) return;
    const cur = ctrl.usage;
    ctrl.usage = {
      promptTokens: cur.promptTokens + (Number(u.promptTokens) || 0),
      completionTokens: cur.completionTokens + (Number(u.completionTokens) || 0),
      totalTokens: cur.totalTokens + (Number(u.totalTokens) || 0),
      calls: cur.calls + 1
    };
    const prev = (session.usage && typeof session.usage === 'object')
      ? session.usage
      : { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };
    session.usage = {
      promptTokens: (Number(prev.promptTokens) || 0) + (Number(u.promptTokens) || 0),
      completionTokens: (Number(prev.completionTokens) || 0) + (Number(u.completionTokens) || 0),
      totalTokens: (Number(prev.totalTokens) || 0) + (Number(u.totalTokens) || 0),
      calls: (Number(prev.calls) || 0) + 1
    };
    emit(ctrl, { type: 'usage', requestId, usage: session.usage, round: ctrl.usage });
  };

  for (let round = 0; round < P.MAX_TOOL_ROUNDS; round++) {
    if (ctrl.aborted) throw abortError();
    // 上一轮工具产生的图片：作为额外的 user 图片消息带给视觉模型（不落盘到会话历史）。
    const extra = [];
    if (pendingImages.length && P.visionEnabled(cfg)) {
      const parts = [{ type: 'text', text: '以下是上一步工具返回的图片，请结合图片内容继续：' }];
      for (const img of pendingImages.slice(0, MAX_IMAGES_PER_ROUND)) {
        if (!img || !img.base64) continue;
        parts.push({ type: 'image_url', image_url: { url: 'data:' + (img.mime || 'image/png') + ';base64,' + img.base64 } });
      }
      extra.push({ role: 'user', content: parts });
    }
    pendingImages = [];

    const llmMessages = await prepareLlmMessages(cfg, session, ctrl, systemPrompt, includeReasoning, extra);
    const result = await callModel(cfg, llmMessages, ctrl, (delta) => {
      emit(ctrl, { type: 'delta', requestId, text: delta });
    }, {
      tools,
      onReasoning: (text) => emit(ctrl, { type: 'reasoning', requestId, text }),
      onRetry: (attempt, err, delay) => emit(ctrl, {
        type: 'status', requestId, phase: 'retry', attempt,
        message: '模型请求失败（' + ((err && err.message) || String(err)).slice(0, 120) + '），' +
          Math.max(1, Math.round(delay / 1000)) + ' 秒后第 ' + attempt + ' 次重试…'
      })
    });
    addUsage(result.usage);

    if (!result.toolCalls.length) {
      const finalText = result.content || '';
      const finalMsg = { role: 'assistant', content: finalText, at: Date.now() };
      if (result.reasoning) finalMsg.reasoning = result.reasoning;
      session.messages.push(finalMsg);
      saveSession(session);
      return finalText;
    }

    const assistantMsg = {
      role: 'assistant',
      content: result.content || '',
      toolCalls: result.toolCalls,
      at: Date.now()
    };
    if (result.reasoning) assistantMsg.reasoning = result.reasoning;
    session.messages.push(assistantMsg);

    const parsedList = result.toolCalls.map((call) => ({
      call,
      name: call.function.name,
      checked: P.parseToolArguments(call.function.name, call.function.arguments)
    }));

    // 同一轮多个只读工具 → 并行执行，缩短等待；有确认/副作用/委派时保持串行。
    const canParallel = parsedList.length > 1 && parsedList.every((p) =>
      p.checked.ok && PARALLEL_SAFE_TOOLS.has(p.name) &&
      toolDecision(ctrl, cfg, p.name, p.checked.args) === 'allow'
    );
    let results = [];
    if (canParallel) {
      results = await Promise.all(parsedList.map(async (p) => {
        try {
          return await executeTool(p.name, p.checked.args, ctrl);
        } catch (e) {
          return { ok: false, error: (e && e.message) || String(e) };
        }
      }));
    } else {
      for (const p of parsedList) {
        if (ctrl.aborted) throw abortError();
        const name = p.name;
        const checked = p.checked;
        let toolResult;
        if (!checked.ok) {
          toolResult = { ok: false, error: checked.error };
        } else {
          // 有副作用的工具先按权限决策等待用户确认；拒绝/超时/取消都不执行工具本体。
          const decision = toolDecision(ctrl, cfg, name, checked.args);
          if (decision === 'deny') {
            toolResult = { ok: false, error: '当前为只读权限模式，已禁止执行有副作用的工具：' + name };
          } else {
            let approval = { approved: true };
            if (decision === 'ask') {
              const request = P.makeApprovalRequest(requestId, p.call.id || '', name, checked.args);
              approval = await requestApproval(ctrl, request, requestId);
              emit(ctrl, {
                type: 'approval-result', requestId, token: request.token,
                approved: !!approval.approved, reason: approval.reason || ''
              });
              if (approval.approved) rememberApprovedToolCall(ctrl, name, checked.args);
              if (ctrl.aborted) throw abortError();
            }
            if (!approval.approved) {
              const why = approval.reason === 'timeout' ? '等待用户确认超时，未执行'
                : approval.reason === 'cancelled' ? '用户已取消，未执行' : '用户已拒绝执行该工具';
              toolResult = { ok: false, error: why };
            } else {
              try {
                if (name === 'delegate_to_agent') {
                  if (!cfg.allowDelegation) {
                    toolResult = { ok: false, error: '多智能体未启用，请在设置里打开「允许委派子任务」' };
                  } else {
                    toolResult = await runDelegate(cfg, checked.args.roleId, checked.args.task, ctrl, requestId);
                  }
                } else {
                  toolResult = await executeTool(name, checked.args, ctrl);
                }
              } catch (e) {
                toolResult = { ok: false, error: (e && e.message) || String(e) };
              }
            }
          }
        }
        results.push(toolResult);
      }
    }

    for (let i = 0; i < parsedList.length; i++) {
      const p = parsedList[i];
      const { call, name, checked } = p;
      const toolResult = results[i] && typeof results[i] === 'object'
        ? results[i] : { ok: false, error: '工具无返回' };
      // 图片只用于回传视觉模型；从 JSON/落盘结果里剥离，避免 base64 撑爆上下文与历史。
      const images = Array.isArray(toolResult.images) ? toolResult.images.slice(0, MAX_IMAGES_PER_ROUND) : [];
      if (Array.isArray(toolResult.images)) delete toolResult.images;
      if (checked.ok) appendAudit(session.id || requestId, name, checked.args, toolResult);

      if (name === 'todo_write' && toolResult.ok) {
        session.todos = Array.isArray(toolResult.todos) ? toolResult.todos : [];
        emit(ctrl, { type: 'todos', requestId, todos: session.todos });
      }
      if (images.length) {
        for (const img of images) {
          if (img && img.base64) pendingImages.push(img);
        }
        pendingImages = pendingImages.slice(0, MAX_IMAGES_PER_ROUND);
      }

      const action = checked.ok ? P.describeToolAction(name, checked.args) : null;
      emit(ctrl, {
        type: 'tool',
        requestId,
        name,
        ok: !!toolResult.ok,
        // 渲染层据此在对话里列出「产物」入口；相对路径按当前工作区解析。
        artifact: artifactPathOf(name, toolResult),
        // 列表行显示短摘要；点击折叠卡片展开时显示 fullDetail 与动作信息。
        fullDetail: toolEventFullDetail(name, toolResult),
        actionTitle: action ? action.title : '',
        actionDetail: action ? action.detail : '',
        detail: toolResult.ok
          ? (toolResult.note || toolResult.opened ||
            P.truncateText(toolResult.text || toolResult.path || '', 80) ||
            (name === 'read_current_page'
              ? P.truncateText(toolResult.pageText || toolResult.selection || '', 60)
              : '已执行'))
          : (toolResult.error || '执行失败')
      });
      const capped = P.capToolResultForModel(toolResult, MAX_TOOL_RESULT_CHARS);
      const toolMsg = {
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: capped.text,
        at: Date.now()
      };
      session.messages.push(toolMsg);
      saveSession(session);
    }
  }

  // 达到工具轮次上限：不再硬编码一句话掐断（那样用户只看到「已达上限」，
  // 完全不知道前面采集到哪一步）。改为再调一次模型、不带工具，让它基于
  // 已完成的工具结果汇报进度并列出可选下一步；失败/取消才回退到硬编码文案。
  const fallback = '工具调用已达 ' + P.MAX_TOOL_ROUNDS + ' 轮上限，已停止，避免无休止循环。';
  // 重新从 session 构造（含最后一轮工具结果），再追加收尾指令。
  const baseMessages = await prepareLlmMessages(cfg, session, ctrl, systemPrompt, includeReasoning, []);
  const summaryMessages = baseMessages.concat([
    { role: 'user', content: P.buildRoundLimitWrapPrompt(P.MAX_TOOL_ROUNDS) }
  ]);
  let finalText = fallback;
  try {
    if (ctrl.aborted) throw abortError();
    const summary = await callModel(cfg, summaryMessages, ctrl, (delta) => {
      emit(ctrl, { type: 'delta', requestId, text: delta });
    }, { noTools: true });
    addUsage(summary && summary.usage);
    const text = String((summary && summary.content) || '').trim();
    if (text) finalText = text;
  } catch (e) {
    // 中止必须向上传播（走 cancelled 事件）；模型总结失败则回退硬编码文案。
    if (e && e.code === 'ABORTED') throw e;
  }
  session.messages.push({ role: 'assistant', content: finalText, at: Date.now() });
  saveSession(session);
  return finalText;
}

async function startChat(payload, win) {
  const requestId = String((payload && payload.requestId) || '');
  if (!requestId) return { ok: false, error: '缺少 requestId' };
  const cfg = loadConfig();
  if (!cfg.baseUrl) {
    emit({ win }, { type: 'error', requestId, message: '请先在侧边栏设置里填写接口地址' });
    return { ok: true };
  }
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/i.test(cfg.baseUrl);
  if (!cfg.apiKey && !local) {
    emit({ win }, { type: 'error', requestId, message: '尚未填写 API key（本地 Ollama 可留空）' });
    return { ok: true };
  }
  const text = String((payload && payload.text) || '').trim().slice(0, P.MAX_MESSAGE_CHARS);
  if (!text) {
    emit({ win }, { type: 'error', requestId, message: '消息为空' });
    return { ok: true };
  }

  const ctx = (payload && payload.context) || {};
  // 会话绑定文档：按当前标签 URL 选/建会话。切换文档后语境随之隔离，
  // 同一文档的追问落在同一条「某书笔记」里；老会话（无 docKey）不会被自动接管。
  const askDocKey = docKeyOfUrl(ctx.url);
  const picked = sessionForDoc(payload.sessionId, askDocKey, ctx.title);
  const session = picked.session;
  // 本轮走的是 API Key 通道：即使是跨模式续聊，也把来源更新为 apikey。
  session.source = 'apikey';
  // 全文视野：用户对着本地 PDF 提问时后台异步建索引（不阻塞阅读器），
  // 这样「总结这本书」「第 3 章讲什么」通过全书工具就能回答。构建幂等，重复调用无害。
  try {
    const askUrl = String(ctx.url || '');
    if (PDF.isPdfUrl(askUrl)) {
      const askPath = PDF.localPathOf(askUrl);
      if (askPath) {
        const askKey = BOOK.computeDocKey(askUrl);
        BOOK.ensureIndex({ docKey: askKey, filePath: askPath });
        // 摘要依赖全文索引：索引已就绪时顺带后台预热，用户问「总结这本书」即可命中缓存。
        // 索引仍在构建时不触发，交由 book_digest/book_summary 工具在就绪后兜底。
        try {
          const ist = BOOK.getStatus(askKey, askPath);
          if (ist.status === 'ready') SUMMARY.ensureSummary({ docKey: askKey, filePath: askPath });
        } catch (_) { /* 摘要预热失败不影响对话 */ }
      }
    }
  } catch (_) { /* 索引预建失败不影响对话主流程 */ }
  // PDF（Chromium 内置阅读器）：正文画在插件画布里，渲染层拿不到文字，
  // 这里按「阅读器当前页」补齐，让「自动附带当前页」在 PDF 上同样生效。
  let pageText = cfg.includePage ? String(ctx.pageText || '') : '';
  const ctxOpts = { pageText };
  if (cfg.includePage && !pageText && (ctx.isPdf || PDF.isPdfUrl(ctx.url))) {
    const pdf = await PDF.readCurrentPageText(ctx.url, { neighbors: 1 });
    if (pdf.ok) {
      pageText = String(pdf.text || '');
      ctxOpts.pageText = pageText;
      if (pdf.page) ctxOpts.pdfPage = pdf.page;
      if (pdf.total) ctxOpts.pdfPages = pdf.total;
      if (pdf.note) ctxOpts.pdfNote = pdf.note;
      if (pdf.context && pdf.context.length) ctxOpts.pdfContext = pdf.context;
      if (pdf.pageUnknown) {
        ctxOpts.pageTextError = pdf.pageError;
      } else if (!pageText && pdf.emptyReason) {
        ctxOpts.pageTextError = pdf.emptyReason;
      }
    } else if (pdf.error) {
      ctxOpts.pageTextError = pdf.error;
    }
  }
  const block = P.formatContextBlock(ctx, ctxOpts);
  // 选中原文的位置锚点（本地文档选区）：随消息落盘，侧栏「定位原文」据此跳回文档。
  const askAnchor = P.cleanAskAnchor(ctx.anchor);
  const userMsg = {
    role: 'user',
    content: block + text,
    displayText: text,
    at: Date.now()
  };
  if (askAnchor) userMsg.anchor = askAnchor;
  session.messages.push(userMsg);
  // 只在首条消息记录来源；后续追问不覆盖，导出时可直接引用。
  const userCount = session.messages.filter((m) => m && m.role === 'user').length;
  if (userCount === 1 && !session.sourceUrl) Object.assign(session, sourceMetaFromContext(ctx));
  // 首条消息时把文档绑定固化到会话（含从 sourceUrl 推断的老会话），
  // 这样列表归属与「仅看本文档」过滤才有稳定依据。
  if (userCount === 1) {
    if (askDocKey && !session.docKey) session.docKey = askDocKey;
    if (ctx.title && !session.docTitle) session.docTitle = String(ctx.title).replace(/\s+/g, ' ').trim().slice(0, 500);
  }
  session.sourceScanned = true;
  // 标题不再直接用提问开头（快捷提问会造成大量重复标题）；首轮回答完成后再总结。
  // 历史完整落盘，不再在此裁剪；裁剪只发生在发给模型时（trimMessagesForModel）。
  saveSession(session);

  const ctrl = {
    win, aborted: false, req: null, timer: null, approvedToolKeys: new Set(), taskApproved: false,
    requestId, approvals: new Set(), abortHooks: new Set(), delegateCount: 0
  };
  activeRequests.set(requestId, ctrl);
  emit(ctrl, { type: 'status', requestId, phase: 'thinking' });
  if (Array.isArray(session.todos) && session.todos.length) {
    emit(ctrl, { type: 'todos', requestId, todos: session.todos });
  }

  runAgentLoop(cfg, session, ctrl, requestId)
    .then((finalText) => {
      saveSession(session);
      emit(ctrl, {
        type: 'done', requestId, sessionId: session.id, text: finalText,
        usage: session.usage || null
      });
      const needsTitle = !session.title || session.title === '新对话' || session.titleSource === 'question';
      if (needsTitle && String(finalText || '').trim()) {
        // 不阻塞回答：模型总结失败时会用页面标题/回答首句做本地兜底。
        generateSessionTitle(session, cfg).then((title) => {
          if (title) emit({ win }, { type: 'title', sessionId: session.id, title });
        }).catch(() => {});
      }
    })
    .catch((e) => {
      saveSession(session);
      const aborted = e && e.code === 'ABORTED';
      emit(ctrl, {
        type: aborted ? 'cancelled' : 'error',
        requestId,
        message: aborted ? '已取消' : ((e && e.message) || String(e))
      });
    })
    .finally(() => {
      clearTimeout(ctrl.timer);
      activeRequests.delete(requestId);
    });

  return { ok: true, sessionId: session.id };
}

function stopChat(requestId) {
  const ctrl = activeRequests.get(String(requestId || ''));
  if (!ctrl) return { ok: false, error: '没有正在生成的请求' };
  abortController(ctrl);
  return { ok: true };
}

/**
 * 连通性测试：非流式最小请求。
 * patch 为表单当前值（可含尚未保存的 key），仅用于本次测试，不落盘。
 */
function testConfig(patch) {
  return new Promise((resolve) => {
    const checked = P.validateConfigPatch(patch, loadConfig());
    if (!checked.ok) {
      resolve({ ok: false, error: checked.error });
      return;
    }
    const cfg = checked.config;
    if (!cfg.baseUrl) {
      resolve({ ok: false, error: '请先填写接口地址' });
      return;
    }
    let req;
    try {
      const headers = { 'content-type': 'application/json' };
      if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
      req = net.request({
        url: String(cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions',
        method: 'POST',
        headers
      });
    } catch (e) {
      resolve({ ok: false, error: (e && e.message) || String(e) });
      return;
    }
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { req.abort(); } catch (_) { /* ignore */ }
      finish({ ok: false, error: '测试超时（20 秒）' });
    }, TEST_TIMEOUT_MS);
    let raw = '';
    req.on('response', (res) => {
      res.on('data', (c) => {
        raw += c.toString('utf8');
        if (raw.length > 20000) raw = raw.slice(0, 20000);
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let hint = '';
          if (res.statusCode === 401) {
            hint = cfg.apiKey ? 'API key 无效或已过期，请检查后重试。' : '未填写 API key：请先在上方 API key 输入框填写，再点「测试连接」。';
          } else if (res.statusCode === 404) {
            hint = '接口地址可能不对，确认 baseUrl 是否以 /v1 结尾。';
          }
          finish({ ok: false, error: 'HTTP ' + res.statusCode + '：' + hint + raw.slice(0, 220) });
          return;
        }
        try {
          const obj = JSON.parse(raw);
          const reply = obj && obj.choices && obj.choices[0]
            ? (obj.choices[0].message && obj.choices[0].message.content) || ''
            : '';
          finish({ ok: true, reply: String(reply).slice(0, 120), model: obj && obj.model ? obj.model : cfg.model });
        } catch (_) {
          finish({ ok: false, error: '返回体不是合法 JSON：' + raw.slice(0, 200) });
        }
      });
      res.on('error', (e) => finish({ ok: false, error: (e && e.message) || String(e) }));
    });
    req.on('error', (e) => finish({ ok: false, error: '网络请求失败：' + ((e && e.message) || String(e)) }));
    req.write(JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'user', content: '只回复 ok 两个字母' }],
      stream: false,
      max_tokens: 16
    }));
    req.end();
  });
}

let installed = false;

function setupAgent() {
  if (installed) return;
  installed = true;
  UPLOAD.setupAgentUpload();

  // fresh=true：丢弃内存缓存重新读盘（配置文件被外部改动后，打开设置面板要能看到最新状态）。
  ipcMain.handle('mb-agent-config-get', (_e, fresh) => {
    if (fresh) configCache = null;
    return getPublicConfig();
  });
  // 网页端对话落盘（网页端登录模式不走模型接口，没有 startChat 那条链路）。
  ipcMain.handle('mb-agent-session-save-raw', (_e, payload) => saveRawSession(payload));
  // 网页端登录模式的一轮：解析工具调用 → 执行 → 返回结果。
  // 网页端模式的工具提示词：网页版聊天没有 system 提示位，只能拼进第一条消息。
  ipcMain.handle('mb-agent-web-prompt', () => {
    try {
      const cfg = loadConfig();
      const tools = P.filterToolsForConfig(P.allToolDefinitions(getMcpClient().dynamicTools()), cfg);
      return { ok: true, prompt: P.buildWebToolPrompt(tools) };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
  ipcMain.handle('mb-agent-web-turn', async (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { ok: false, error: '窗口已关闭' };
    try {
      return await handleWebTurn(win, payload);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
  ipcMain.handle('mb-agent-config-set', async (_e, patch) => {
    // 渲染层回传的 MCP server 数组不含 env/cwd（公开配置刻意不暴露它们），
    // 直接整体覆盖会在用户保存任何设置时抹掉已存的环境变量与工作目录，
    // 这里先按 id 把旧值合并回来，再交给校验层。
    const raw = (patch && typeof patch === 'object') ? patch : {};
    const merged = Object.assign({}, raw);
    if (Array.isArray(raw.mcpServers)) {
      merged.mcpServers = M.mergeMcpServers(raw.mcpServers, loadConfig().mcpServers);
    }
    const checked = P.validateConfigPatch(merged, loadConfig());
    if (!checked.ok) return { ok: false, error: checked.error };
    try {
      // 工作区根目录创建好；MCP 配置变更时同步进程（启停）。
      TOOLS.ensureWorkspace(checked.config.workspaceRoot);
      const publicConfig = saveConfig(checked.config);
      if (patch && 'mcpServers' in patch) await syncMcpServers();
      return { ok: true, config: publicConfig };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 三期：技能 / MCP / 工作区
  ipcMain.handle('mb-agent-skills-list', () => TOOLS.listSkillSummaries(app.getPath('userData')));
  ipcMain.handle('mb-agent-mcp-status', () => mcpStatus());
  ipcMain.handle('mb-agent-mcp-sync', () => syncMcpServers());
  ipcMain.handle('mb-agent-workspace', () => {
    const cfg = loadConfig();
    const root = workspaceRoot(cfg);
    const ensured = TOOLS.ensureWorkspace(root);
    return {
      ok: ensured.ok,
      root: root,
      error: ensured.error || '',
      entries: ensured.ok ? TOOLS.listDir(root, '.') : []
    };
  });
  ipcMain.handle('mb-agent-test', (_e, patch) => testConfig(patch && typeof patch === 'object' ? patch : null));
  ipcMain.handle('mb-agent-render-markdown', (_e, src) => P.renderMarkdownSafe(src));

  ipcMain.handle('mb-agent-sessions-list', () => listSessions());
  ipcMain.handle('mb-agent-qa-markers', (_e, docKey) => listQaMarkers(docKey));
  ipcMain.handle('mb-agent-session-for-doc', (_e, payload) => sessionForDocApi(payload));
  ipcMain.handle('mb-agent-session-load', (_e, id) => loadSession(id));
  ipcMain.handle('mb-agent-session-delete', (_e, id) => deleteSession(id));
  ipcMain.handle('mb-agent-session-rename', (_e, id, title) => renameSession(id, title));
  ipcMain.handle('mb-agent-session-pin', (_e, id, pinned) => pinSession(id, pinned));
  ipcMain.handle('mb-agent-session-pin-batch', (_e, ids, pinned) => pinSessions(ids, pinned));
  ipcMain.handle('mb-agent-session-delete-batch', (_e, ids) => deleteSessions(ids));
  ipcMain.handle('mb-agent-session-export', (event, id) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return exportSession(id, win);
  });

  ipcMain.handle('mb-agent-chat', (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return startChat(payload, win);
  });
  ipcMain.handle('mb-agent-stop', (_e, requestId) => stopChat(requestId));

  // 渲染层用 ipcRenderer.send 回传（fire-and-forget），这里必须用 ipcMain.on 接收。
  // 曾用 ipcMain.handle 接收，与 send 不匹配 → 回传永远丢失 → 读取当前页面必超时。
  ipcMain.on('mb-agent-context-response', (_e, payload) => {
    const token = payload && payload.token;
    const cb = pendingContext.get(token);
    if (cb) cb(payload.payload || {});
  });

  // 搜索结果回传（隐藏 webview 读取）：与上下文响应同样的 fire-and-forget 通道。
  ipcMain.on('mb-agent-search-response', (_e, payload) => {
    const token = payload && payload.token;
    const entry = pendingSearches.get(token);
    if (entry) entry.finish(payload.payload || {});
  });

  // 文档控制命令回传（渲染层执行完跳页/缩放/查找等后回传结果）。
  ipcMain.on('mb-agent-doc-command-response', (_e, payload) => {
    const token = payload && payload.token;
    const entry = pendingDocCommands.get(token);
    if (entry) entry.finish(payload.payload || { ok: false, error: '文档操作无返回' });
  });

  // 工具审批回传同样是 send（fire-and-forget），用 ipcMain.on 接收。
  ipcMain.on('mb-agent-approval-response', (_e, payload) => {
    const token = payload && payload.token;
    const finish = pendingApprovals.get(token);
    if (!finish) return; // 已超时/已取消/重复回传：忽略
    const checked = P.validateApprovalResponse(payload, token);
    if (!checked.ok) return;
    finish({ approved: checked.approved });
  });

  app.on('before-quit', () => {
    for (const ctrl of activeRequests.values()) abortController(ctrl);
    if (mcpClient) mcpClient.shutdown(); // 三期：清理所有 MCP 子进程
  });

  // 启动时异步同步已启用的 MCP server（不阻塞窗口显示）。
  setImmediate(() => { syncMcpServers().catch(() => {}); });
}

module.exports = {
  setupAgent,
  getPublicConfig,
  loadConfig,
  saveConfig,
  listSessions,
  listQaMarkers,
  loadSession,
  saveSession,
  saveRawSession,
  deleteSession,
  renameSession,
  pinSession,
  pinSessions,
  deleteSessions,
  exportSession,
  sessionToMarkdown,
  createSession,
  sessionSource,
  docKeyOfUrl,
  sessionDocKey,
  sessionForDoc,
  sessionForDocApi,
  isValidSessionId,
  firstUserText,
  isQuestionDerivedTitle,
  cleanGeneratedTitle,
  sanitizeSourceUrl,
  sourceMetaFromSession,
  generateSessionTitle,
  backfillSessionSources,
  backfillSessionTitles,
  startChat,
  stopChat,
  translateText,
  summarizeBookText,
  SUMMARY,
  testConfig,
  requestApproval,
  abortController,
  runAgentLoop,
  repairToolPairing,
  trimHistory,
  trimMessagesForModel,
  // 产物工具白名单：agent-artifacts.js 的产物面板扫描用同一口径
  // （对话内 artifactPathOf / agent-panel.js 也认这份名单的语义）。
  ARTIFACT_TOOLS,
  // 三期导出（供诊断脚本直测）
  getMcpClient,
  syncMcpServers,
  mcpStatus,
  loadedSkills,
  workspaceRoot,
  runDelegate,
  renderMarkdownSafe: P.renderMarkdownSafe
};
