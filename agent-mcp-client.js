'use strict';

/**
 * MCP stdio 客户端（主进程）。每个 server 一个子进程，newline-JSON 通信。
 *
 * 生命周期：spawn → initialize → notifications/initialized → tools/list →
 *           tools/call... → shutdown（退出应用或移除 server 时 kill）。
 *
 * 纯协议逻辑在 agent-mcp.js；本文件只负责 child_process 与请求编排。
 * 无 Electron 依赖，可在 Node 单测/诊断里直接使用。
 */

const { spawn } = require('node:child_process');
const M = require('./agent-mcp.js');

const START_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 30000;

/** env 的键序可能不同，按键排序后再比较，避免「值没变」被误判成「配置变了」。 */
function stableEnv(env) {
  const out = {};
  for (const k of Object.keys(env || {}).sort()) out[k] = String(env[k]);
  return JSON.stringify(out);
}

/**
 * 配置是否变了：命令、参数、环境变量、工作目录任一不同就得重启进程。
 * 只看「有没有这个 server」是不够的——改了启动命令却不重启，配置永远不生效。
 */
function configChanged(oldCfg, newCfg) {
  const a = oldCfg || {};
  const b = newCfg || {};
  if (String(a.command || '') !== String(b.command || '')) return true;
  if (JSON.stringify(a.args || []) !== JSON.stringify(b.args || [])) return true;
  if (stableEnv(a.env) !== stableEnv(b.env)) return true;
  if (String(a.cwd || '') !== String(b.cwd || '')) return true;
  return false;
}

class McpClient {
  constructor(onEvent) {
    this.servers = new Map(); // id -> { proc, cfg, nextId, pending, tools, buffer, stderr, ready }
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
  }

  /**
   * 启动一个 server；幂等：已 ready 且配置没变时直接返回已有工具。
   * 配置变了（命令/参数/env/cwd）先停掉旧进程再按新配置重启，否则改动不生效。
   */
  async start(config) {
    const id = String(config.id || '');
    const existing = this.servers.get(id);
    if (existing && existing.ready && !configChanged(existing.cfg, config)) {
      return { ok: true, tools: existing.tools.slice() };
    }
    if (existing) this.stop(id);

    let proc;
    try {
      proc = spawn(config.command, config.args || [], {
        cwd: config.cwd || undefined,
        env: Object.assign({}, process.env, config.env || {}),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      return { ok: false, error: 'MCP server 启动失败：' + ((e && e.message) || String(e)) };
    }
    const entry = {
      proc, cfg: config, nextId: 1, pending: new Map(), tools: [], buffer: '',
      stderr: '', ready: false
    };
    this.servers.set(id, entry);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      const r = M.splitMessages(entry.buffer, chunk);
      entry.buffer = r.rest;
      for (const msg of r.messages) this._dispatch(entry, msg);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      entry.stderr = (entry.stderr + String(chunk)).slice(-4000);
    });
    proc.on('error', (e) => this._failAll(entry, 'MCP server 进程错误：' + e.message));
    proc.on('exit', (code) => this._failAll(entry, 'MCP server 已退出（code=' + code + '）'));
    // stdin 也必须挂 error 监听：进程死亡竞态窗口内写已销毁的流会异步抛
    // error（ERR_STREAM_WRITE_AFTER_END / ERR_STREAM_DESTROYED），_request/_notify
    // 里的同步 try/catch 拦不住；无监听者即成 uncaughtException，
    // crash-guard 的策略是 exit(1)——一个 MCP server 崩溃会拖垮整个浏览器。
    if (proc.stdin) {
      proc.stdin.on('error', (e) => this._failAll(entry, 'MCP server stdin 错误：' + e.message));
    }

    const init = await this._request(entry, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'MiniBrowser', version: '1.0.0' }
    }, START_TIMEOUT_MS);
    if (!init.ok) {
      this.stop(id);
      return init;
    }
    this._notify(entry, 'notifications/initialized');
    // tools/list 支持分页（nextCursor）：逐页拉取，最多 20 页防止异常 server 死循环。
    let tools = [];
    let cursor = '';
    for (let page = 0; page < 20; page++) {
      const listed = await this._request(entry, 'tools/list', cursor ? { cursor } : undefined, START_TIMEOUT_MS);
      if (!listed.ok) {
        this.stop(id);
        return listed;
      }
      const res = listed.result || {};
      const pageTools = Array.isArray(res.tools) ? res.tools : [];
      tools = tools.concat(pageTools);
      cursor = typeof res.nextCursor === 'string' ? res.nextCursor : '';
      if (!cursor || !pageTools.length) break;
    }
    entry.tools = tools.map((t) => ({
      name: String(t && t.name || ''),
      description: String(t && t.description || ''),
      inputSchema: t && t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : null,
      // 保留 MCP 工具注解（readOnlyHint 等）：只读工具可免确认，写工具仍需确认。
      annotations: t && t.annotations && typeof t.annotations === 'object' ? t.annotations : null
    })).filter((t) => t.name);
    entry.ready = true;
    this.onEvent({ type: 'ready', serverId: id, tools: entry.tools.map((t) => t.name) });
    return { ok: true, tools: entry.tools.slice() };
  }

  /** 调用工具；返回 MCP 纯文本结果。server 已退出时尝试按原配置自动重启一次。 */
  async callTool(serverId, toolName, args) {
    const id = String(serverId || '');
    let entry = this.servers.get(id);
    if (!entry || !entry.ready) {
      const cfg = entry && entry.cfg;
      if (cfg) {
        const restarted = await this.start(cfg);
        if (!restarted.ok) return { ok: false, error: 'MCP server 重连失败：' + (restarted.error || id) };
        entry = this.servers.get(id);
      }
    }
    if (!entry || !entry.ready) return { ok: false, error: 'MCP server 未就绪：' + serverId };
    const r = await this._request(entry, 'tools/call', { name: toolName, arguments: args || {} }, REQUEST_TIMEOUT_MS);
    if (!r.ok) return r;
    return { ok: true, text: M.contentToText(r.result), raw: r.result };
  }

  /** 当前所有已就绪 server 的动态工具，供 allToolDefinitions 合并。 */
  dynamicTools() {
    const out = [];
    for (const [id, entry] of this.servers) {
      if (entry.ready && entry.tools.length) out.push({ serverId: id, tools: entry.tools });
    }
    return out;
  }

  listServers() {
    const out = [];
    for (const [id, entry] of this.servers) {
      out.push({ id, ready: entry.ready, tools: entry.tools.map((t) => t.name), stderr: entry.stderr.slice(-500) });
    }
    return out;
  }

  stop(id) {
    const entry = this.servers.get(String(id || ''));
    if (!entry) return;
    this.servers.delete(String(id));
    this._failAll(entry, 'MCP server 已停止');
    try { entry.proc.kill(); } catch (_) { /* ignore */ }
  }

  shutdown() {
    for (const id of Array.from(this.servers.keys())) this.stop(id);
  }

  // ---------- 内部 ----------

  _dispatch(entry, msg) {
    // 服务端主动通知（无 id）按事件透出，不参与请求匹配。
    if (!Object.prototype.hasOwnProperty.call(msg, 'id')) {
      this.onEvent({ type: 'notification', msg });
      return;
    }
    const p = entry.pending.get(msg.id);
    if (!p) return;
    entry.pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(M.unwrapResult(msg));
  }

  _notify(entry, method, params) {
    try {
      entry.proc.stdin.write(M.encodeNotification(method, params));
    } catch (_) { /* ignore */ }
  }

  _request(entry, method, params, timeoutMs) {
    return new Promise((resolve) => {
      const id = entry.nextId++;
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        resolve({ ok: false, error: method + ' 超时（MCP server 无响应）' });
      }, timeoutMs || REQUEST_TIMEOUT_MS);
      entry.pending.set(id, { resolve, timer });
      try {
        entry.proc.stdin.write(M.encodeRequest(id, method, params));
      } catch (e) {
        entry.pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: '写入 MCP stdin 失败：' + e.message });
      }
    });
  }

  _failAll(entry, reason) {
    for (const [id, p] of entry.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: reason });
    }
    entry.pending.clear();
    entry.ready = false;
  }
}

module.exports = { McpClient, START_TIMEOUT_MS, REQUEST_TIMEOUT_MS, configChanged };
