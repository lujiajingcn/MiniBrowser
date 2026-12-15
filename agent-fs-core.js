'use strict';

/**
 * 智能体本地文件读写：纯逻辑（不依赖 Electron / fs，可在 Node 中直接单测）。
 *
 * 只做三件事：
 *  - 把模型给的相对路径约束在工作区根目录内（防 ../ 与绝对路径逃逸）
 *  - 大小 / 文本校验（拒绝二进制，避免把图片塞进 LLM 上下文）
 *  - 把工具参数校验成安全值
 *
 * 真正的 fs 读写在 agent-core.js 的 executeTool 里，调用前必须先过这里的 resolveWorkspacePath。
 */

const MAX_READ_BYTES = 1024 * 1024;      // 单次读取上限 1 MB
const MAX_WRITE_CHARS = 512 * 1024;      // 单次写入上限 512K 字符
const MAX_LIST_ENTRIES = 500;

/** 工作区根目录必须绝对路径；调用方传 userData 下的固定目录。 */
function normalizeRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return '';
  const p = require('node:path').resolve(root.trim());
  return p;
}

/**
 * 把用户/模型给的路径解析到工作区内。
 * 返回 { ok, path, rel, error }；path 是绝对路径，rel 是相对工作区的展示路径。
 * 拒绝：绝对路径、盘符、UNC、空路径、超长、NUL、以及 resolve 后逃出根目录。
 */
function resolveWorkspacePath(root, raw) {
  const path = require('node:path');
  const base = normalizeRoot(root);
  if (!base) return { ok: false, error: '未设置工作区根目录' };
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return { ok: false, error: '文件路径不能为空' };
  if (s.length > 2000) return { ok: false, error: '文件路径过长' };
  if (s.indexOf('\0') !== -1) return { ok: false, error: '路径含非法字符' };
  // path.isAbsolute 同时覆盖 Windows 盘符与 UNC；win32 反斜杠在 posix 测试环境下也要挡。
  if (path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s) || /^\/\//.test(s)) {
    return { ok: false, error: '只接受工作区内的相对路径' };
  }
  // 统一分隔符，避免 Windows 上 \ 与 / 混用绕过字面检查。
  const normalized = s.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((p) => p === '..')) return { ok: false, error: '路径不能包含 ..' };
  const full = path.resolve(base, normalized);
  const rel = path.relative(base, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: '路径超出工作区范围' };
  }
  return { ok: true, path: full, rel: rel || '.' };
}

/** 文件列表项校验：只保留 name / 类型 / 大小，不暴露绝对路径。 */
function listEntry(name, isDir, size) {
  return {
    name: String(name || '').slice(0, 200),
    type: isDir ? 'dir' : 'file',
    size: isDir ? 0 : Math.max(0, Number(size) || 0)
  };
}

/** 读取结果裁剪：拒绝二进制（NUL 字节），超限直接标 error 而不截半截文件。 */
function sanitizeRead(buffer, rel) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, error: '读取结果不是缓冲区' };
  if (buffer.length > MAX_READ_BYTES) {
    return { ok: false, error: '文件超过 1 MB 读取上限' };
  }
  if (buffer.indexOf(0) !== -1) return { ok: false, error: '文件含二进制内容，无法作为文本读取' };
  return { ok: true, text: buffer.toString('utf8'), path: rel, bytes: buffer.length };
}

/** 写入内容校验：大小、NUL、以及 Windows 保留字符由调用方进一步处理。 */
function sanitizeWrite(text) {
  const s = typeof text === 'string' ? text : String(text == null ? '' : text);
  if (!s.length) return { ok: false, error: '写入内容为空' };
  if (s.length > MAX_WRITE_CHARS) return { ok: false, error: '内容超过 512K 字符上限' };
  if (s.indexOf('\0') !== -1) return { ok: false, error: '内容含非法字符' };
  return { ok: true, text: s };
}

/** 工具参数校验，接入 parseToolArguments 的扩展点。 */
function parseFileToolArguments(name, raw) {
  let args = {};
  try {
    const parsed = JSON.parse(typeof raw === 'string' && raw.trim() ? raw : '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch (_) {
    return { ok: false, error: '工具参数不是合法 JSON' };
  }
  if (name === 'read_file' || name === 'write_file' || name === 'list_dir') {
    const p = String(args.path || '').trim();
    if (!p) return { ok: false, error: '缺少 path 参数' };
    const result = { path: p };
    if (name === 'write_file') {
      const content = sanitizeWrite(args.content);
      if (!content.ok) return content;
      result.content = content.text;
    }
    return { ok: true, args: result };
  }
  return { ok: false, error: '未知文件工具：' + name };
}

module.exports = {
  MAX_READ_BYTES,
  MAX_WRITE_CHARS,
  MAX_LIST_ENTRIES,
  normalizeRoot,
  resolveWorkspacePath,
  listEntry,
  sanitizeRead,
  sanitizeWrite,
  parseFileToolArguments
};
