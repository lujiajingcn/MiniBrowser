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

/** 读取工作区内文本文件。 */
function readFile(root, rel) {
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
  return FS.sanitizeRead(buf, resolved.rel);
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
  ensureWorkspace,
  loadSkills,
  listSkillSummaries
};
