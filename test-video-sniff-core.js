'use strict';

// 纯 Node 单元测试：网络层媒体嗅探的判定逻辑（不依赖 electron，秒级、稳定）。
// 运行：node test-video-sniff-core.js

const core = require('./video-sniff-core');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS  ' + name);
  } else {
    fail++;
    console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
  }
}
function eq(name, got, want) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  ok(name, g === w, 'got=' + g + ' want=' + w);
}

console.log('[1] extOf');
eq('带查询串', core.extOf('https://x.com/a/b.mp4?token=1&x=2'), 'mp4');
eq('带片段', core.extOf('https://x.com/a/b.m3u8#t=10'), 'm3u8');
eq('无扩展名', core.extOf('https://x.com/media/play'), '');
eq('路径含点但结尾无扩展名', core.extOf('https://x.com/v1.2/media'), '');
eq('大写归一', core.extOf('https://x.com/A.MP4'), 'mp4');

console.log('[2] classifyMedia —— 扩展名优先');
eq('m3u8 -> hls', core.classifyMedia('https://x.com/a.m3u8', ''), 'hls');
eq('mpd -> dash', core.classifyMedia('https://x.com/a.mpd', ''), 'dash');
eq('mp4 -> mp4', core.classifyMedia('https://x.com/a.mp4', ''), 'mp4');
eq('webm -> webm', core.classifyMedia('https://x.com/a.webm', ''), 'webm');
eq('m4a -> audio', core.classifyMedia('https://x.com/a.m4a', ''), 'audio');
// 分片扩展名必须被排除：抓到清单就够了，收分片只会塞满候选列表
eq('.ts 分片被排除', core.classifyMedia('https://x.com/seg1.ts', 'video/mp2t'), null);
eq('.m4s 分片被排除', core.classifyMedia('https://x.com/seg1.m4s', 'video/mp4'), null);
eq('图片被排除', core.classifyMedia('https://x.com/poster.jpg', 'image/jpeg'), null);
eq('字幕被排除', core.classifyMedia('https://x.com/sub.vtt', 'text/vtt'), null);
eq('非 http(s) 被排除', core.classifyMedia('blob:https://x.com/abc', ''), null);
eq('data: 被排除', core.classifyMedia('data:video/mp4;base64,AAA', ''), null);
eq('空地址', core.classifyMedia('', ''), null);

console.log('[3] classifyMedia —— 无扩展名时看 Content-Type');
eq('无扩展名 + video/mp4', core.classifyMedia('https://x.com/media/play', 'video/mp4'), 'mp4');
eq('无扩展名 + apple mpegurl', core.classifyMedia('https://x.com/api/stream', 'application/vnd.apple.mpegurl'), 'hls');
eq('无扩展名 + x-mpegurl', core.classifyMedia('https://x.com/api/stream', 'application/x-mpegurl'), 'hls');
eq('无扩展名 + dash+xml', core.classifyMedia('https://x.com/api/manifest', 'application/dash+xml'), 'dash');
eq('无扩展名 + audio/mpeg', core.classifyMedia('https://x.com/api/song', 'audio/mpeg'), 'audio');
eq('无扩展名 + video/webm', core.classifyMedia('https://x.com/api/v', 'video/webm'), 'webm');
// 关键防误报：接口返回的 JSON / HTML 不能当成媒体
eq('JSON 接口被排除', core.classifyMedia('https://x.com/api/list', 'application/json'), null);
eq('HTML 错误页被排除', core.classifyMedia('https://x.com/a', 'text/html'), null);
eq('无扩展名且无 Content-Type', core.classifyMedia('https://x.com/media/play', ''), null);

console.log('[4] contentTypeOf / headerValue（Electron 的数组形式与对象形式都要支持）');
eq('数组形式', core.contentTypeOf([{ name: 'Content-Type', value: 'video/mp4; codecs=avc1' }]), 'video/mp4');
eq('对象形式', core.contentTypeOf({ 'content-type': 'application/dash+xml' }), 'application/dash+xml');
eq('对象数组值', core.contentTypeOf({ 'Content-Type': ['video/webm'] }), 'video/webm');
eq('缺失', core.contentTypeOf({}), '');
eq('null', core.contentTypeOf(null), '');
eq('取 UA（数组）', core.headerValue([{ name: 'User-Agent', value: 'MB/1' }], 'user-agent'), 'MB/1');
eq('取 Referer（对象）', core.headerValue({ Referer: 'https://x.com/' }, 'referer'), 'https://x.com/');
eq('取不到返回空', core.headerValue({}, 'cookie'), '');

console.log('[5] shouldSniff —— 资源类型与方法过滤');
ok('media 类型要抓', core.shouldSniff({ url: 'https://x.com/a.mp4', resourceType: 'media', method: 'GET' }));
ok('xhr 要抓（hls.js 走 XHR）', core.shouldSniff({ url: 'https://x.com/a.m3u8', resourceType: 'xhr', method: 'GET' }));
ok('fetch 要抓', core.shouldSniff({ url: 'https://x.com/a.m3u8', resourceType: 'fetch', method: 'GET' }));
ok('mainFrame 不抓', !core.shouldSniff({ url: 'https://x.com/a.mp4', resourceType: 'mainFrame', method: 'GET' }));
ok('script 不抓', !core.shouldSniff({ url: 'https://x.com/a.js', resourceType: 'script', method: 'GET' }));
ok('image 不抓', !core.shouldSniff({ url: 'https://x.com/a.png', resourceType: 'image', method: 'GET' }));
ok('POST 不抓', !core.shouldSniff({ url: 'https://x.com/a.mp4', resourceType: 'xhr', method: 'POST' }));
ok('blob 不抓', !core.shouldSniff({ url: 'blob:https://x.com/a', resourceType: 'media', method: 'GET' }));
ok('空 details', !core.shouldSniff(null));

console.log('[6] buildCandidate');
const cand = core.buildCandidate(
  {
    url: 'https://cdn.x.com/v/seg.m3u8?token=abc',
    resourceType: 'xhr',
    method: 'GET',
    referrer: 'https://site.com/watch',
    requestHeaders: [{ name: 'User-Agent', value: 'MB-UA/9' }]
  },
  { contentType: 'application/vnd.apple.mpegurl', contentLength: 2048 }
);
eq('kind', cand.kind, 'hls');
eq('referer 取自 details.referrer', cand.referer, 'https://site.com/watch');
eq('ua 取自请求头', cand.ua, 'MB-UA/9');
eq('contentLength', cand.contentLength, 2048);
eq('method', cand.method, 'GET');
eq('非媒体返回 null',
  core.buildCandidate({ url: 'https://x.com/a.js', resourceType: 'script', method: 'GET' }, {}), null);
// referrer 缺失时退回请求头
const cand2 = core.buildCandidate(
  {
    url: 'https://x.com/a.mp4',
    resourceType: 'media',
    method: 'GET',
    requestHeaders: [{ name: 'Referer', value: 'https://site.com/p' }]
  },
  {}
);
eq('referrer 缺失时退回请求头', cand2.referer, 'https://site.com/p');

// ---- 原请求头复现（真机 missav.ws 403 的根因：候选里此前根本没存头）----
console.log('[6b] pickRequestHeaders —— 下载时要原样复现的头');
const realHeaders = [
  { name: 'Referer', value: 'https://missav.ws/en/fc2-ppv-4744291' },
  { name: 'Origin', value: 'https://missav.ws' },
  { name: 'Cookie', value: 'a=1; b=2' },
  { name: 'Accept', value: '*/*' },
  { name: 'Accept-Language', value: 'zh-CN,zh;q=0.9' },
  { name: 'Sec-Fetch-Mode', value: 'cors' },
  { name: 'Sec-Fetch-Site', value: 'cross-site' },
  { name: 'X-Custom-Token', value: 'tok' },
  { name: 'Authorization', value: 'Bearer x' },
  // 以下必须被丢弃
  { name: 'Range', value: 'bytes=0-100' },
  { name: 'If-None-Match', value: 'W/"x"' },
  { name: 'Accept-Encoding', value: 'gzip, deflate' },
  { name: 'User-Agent', value: 'MB-UA/9' }
];
const picked = core.pickRequestHeaders(realHeaders);
const names = picked.map((h) => h.name.toLowerCase());
ok('保留 Referer', names.indexOf('referer') >= 0);
ok('保留 Origin', names.indexOf('origin') >= 0);
ok('保留 Cookie', names.indexOf('cookie') >= 0);
ok('保留 sec-fetch-*', names.indexOf('sec-fetch-mode') >= 0 && names.indexOf('sec-fetch-site') >= 0);
ok('保留 accept / accept-language', names.indexOf('accept') >= 0 && names.indexOf('accept-language') >= 0);
ok('保留 x-* 与 authorization', names.indexOf('x-custom-token') >= 0 && names.indexOf('authorization') >= 0);
ok('丢弃 Range', names.indexOf('range') < 0);
ok('丢弃 If-None-Match', names.indexOf('if-none-match') < 0);
ok('丢弃 Accept-Encoding', names.indexOf('accept-encoding') < 0);
ok('值原样保留（含路径的完整 Referer）',
  picked.find((h) => h.name.toLowerCase() === 'referer').value === 'https://missav.ws/en/fc2-ppv-4744291');
ok('对象形态也支持', core.pickRequestHeaders({ Referer: 'https://x/p', Range: 'bytes=0-1' }).length === 1);
ok('空输入返回空数组', core.pickRequestHeaders(null).length === 0 && core.pickRequestHeaders([]).length === 0);
ok('换行被剔除', core.pickRequestHeaders([{ name: 'X-A', value: 'a\r\nX-B: b' }])[0].value === 'a X-B: b');
ok('buildCandidate 存下 headers',
  core.buildCandidate(
    { url: 'https://c.surrit.com/x/playlist.m3u8', resourceType: 'xhr', method: 'GET', requestHeaders: realHeaders },
    {}
  ).headers.length === picked.length);

console.log('[7] mergeCandidate —— 后到的响应头补全旧记录');
const old = { url: 'u', kind: 'other', contentType: '', contentLength: 0, referer: 'r', ua: 'UA', method: 'GET', headers: [{ name: 'Referer', value: 'r' }] };
const fresh = { url: 'u', kind: 'other', contentType: 'video/mp4', contentLength: 999, referer: '', ua: '', method: 'GET', headers: [] };
const merged = core.mergeCandidate(old, fresh);
eq('补上 Content-Type', merged.contentType, 'video/mp4');
eq('补上长度', merged.contentLength, 999);
eq('空值不覆盖已有 referer', merged.referer, 'r');
eq('空值不覆盖已有 ua', merged.ua, 'UA');
eq('空数组不覆盖已有 headers', merged.headers.length, 1);
eq('旧记录不存在时整体采用新记录', core.mergeCandidate(null, fresh).contentType, 'video/mp4');

console.log('[8] 容量上限');
ok('未满', !core.isFull(0));
ok('差一个', !core.isFull(core.MAX_CANDIDATES_PER_CONTENTS - 1));
ok('已满', core.isFull(core.MAX_CANDIDATES_PER_CONTENTS));
ok('超出也判满', core.isFull(core.MAX_CANDIDATES_PER_CONTENTS + 10));

console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail === 0 ? 0 : 1);
