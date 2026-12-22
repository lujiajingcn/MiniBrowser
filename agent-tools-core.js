'use strict';

/**
 * 三期工具执行：本地文件读写 + 技能加载（主进程，Node fs）。
 * 纯路径/内容校验在 agent-fs-core.js 与 agent-skill-core.js；这里只做 fs 操作。
 * 不依赖 Electron，可在 Node 诊断里直接验证。
 */

const fs = require('node:fs');
const path = require('node:path');
const FS = require('./agent-fs-core.js');
const SKILL = require('./agent-skill-core.js');

const SKILLS_DIR_NAME = 'AgentSkills';

function skillsDir(userData) {
  return path.join(userData, SKILLS_DIR_NAME);
}

/** 列出工作区目录：只返回相对名与类型，不泄漏绝对路径。 */
function listDir(root, rel) {
  const resolved = FS.resolveWorkspacePath(root, rel);
  if (!resolved.ok) return resolved;
  let stat;
  try {
    stat = fs.statSync(resolved.path);
  } catch (e) {
    return { ok: false, error: '路径不存在：' + resolved.rel };
  }
  if (!stat.isDirectory()) return { ok: false, error: '不是目录：' + resolved.rel };
  let names;
  try {
    names = fs.readdirSync(resolved.path);
  } catch (e) {
    return { ok: false, error: '无法读取目录：' + e.message };
  }
  const entries = [];
  for (const name of names.slice(0, FS.MAX_LIST_ENTRIES)) {
    if (name.startsWith('.')) continue; // 不展示隐藏文件，避免泄漏 .env 之类
    try {
      const st = fs.statSync(path.join(resolved.path, name));
      entries.push(FS.listEntry(name, st.isDirectory(), st.size));
    } catch (_) { /* 断链等异常项跳过 */ }
  }
  return { ok: true, path: resolved.rel, entries, truncated: names.length > FS.MAX_LIST_ENTRIES };
}

/** 读取工作区内文本文件；可选按行分段（offset 1 起，limit 行数）。 */
function readFile(root, rel, opts) {
  const resolved = FS.resolveWorkspacePath(root, rel);
  if (!resolved.ok) return resolved;
  let buf;
  try {
    const st = fs.statSync(resolved.path);
    if (!st.isFile()) return { ok: false, error: '不是文件：' + resolved.rel };
    if (st.size > FS.MAX_READ_BYTES) return { ok: false, error: '文件超过 1 MB 读取上限' };
    buf = fs.readFileSync(resolved.path);
  } catch (e) {
    return { ok: false, error: '读取失败：' + e.message };
  }
  const sanitized = FS.sanitizeRead(buf, resolved.rel);
  if (!sanitized.ok) return sanitized;
  const o = opts && typeof opts === 'object' ? opts : {};
  if (!o.offset && !o.limit) return sanitized;
  const offset = Math.max(1, parseInt(o.offset, 10) || 1);
  const limit = Math.max(1, Math.min(2000, parseInt(o.limit, 10) || 0)) || 0;
  const lines = String(sanitized.text || '').split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.min(totalLines, offset - 1);
  const end = limit > 0 ? Math.min(totalLines, start + limit) : totalLines;
  const slice = lines.slice(start, end);
  return {
    ok: true,
    path: sanitized.rel,
    bytes: sanitized.bytes,
    text: slice.join('\n'),
    offset: start + 1,
    lines: slice.length,
    totalLines,
    truncated: end < totalLines
  };
}

/** 编辑工作区文本文件：精确替换（默认唯一匹配；replace_all 替换全部）。 */
function editFile(root, rel, oldStr, newStr, replaceAll) {
  const resolved = FS.resolveWorkspacePath(root, rel);
  if (!resolved.ok) return resolved;
  const from = String(oldStr == null ? '' : oldStr);
  const to = String(newStr == null ? '' : newStr);
  if (!from) return { ok: false, error: 'old_string 不能为空' };
  let buf;
  try {
    const st = fs.statSync(resolved.path);
    if (!st.isFile()) return { ok: false, error: '不是文件：' + resolved.rel };
    if (st.size > FS.MAX_READ_BYTES) return { ok: false, error: '文件超过 1 MB 上限，无法编辑' };
    buf = fs.readFileSync(resolved.path);
  } catch (e) {
    return { ok: false, error: '读取失败：' + e.message };
  }
  const read = FS.sanitizeRead(buf, resolved.rel);
  if (!read.ok) return read;
  const text = String(read.text || '');
  // 统计非重叠出现次数。
  let count = 0;
  let pos = 0;
  for (;;) {
    const i = text.indexOf(from, pos);
    if (i < 0) break;
    count++;
    pos = i + from.length;
    if (count > 10000) break;
  }
  if (count === 0) return { ok: false, error: '文件中没有找到 old_string（需与原文完全一致，包括空白与缩进）' };
  if (count > 1 && !replaceAll) {
    return { ok: false, error: 'old_string 在文件中出现 ' + count + ' 次；请提供更长的上下文使其唯一，或传 replace_all=true' };
  }
  const next = replaceAll ? text.split(from).join(to) : text.replace(from, () => to);
  const checked = FS.sanitizeWrite(next);
  if (!checked.ok) return checked;
  try {
    fs.writeFileSync(resolved.path, checked.text, 'utf8');
  } catch (e) {
    return { ok: false, error: '写入失败：' + e.message };
  }
  const beforeIdx = text.indexOf(from);
  const lineNo = text.slice(0, beforeIdx < 0 ? 0 : beforeIdx).split(/\r?\n/).length;
  return {
    ok: true,
    path: resolved.rel,
    replaced: count,
    bytes: Buffer.byteLength(checked.text, 'utf8'),
    line: lineNo,
    note: replaceAll ? ('已替换全部 ' + count + ' 处匹配') : '已替换 1 处匹配'
  };
}

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** 读取工作区内的图片（供 view_image 回传给视觉模型）。 */
function readImage(root, rel) {
  const resolved = FS.resolveWorkspacePath(root, rel);
  if (!resolved.ok) return resolved;
  const ext = path.extname(resolved.path).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return { ok: false, error: '不支持的图片格式（支持 png/jpg/jpeg/webp/gif/bmp）' };
  let buf;
  try {
    const st = fs.statSync(resolved.path);
    if (!st.isFile()) return { ok: false, error: '不是文件：' + resolved.rel };
    if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 5 MB 上限' };
    buf = fs.readFileSync(resolved.path);
  } catch (e) {
    return { ok: false, error: '读取图片失败：' + e.message };
  }
  return { ok: true, path: resolved.rel, bytes: buf.length, mime, base64: buf.toString('base64') };
}

const GREP_MAX_FILE_BYTES = 512 * 1024;
const GREP_MAX_FILES = 2000;
const GREP_SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg', '__pycache__', 'dist', 'build']);

/** 在工作区内搜索文件内容（默认字面、忽略大小写；可正则）。 */
function grepWorkspace(root, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const query = String(o.query || '');
  if (!query) return { ok: false, error: '搜索关键词为空' };
  const limit = Math.max(1, Math.min(100, parseInt(o.limit, 10) || 50));
  const base = FS.normalizeRoot(root);
  if (!base) return { ok: false, error: '未设置工作区根目录' };
  let targetPath = base;
  let targetRel = '.';
  if (o.path) {
    const resolved = FS.resolveWorkspacePath(base, String(o.path));
    if (!resolved.ok) return resolved;
    targetPath = resolved.path;
    targetRel = resolved.rel;
  }
  let re = null;
  if (o.regex) {
    try { re = new RegExp(query, 'i'); } catch (e) { return { ok: false, error: '正则表达式不合法：' + e.message }; }
  }
  const needle = query.toLowerCase();
  const matches = [];
  let filesScanned = 0;
  let truncated = false;

  function scanFile(abs, rel) {
    if (truncated || filesScanned >= GREP_MAX_FILES) { truncated = true; return; }
    let st;
    try { st = fs.statSync(abs); } catch (_) { return; }
    if (!st.isFile() || st.size > GREP_MAX_FILE_BYTES) return;
    filesScanned++;
    let buf;
    try { buf = fs.readFileSync(abs); } catch (_) { return; }
    if (buf.indexOf(0) !== -1) return; // 二进制跳过
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hit = re ? re.test(line) : line.toLowerCase().indexOf(needle) >= 0;
      if (!hit) continue;
      matches.push({
        path: rel,
        line: i + 1,
        text: line.length > 300 ? line.slice(0, 300) + '…' : line
      });
      if (matches.length >= limit) { truncated = true; return; }
    }
  }

  function walk(dir, relDir, depth) {
    if (truncated || depth > 8) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      if (truncated) return;
      const name = ent.name;
      if (name.startsWith('.')) continue;
      const abs = path.join(dir, name);
      const rel = relDir === '.' ? name : (relDir + '/' + name);
      if (ent.isDirectory()) {
        if (GREP_SKIP_DIRS.has(name)) continue;
        walk(abs, rel, depth + 1);
      } else if (ent.isFile()) {
        scanFile(abs, rel);
      }
    }
  }

  let tst;
  try { tst = fs.statSync(targetPath); } catch (_) { return { ok: false, error: '路径不存在：' + targetRel }; }
  if (tst.isFile()) {
    scanFile(targetPath, targetRel);
  } else if (tst.isDirectory()) {
    walk(targetPath, targetRel, 0);
  } else {
    return { ok: false, error: '不是文件或目录：' + targetRel };
  }
  return {
    ok: true,
    query,
    path: targetRel,
    matches,
    total: matches.length,
    filesScanned,
    truncated,
    note: '在工作区「' + targetRel + '」搜索「' + query + '」：命中 ' + matches.length + ' 处（扫描 ' + filesScanned + ' 个文件）' +
      (truncated ? '，结果已截断' : '')
  };
}

/** 写入工作区内文本文件（父目录自动创建）。 */
function writeFile(root, rel, content) {
  const resolved = FS.resolveWorkspacePath(root, rel);
  if (!resolved.ok) return resolved;
  const checked = FS.sanitizeWrite(content);
  if (!checked.ok) return checked;
  try {
    fs.mkdirSync(path.dirname(resolved.path), { recursive: true });
    fs.writeFileSync(resolved.path, checked.text, 'utf8');
  } catch (e) {
    return { ok: false, error: '写入失败：' + e.message };
  }
  return { ok: true, path: resolved.rel, bytes: Buffer.byteLength(checked.text, 'utf8') };
}

/** 确保工作区根目录存在。 */
function ensureWorkspace(root) {
  const p = FS.normalizeRoot(root);
  if (!p) return { ok: false, error: '工作区未配置' };
  try {
    fs.mkdirSync(p, { recursive: true });
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: '创建工作区失败：' + e.message };
  }
}

/** 扫描技能目录：每个合法 id 子目录里的 SKILL.md 解析成技能对象。 */
function loadSkills(userData, enabledIds) {
  const dir = skillsDir(userData);
  const enabled = Array.isArray(enabledIds) ? enabledIds : [];
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out; // 目录不存在视为「无技能」
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || !SKILL.validSkillId(ent.name) || !enabled.includes(ent.name)) continue;
    let source;
    try {
      source = fs.readFileSync(path.join(dir, ent.name, 'SKILL.md'), 'utf8');
    } catch (_) {
      continue;
    }
    const n = SKILL.normalizeSkill(ent.name, source);
    if (n.ok) out.push(n.skill);
  }
  return out;
}

/** 渲染层用的技能摘要列表（含未启用的，供勾选）。 */
function listSkillSummaries(userData) {
  const dir = skillsDir(userData);
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || !SKILL.validSkillId(ent.name)) continue;
    let source = '';
    try { source = fs.readFileSync(path.join(dir, ent.name, 'SKILL.md'), 'utf8'); } catch (_) { /* ignore */ }
    const p = SKILL.parseSkillMarkdown(source);
    out.push({
      id: ent.name,
      name: String(p.meta.name || ent.name).slice(0, 80),
      description: String(p.meta.description || '').slice(0, 240),
      exists: !!source
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = {
  SKILLS_DIR_NAME,
  skillsDir,
  listDir,
  readFile,
  writeFile,
  editFile,
  readImage,
  grepWorkspace,
  MAX_IMAGE_BYTES,
  ensureWorkspace,
  loadSkills,
  listSkillSummaries
};
