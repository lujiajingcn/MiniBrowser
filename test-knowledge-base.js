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
const NOTES = path.join(ROOT, 'Notes');
fs.mkdirSync(CLIPS, { recursive: true });
fs.mkdirSync(ANNOS, { recursive: true });
fs.mkdirSync(NOTES, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_KB_DIR = KB;
process.env.MB_NOTES_DIR = NOTES;

const K = require('./knowledge-base.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}
const asyncTests = [];
function testAsync(name, fn) { asyncTests.push({ name, fn }); }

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
  assert.equal(K.getNotesDir(), NOTES);
});

test('统一汇聚文字收藏与标注条目', () => {
  const r = K.listKnowledgeBase({});
  assert.equal(r.ok, true);
  assert.equal(r.total, 4, '2 条收藏 + 2 条有效标注（空书签被忽略）');
  assert.deepEqual(r.counts, { clip: 2, annotation: 2, note: 0 });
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

test('索引缓存持久化：签名匹配时直接读缓存，源文件变化后失效重建', () => {
  const id = 'clip:20260102-000000-0-RAG notes.json';
  K.listKnowledgeBase({ limit: 100 });
  const cacheFile = path.join(KB, 'index-cache.json');
  assert.ok(fs.existsSync(cacheFile), '构建索引后应写出 index-cache.json');
  const obj = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(obj.version, 2);
  assert.ok(Array.isArray(obj.entries) && obj.entries.length > 0);
  const rec = obj.entries.find((e) => e.id === id);
  const origTitle = rec.title;
  rec.title = '来自持久化缓存的标题';
  fs.writeFileSync(cacheFile, JSON.stringify(obj));
  K._internal.resetCache();
  assert.equal(K.getKnowledgeBaseEntry(id).entry.title, '来自持久化缓存的标题', '无源文件变化时应加载缓存');

  // 源文件变化（mtime 更新）→ 目录签名失配 → 重新解析并覆盖缓存
  const clipFile = path.join(CLIPS, '20260102-000000-0-RAG notes.json');
  const clipObj = JSON.parse(fs.readFileSync(clipFile, 'utf8'));
  clipObj.title = origTitle;
  fs.writeFileSync(clipFile, JSON.stringify(clipObj));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(clipFile, future, future);
  K._internal.resetCache();
  assert.equal(K.getKnowledgeBaseEntry(id).entry.title, origTitle, '签名变化后应重新扫描');
  const obj2 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(obj2.entries.find((e) => e.id === id).title, origTitle, '缓存应被新索引覆盖');
});

test('空知识库返回 ok 与空列表', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-kb-empty-'));
  const old = {
    c: process.env.MB_TEXT_CLIPS_DIR,
    a: process.env.MB_ANNOTATIONS_DIR,
    k: process.env.MB_KB_DIR,
    n: process.env.MB_NOTES_DIR
  };
  process.env.MB_TEXT_CLIPS_DIR = path.join(emptyRoot, 'c');
  process.env.MB_ANNOTATIONS_DIR = path.join(emptyRoot, 'a');
  process.env.MB_KB_DIR = path.join(emptyRoot, 'k');
  process.env.MB_NOTES_DIR = path.join(emptyRoot, 'n');
  K._internal.resetCache();
  const r = K.listKnowledgeBase({});
  assert.equal(r.ok, true);
  assert.equal(r.total, 0);
  assert.deepEqual(r.entries, []);
  process.env.MB_TEXT_CLIPS_DIR = old.c;
  process.env.MB_ANNOTATIONS_DIR = old.a;
  process.env.MB_KB_DIR = old.k;
  process.env.MB_NOTES_DIR = old.n;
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
  assert.equal(e.ref, 'mb-kb://entry/' + encodeURIComponent(e.id));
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
  assert.equal(r.ref, 'mb-kb://entry/' + encodeURIComponent(id));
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

// ---------- 分页 / 排序 ----------
test('分页：offset/hasMore 与排序', () => {
  const all = K.listKnowledgeBase({ limit: 100 });
  assert.equal(all.hasMore, false);
  assert.equal(all.entries.length, all.matched);
  const p1 = K.listKnowledgeBase({ limit: 2, offset: 0 });
  const p2 = K.listKnowledgeBase({ limit: 2, offset: 2 });
  assert.equal(p1.entries.length, 2);
  assert.equal(p1.hasMore, true);
  assert.equal(p2.offset, 2);
  assert.equal(new Set(p1.entries.concat(p2.entries).map((e) => e.id)).size, 4);
  // 最长排序：超长收藏排第一
  const byChars = K.listKnowledgeBase({ sort: 'chars', limit: 3 });
  assert.ok(byChars.entries[0].chars >= byChars.entries[1].chars);
  assert.equal(byChars.entries[0].title, '超长收藏');
  // 最新排序：savedAt 最新的条目在前
  const byTime = K.listKnowledgeBase({ sort: 'time', limit: 5 });
  for (let i = 1; i < byTime.entries.length; i++) {
    const a = Date.parse(byTime.entries[i - 1].savedAt || '') || 0;
    const b = Date.parse(byTime.entries[i].savedAt || '') || 0;
    assert.ok(a >= b, '时间降序');
  }
});

// ---------- 长文分块 ----------
test('splitChunks：长文切块带重叠且覆盖全文', () => {
  const short = K._internal.splitChunks('短文本');
  assert.equal(short.length, 1);
  assert.equal(short[0].text, '短文本');
  const s = 'A'.repeat(9000);
  const chunks = K._internal.splitChunks(s);
  assert.ok(chunks.length >= 3);
  for (let i = 1; i < chunks.length; i++) {
    assert.equal(chunks[i].start, chunks[i - 1].end - 300, '相邻块应重叠 300 字');
  }
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[chunks.length - 1].end, s.length);
  chunks.forEach((c, i) => assert.equal(c.index, i + 1));
});

test('长文检索命中所在块，kb_read 可按块读取', () => {
  const text = '开头标记AAA' + '甲'.repeat(6000) + '目标关键词XYZ' + '乙'.repeat(6000) + '结尾标记ZZZ';
  fs.writeFileSync(path.join(CLIPS, '20260301-000000-0-长篇报告.json'), JSON.stringify({
    type: 'text-clip', text, url: '', title: '长篇报告', savedAt: '2026-03-01T00:00:00.000Z'
  }));
  const list = K.agentSearch({ query: '目标关键词XYZ' });
  assert.equal(list.matched, 1);
  const e = list.results[0];
  assert.equal(e.chunk, 2, '关键词位于第 2 块');
  assert.ok(e.chunkCount >= 3);
  assert.ok(e.snippet.includes('目标关键词XYZ'));
  assert.ok(list.text.includes('第 2/' + e.chunkCount + ' 块'));

  const r2 = K.agentRead(e.id, { chunk: 2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.chunk, 2);
  assert.ok(r2.text.includes('目标关键词XYZ'));
  assert.ok(!r2.text.includes('开头标记AAA'));
  const r1 = K.agentRead(e.id, { chunk: 1 });
  assert.ok(r1.text.includes('开头标记AAA'));
  // 超界块号夹到最后一页
  const rLast = K.agentRead(e.id, { chunk: 999 });
  assert.equal(rLast.chunk, e.chunkCount);
  assert.ok(rLast.text.includes('结尾标记ZZZ'));
  // 不传 chunk：返回开头，过长截断并提示分块
  const full = K.agentRead(e.id);
  assert.equal(full.truncated, true);
  assert.equal(full.chunkCount, e.chunkCount);
  assert.ok(full.text.includes('chunk=1..' + e.chunkCount));
});

// ---------- 删除与元数据清理 ----------
testAsync('removeAnnotationEntry 只移除目标标注并保留同文档其它标注', async () => {
  const bad = K.removeAnnotationEntry('bad-name.json', 'x');
  assert.equal(bad.ok, false);
  const annoFile = '0123456789abcdef01234567.json';
  const id = 'anno:' + annoFile + ':a2';
  K.setKnowledgeBaseMeta({ id, tags: ['待删'], note: '旧笔记' });
  const r = await K.deleteKnowledgeBaseEntries({ ids: [id] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.deleted, [id]);
  const doc = JSON.parse(fs.readFileSync(path.join(ANNOS, annoFile), 'utf8'));
  assert.equal(doc.items.length, 2, 'a2 被移除，a1 与空书签 a3 保留');
  assert.ok(doc.items.some((it) => it.id === 'a1'));
  assert.ok(!doc.items.some((it) => it.id === 'a2'));
  assert.equal(K.listKnowledgeBase({ query: 'RAII' }).matched, 0);
  assert.ok(K.collectEntriesForExport([id]).length === 0);
  const meta = K._internal.loadMeta();
  assert.equal(meta.entries[id], undefined, '删除后应清理对应标签/笔记');
});

testAsync('删除非法/不存在条目如实报错', async () => {
  assert.equal((await K.deleteKnowledgeBaseEntries({ ids: [] })).ok, false);
  const r = await K.deleteKnowledgeBaseEntries({ ids: ['does-not-exist'] });
  assert.equal(r.ok, false);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].error, /不存在/);
});

test('删除源文件后刷新会清理孤儿元数据', () => {
  const name = '20260401-000000-0-将删除.json';
  fs.writeFileSync(path.join(CLIPS, name), JSON.stringify({
    type: 'text-clip', text: '这条很快会被删除', url: '', title: '将删除',
    savedAt: '2026-04-01T00:00:00.000Z'
  }));
  const id = 'clip:' + name;
  K.setKnowledgeBaseMeta({ id, tags: ['临时'], note: 'x' });
  assert.ok(K._internal.loadMeta().entries[id]);
  fs.unlinkSync(path.join(CLIPS, name));
  const rr = K.refreshKnowledgeBase();
  assert.equal(rr.ok, true);
  assert.equal(K._internal.loadMeta().entries[id], undefined, '刷新应清理孤儿元数据');
});

// ---------- 导出 Markdown / 备份对象 ----------
test('Markdown 导出包含标题、来源、标签、正文与笔记', () => {
  const clipId = 'clip:20260101-000000-0-新加坡马六甲.json';
  K.setKnowledgeBaseMeta({ id: clipId, tags: ['地缘', '政治'], note: '复习马六甲海峡' });
  const list = K.collectEntriesForExport([clipId]);
  assert.equal(list.length, 1);
  const md = K.formatKnowledgeBaseMarkdown(list);
  assert.ok(md.includes('# 个人知识库导出'));
  assert.ok(md.includes('## 1. 新加坡与马六甲海峡'));
  assert.ok(md.includes('- 来源：https://example.com/news/1'));
  assert.ok(md.includes('- 标签：#地缘 #政治'));
  assert.ok(md.includes('### 正文'));
  assert.ok(md.includes('马六甲海峡的枢纽地位'));
  assert.ok(md.includes('### 我的笔记'));
  assert.ok(md.includes('复习马六甲海峡'));
});

test('备份对象结构完整（可用于导入恢复）', () => {
  const list = K.collectEntriesForExport(['clip:20260102-000000-0-RAG notes.json']);
  const backup = K.buildBackupObject(list);
  assert.equal(backup.type, 'knowledge-base-backup');
  assert.equal(backup.version, 1);
  assert.ok(Array.isArray(backup.entries));
  assert.equal(backup.entries.length, 1);
  assert.ok(backup.entries[0].text.includes('Retrieval Augmented Generation'));
});

testAsync('importBackupData 把备份还原为文字收藏并恢复标签/笔记', async () => {
  const srcId = 'clip:20260101-000000-0-新加坡马六甲.json';
  K.setKnowledgeBaseMeta({ id: srcId, tags: ['地缘', '政治'], note: '导入测试笔记' });
  const backup = K.buildBackupObject(K.collectEntriesForExport([srcId]));
  const beforeTotal = K.listKnowledgeBase({}).total;
  const r = K.importBackupData(backup);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.imported, 1);
  const after = K.listKnowledgeBase({ query: '马六甲' });
  assert.equal(after.total, beforeTotal + 1);
  // 新导入的条目应带上备份里的标签与笔记
  const importedEntries = after.entries.filter((e) => e.tags.includes('政治') && e.note === '导入测试笔记');
  assert.equal(importedEntries.length, 2, '原条目 + 导入条目都应有标签/笔记');
  // 非法备份对象被拒绝
  assert.equal(K.importBackupData({ type: 'wrong' }).ok, false);
  assert.equal(K.importBackupData(null).ok, false);
});

// ---------- 笔记来源（Notes/） ----------
test('笔记作为第三来源进入知识库：检索、类型过滤、标签只读、agent 可读', () => {
  const N = require('./notes.js');
  const saved = N.saveNote({
    title: '我的读书笔记',
    content: '这是一条用户自己写的笔记，讲的是知识库汇聚。',
    notebook: '读书',
    tags: ['笔记', '测试'],
    source: { url: 'https://example.com/note', title: '来源页', quote: '引用片段' }
  });
  assert.equal(saved.ok, true, saved.error);
  K._internal.resetCache();

  const all = K.listKnowledgeBase({});
  assert.equal(all.counts.note, 1);

  const hit = K.listKnowledgeBase({ query: '用户自己写的笔记' });
  assert.equal(hit.matched, 1);
  const e = hit.entries[0];
  assert.equal(e.type, 'note');
  assert.equal(e.kindLabel, '笔记');
  assert.equal(e.tagsReadOnly, true);
  assert.equal(e.notebook, '读书');
  assert.ok(e.tags.includes('笔记'));

  assert.equal(K.listKnowledgeBase({ type: 'note' }).matched, 1);
  assert.equal(K.listKnowledgeBase({ tag: '笔记' }).matched, 1);

  const kbId = 'note:' + saved.id + '.json';
  const read = K.agentRead(kbId);
  assert.equal(read.ok, true);
  assert.ok(read.text.includes('知识库汇聚'));
  assert.ok(read.tags.includes('笔记'));

  const backup = K.buildBackupObject(K.collectEntriesForExport([kbId]));
  assert.equal(backup.entries[0].type, 'note');
  assert.equal(backup.entries[0].notebook, '读书');
  assert.equal(backup.entries[0].source.url, 'https://example.com/note');

  // 笔记条目在知识库里删除时走回收站；Node 环境没有 shell，只验证不抛错
  fs.rmSync(path.join(NOTES, saved.id + '.json'));
  K._internal.resetCache();
  assert.equal(K.listKnowledgeBase({}).counts.note, 0);
});

// ---------- 批注收口到 Notes/ ----------
test('批注写入 Notes 关联笔记，kb-meta 不再存批注正文', () => {
  const N = require('./notes.js');
  const id = 'clip:20260102-000000-0-RAG notes.json';
  const countNotes = () => fs.readdirSync(NOTES).filter((n) => /^\d{8}-\d{6}-[0-9a-f]{6}\.json$/.test(n)).length;
  const notesBefore = countNotes();
  const res = K.setKnowledgeBaseMeta({ id, tags: ['批注'], note: '批注收口测试：关联笔记正文' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.note, '批注收口测试：关联笔记正文');
  assert.match(String(res.noteId), /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  const notesAfter = countNotes();
  assert.ok(notesAfter === notesBefore || notesAfter === notesBefore + 1, '应在 Notes/ 新建关联笔记');
  const meta = K._internal.loadMeta();
  assert.equal(meta.entries[id].note, '', 'kb-meta 不再保存批注正文');
  assert.equal(meta.entries[id].noteId, res.noteId);
  const noteFile = path.join(NOTES, res.noteId + '.json');
  assert.equal(fs.existsSync(noteFile), true);
  const noteObj = JSON.parse(fs.readFileSync(noteFile, 'utf8'));
  assert.equal(noteObj.notebook, K.KB_NOTE_NOTEBOOK);
  assert.equal(noteObj.notebook, '知识库批注');
  assert.equal(noteObj.content, '批注收口测试：关联笔记正文');
  assert.ok(noteObj.title.startsWith('批注 · '), noteObj.title);
  assert.equal(K.getKnowledgeBaseEntry(id).entry.note, '批注收口测试：关联笔记正文');
  // 批注附件不重复作为独立条目出现在知识库
  assert.equal(K.listKnowledgeBase({}).counts.note, 0);
  // 批注内容可被检索到（通过条目笔记参与打分）
  assert.ok(K.listKnowledgeBase({ query: '批注收口测试' }).matched >= 1);

  // 更新批注：复用同一条关联笔记，不新增文件
  const res2 = K.setKnowledgeBaseMeta({ id, note: '批注第二版' });
  assert.equal(res2.ok, true, res2.error);
  assert.equal(res2.noteId, res.noteId);
  assert.equal(countNotes(), notesAfter);
  assert.equal(JSON.parse(fs.readFileSync(noteFile, 'utf8')).content, '批注第二版');

  // 只改标签：批注保持原值
  const res3 = K.setKnowledgeBaseMeta({ id, tags: ['批注', '档案'] });
  assert.equal(res3.ok, true, res3.error);
  assert.equal(res3.note, '批注第二版');
  assert.equal(res3.noteId, res.noteId);

  // 清空批注：关联笔记正文清空，读回为空
  const res4 = K.setKnowledgeBaseMeta({ id, note: '' });
  assert.equal(res4.ok, true, res4.error);
  assert.equal(res4.note, '');
  assert.equal(K.getKnowledgeBaseEntry(id).entry.note, '');
  assert.equal(JSON.parse(fs.readFileSync(noteFile, 'utf8')).content, '');
  void N;
});

test('历史 kb-meta.note 迁移为 Notes 关联笔记，保留 .bak 且幂等', () => {
  const N = require('./notes.js');
  const id = 'clip:20260102-000000-0-RAG notes.json';
  const metaFile = path.join(KB, 'meta.json');
  const countNotes = () => fs.readdirSync(NOTES).filter((n) => /^\d{8}-\d{6}-[0-9a-f]{6}\.json$/.test(n)).length;
  // 手工构造旧结构：批注正文直接存在 kb-meta，没有 noteId
  const disk = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  disk.entries[id] = { tags: ['旧标签'], note: '历史批注正文' };
  fs.writeFileSync(metaFile, JSON.stringify(disk, null, 2));
  const before = countNotes();
  assert.equal(K.getKnowledgeBaseEntry(id).entry.note, '历史批注正文', '迁移前仍能读到历史批注');

  const m = K.migrateLegacyMetaNotes();
  assert.equal(m.ok, true, m.error);
  assert.ok(m.moved >= 1, JSON.stringify(m));
  assert.equal(countNotes(), before + 1, '迁移应新建关联笔记');
  const after = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.equal(after.entries[id].note, '', '迁移后旧字段清空');
  assert.match(String(after.entries[id].noteId), /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.ok(fs.existsSync(metaFile + '.bak'), '迁移前应保留 meta.json.bak');
  assert.equal(K.getKnowledgeBaseEntry(id).entry.note, '历史批注正文', '迁移后仍读到同一批注');
  assert.deepEqual(K._internal.loadMeta().entries[id].tags, ['旧标签']);
  const note = N.getNote(after.entries[id].noteId);
  assert.equal(note.ok, true);
  assert.equal(note.note.content, '历史批注正文');
  assert.equal(note.note.notebook, '知识库批注');
  assert.ok(note.note.title.startsWith('批注 · '));

  // 幂等：再次迁移无动作、不新增文件
  const again = K.migrateLegacyMetaNotes();
  assert.equal(again.ok, true);
  assert.equal(again.moved, 0);
  assert.equal(countNotes(), before + 1);
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.fn();
      passed += 1;
      console.log('  ok - ' + t.name);
    } catch (e) {
      console.error('  FAIL - ' + t.name + ': ' + e.stack);
      process.exitCode = 1;
    }
  }
  console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
})();
