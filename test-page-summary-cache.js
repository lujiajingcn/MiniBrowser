'use strict';

/**
 * page-summary-cache.js 单元测试（Node 直接跑，不需要 Electron）。
 *
 * 重点：
 *  - URL 规范化（只接 http/https、去 hash、非法返回空）；
 *  - 正文哈希：相同内容稳定、内容变化即不同；
 *  - 缓存命中/未命中/正文变化后过期(stale)/损坏文件按未命中处理；
 *  - 原子写落盘、按上限删除最旧条目、remove 幂等。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('./page-summary-cache.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-page-summary-cache-'));
const DIR = path.join(ROOT, 'cache');

const pending = [];
let passed = 0;
function test(name, fn) {
  pending.push({ name, fn });
}

test('URL 规范化：只接受 http/https，去掉 hash，非法返回空', () => {
  assert.equal(C.normalizePageUrl('https://example.com/a?b=1#sec'), 'https://example.com/a?b=1');
  assert.equal(C.normalizePageUrl('http://example.com'), 'http://example.com/');
  assert.equal(C.normalizePageUrl('https://example.com/a#x'), C.normalizePageUrl('https://example.com/a'));
  assert.equal(C.normalizePageUrl('file:///C:/a.html'), '');
  assert.equal(C.normalizePageUrl('javascript:alert(1)'), '');
  assert.equal(C.normalizePageUrl('about:blank'), '');
  assert.equal(C.normalizePageUrl(''), '');
  assert.equal(C.normalizePageUrl(null), '');
  assert.equal(C.normalizePageUrl('not a url'), '');
});

test('正文哈希：同内容稳定、不同内容不同', () => {
  const h1 = C.textHash('正文一');
  assert.equal(h1.length, 24);
  assert.match(h1, /^[0-9a-f]{24}$/);
  assert.equal(C.textHash('正文一'), h1);
  assert.notEqual(C.textHash('正文二'), h1);
  assert.notEqual(C.textHash(''), h1);
});

test('文件名：按 URL 哈希，同一 URL 稳定且不包含原文', () => {
  const u = 'https://example.com/secret-path?token=123';
  const n = C.fileName(u);
  assert.match(n, /^[0-9a-f]{24}\.json$/);
  assert.equal(n.indexOf('secret-path'), -1);
  assert.equal(C.fileName(u), n);
  assert.notEqual(C.fileName('https://example.com/other'), n);
  assert.equal(C.cacheFile(DIR, u), path.join(path.resolve(DIR), n));
  assert.throws(() => C.cacheFile(DIR, 'javascript:1'));
  assert.throws(() => C.cacheFile('', u));
});

test('保存后读取命中；正文哈希不一致视为过期', () => {
  const url = 'https://example.com/article';
  const h1 = C.textHash('页面正文第一版');
  const w = C.save(DIR, url, { title: '示例文章', textHash: h1, summary: '这是摘要。', truncated: false });
  assert.equal(w.ok, true, w.error);
  const hit = C.load(DIR, url, h1);
  assert.equal(hit.ok, true);
  assert.ok(hit.record, '应命中缓存');
  assert.equal(hit.record.summary, '这是摘要。');
  assert.equal(hit.record.title, '示例文章');
  assert.equal(hit.record.textHash, h1);
  assert.equal(hit.record.truncated, false);

  // 正文变了：同一 URL 但哈希不一致 → 未命中并标记 stale
  const h2 = C.textHash('页面正文第二版');
  const stale = C.load(DIR, url, h2);
  assert.equal(stale.ok, true);
  assert.equal(stale.record, null);
  assert.equal(stale.stale, true);

  // 不传哈希：只看 URL，仍可命中
  const bare = C.load(DIR, url, '');
  assert.ok(bare.record && bare.record.summary === '这是摘要。');

  // 未保存过的 URL：未命中且不报 stale
  const miss = C.load(DIR, 'https://example.com/none', h1);
  assert.equal(miss.ok, true);
  assert.equal(miss.record, null);
  assert.equal(miss.stale, undefined);
});

test('覆盖写更新摘要与时间戳', () => {
  const url = 'https://example.com/overwrite';
  const before = C.save(DIR, url, { textHash: C.textHash('a'), summary: '旧摘要' });
  assert.equal(before.ok, true);
  const w = C.save(DIR, url, { textHash: C.textHash('b'), summary: '新摘要', truncated: true });
  assert.equal(w.ok, true);
  const hit = C.load(DIR, url, C.textHash('b'));
  assert.equal(hit.record.summary, '新摘要');
  assert.equal(hit.record.truncated, true);
  assert.ok(hit.record.updatedAt, '应有更新时间');
  // 旧哈希不再命中
  assert.equal(C.load(DIR, url, C.textHash('a')).record, null);
});

test('损坏或结构不合法（非 http URL）的缓存按未命中处理', () => {
  const url = 'https://example.com/broken';
  const file = C.cacheFile(DIR, url);
  fs.writeFileSync(file, '{not json', 'utf8');
  const hit = C.load(DIR, url, '');
  assert.equal(hit.ok, true);
  assert.equal(hit.record, null);

  fs.writeFileSync(file, JSON.stringify({ type: 'page-summary', url: 'file:///C:/a.html', summary: 'x' }), 'utf8');
  assert.equal(C.load(DIR, url, '').record, null);

  fs.writeFileSync(file, JSON.stringify({ type: 'page-summary', url, summary: '   ' }), 'utf8');
  assert.equal(C.load(DIR, url, '').record, null);

  fs.writeFileSync(file, JSON.stringify({ type: 'other', url, summary: 'x' }), 'utf8');
  assert.equal(C.load(DIR, url, '').record, null);
});

test('非法输入：空摘要/非法 URL/缺目录拒绝写入；非法 URL 读取不抛错', () => {
  assert.equal(C.save(DIR, 'https://example.com/empty', { summary: '' }).ok, false);
  assert.equal(C.save(DIR, 'https://example.com/empty', { summary: '   ' }).ok, false);
  assert.equal(C.save(DIR, 'file:///C:/a.html', { summary: 'x' }).ok, false);
  assert.equal(C.save('', 'https://example.com/a', { summary: 'x' }).ok, false);
  assert.equal(C.load(DIR, 'file:///C:/a.html', 'x').ok, true);
  assert.equal(C.load(DIR, 'file:///C:/a.html', 'x').record, null);
  assert.equal(C.load('', 'https://example.com/a', 'x').record, null);
});

test('超过上限时按修改时间清理最旧缓存，非缓存文件不动', () => {
  const d = path.join(ROOT, 'prune');
  fs.mkdirSync(d, { recursive: true });
  const keepOther = path.join(d, 'notes.txt');
  fs.writeFileSync(keepOther, 'x', 'utf8');
  const total = C.MAX_ENTRIES;
  const saved = [];
  for (let i = 0; i < total; i++) {
    const url = 'https://example.com/p/' + i;
    const r = C.save(d, url, { textHash: C.textHash('t' + i), summary: '摘要 ' + i });
    assert.equal(r.ok, true, r.error);
    saved.push({ url, file: r.file });
  }
  // 把前 4 个的 mtime 调旧，确保「最旧」就是它们
  const oldAt = new Date(Date.now() - 3600 * 1000);
  for (let i = 0; i < 4; i++) fs.utimesSync(saved[i].file, oldAt, oldAt);
  // 再写 4 条（每次写都会触发清理，逐条挤出最旧的）
  for (let i = 0; i < 4; i++) {
    const extra = C.save(d, 'https://example.com/p/extra-' + i, { summary: '额外 ' + i });
    assert.equal(extra.ok, true, extra.error);
  }
  const files = fs.readdirSync(d).filter((n) => /^[0-9a-f]{24}\.json$/.test(n));
  assert.equal(files.length, C.MAX_ENTRIES, '应保留 MAX_ENTRIES 份缓存');
  for (let i = 0; i < 4; i++) {
    assert.equal(fs.existsSync(saved[i].file), false, '最旧缓存应被清理：' + i);
  }
  assert.ok(fs.existsSync(keepOther), '非缓存文件不能动');
});

test('remove：删除后不再命中，重复删除仍返回 ok', () => {
  const url = 'https://example.com/removable';
  const w = C.save(DIR, url, { summary: '要删的' });
  assert.equal(w.ok, true);
  assert.ok(C.load(DIR, url, '').record);
  assert.equal(C.remove(DIR, url).ok, true);
  assert.equal(C.load(DIR, url, '').record, null);
  assert.equal(C.remove(DIR, url).ok, true);
  assert.equal(C.remove(DIR, 'bad-url').ok, false);
});

(async () => {
  for (const t of pending) {
    try {
      await t.fn();
      passed += 1;
      console.log('  ok - ' + t.name);
    } catch (e) {
      console.error('  FAIL - ' + t.name + ': ' + ((e && e.stack) || e));
      process.exitCode = 1;
    }
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  if (process.exitCode) console.error('有失败项');
  else console.log('全部通过：' + passed + ' 项');
})();
