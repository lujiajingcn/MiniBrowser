'use strict';

// 纯 Node 单元测试：m3u8 / MPD 清单解析（不依赖 electron，秒级、稳定）。
// 运行：node test-video-manifest.js

const m = require('./video-manifest');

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

console.log('[1] parseAttrs（带引号且内含逗号）');
eq('普通键值', m.parseAttrs('BANDWIDTH=1234,RESOLUTION=1920x1080'), {
  BANDWIDTH: '1234',
  RESOLUTION: '1920x1080'
});
eq('引号内含逗号不被拆开', m.parseAttrs('CODECS="avc1.4d401f,mp4a.40.2",BANDWIDTH=1'), {
  CODECS: 'avc1.4d401f,mp4a.40.2',
  BANDWIDTH: '1'
});
eq('空串', m.parseAttrs(''), {});

console.log('[2] parseResolution / parseIsoDuration');
eq('1920x1080', m.parseResolution('1920x1080'), { width: 1920, height: 1080 });
eq('带空格与 X', m.parseResolution(' 640 X 360 '), { width: 640, height: 360 });
eq('非法返回 null', m.parseResolution('abc'), null);
eq('空返回 null', m.parseResolution(''), null);
eq('PT1H2M3.5S', m.parseIsoDuration('PT1H2M3.5S'), 3723.5);
eq('PT30S', m.parseIsoDuration('PT30S'), 30);
eq('PT2M', m.parseIsoDuration('PT2M'), 120);
eq('非法返回 0', m.parseIsoDuration('nope'), 0);

console.log('[3] parseM3u8 —— master playlist（多清晰度）');
const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:4',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",URI="audio/hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2"',
  'v360/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080,FRAME-RATE=29.97,AUDIO="aud"',
  'v1080/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720',
  'https://cdn.other.com/v720/index.m3u8'
].join('\n');
const pm = m.parseM3u8(MASTER, 'https://x.com/hls/master.m3u8');
eq('type=master', pm.type, 'master');
eq('变体数量', pm.variants.length, 3);
// 排序：分辨率降序
eq('按分辨率降序', pm.variants.map((v) => v.height), [1080, 720, 360]);
eq('1080p 相对地址被解析为绝对', pm.variants[0].url, 'https://x.com/hls/v1080/index.m3u8');
eq('720p 已是绝对地址则原样', pm.variants[1].url, 'https://cdn.other.com/v720/index.m3u8');
eq('360p 带宽', pm.variants[2].bandwidth, 800000);
eq('1080p 帧率', pm.variants[0].frameRate, 29.97);
eq('360p codecs', pm.variants[2].codecs, 'avc1.42e01e,mp4a.40.2');
// 独立音轨组按 GROUP-ID 关联到变体
eq('1080p 关联到音轨组', pm.variants[0].audioGroup, 'aud');
eq('音轨地址已绝对化', pm.variants[0].audioUrl, 'https://x.com/hls/audio/hi.m3u8');
eq('360p 无音轨组', pm.variants[2].audioUrl, '');
eq('master 无时长', pm.duration, 0);
// I-FRAME 流必须被忽略（它不是可下载的完整视频）
const WITH_IFRAME = MASTER + '\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100,URI="iframe.m3u8"';
eq('I-FRAME 变体被忽略', m.parseM3u8(WITH_IFRAME, 'https://x.com/hls/master.m3u8').variants.length, 3);

console.log('[4] parseM3u8 —— media playlist（分片表）');
const MEDIA = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:10',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXT-X-KEY:METHOD=AES-128,URI="https://k.com/key.bin",IV=0x0',
  '#EXTINF:9.5,',
  'seg1.ts',
  '#EXTINF:10.0,',
  'seg2.ts',
  '#EXTINF:5.25,',
  'seg3.ts',
  '#EXT-X-ENDLIST'
].join('\n');
const pmd = m.parseM3u8(MEDIA, 'https://x.com/hls/v720/index.m3u8');
eq('type=media', pmd.type, 'media');
eq('总时长', pmd.duration, 24.75);
eq('分片数', pmd.segmentCount, 3);
eq('targetDuration', pmd.targetDuration, 10);
eq('加密标记', pmd.encrypted, true);
eq('key 方法', pmd.keyMethods[0].method, 'AES-128');
eq('key 地址', pmd.keyMethods[0].uri, 'https://k.com/key.bin');
eq('init map', pmd.initMap, 'https://x.com/hls/v720/init.mp4');
eq('有 ENDLIST -> 非直播', pmd.isLive, false);
// 没有 ENDLIST 视为直播
eq('无 ENDLIST -> 直播', m.parseM3u8('#EXTM3U\n#EXTINF:5,\na.ts', 'https://x.com/a.m3u8').isLive, true);
// METHOD=NONE 不算加密
eq('METHOD=NONE 不算加密',
  m.parseM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:5,\na.ts', 'https://x.com/a.m3u8').encrypted, false);

console.log('[5] parseM3u8 —— 非法输入');
eq('空串 -> unknown', m.parseM3u8('', 'https://x.com/a.m3u8').type, 'unknown');
eq('null -> unknown', m.parseM3u8(null, 'https://x.com/a.m3u8').type, 'unknown');
// 误抓到的 HTML 错误页不能被当成清单
eq('HTML 错误页 -> unknown', m.parseM3u8('<html><body>403</body></html>', 'https://x.com/a').type, 'unknown');

console.log('[6] parseMpd —— DASH');
const MPD = [
  '<?xml version="1.0"?>',
  '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M30S">',
  '<BaseURL>https://cdn.x.com/dash/</BaseURL>',
  '<Period>',
  '<AdaptationSet mimeType="video/mp4" contentType="video">',
  '<SegmentTemplate media="$RepresentationID$/$Number$.m4s" initialization="$RepresentationID$/init.mp4"/>',
  '<Representation id="v360" width="640" height="360" bandwidth="700000" codecs="avc1.42e01e"/>',
  '<Representation id="v1080" width="1920" height="1080" bandwidth="4000000" codecs="avc1.640028" frameRate="30"/>',
  '</AdaptationSet>',
  '<AdaptationSet mimeType="audio/mp4" contentType="audio">',
  '<Representation id="a128" bandwidth="128000" codecs="mp4a.40.2">',
  '<BaseURL>audio/a128.mp4</BaseURL>',
  '</Representation>',
  '</AdaptationSet>',
  '</Period>',
  '</MPD>'
].join('\n');
const pd = m.parseMpd(MPD, 'https://x.com/manifest.mpd');
eq('type=dash', pd.type, 'dash');
eq('时长', pd.duration, 90);
eq('非直播', pd.isLive, false);
eq('未加密', pd.encrypted, false);
eq('Representation 数量', pd.representations.length, 3);
eq('视频按分辨率降序', pd.representations.filter((r) => r.kind === 'video').map((r) => r.height), [1080, 360]);
eq('音轨被识别为 audio', pd.representations.filter((r) => r.kind === 'audio').length, 1);
// 分片化（SegmentTemplate）的 Representation 不是可直接下载的单文件
eq('SegmentTemplate -> 非直链', pd.representations[0].urlIsDirect, false);
eq('带自身 BaseURL 的音频是直链', pd.representations.find((r) => r.kind === 'audio').urlIsDirect, true);
eq('音频地址已绝对化', pd.representations.find((r) => r.kind === 'audio').url,
  'https://cdn.x.com/dash/audio/a128.mp4');
// dynamic = 直播；ContentProtection = 加密
const LIVE = '<MPD type="dynamic"><Period><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:uuid:EDEF8BA9"/><Representation id="v" width="1280" height="720" bandwidth="1"/></AdaptationSet></Period></MPD>';
const pl = m.parseMpd(LIVE, 'https://x.com/live.mpd');
eq('dynamic -> 直播', pl.isLive, true);
eq('ContentProtection -> 加密', pl.encrypted, true);
eq('非法 MPD -> unknown', m.parseMpd('<html></html>', 'https://x.com/a').type, 'unknown');

console.log('[7] 展示格式');
eq('1080p + 码率', m.labelOfVariant({ height: 1080, bandwidth: 2400000 }), '1080p · 2.4 Mbps');
eq('只有码率', m.labelOfVariant({ height: 0, bandwidth: 800000 }), '800 Kbps');
eq('高码率不保留小数', m.labelOfVariant({ height: 2160, bandwidth: 20000000 }), '2160p · 20 Mbps');
eq('什么都没有 -> 空串', m.labelOfVariant({}), '');
eq('null -> 空串', m.labelOfVariant(null), '');
eq('时长 1:02:03', m.formatDuration(3723), '1:02:03');
eq('时长 2:03', m.formatDuration(123), '2:03');
eq('时长未知', m.formatDuration(0), '');
eq('大小 MB', m.formatBytes(12.5 * 1024 * 1024), '12.5 MB');
eq('大小 B', m.formatBytes(512), '512 B');
eq('大小未知', m.formatBytes(0), '');
eq('码率 Kbps', m.formatBandwidth(800000), '800 Kbps');
eq('码率未知', m.formatBandwidth(0), '');

console.log('[8] sortVariants 稳定性');
const unsorted = [
  { height: 720, bandwidth: 100 },
  { height: 1080, bandwidth: 100 },
  { height: 720, bandwidth: 900 },
  { height: 0, bandwidth: 5000 }
];
eq('分辨率优先、码率其次、无分辨率垫底',
  m.sortVariants(unsorted).map((v) => [v.height, v.bandwidth]),
  [[1080, 100], [720, 900], [720, 100], [0, 5000]]);
eq('空数组', m.sortVariants([]), []);

console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail === 0 ? 0 : 1);
