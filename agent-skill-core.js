'use strict';

/**
 * 智能体技能包（SKILL.md）：纯逻辑（不依赖 Electron / DOM / fs）。
 *
 * 技能是「给模型注入的一段指令 + 元数据」，不含任何可执行代码。
 * 文件布局：<userData>/AgentSkills/<skillId>/SKILL.md
 * SKILL.md 支持极简 frontmatter：
 *   ---
 *   name: 技能名
 *   description: 一句话说明
 *   ---
 *   （正文是指令）
 *
 * 这里只做解析、校验、拼接 system prompt；文件扫描在 agent-core.js。
 */

const MAX_SKILL_CHARS = 12000;
const MAX_NAME_CHARS = 80;
const MAX_DESC_CHARS = 240;
const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** 解析 frontmatter；返回 { meta, body }。没有 frontmatter 时整篇当正文。 */
function parseSkillMarkdown(source) {
  const text = String(source == null ? '' : source).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let meta = {};
  let body = text;
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end !== -1) {
      const head = text.slice(4, end);
      body = text.slice(end + 4).replace(/^\n/, '');
      for (const line of head.split('\n')) {
        const m = /^([a-zA-Z][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        let v = m[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        meta[m[1]] = v;
      }
    }
  }
  return { meta, body: body.trim() };
}

/** 校验技能 id（目录名）；拒绝 .. / 分隔符 / 隐藏目录，避免路径穿越。 */
function validSkillId(id) {
  return SKILL_ID_RE.test(String(id || ''));
}

/**
 * 把解析结果规范成运行时技能对象。
 * 返回 { ok, skill: { id, name, description, body }, error }
 */
function normalizeSkill(id, source) {
  if (!validSkillId(id)) return { ok: false, error: '技能目录名不合法：' + String(id) };
  const parsed = parseSkillMarkdown(source);
  const body = parsed.body.slice(0, MAX_SKILL_CHARS);
  if (!body) return { ok: false, error: '技能正文为空：' + String(id) };
  const name = String(parsed.meta.name || id).slice(0, MAX_NAME_CHARS);
  const description = String(parsed.meta.description || '').slice(0, MAX_DESC_CHARS);
  return { ok: true, skill: { id: String(id), name, description, body } };
}

/**
 * 生成给模型的技能索引：只列出已启用技能的名称/简介/id，正文由模型按需通过
 * load_skill 工具加载（渐进式披露，避免 20 个技能 × 12k 字整段灌进 system prompt）。
 */
function buildSkillsPrompt(skills) {
  const list = Array.isArray(skills) ? skills.filter((s) => s && s.id) : [];
  if (!list.length) return '';
  const parts = list.map((s) => {
    const name = String(s.name || s.id).slice(0, MAX_NAME_CHARS);
    const desc = s.description ? ' — ' + String(s.description).slice(0, MAX_DESC_CHARS) : '';
    return '- ' + String(s.id) + '：' + name + desc;
  });
  return '\n\n【可用技能】\n以下是用户为本轮对话启用的技能（只列索引，技能正文不含可执行代码）。' +
    '需要按某个技能的方式完成任务时，先调用 load_skill 工具（传对应 id）读取完整说明，再严格照做：\n' +
    parts.join('\n');
}

/** 角色校验：id 与技能 id 同规则，systemPrompt 限长。 */
function normalizeRole(role) {
  if (!role || typeof role !== 'object') return { ok: false, error: '角色格式错误' };
  const id = String(role.id || '').trim();
  if (!validSkillId(id)) return { ok: false, error: '角色 id 不合法：' + id };
  const name = String(role.name || id).slice(0, MAX_NAME_CHARS);
  const prompt = String(role.systemPrompt || '').slice(0, MAX_SKILL_CHARS);
  if (!prompt) return { ok: false, error: '角色的系统提示不能为空' };
  return {
    ok: true,
    role: {
      id,
      name,
      systemPrompt: prompt,
      skills: Array.isArray(role.skills) ? role.skills.filter(validSkillId).slice(0, 20) : []
    }
  };
}

/**
 * 需要加载的技能 id：全局启用项 ∪ 所有角色声明的技能。
 * 角色专属技能必须一并加载——注入阶段只从已加载集合里挑，
 * 不加载就等于该角色的技能永远不生效。
 */
function collectSkillIds(cfg) {
  const c = cfg || {};
  const ids = new Set(Array.isArray(c.enabledSkills) ? c.enabledSkills : []);
  for (const r of (Array.isArray(c.roles) ? c.roles : [])) {
    if (r && Array.isArray(r.skills)) {
      for (const s of r.skills) ids.add(String(s));
    }
  }
  return Array.from(ids);
}

module.exports = {
  MAX_SKILL_CHARS,
  SKILL_ID_RE,
  parseSkillMarkdown,
  validSkillId,
  normalizeSkill,
  buildSkillsPrompt,
  normalizeRole,
  collectSkillIds
};
