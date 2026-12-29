'use strict';

/**
 * 笔记模块纯逻辑单测（Node 直接跑，不需要 Electron）。
 * 用临时目录验证：新建/更新、检索、笔记本与标签过滤、ID 校验、导出 Markdown。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-notes-test-'));
process.env.MB_NOTES_DIR = ROOT;

const N = require('./notes.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('notes.js 单元测试');

let firstId = '';

test('新建笔记：生成合法 ID 与文件', () => {
  const r = N.saveNote({
    title: '马六甲海峡读书笔记',
    content: '# 马六甲海峡\n\n海峡是东南亚航运枢纽。\n\n- 航运\n- 枢纽',
    notebook: '读书',
    tags: ['#地理', '地理', ' 航运 '],
    source: { url: 'https://example.com/news/1', title: '新闻', quote: '海峡航运关系重大' }
  });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.match(r.id, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  firstId = r.id;
  assert.ok(fs.existsSync(path.join(ROOT, r.id + '.json')));
  assert.deepEqual(r.note.tags, ['地理', '航运']);
  assert.equal(r.note.notebook, '读书');
  assert.equal(r.note.source.url, 'https://example.com/news/1');
});

test('标题为空时用正文首行兜底', () => {
  const r = N.saveNote({ content: '## 标题在正文里\n\n正文内容' });
  assert.equal(r.ok, true);
  assert.equal(r.note.title, '标题在正文里');
  assert.equal(r.note.notebook, N.DEFAULT_NOTEBOOK);
});

test('空笔记被拒绝', () => {
  const r = N.saveNote({ title: '  ', content: '   ' });
  assert.equal(r.ok, false);
  assert.match(r.error, /为空/);
});

test('更新笔记：保留 createdAt，刷新 updatedAt，改内容', () => {
  const before = N.getNote(firstId).note;
  const r = N.saveNote({
    id: firstId,
    title: '马六甲海峡（修订）',
    content: '修订后的正文',
    notebook: '读书',
    tags: ['地理'],
    // 更新是整条覆盖语义：未传的字段会被清空，UI 必须回传完整笔记
    source: before.source
  });
  assert.equal(r.ok, true);
  assert.equal(r.created, false);
  assert.equal(r.note.createdAt, before.createdAt);
  assert.equal(r.note.title, '马六甲海峡（修订）');
  assert.equal(N.getNote(firstId).note.content, '修订后的正文');
});

test('更新不存在的笔记报错', () => {
  const r = N.saveNote({ id: '20260101-000000-ffffff', content: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不存在/);
});

test('非法 ID 一律拒绝', () => {
  assert.equal(N.isSafeNoteId('../../etc/passwd'), false);
  assert.equal(N.isSafeNoteId('20260101-000000-abc'), false);
  assert.equal(N.getNote('../notes').ok, false);
  assert.equal(N.saveNote({ id: '../evil', content: 'x' }).ok, false);
});

test('列表：摘要不含完整正文，含预览与计数', () => {
  const r = N.listNotes({});
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
  assert.equal(r.notes.length, 2);
  for (const n of r.notes) {
    assert.equal(typeof n.preview, 'string');
    assert.equal(n.content, undefined);
  }
  assert.ok(r.notebooks.some((nb) => nb.name === '读书' && nb.count === 1));
  assert.ok(r.tags.some((t) => t.tag === '地理'));
});

test('检索：多关键词 AND，命中片段围绕关键词', () => {
  const hit = N.listNotes({ query: '海峡 航运' });
  assert.equal(hit.matched, 0, '修订后正文已不含关键词');
  const r = N.listNotes({ query: '修订' });
  assert.equal(r.matched, 1);
  assert.equal(r.notes[0].id, firstId);
  assert.match(r.notes[0].preview, /修订/);
});

test('按笔记本与标签过滤', () => {
  assert.equal(N.listNotes({ notebook: '读书' }).matched, 1);
  assert.equal(N.listNotes({ notebook: '不存在的笔记本' }).matched, 0);
  assert.equal(N.listNotes({ tag: '#地理' }).matched, 1);
  assert.equal(N.listNotes({ tag: '航运' }).matched, 0);
});

test('正文超长被截断到上限', () => {
  const r = N.saveNote({ title: '超长', content: 'x'.repeat(N.MAX_CONTENT_LEN + 500) });
  assert.equal(r.ok, true);
  assert.equal(r.note.content.length, N.MAX_CONTENT_LEN);
});

test('来源字段：非 http 链接被丢弃', () => {
  const r = N.saveNote({ title: '来源校验', content: '正文', source: { url: 'javascript:alert(1)', docKey: 'file:///C:/a.pdf' } });
  assert.equal(r.note.source.url, '');
  assert.equal(r.note.source.docKey, 'file:///C:/a.pdf');
});

test('导出 Markdown：frontmatter + 标题 + 引用块', () => {
  const note = N.getNote(firstId).note;
  const md = N.formatNoteMarkdown(note);
  assert.match(md, /^---\ntitle: "马六甲海峡（修订）"/);
  assert.match(md, /notebook: "读书"/);
  assert.match(md, /tags: \["地理"\]/);
  assert.match(md, /# 马六甲海峡（修订）/);
  assert.match(md, /> 海峡航运关系重大/);
});

test('导出多条：按顺序拼接', () => {
  const all = N.scanNotes();
  const md = N.formatNotesMarkdown(all);
  assert.equal(md.split('---').length, all.length * 2 + 1);
});

test('更新是整条覆盖：未传 source 时来源被清空', () => {
  const created = N.saveNote({ title: '覆盖语义', content: '正文', source: { url: 'https://example.com/a' } });
  const updated = N.saveNote({ id: created.id, title: '覆盖语义', content: '正文2' });
  assert.equal(updated.note.source.url, '');
});

const asyncTests = [];
asyncTests.push(async () => {
  const r = await N.deleteNotes({ ids: [firstId, '../evil'] });
  assert.equal(r.ok, false);
  assert.equal(r.failed.length, 2);
  assert.match(r.failed[0].error, /回收站|不存在/);
  assert.match(r.failed[1].error, /无效/);
});

(async () => {
  for (const fn of asyncTests) {
    try { await fn(); passed++; console.log('  ok - 删除：非法 ID 被拒绝、缺少回收站时逐条失败'); }
    catch (e) { console.error('  FAIL - 删除: ' + e.stack); process.exitCode = 1; }
  }
  console.log('通过 ' + passed + ' 项');
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ }
})();
