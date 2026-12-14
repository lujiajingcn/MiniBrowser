'use strict';
/** 本地文件筛选单测：node test-local-file.js */
const assert = require('node:assert');
const {
  classifyFile, extensionOf, OPEN_FILTERS,
  TAB_EXTENSIONS, rejectionMessage
} = require('./local-file');

const tabCases = [
  ['报告.pdf', 'pdf'], ['报告.PDF', 'pdf'],
  ['page.html', 'html'], ['page.htm', 'htm'], ['archive.mhtml', 'mhtml'],
  ['notes.txt', 'txt'], ['readme.md', 'md'], ['data.json', 'json'], ['feed.xml', 'xml'],
  ['pic.png', 'png'], ['pic.JPG', 'jpg'], ['pic.webp', 'webp'], ['icon.svg', 'svg'],
  ['song.mp3', 'mp3'], ['movie.mp4', 'mp4'], ['clip.webm', 'webm'],
  ['C:\\目录 with space\\中国的官办经济.pdf', 'pdf'],
  // 2026-12-14 实测新增：tsv 可内联；aac 反例见 rejectedCases
  ['config.yaml', 'yaml'], ['config.yml', 'yml'], ['cargo.toml', 'toml'],
  ['app.ini', 'ini'], ['nginx.conf', 'conf'], ['app.cfg', 'cfg'], ['app.env', 'env'],
  ['app.properties', 'properties'], ['q.sql', 'sql'], ['readme.rst', 'rst'],
  ['paper.tex', 'tex'], ['data.jsonl', 'jsonl'], ['data.ndjson', 'ndjson'],
  ['sub.srt', 'srt'], ['sub.vtt', 'vtt'], ['site.css', 'css'], ['app.js', 'js'],
  ['main.ts', 'ts'], ['main.py', 'py'], ['run.sh', 'sh'], ['a.c', 'c'], ['a.cpp', 'cpp'],
  ['A.java', 'java'], ['main.go', 'go'], ['main.rs', 'rs'], ['Main.kt', 'kt'],
  ['index.php', 'php'], ['main.rb', 'rb'], ['init.lua', 'lua'], ['table.tsv', 'tsv'],
  ['anim.apng', 'apng'], ['pic.jfif', 'jfif'], ['pic.pjpeg', 'pjpeg'], ['pic.pjp', 'pjp']
];
for (const [name, ext] of tabCases) {
  const r = classifyFile(name);
  assert.strictEqual(r.mode, 'tab', name + ' 应允许内嵌打开');
  assert.strictEqual(r.ext, ext, name + ' 扩展名应为 ' + ext);
}

const rejectedCases = [
  ['合同.docx', 'office'], ['表格.xlsx', 'office'], ['幻灯片.ppt', 'office'],
  ['book.epub', 'ebook'], ['novel.mobi', 'ebook'],
  ['压缩包.zip', 'archive'], ['安装包.7z', 'archive'],
  ['数据.csv', 'data'], ['音轨.aac', 'other'], ['unknown.xyz', 'other'], ['无扩展名', 'other']
];
for (const [name, kind] of rejectedCases) {
  const r = classifyFile(name);
  assert.strictEqual(r.mode, 'rejected', name + ' 应被拒绝');
  assert.strictEqual(r.kind, kind, name + ' 类型应为 ' + kind);
  assert.match(rejectionMessage(r), /无法在浏览器标签内打开/, name + ' 应有拒绝提示');
}

assert.strictEqual(extensionOf('a.b.c.pdf'), 'pdf');
assert.strictEqual(extensionOf('/x/y/.hidden'), '');
assert.strictEqual(extensionOf('C:\\x\\name.'), '');

// 关键：文件框里出现的每个扩展名都必须能内嵌，且不得提供「所有文件」逃生口。
const filterExts = new Set();
for (const g of OPEN_FILTERS) {
  for (const ext of g.extensions) {
    assert.notStrictEqual(ext, '*', '不允许「所有文件」过滤器');
    assert.ok(TAB_EXTENSIONS.has(ext), '过滤器含不可内嵌扩展名: ' + ext);
    filterExts.add(ext);
  }
}
assert.ok(!filterExts.has('csv'), 'csv 不应出现在过滤器里');
assert.ok(!filterExts.has('aac'), 'aac 实测触发下载，不应出现在过滤器里');
assert.ok(filterExts.has('tsv'), 'tsv 实测可内联，应出现在过滤器里');
assert.ok(!OPEN_FILTERS.some((f) => /Office|电子书|压缩包/.test(f.name)), '不允许非内嵌类型分组');
assert.ok(OPEN_FILTERS.some((f) => f.name.includes('PDF')), '应有 PDF 分组');

console.log('[local-file] ✅ ' + (tabCases.length + rejectedCases.length) +
  ' 条分类断言 + ' + filterExts.size + ' 个过滤器扩展名全部通过');
