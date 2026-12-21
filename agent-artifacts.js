'use strict';

/**
 * 智能体「执行产物」索引（主进程）。
 *
 * 会话文件里 tool 消息的 content 是工具结果的 JSON。write_file 等工具成功后
 * 会带 path/file 字段，这些就是用户说的「任务生成的产物」。本模块只读这些
 * 已知字段，扫描所有会话 → 去重 → 校验文件还在 → 给智能体侧边栏内的产物面板提供列表、
 * 预览、打开与定位能力。
 *
 * 安全边界：
 *  - 只认 tool 消息里 ok!==false 且含已知路径字段的结果；
 *  - 相对路径按会话写入时的工作区根解析，绝不凭 UI 传来的路径直接读；
 *  - 读取/打开前都重新扫描一遍，只有仍在产物清单里的路径才放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const CORE = require('./agent-core.js');

const MAX_LIST = 300;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 400000;
const PATH_KEYS = ['path', 'file', 'filePath', 'outputPath', 'savedPath'];
// 图片产物（应用窗口截图）：随详情一起返回 data URL，侧边栏能直接显示。
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function normalizePath(p) {
  const s = path.resolve(String(p || ''));
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** write_file 返回工作区相对路径；其它工具可能返回绝对路径，统一成绝对路径。 */
function resolveArtifactPath(rawPath, workspaceRoot) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const root = path.resolve(String(workspaceRoot || '.'));
  try {
    return path.isAbsolute(s) ? path.resolve(s) : path.resolve(root, s);
  } catch (_) {
    return '';
  }
}

/** 从工具结果里取产物路径；失败结果一律不算产物。 */
function extractArtifactPath(toolName, result) {
  // 与对话内产物入口（agent-core.js 的 artifactPathOf / agent-panel.js）同口径：
  // 只认「生成」产物的工具。旧实现忽略 toolName，read_file 这类「只读过」的
  // 工作区文件（返回值同样带 path）也会出现在「执行产物」列表里，与面板
  // 占位文案「任务中调用 write_file 等工具生成的文件」及对话内行为矛盾。
  if (!CORE.ARTIFACT_TOOLS.has(String(toolName || ''))) return '';
  if (!result || typeof result !== 'object' || result.ok === false) return '';
  for (const key of PATH_KEYS) {
    const v = result[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  // 标签兜底：少数网页端工具把路径写在 result.file.name 之外的结构里。
  if (result.data && typeof result.data === 'object') {
    for (const key of PATH_KEYS) {
      const v = result.data[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return '';
}

function artifactId(sessionId, absPath) {
  // 先归一化：Windows 盘符大小写不该影响 id 稳定性。
  return crypto.createHash('sha256')
    .update(String(sessionId || '') + '|' + normalizePath(absPath))
    .digest('hex').slice(0, 16);
}

function displayPathOf(absPath, workspaceRoot) {
  const root = path.resolve(String(workspaceRoot || '.'));
  const rel = path.relative(root, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return absPath;
}

/**
 * 纯函数：从会话数组提取产物清单。可直接在 Node 单测里验证，不依赖 Electron。
 */
function collectArtifacts(sessions, workspaceRoot) {
  const root = path.resolve(String(workspaceRoot || '.'));
  const seen = new Map();
  const out = [];

  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    if (!s || typeof s !== 'object') continue;
    const sessionId = String(s.id || '');
    const sessionTitle = String(s.title || '新对话').slice(0, 120);
    for (const m of (Array.isArray(s.messages) ? s.messages : [])) {
      if (!m || m.role !== 'tool' || !m.name) continue;
      let result = null;
      try { result = JSON.parse(String(m.content || '')); } catch (_) { continue; }
      const rawPath = extractArtifactPath(m.name, result);
      if (!rawPath) continue;
      const absPath = resolveArtifactPath(rawPath, root);
      if (!absPath) continue;
      let st;
      try {
        st = fs.statSync(absPath);
        if (!st.isFile()) continue;
      } catch (_) {
        continue; // 产物被删了就不再展示
      }
      const key = normalizePath(absPath);
      const at = Number(m.at) || 0;
      const mtime = Math.floor(st.mtimeMs || (st.mtime && st.mtime.getTime()) || 0);
      const base = {
        id: artifactId(sessionId, key),
        sessionId,
        sessionTitle,
        tool: String(m.name),
        path: absPath,
        displayPath: displayPathOf(absPath, root),
        name: path.basename(absPath),
        size: Math.max(0, Number(st.size) || 0),
        mtime,
        at
      };
      const prev = seen.get(key);
      if (!prev) {
        const item = Object.assign({}, base, { count: 1 });
        seen.set(key, item);
        out.push(item);
        continue;
      }
      prev.count = (Number(prev.count) || 1) + 1;
      // 同一产物被多次写入时只留最新一次的来源，避免列表被历史版本刷屏。
      if (at >= (prev.at || 0)) {
        prev.sessionId = base.sessionId;
        prev.sessionTitle = base.sessionTitle;
        prev.tool = base.tool;
        prev.at = base.at;
        prev.id = base.id;
      }
    }
  }

  out.sort((a, b) => (b.at || b.mtime) - (a.at || a.mtime));
  return out.slice(0, MAX_LIST);
}

/** 当前工作区根 + 所有会话的产物清单。 */
function listArtifacts() {
  const cfg = CORE.loadConfig();
  const root = CORE.workspaceRoot(cfg);
  let sessions = [];
  try {
    sessions = CORE.listSessions().map((s) => CORE.loadSession(s.id)).filter(Boolean);
  } catch (_) { /* 会话目录异常时返回空清单，不影响侧边栏 */ }
  const items = collectArtifacts(sessions, root);
  return { ok: true, workspaceRoot: root, items };
}

/** 只允许读取/打开仍在产物清单里的路径，阻断 UI 传任意路径。 */
function findAllowedPath(rawPath) {
  const want = normalizePath(String(rawPath || ''));
  if (!want || want === normalizePath('.')) return '';
  const listed = listArtifacts();
  for (const item of listed.items) {
    if (normalizePath(item.path) === want) return item.path;
  }
  return '';
}

function readArtifact(payload) {
  const raw = payload && typeof payload === 'object'
    ? (payload.path || payload.filePath || '')
    : payload;
  const abs = findAllowedPath(raw);
  if (!abs) return { ok: false, error: '产物不存在或已不在可查看列表中' };
  let st;
  try {
    st = fs.statSync(abs);
    if (!st.isFile()) return { ok: false, error: '不是文件' };
    // 图片产物（整窗截图）比文本产物大得多，单独用更宽的上限，否则 2K/4K 窗口的截图根本读不出来。
    const limit = IMAGE_MIME[path.extname(abs).toLowerCase()] ? MAX_IMAGE_BYTES : MAX_READ_BYTES;
    if (st.size > limit) {
      return { ok: false, error: '文件超过 ' + Math.round(limit / 1024 / 1024) + ' MB，请用系统程序打开' };
    }
  } catch (e) {
    return { ok: false, error: '读取失败：' + ((e && e.message) || String(e)) };
  }
  let buf;
  try { buf = fs.readFileSync(abs); } catch (e) {
    return { ok: false, error: '读取失败：' + ((e && e.message) || String(e)) };
  }
  // 图片产物：直接给 data URL，侧边栏内嵌显示，不用用户再开外部看图程序。
  const mime = IMAGE_MIME[path.extname(abs).toLowerCase()];
  if (mime && buf.length <= MAX_IMAGE_BYTES) {
    return {
      ok: true,
      path: abs,
      name: path.basename(abs),
      size: st.size,
      binary: true,
      image: { mime: mime, dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64') }
    };
  }
  // 含 NUL 字节的按二进制处理，不往渲染进程塞乱码。
  const binary = buf.includes(0);
  const full = binary ? '' : buf.toString('utf8');
  const text = full.slice(0, MAX_TEXT_CHARS);
  return {
    ok: true,
    path: abs,
    name: path.basename(abs),
    size: st.size,
    binary,
    truncated: full.length > text.length,
    text
  };
}

function shellOf() {
  try { return require('electron').shell || null; } catch (_) { return null; }
}

function actOnArtifact(payload, action) {
  const raw = payload && typeof payload === 'object'
    ? (payload.path || payload.filePath || '')
    : payload;
  const abs = findAllowedPath(raw);
  if (!abs) return { ok: false, error: '产物不存在或已不在可查看列表中' };
  const shell = shellOf();
  if (!shell) return { ok: false, error: '当前环境不支持系统文件操作' };
  try {
    if (action === 'open') {
      const err = shell.openPath(abs);
      // Electron 的 openPath 在部分版本返回 Promise，失败时是字符串错误信息。
      if (err && typeof err.then === 'function') {
        return err.then((e) => (e ? { ok: false, error: String(e) } : { ok: true, path: abs }));
      }
      return err ? { ok: false, error: String(err) } : { ok: true, path: abs };
    }
    shell.showItemInFolder(abs);
    return { ok: true, path: abs };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** 主进程注册 IPC。 */
function setupAgentArtifacts() {
  const { ipcMain } = require('electron');
  ipcMain.handle('mb-agent-artifacts-list', () => listArtifacts());
  ipcMain.handle('mb-agent-artifacts-read', (_e, payload) => readArtifact(payload));
  ipcMain.handle('mb-agent-artifacts-open', (_e, payload) => actOnArtifact(payload, 'open'));
  ipcMain.handle('mb-agent-artifacts-reveal', (_e, payload) => actOnArtifact(payload, 'reveal'));
}

module.exports = {
  MAX_LIST,
  MAX_READ_BYTES,
  normalizePath,
  resolveArtifactPath,
  extractArtifactPath,
  artifactId,
  displayPathOf,
  collectArtifacts,
  listArtifacts,
  findAllowedPath,
  readArtifact,
  actOnArtifact,
  setupAgentArtifacts
};
