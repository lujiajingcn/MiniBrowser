'use strict';

/** 执行产物扫描/去重/读取白名单的纯逻辑单测（Node 直接跑）。 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const A = require('./agent-artifacts.js');
const CORE = require('./agent-core.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-artifacts-test-'));
const WS = path.join(TMP, 'workspace');
fs.mkdirSync(path.join(WS, 'notes'), { recursive: true });

const relA = 'notes/a.md';
const absA = path.join(WS, relA);
fs.writeFileSync(absA, '# 报告\n这是任务生成的正文。', 'utf8');

const absClip = path.join(TMP, 'clip.md');
fs.writeFileSync(absClip, '手工摘录内容', 'utf8');

const absB = path.join(WS, 'notes', 'b.txt');
fs.writeFileSync(absB, '另一个产物', 'utf8');

const s1 = {
  id: 'sess-0000000000000-aaaaaa',
  title: '报告任务',
  messages: [
    { role: 'tool', name: 'write_file', content: JSON.stringify({ ok: true, path: relA, bytes: 10 }), at: 1000 },
    { role: 'tool', name: 'write_file', content: JSON.stringify({ ok: true, path: relA, bytes: 10 }), at: 2000 },
    { role: 'tool', name: 'save_text_clip', content: JSON.stringify({ ok: true, file: absClip }), at: 3000 },
    { role: 'tool', name: 'write_file', content: JSON.stringify({ ok: false, error: '失败', path: 'notes/x.md' }), at: 4000 },
    { role: 'tool', name: 'write_file', content: JSON.stringify({ ok: true, path: 'notes/missing.md' }), at: 5000 },
    { role: 'assistant', content: '普通消息不该被当成产物', at: 6000 }
  ]
};
const s2 = {
  id: 'sess-0000000000001-bbbbbb',
  title: '其它任务',
  messages: [
    { role: 'tool', name: 'write_file', content: JSON.stringify({ ok: true, path: 'notes/b.txt' }), at: 4000 }
  ]
};

// ---------- 路径解析与字段提取 ----------
assert.equal(A.resolveArtifactPath(relA, WS), absA);
assert.equal(A.resolveArtifactPath(absClip, WS), absClip);
assert.equal(A.resolveArtifactPath('  ', WS), '');
assert.equal(A.extractArtifactPath('write_file', { ok: true, path: relA }), relA);
assert.equal(A.extractArtifactPath('save_text_clip', { ok: true, file: absClip }), absClip);
assert.equal(A.extractArtifactPath('write_file', { ok: true, filePath: relA }), relA);
assert.equal(A.extractArtifactPath('write_file', { ok: false, path: relA }), '');
assert.equal(A.extractArtifactPath('write_file', { ok: true }), '');

// ---------- 扫描、去重、排序 ----------
const items = A.collectArtifacts([s1, s2], WS);
assert.equal(items.length, 3, '失败结果与已删除文件不该出现');
assert.equal(items[0].name, 'b.txt', '按最近一次写入时间倒序');
assert.equal(items[1].name, 'clip.md');
assert.equal(items[2].name, 'a.md');

const a = items.find((x) => x.name === 'a.md');
assert.equal(a.count, 2, '同一路径多次写入应合并');
assert.equal(a.at, 2000, '保留最近一次写入时间');
assert.equal(a.displayPath, 'notes/a.md', '工作区内显示相对路径');
assert.equal(a.sessionTitle, '报告任务');
assert.equal(a.id, A.artifactId(a.sessionId, a.path), 'id 应稳定');

const clip = items.find((x) => x.name === 'clip.md');
assert.equal(clip.tool, 'save_text_clip');
assert.equal(clip.displayPath, absClip, '工作区外的产物显示绝对路径');
assert.equal(A.collectArtifacts([], WS).length, 0);

// ---------- 按需读取：只允许清单内路径 ----------
const origList = CORE.listSessions;
const origLoad = CORE.loadSession;
const origCfg = CORE.loadConfig;
const origRoot = CORE.workspaceRoot;
CORE.listSessions = () => [{ id: s1.id }, { id: s2.id }];
CORE.loadSession = (id) => (id === s1.id ? s1 : s2);
CORE.loadConfig = () => ({ workspaceRoot: WS });
CORE.workspaceRoot = () => WS;

(async () => {
  try {
    const r = await Promise.resolve(A.readArtifact({ path: absA }));
    assert.equal(r.ok, true, r.error || '');
    assert.match(r.text, /任务生成的正文/);
    assert.equal(r.binary, false);

    const outside = await Promise.resolve(A.readArtifact({ path: absClip }));
    assert.equal(outside.ok, true, outside.error || '');

    const evil = path.join(TMP, 'evil.md');
    fs.writeFileSync(evil, '不应被读取', 'utf8');
    const blocked = await Promise.resolve(A.readArtifact({ path: evil }));
    assert.equal(blocked.ok, false, '清单外路径必须拒绝');
    assert.match(blocked.error, /不在可查看列表/);

    assert.equal(A.findAllowedPath(path.normalize(absA)), absA);
    assert.equal(A.findAllowedPath(evil), '');
  } finally {
    CORE.listSessions = origList;
    CORE.loadSession = origLoad;
    CORE.loadConfig = origCfg;
    CORE.workspaceRoot = origRoot;
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  // ---- 历史裁剪：只裁发给模型的副本，绝不改落盘数据 ----
  const P = require('./agent-protocol.js');
  const LIMIT = P.MAX_HISTORY_MESSAGES;
  // 构造 LIMIT+10 条：每轮 user + assistant，切口必须落在 user 上
  const longMsgs = [];
  for (let i = 0; i < LIMIT + 5; i++) {
    longMsgs.push({ role: 'user', content: '第' + i + '轮' });
    longMsgs.push({ role: 'assistant', content: '回答' + i });
  }
  const snapshot = JSON.stringify(longMsgs);
  const trimmed = CORE.trimMessagesForModel(longMsgs);
  assert.equal(JSON.stringify(longMsgs), snapshot, '裁剪不得修改原数组（落盘数据）');
  assert.equal(trimmed.length <= LIMIT, true, '裁剪结果不超过上限');
  assert.equal(trimmed.length >= LIMIT - 1, true, '裁剪只去掉超出的部分');
  assert.equal(trimmed[0].role, 'user', '切口必须落在 user 轮次起点');
  assert.equal(trimmed[trimmed.length - 1].content, '回答' + (LIMIT + 4));
  // 未超限：返回副本、内容一致、但不共用引用
  const short = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];
  const shortOut = CORE.trimMessagesForModel(short);
  assert.equal(JSON.stringify(shortOut), JSON.stringify(short));
  assert.notEqual(shortOut, short, '未超限也应返回副本');
  // 兼容导出 trimHistory：同样不改入参
  const compat = CORE.trimHistory({ messages: longMsgs });
  assert.equal(JSON.stringify(longMsgs), snapshot, 'trimHistory 兼容层不得改入参');
  assert.equal(compat.length <= LIMIT, true);

  console.log('test-agent-artifacts: ALL PASS (' + [
    'resolve', 'extract', 'collect', 'dedupe', 'sort', 'read', 'whitelist', 'history-trim'
  ].join(', ') + ')');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
