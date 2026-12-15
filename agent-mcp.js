'use strict';

/**
 * MCP（Model Context Protocol）协议纯逻辑：stdio / JSON-RPC 2.0。
 * 不依赖 Electron / child_process，只做消息编解码与工具映射，可纯 Node 单测。
 *
 * 真实进程管理在 agent-mcp-client.js。这里约定：
 *  - 传输是「每行一条 JSON」（newline-delimited JSON），不是 SSE。
 *  - 工具对外名统一为 mcp__<serverId>__<toolName>，避免与内置工具撞名。
 */

const MAX_SERVER_ID = 48;
const MAX_TOOL_NAME = 96;
const MAX_LINE_CHARS = 1024 * 1024;
const MCP_TOOL_PREFIX = 'mcp__';
const SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

/** 构造 JSON-RPC 请求行（含结尾 \n）。 */
function encodeRequest(id, method, params) {
  const msg = { jsonrpc: '2.0', id, method };
  if (params !== undefined) msg.params = params;
  return JSON.stringify(msg) + '\n';
}

/** 构造 JSON-RPC 通知行（无 id，不需要响应）。 */
function encodeNotification(method, params) {
  const msg = { jsonrpc: '2.0', method };
  if (params !== undefined) msg.params = params;
  return JSON.stringify(msg) + '\n';
}

/**
 * 增量分帧：返回完整 JSON-RPC 消息数组与未完成的尾部。
 * stdio 输出常跨 chunk，且可能混入日志行——非 JSON 行直接丢弃。
 */
function splitMessages(buffer, chunk) {
  let text = String(buffer || '') + String(chunk == null ? '' : chunk);
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const rest = lines.pop() || '';
  const messages = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s || s.length > MAX_LINE_CHARS) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && obj.jsonrpc === '2.0') messages.push(obj);
    } catch (_) {
      // MCP server 的 stderr/日志不会走 stdout；万一混入非 JSON 行，忽略即可。
    }
  }
  return { messages, rest };
}

/** 校验一条响应是否匹配给定 id（错误响应也算匹配）。 */
function matchResponse(msg, id) {
  if (!msg || typeof msg !== 'object') return false;
  return msg.id === id && (Object.prototype.hasOwnProperty.call(msg, 'result') ||
    Object.prototype.hasOwnProperty.call(msg, 'error'));
}

/** 取响应的 result；错误响应返回 { ok:false, error }。 */
function unwrapResult(msg) {
  if (!msg || typeof msg !== 'object') return { ok: false, error: 'MCP 响应格式错误' };
  if (msg.error) {
    const e = msg.error;
    return { ok: false, error: 'MCP 错误 ' + (e.code || '') + '：' + String(e.message || '未知错误') };
  }
  return { ok: true, result: msg.result };
}

function validServerId(id) {
  return SERVER_ID_RE.test(String(id || ''));
}

/** 工具全名 mcp__<serverId>__<toolName>。 */
function mcpToolName(serverId, toolName) {
  return MCP_TOOL_PREFIX + String(serverId) + '__' + String(toolName);
}

/** 解析工具全名；不是 MCP 工具时返回 null。 */
function parseMcpToolName(full) {
  const s = String(full || '');
  if (!s.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = s.slice(MCP_TOOL_PREFIX.length);
  const i = rest.indexOf('__');
  if (i <= 0) return null;
  const serverId = rest.slice(0, i);
  const toolName = rest.slice(i + 2);
  if (!validServerId(serverId) || !toolName || toolName.length > MAX_TOOL_NAME) return null;
  return { serverId, toolName };
}

/** 生成给 LLM 的 tool definitions；参数 schema 原样透传（MCP 自带 JSON Schema）。 */
function toToolDefinitions(serverId, tools) {
  const out = [];
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t !== 'object') continue;
    const name = String(t.name || '');
    if (!name || name.length > MAX_TOOL_NAME) continue;
    out.push({
      type: 'function',
      function: {
        name: mcpToolName(serverId, name),
        description: String(t.description || ('MCP 工具：' + name)).slice(0, 500),
        parameters: t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : { type: 'object', properties: {}, additionalProperties: true }
      }
    });
  }
  return out;
}

/** MCP tools/call 的 content 结果 → 给 LLM 的纯文本。 */
function contentToText(result) {
  if (!result || typeof result !== 'object') return '';
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
  if (result.isError) return 'MCP 工具返回错误：' + (text || '未知错误');
  return text || JSON.stringify(result);
}

/** MCP server 配置校验（渲染层表单 → 主进程）。 */
function normalizeServerConfig(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'MCP 配置格式错误' };
  const id = String(raw.id || '').trim();
  if (!validServerId(id)) return { ok: false, error: 'MCP server id 不合法（字母数字开头，最长 48 位）' };
  const command = String(raw.command || '').trim();
  if (!command) return { ok: false, error: '启动命令不能为空' };
  if (command.length > 500) return { ok: false, error: '启动命令过长' };
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a).slice(0, 500)).slice(0, 50) : [];
  const env = {};
  if (raw.env && typeof raw.env === 'object') {
    for (const k of Object.keys(raw.env).slice(0, 50)) {
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) env[k] = String(raw.env[k]).slice(0, 2000);
    }
  }
  const cwd = raw.cwd ? String(raw.cwd).slice(0, 500) : '';
  return {
    ok: true,
    config: { id, command, args, env, cwd, enabled: raw.enabled !== false }
  };
}

/**
 * 合并渲染层回传的 MCP server 数组与已保存的配置。
 *
 * 渲染层拿到的公开配置不含 env/cwd（避免在界面上暴露 server 的环境变量），
 * 若直接整体覆盖，用户保存任何一项设置都会把已存的 env/cwd 抹掉。
 * 这里按「面板没给就沿用已存的」合并；面板里显式写了 env/cwd 则以面板为准
 *（写 env:{} 或 cwd:"" 即可清空）。
 */
function mergeMcpServers(incoming, stored) {
  const prev = new Map();
  for (const s of Array.isArray(stored) ? stored : []) {
    if (s && s.id != null) prev.set(String(s.id), s);
  }
  const out = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (!raw || typeof raw !== 'object') { out.push(raw); continue; }
    const old = prev.get(String(raw.id || ''));
    if (!old) { out.push(raw); continue; }
    const merged = Object.assign({}, raw);
    if (!Object.prototype.hasOwnProperty.call(merged, 'env')) {
      merged.env = Object.assign({}, old.env || {});
    }
    if (!Object.prototype.hasOwnProperty.call(merged, 'cwd')) {
      merged.cwd = old.cwd || '';
    }
    out.push(merged);
  }
  return out;
}

module.exports = {
  MCP_TOOL_PREFIX,
  MAX_LINE_CHARS,
  encodeRequest,
  encodeNotification,
  splitMessages,
  matchResponse,
  unwrapResult,
  validServerId,
  mcpToolName,
  parseMcpToolName,
  toToolDefinitions,
  contentToText,
  normalizeServerConfig,
  mergeMcpServers
};
