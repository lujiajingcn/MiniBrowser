'use strict';

const assert = require('node:assert/strict');
const core = require('./video-subtitle-core.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    failed++;
    console.error('  FAIL ' + name + ' — ' + (e && e.message));
  }
}

test('extOf / isSubtitleUrl：识别字幕扩展名', function () {
  assert.equal(core.extOf('https://a.com/s.vtt'), 'vtt');
  assert.equal(core.extOf('https://a.com/s.srt?token=1'), 'srt');
  assert.equal(core.isSubtitleUrl('https://a.com/s.ass'), true);
  assert.equal(core.isSubtitleUrl('https://a.com/v.mp4'), false);
  assert.equal(core.isSubtitleUrl('file:///tmp/a.vtt'), false);
  assert.equal(core.isSubtitleUrl(''), false);
});

test('normalizeTrack：补全扩展名并清洗字段', function () {
  const t = core.normalizeTrack({ url: 'https://a.com/s.vtt', srclang: 'ZH-CN', label: '中文' });
  assert.equal(t.ext, 'vtt');
  assert.equal(t.lang, 'zh-cn');
  assert.equal(core.normalizeTrack({ url: 'https://a.com/v.mp4' }), null);
  assert.equal(core.normalizeTrack(null), null);
});

test('pickBest：优先中文，其次常见格式', function () {
  const best = core.pickBest([
    { url: 'https://a.com/en.vtt', lang: 'en' },
    { url: 'https://a.com/zh.srt', lang: 'zh-cn' },
    { url: 'https://a.com/zh2.ass', lang: 'zh-cn' }
  ]);
  assert.equal(best.url, 'https://a.com/zh.srt');
});

test('pickBest：没有候选时返回 null，非法项被跳过', function () {
  assert.equal(core.pickBest([]), null);
  assert.equal(core.pickBest([{ url: 'https://a.com/v.mp4' }, null]), null);
});

test('fileNameFor：清洗非法字符并带上语言与扩展名', function () {
  const name = core.fileNameFor('第 1 集: 标题/测试?', { url: 'https://a.com/s.vtt', lang: 'zh-cn' });
  assert.ok(!/[\\/:*?"<>|]/.test(name));
  assert.ok(name.endsWith('.zh-cn.vtt'));
  assert.equal(core.fileNameFor('', { url: 'https://a.com/s.srt' }), 'subtitle.srt');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
