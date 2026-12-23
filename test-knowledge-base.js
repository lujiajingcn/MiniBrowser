'use strict';

/**
 * 个人知识库纯逻辑单测（Node 直接跑，不需要 Electron）。
 * 用临时目录构造 TextClips/Annotations/KnowledgeBase，验证汇聚、检索、标签笔记。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-kb-test-'));
const CLIPS = path.join(ROOT, 'TextClips');
const ANNOS = path.join(ROOT, 'Annotations');
const KB = path.join(ROOT, 'KnowledgeBase');
fs.mkdirSync(CLIPS, { recursive: true });
fs.mkdirSync(ANNOS, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_KB_DIR = KB;

const K = require('./knowledge-base.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('knowledge-base.js 单元测试');

// ---------- 准备素材 ----------
fs.writeFileSync(path.join(CLIPS, '20260101-000000-0-新加坡马六甲.json'), JSON.stringify({
  type: 'text-clip',
  text: '新加坡外长在东盟会议上强调马六甲海峡的枢纽地位。海峡航运关系重大。',
  url: 'https://example.com/news/1',
  title: '新加坡与马六甲海峡',
  savedAt: '2026-01-01T00:00:00.000Z'
}, null, 2));

fs.writeFileSync(path.join(CLIPS, '20260102-000000-0-RAG notes.json'), JSON.stringify({
  type: 'text-clip',
  text: 'Retrieval Augmented Generation combines search with language models.\n知识库检索可以增强问答效果。',
  url: 'https://example.com/rag',
  title: 'RAG 入门笔记',
  savedAt: '2026-01-02T00:00:00.000Z'
}, null, 2));

// 损坏/非本模块 JSON 应被忽略
fs.writeFileSync(path.join(CLIPS, 'broken.json'), '{not valid json');
fs.writeFileSync(path.join(CLIPS, 'other.json'), JSON.stringify({ hello: 'world' }));

const annoFile = '0123456789abcdef01234567.json';
fs.writeFileSync(path.join(ANNOS, annoFile), JSON.stringify({
  type: 'annotations-doc',
  docKey: 'file:///C:/books/cpp-primer.pdf',
  title: 'C++ Primer 中文版',
  items: [
    {
      id: 'a1', type: 'highlight',
      text: '变量是内存中的一块区域，用于存储程序运行期间可以改变的数据。',
      note: '', createdAt: '2026-01-03T00:00:00.000Z'
    },
    {
      id: 'a2', type: 'comment',
      text: '构造函数负责对象的初始化。',
      note: '重点：析构函数与 RAII 的关系要再复习。',
      createdAt: '2026-01-04T00:00:00.000Z'
    },
    {
      id: 'a3', type: 'bookmark',
      text: '', note: '', createdAt: '2026-01-05T00:00:00.000Z'
    }
  ]
}, null, 2));

// 非法文件名的标注文件应被忽略
fs.writeFileSync(path.join(ANNOS, 'not-a-hash.json'), JSON.stringify({
  type: 'annotations-doc', docKey: 'file:///x.pdf', title: 'x', items: [{ id: 'z', type: 'highlight', text: '不应出现' }]
}));

// ---------- 汇聚 ----------
test('目录解析遵守环境变量', () => {
  assert.equal(K.getKnowledgeBaseDir(), KB);
  assert.equal(K.getClipsDir(), CLIPS);
  assert.equal(K.getAnnotationsDir(), ANNOS);
});

test('统一汇聚文字收藏与标注条目', () => {
  const r = K.listKnowledgeBase({});
  assert.equal(r.ok, true);
  assert.equal(r.total, 4, '2 条收藏 + 2 条有效标注（空书签被忽略）');
  assert.deepEqual(r.counts, { clip: 2, annotation: 2 });
  assert.equal(r.entries.length, 4);
  const kinds = r.entries.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ['comment', 'highlight', 'text-clip', 'text-clip']);
});

test('中文关键词检索命中正文并返回命中片段', () => {
  const r = K.listKnowledgeBase({ query: '马六甲' });
  assert.equal(r.ok, true);
  assert.equal(r.matched, 1);
  assert.equal(r.entries[0].title, '新加坡与马六甲海峡');
  assert.ok(r.entries[0].snippet.includes('马六甲'), '命中片段应包含关键词：' + r.entries[0].snippet);
});

test('多关键词为 AND 语义，英文不区分大小写', () => {
  const hit = K.listKnowledgeBase({ query: 'retrieval 知识库' });
  assert.equal(hit.matched, 1);
  assert.equal(hit.entries[0].type, 'clip');
  const miss = K.listKnowledgeBase({ query: 'retrieval 马六甲' });
  assert.equal(miss.matched, 0);
});

test('标注的批注文本也能被检索到', () => {
  const r = K.listKnowledgeBase({ query: 'RAII' });
  assert.equal(r.matched, 1);
  assert.equal(r.entries[0].kind, 'comment');
  assert.equal(r.entries[0].title, 'C++ Primer 中文版');
});

test('按类型 / 标注子类型过滤', () => {
  assert.equal(K.listKnowledgeBase({ type: 'clip' }).matched, 2);
  assert.equal(K.listKnowledgeBase({ type: 'annotation' }).matched, 2);
  assert.equal(K.listKnowledgeBase({ type: 'highlight' }).matched, 1);
  assert.equal(K.listKnowledgeBase({ type: 'comment' }).matched, 1);
  assert.equal(K.listKnowledgeBase({ type: 'bookmark' }).matched, 0);
});

test('读取单条完整正文', () => {
  const r0 = K.listKnowledgeBase({ query: '马六甲' });
  const full = K.getKnowledgeBaseEntry(r0.entries[0].id);
  assert.equal(full.ok, true);
  assert.ok(full.entry.text.includes('东盟会议'));
  assert.deepEqual(full.entry.tags, []);
  assert.equal(full.entry.note, '');
  assert.equal(K.getKnowledgeBaseEntry('nope').ok, false);
  assert.equal(K.getKnowledgeBaseEntry('').ok, false);
});

// ---------- 标签与笔记 ----------
test('normalizeTags 去 # 前缀、去重（忽略大小写）并限制数量', () => {
  assert.deepEqual(K.normalizeTags([' #政治 ', '政治', 'RAG', 'rag', '', '  a   b  ']), ['政治', 'RAG', 'a b']);
  const many = Array.from({ length: 40 }, (_, i) => 't' + i);
  assert.equal(K.normalizeTags(many).length, 20);
});

test('设置标签与笔记并持久化', () => {
  const list = K.listKnowledgeBase({ query: '马六甲' });
  const id = list.entries[0].id;
  const res = K.setKnowledgeBaseMeta({ id, tags: ['政治', '#地缘', '政治'], note: '  这是我自己写的笔记  ' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.tags, ['政治', '地缘']);
  assert.equal(res.note, '  这是我自己写的笔记  ');

  // 重开缓存后仍然存在
  K._internal.resetCache();
  const got = K.getKnowledgeBaseEntry(id);
  assert.deepEqual(got.entry.tags, ['政治', '地缘']);
  assert.equal(got.entry.note, '  这是我自己写的笔记  ');

  // 只更新标签时笔记保持原值
  const res2 = K.setKnowledgeBaseMeta({ id, tags: ['地缘'] });
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.tags, ['地缘']);
  assert.equal(res2.note, '  这是我自己写的笔记  ');

  // 不存在的 ID 被拒绝
  assert.equal(K.setKnowledgeBaseMeta({ id: 'missing', tags: ['x'] }).ok, false);
});

test('标签过滤、按标签/笔记搜索、标签统计', () => {
  const byTag = K.listKnowledgeBase({ tag: '地缘' });
  assert.equal(byTag.matched, 1);
  assert.ok(byTag.entries[0].title.includes('新加坡'));
  assert.ok(byTag.tags.some((t) => t.tag === '地缘' && t.count === 1));

  const byTagQuery = K.listKnowledgeBase({ query: '地缘' });
  assert.equal(byTagQuery.matched, 1);

  const byNote = K.listKnowledgeBase({ query: '自己写的笔记' });
  assert.equal(byNote.matched, 1);
  assert.equal(byNote.entries[0].hasNote, true);
});

// ---------- 缓存失效 ----------
test('新增收藏文件后自动重新扫描（目录签名变化）', () => {
  assert.equal(K.listKnowledgeBase({}).total, 4);
  fs.writeFileSync(path.join(CLIPS, '20260106-000000-0-新增.json'), JSON.stringify({
    type: 'text-clip', text: '新增的一条关于数据库索引的内容', url: '', title: '数据库索引',
    savedAt: '2026-01-06T00:00:00.000Z'
  }));
  const r = K.listKnowledgeBase({ query: '数据库索引' });
  assert.equal(r.total, 5);
  assert.equal(r.matched, 1);
  const rr = K.refreshKnowledgeBase();
  assert.equal(rr.ok, true);
  assert.equal(rr.total, 5);
});

test('空知识库返回 ok 与空列表', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-kb-empty-'));
  const old = { c: process.env.MB_TEXT_CLIPS_DIR, a: process.env.MB_ANNOTATIONS_DIR, k: process.env.MB_KB_DIR };
  process.env.MB_TEXT_CLIPS_DIR = path.join(emptyRoot, 'c');
  process.env.MB_ANNOTATIONS_DIR = path.join(emptyRoot, 'a');
  process.env.MB_KB_DIR = path.join(emptyRoot, 'k');
  K._internal.resetCache();
  const r = K.listKnowledgeBase({});
  assert.equal(r.ok, true);
  assert.equal(r.total, 0);
  assert.deepEqual(r.entries, []);
  process.env.MB_TEXT_CLIPS_DIR = old.c;
  process.env.MB_ANNOTATIONS_DIR = old.a;
  process.env.MB_KB_DIR = old.k;
  K._internal.resetCache();
});

// ---------- 智能体 RAG 封装 ----------
test('agentSearch 返回结构化结果与可读摘要文本', () => {
  const r = K.agentSearch({ query: '马六甲', limit: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.matched, 1);
  assert.equal(r.results.length, 1);
  const e = r.results[0];
  assert.ok(/^clip:/.test(e.id));
  assert.equal(e.title, '新加坡与马六甲海峡');
  assert.equal(e.kind, '文字收藏');
  assert.ok(e.snippet.includes('马六甲'));
  assert.ok(e.tags.includes('地缘'));
  assert.ok(r.text.includes('马六甲'));
  assert.ok(r.text.includes(e.id));
  assert.ok(r.text.includes('kb_read'));
});

test('agentSearch 支持按标签/类型过滤与空结果提示', () => {
  const byTag = K.agentSearch({ tag: '地缘' });
  assert.equal(byTag.matched, 1);
  const byKind = K.agentSearch({ type: 'highlight' });
  assert.equal(byKind.matched, 1);
  assert.equal(byKind.results[0].kind, '高亮');
  const none = K.agentSearch({ query: '完全不存在的关键词xyz' });
  assert.equal(none.ok, true);
  assert.equal(none.matched, 0);
  assert.deepEqual(none.results, []);
  assert.ok(none.text.includes('没有命中'));
  // 不传 query 列出最近条目（最多 limit 条）
  const recent = K.agentSearch({ limit: 2 });
  assert.equal(recent.ok, true);
  assert.equal(recent.results.length, 2);
});

test('agentRead 返回完整正文、标签与笔记，过长时截断', () => {
  const found = K.agentSearch({ query: '马六甲' });
  const id = found.results[0].id;
  const r = K.agentRead(id);
  assert.equal(r.ok, true);
  assert.ok(r.text.includes('东盟会议'));
  assert.ok(r.tags.includes('地缘'));
  assert.ok(r.note.includes('自己写的笔记'));
  assert.equal(r.truncated, false);
  assert.equal(K.agentRead('missing-id').ok, false);

  // 构造超长收藏，验证读取裁剪
  fs.writeFileSync(path.join(CLIPS, '20260201-000000-0-长文.json'), JSON.stringify({
    type: 'text-clip', text: '长文开头' + '甲乙丙丁'.repeat(5000) + '长文结尾',
    url: '', title: '超长收藏', savedAt: '2026-02-01T00:00:00.000Z'
  }));
  const longList = K.agentSearch({ query: '长文开头' });
  assert.equal(longList.matched, 1);
  const longRead = K.agentRead(longList.results[0].id);
  assert.equal(longRead.ok, true);
  assert.equal(longRead.truncated, true);
  assert.ok(longRead.text.length <= 12100, '截断后长度应受控：' + longRead.text.length);
  assert.ok(longRead.text.includes('已截断'));
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
