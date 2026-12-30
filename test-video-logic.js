'use strict';

// 纯 Node 单元测试：覆盖视频探测 / ffmpeg 构造的纯逻辑（不依赖 electron，秒级、稳定）。
// 运行：node test-video-logic.js

const det = require('./video-detect');
const ffmpeg = require('./video-ffmpeg');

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

console.log('[1] classifyVideoUrl');
eq('m3u8 -> hls', det.classifyVideoUrl('https://x.com/a/b/master.m3u8'), 'hls');
eq('m3u8 with query -> hls', det.classifyVideoUrl('https://x.com/a.m3u8?token=1'), 'hls');
eq('.mp4 -> mp4', det.classifyVideoUrl('https://x.com/clip.mp4'), 'mp4');
eq('.m4v -> mp4', det.classifyVideoUrl('https://x.com/clip.m4v'), 'mp4');
eq('.mp4?x=1 -> mp4', det.classifyVideoUrl('https://x.com/clip.mp4?a=b'), 'mp4');
eq('webm -> other', det.classifyVideoUrl('https://x.com/clip.webm'), 'other');
eq('empty -> other', det.classifyVideoUrl(''), 'other');

console.log('[2] normalizeUrl');
eq('absolute passthrough', det.normalizeUrl('https://x.com/a.mp4', 'https://base.com/'), 'https://x.com/a.mp4');
eq('relative resolved', det.normalizeUrl('/path/clip.mp4', 'https://base.com/page'), 'https://base.com/path/clip.mp4');
// 注意：'not a url' 这类会被当作相对路径解析成 base + 编码串（符合 URL 规范，不抛错）。
// 真正抛错的输入（如缺少主机的 'http://'）才走 catch 返回原值。
eq('throws -> original', det.normalizeUrl('http://', 'https://base.com/'), 'http://');

console.log('[3] collectVideoSources');
// 直链 mp4（currentSrc 为绝对地址）
eq(
  'direct mp4',
  det.collectVideoSources({ src: 'https://x.com/clip.mp4', currentSrc: 'https://x.com/clip.mp4', sources: [] }, [], 'https://x.com/'),
  [{ url: 'https://x.com/clip.mp4', kind: 'mp4' }]
);
// blob currentSrc 被跳过，但 <source> 提供 mp4
eq(
  'blob currentSrc skipped, source used',
  det.collectVideoSources({ src: '', currentSrc: 'blob:https://x.com/abc', sources: ['/s/clip.mp4'] }, [], 'https://x.com/'),
  [{ url: 'https://x.com/s/clip.mp4', kind: 'mp4' }]
);
// HLS：video.src 直链 .m3u8
eq(
  'hls direct',
  det.collectVideoSources({ src: 'https://x.com/live.m3u8', currentSrc: 'https://x.com/live.m3u8', sources: [] }, [], 'https://x.com/'),
  [{ url: 'https://x.com/live.m3u8', kind: 'hls' }]
);
// 多源去重：src 与 source 指向同一地址只保留一个
eq(
  'dedup same url',
  det.collectVideoSources({ src: '/clip.mp4', currentSrc: '/clip.mp4', sources: ['/clip.mp4'] }, [], 'https://x.com/'),
  [{ url: 'https://x.com/clip.mp4', kind: 'mp4' }]
);
// 页面级捕获的 m3u8 合并进来（HLS 经 MediaSource，video 无直链）
eq(
  'merge captured m3u8',
  det.collectVideoSources({ src: '', currentSrc: 'blob:x', sources: [] }, ['https://cdn.com/h/master.m3u8'], 'https://x.com/'),
  [{ url: 'https://cdn.com/h/master.m3u8', kind: 'hls' }]
);
// 多源不同地址都保留
eq(
  'multiple distinct',
  det.collectVideoSources(
    { src: '/a.mp4', currentSrc: '/a.mp4', sources: ['/b.mp4'] },
    [],
    'https://x.com/'
  ),
  [
    { url: 'https://x.com/a.mp4', kind: 'mp4' },
    { url: 'https://x.com/b.mp4', kind: 'mp4' }
  ]
);

console.log('[4] findVideoInPath');
eq('finds VIDEO in path', !!det.findVideoInPath([{ nodeType: 1, tagName: 'DIV' }, { nodeType: 1, tagName: 'VIDEO' }]), true);
eq('null when absent', det.findVideoInPath([{ nodeType: 1, tagName: 'DIV' }]), null);
eq('null on empty', det.findVideoInPath([]), null);
eq('ignores non-element', det.findVideoInPath([{ nodeType: 3, tagName: '#text' }]), null);

console.log('[4b] shouldAttachPageM3u8 (HLS 兜底判定)');
eq('empty src -> attach (conservative)', det.shouldAttachPageM3u8('', ''), true);
eq('m3u8 src -> no attach (own src suffices)', det.shouldAttachPageM3u8('https://x.com/live.m3u8', ''), false);
eq('blob currentSrc -> attach (MediaSource HLS)', det.shouldAttachPageM3u8('blob:https://x.com/abc', ''), true);
eq('loaded mp4 currentSrc -> no attach', det.shouldAttachPageM3u8('https://x.com/clip.mp4', ''), false);
eq('loaded mp4 src -> no attach', det.shouldAttachPageM3u8('', 'https://x.com/clip.mp4'), false);
eq('webm currentSrc -> no attach', det.shouldAttachPageM3u8('https://x.com/c.webm', ''), false);

console.log('[4c] pickVideoAtPoint (右键穿透覆盖层命中视频)');
const rect = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b });
const V = (r, extra) => Object.assign({ rect: r, visible: true, paused: true, readyState: 4 }, extra || {});

eq('no videos -> -1', det.pickVideoAtPoint([], 10, 10), -1);
eq('null input -> -1', det.pickVideoAtPoint(null, 10, 10), -1);
// 单命中
eq('point inside -> index 0', det.pickVideoAtPoint([V(rect(0, 0, 300, 200))], 10, 10), 0);
// 点在框外
eq('point outside -> -1', det.pickVideoAtPoint([V(rect(0, 0, 300, 200))], 400, 10), -1);
// 边界包含
eq('point on edge -> hit', det.pickVideoAtPoint([V(rect(0, 0, 300, 200))], 300, 200), 0);
// 多个都命中：正在播放者优先（即使面积更大）
eq(
  'playing beats paused',
  det.pickVideoAtPoint(
    [V(rect(0, 0, 100, 100), { paused: true }), V(rect(0, 0, 300, 300), { paused: false })],
    10,
    10
  ),
  1
);
// 两个都在播：面积小的那个（更像真正的播放器，而非铺满页面的背景视频）优先
eq(
  'smaller area wins among playing',
  det.pickVideoAtPoint(
    [V(rect(0, 0, 800, 600), { paused: false }), V(rect(0, 0, 320, 240), { paused: false })],
    10,
    10
  ),
  1
);
// 面积同为 0（退化 rect）时按「谁都不命中」处理（尺寸过小被剔除）
eq('tiny video filtered out', det.pickVideoAtPoint([V(rect(0, 0, 4, 4))], 1, 1), -1);
// 同优先级同面积：DOM 靠后者优先（层级通常更高）
eq(
  'later DOM wins on tie',
  det.pickVideoAtPoint([V(rect(0, 0, 300, 200)), V(rect(0, 0, 300, 200))], 10, 10),
  1
);
// 不可见 / rect 缺失 被剔除
eq('invisible filtered', det.pickVideoAtPoint([V(rect(0, 0, 300, 200), { visible: false })], 10, 10), -1);
eq('null rect filtered', det.pickVideoAtPoint([{ rect: null, visible: true }], 10, 10), -1);
// readyState 不足（<2，还没拿到元数据）不算「正在播放」：两者同档，改由面积决定 → 小的那个
eq(
  'readyState<2 not treated as playing (area decides)',
  det.pickVideoAtPoint(
    [V(rect(0, 0, 800, 600), { paused: false, readyState: 1 }), V(rect(0, 0, 320, 240), { paused: true })],
    10,
    10
  ),
  1
);
// paused=false 且未提供 readyState 时按正在播放处理
eq(
  'playing when readyState unknown',
  det.pickVideoAtPoint(
    [V(rect(0, 0, 800, 600), { paused: false, readyState: undefined }), V(rect(0, 0, 320, 240), { paused: true })],
    10,
    10
  ),
  0
);
ok('MIN_VIDEO_EDGE exported', typeof det.MIN_VIDEO_EDGE === 'number' && det.MIN_VIDEO_EDGE > 0);

console.log('[5] safeBaseName (filename sanitize)');
eq('strip illegal chars', ffmpeg.safeBaseName('a/b:c*?', 'fall'), 'a_b_c_');
eq('fallback when empty', ffmpeg.safeBaseName('   ', 'vid'), 'vid');
eq('truncate to 80', ffmpeg.safeBaseName('x'.repeat(200), 'v'), 'x'.repeat(80));
eq('keeps normal', ffmpeg.safeBaseName('My Clip 01', 'v'), 'My Clip 01');

console.log('[6] parseProxyResult');
eq('PROXY host:port', ffmpeg.parseProxyResult('PROXY 127.0.0.1:7890'), '127.0.0.1:7890');
eq('PROXY with spaces', ffmpeg.parseProxyResult('  PROXY proxy.example.com:8080  '), 'proxy.example.com:8080');
eq('DIRECT -> empty', ffmpeg.parseProxyResult('DIRECT'), '');
eq('empty -> empty', ffmpeg.parseProxyResult(''), '');

console.log('[7] buildFfmpegArgs');
const a1 = ffmpeg.buildFfmpegArgs('https://x.com/live.m3u8', '/out/v.mp4', null, '');
ok('has -i url', a1.indexOf('-i') >= 0 && a1[a1.indexOf('-i') + 1] === 'https://x.com/live.m3u8');
ok('has -c copy', a1.indexOf('-c') >= 0 && a1[a1.indexOf('-c') + 1] === 'copy');
ok('has -bsf:a aac_adtstoasc', a1.indexOf('-bsf:a') >= 0 && a1[a1.indexOf('-bsf:a') + 1] === 'aac_adtstoasc');
ok('ends with outPath', a1[a1.length - 1] === '/out/v.mp4');
ok('no -http_proxy when no proxy', a1.indexOf('-http_proxy') === -1);
ok('has -user_agent (默认 UA)',
  a1.indexOf('-user_agent') >= 0 && a1[a1.indexOf('-user_agent') + 1] === 'Mozilla/5.0');
ok('无 descriptor 时不产生 -headers', a1.indexOf('-headers') === -1, JSON.stringify(a1));

// ★ 本轮修复的核心回归守卫：所有「输入选项」必须在 -i **之前**。
// ffmpeg 规则是「选项作用于其后第一次出现的文件」，放在 -i 之后会被当成输出选项而被
// 静默忽略——请求里既没有 Referer/Origin，UA 也仍是默认的 Lavf/xxx，于是被做防盗链校验的
// CDN 直接 403。（实测 allappy.com 的 playergo CDN：curl / node fetch 均 200，ffmpeg 403。）
ok('regression: -user_agent 在 -i 之前', a1.indexOf('-user_agent') < a1.indexOf('-i'),
  'uaIdx=' + a1.indexOf('-user_agent') + ' iIdx=' + a1.indexOf('-i'));

const a2 = ffmpeg.buildFfmpegArgs(
  'https://x.com/clip.mp4',
  '/out/v.mp4',
  { referer: 'https://x.com/', pageUrl: 'https://x.com/page', ua: 'MB-UA/9' },
  '127.0.0.1:7890'
);
ok('ua 取自 descriptor', a2[a2.indexOf('-user_agent') + 1] === 'MB-UA/9');
ok('referer header', a2.some((x) => /Referer: https:\/\/x\.com\//.test(x)));
// Referer / Origin 归一化为 origin 形式（与浏览器跨源 referrer policy 一致，不带路径）
ok('origin 归一化（不带路径）', a2.some((x) => /Origin: https:\/\/x\.com$/.test(x)), JSON.stringify(a2));
ok('referer 归一化（不带路径）', !a2.some((x) => /Referer: https:\/\/x\.com\/page/.test(x)));
ok('regression: -headers 在 -i 之前', a2.indexOf('-headers') < a2.indexOf('-i'),
  'iIdx=' + a2.indexOf('-i') + ' hIdx=' + a2.indexOf('-headers'));
ok('regression: -http_proxy 在 -i 之前', a2.indexOf('-http_proxy') < a2.indexOf('-i'),
  'pIdx=' + a2.indexOf('-http_proxy') + ' iIdx=' + a2.indexOf('-i'));
ok('http_proxy with scheme', a2.indexOf('-http_proxy') >= 0 && a2[a2.indexOf('-http_proxy') + 1] === 'http://127.0.0.1:7890');
// UA 走 -user_agent；不塞进 -headers（后者不覆盖默认 UA，会发出两个 User-Agent 头）
ok('UA 不再塞进 -headers', !a2.some((x) => /^User-Agent:/.test(x)), JSON.stringify(a2));

const a3 = ffmpeg.buildFfmpegArgs('https://x.com/c.mp4', '/out/v.mp4', null, 'https://proxy:3128');
ok('proxy already has scheme kept', a3[a3.indexOf('-http_proxy') + 1] === 'https://proxy:3128');

// ---- 统一产出 MP4 的加固项 ----
// aac_adtstoasc 只对 HLS/TS 的 ADTS-AAC 有意义；直链 mp4 硬加会让 ffmpeg 因音频不是
// AAC 而报错（webm→MP4 失败的常见原因），故仅 HLS 带
ok('hls has aac_adtstoasc', a1.indexOf('-bsf:a') >= 0 && a1[a1.indexOf('-bsf:a') + 1] === 'aac_adtstoasc');
ok('direct mp4: no aac_adtstoasc', a2.indexOf('-bsf:a') === -1);
// faststart：moov 前置；且 outPath 仍是最后一个参数（顺序回归守卫）
ok('has -movflags +faststart', a1.indexOf('-movflags') >= 0 && a1[a1.indexOf('-movflags') + 1] === '+faststart');
ok('direct mp4 has faststart', a2.indexOf('-movflags') >= 0);
ok('outPath still last after movflags', a1[a1.length - 1] === '/out/v.mp4');
// strict 放开：Opus / VP9 等封装进 MP4 属「实验性」
ok('has -strict -2', a1.indexOf('-strict') >= 0 && a1[a1.indexOf('-strict') + 1] === '-2');
// 重编码兜底路径（首次 -c copy 失败后由 video-download 触发）
const a4 = ffmpeg.buildFfmpegArgs('https://x.com/clip.webm', '/out/v.mp4', null, '', { reencode: true });
ok('reencode: libx264', a4.indexOf('-c:v') >= 0 && a4[a4.indexOf('-c:v') + 1] === 'libx264');
ok('reencode: aac', a4.indexOf('-c:a') >= 0 && a4[a4.indexOf('-c:a') + 1] === 'aac');
ok('reencode: no -c copy', a4[a4.indexOf('-c') + 1] !== 'copy');
ok('reencode: no aac_adtstoasc', a4.indexOf('-bsf:a') === -1);
// 兜底路径必须丢弃 MP4 容器放不下的附加流（字幕/数据流），否则一条字幕轨道会让整单失败
ok('reencode: -sn -dn 丢弃附加流', a4.indexOf('-sn') >= 0 && a4.indexOf('-dn') >= 0);
ok('reencode: outPath last', a4[a4.length - 1] === '/out/v.mp4');

console.log('[7b] normalizeRangeQuery (Vimeo 片段 URL 修正)');
// 真机两次反馈：range=2426-7075 → 206 但仅 4650 字节片段（error reading header）；
// 删掉 range → 403。故保留参数形式、把区间放大到整段。
const vimeoFrag =
  'https://vod-progressive.akamaized.net/exp=1/vimeo/1234/abc-993e-4a5f.mp4' +
  '?pathsig=deadbeef~SIGNATURE&r=dXM%3D&range=2426-7075';
const vimeoFull = ffmpeg.normalizeRangeQuery(vimeoFrag);
ok('range 被放大到 0-2147483647', vimeoFull.indexOf('range=0-2147483647') >= 0, vimeoFull);
ok('不再有原来的片段区间', vimeoFull.indexOf('2426-7075') === -1, vimeoFull);
ok('保留 pathsig 签名（~ 不被重编码）', vimeoFull.indexOf('pathsig=deadbeef~SIGNATURE') >= 0, vimeoFull);
ok('保留 r 参数', vimeoFull.indexOf('r=dXM%3D') >= 0, vimeoFull);
ok('路径不变', vimeoFull.indexOf('/abc-993e-4a5f.mp4') >= 0, vimeoFull);
ok('参数顺序不变', vimeoFull.indexOf('pathsig=deadbeef~SIGNATURE&r=dXM%3D&range=') >= 0, vimeoFull);
ok(
  '大小写 RANGE 也改写',
  ffmpeg.normalizeRangeQuery('https://x.com/a.mp4?RANGE=0-10&t=1') ===
    'https://x.com/a.mp4?RANGE=0-2147483647&t=1'
);
ok('多个 range 全改写',
  ffmpeg.normalizeRangeQuery('https://x.com/a.mp4?range=1-2&x=3&range=4-5') ===
    'https://x.com/a.mp4?range=0-2147483647&x=3&range=0-2147483647');
ok('无 range 时原样返回',
  ffmpeg.normalizeRangeQuery('https://x.com/a.mp4?token=1') === 'https://x.com/a.mp4?token=1');
ok('非标准 URL 原样返回',
  ffmpeg.normalizeRangeQuery('blob:https://x.com/abc') === 'blob:https://x.com/abc');
ok('空值原样返回', ffmpeg.normalizeRangeQuery('') === '');
// 关键回归：ffmpeg 的 -i 必须拿到改写后的 URL
const aVimeo = ffmpeg.buildFfmpegArgs(vimeoFrag, '/out/v.mp4', null, '');
ok('buildFfmpegArgs 的 -i 已放大 range',
  aVimeo[aVimeo.indexOf('-i') + 1].indexOf('range=0-2147483647') >= 0,
  JSON.stringify(aVimeo[aVimeo.indexOf('-i') + 1]));

console.log('[8] ffmpegCandidates (ffmpeg 路径发现)');
const wc = ffmpeg.ffmpegCandidates('win32');
const nc = ffmpeg.ffmpegCandidates('linux');
ok('win32: 包含 D:\\ffmpeg\\ffmpeg.exe', wc.indexOf('D:\\ffmpeg\\ffmpeg.exe') >= 0, JSON.stringify(wc));
ok('win32: 包含 D:\\ffmpeg\\bin\\ffmpeg.exe', wc.indexOf('D:\\ffmpeg\\bin\\ffmpeg.exe') >= 0);
ok('win32: 末尾是 PATH 兜底 ffmpeg', wc[wc.length - 1] === 'ffmpeg');
ok('linux: 包含 /usr/local/bin/ffmpeg', nc.indexOf('/usr/local/bin/ffmpeg') >= 0, JSON.stringify(nc));
ok('linux: 不含 Windows 路径', nc.every((p) => p.indexOf(':\\') === -1));
ok('无重复项', wc.length === new Set(wc).size);
ok('D:\\ffmpeg 在 bin 子目录之前（本机实测布局）', wc.indexOf('D:\\ffmpeg\\ffmpeg.exe') < wc.indexOf('D:\\ffmpeg\\bin\\ffmpeg.exe'));

console.log('[9] originOf (Referer/Origin 归一化)');
eq('带路径的 URL -> origin', ffmpeg.originOf('https://a.com/x/y?z=1'), 'https://a.com');
eq('保留端口', ffmpeg.originOf('http://a.com:8080/p'), 'http://a.com:8080');
eq('空值 -> 空串', ffmpeg.originOf(''), '');
eq('相对地址 -> 空串', ffmpeg.originOf('/foo/bar'), '');
eq('blob: 前缀 -> 内层 origin', ffmpeg.originOf('blob:https://a.com/uuid-1'), 'https://a.com');
eq('非法地址 -> 空串', ffmpeg.originOf('http://'), '');

console.log('[10] formatSeekTime (-ss 时间串格式化)');
eq('整秒', ffmpeg.formatSeekTime(0), '00:00:00.000');
eq('秒级', ffmpeg.formatSeekTime(75), '00:01:15.000');
eq('带毫秒', ffmpeg.formatSeekTime(90.5), '00:01:30.500');
eq('超过一小时', ffmpeg.formatSeekTime(3725.25), '01:02:05.250');
eq('负数归零', ffmpeg.formatSeekTime(-5), '00:00:00.000');
eq('非法输入归零', ffmpeg.formatSeekTime(NaN), '00:00:00.000');
ok('始终匹配 HH:MM:SS.mmm', /^\d{2,}:\d{2}:\d{2}\.\d{3}$/.test(ffmpeg.formatSeekTime(3661.007)));

console.log('[11] resumePointFrom (续传断点回退)');
eq('断点 0 -> 0', ffmpeg.resumePointFrom(0), 0);
eq('断点小于回退量 -> 0', ffmpeg.resumePointFrom(2), 0);
eq('正好等于回退量 -> 0', ffmpeg.resumePointFrom(ffmpeg.SEEK_OVERLAP), 0);
eq('正常断点回退 SEEK_OVERLAP', ffmpeg.resumePointFrom(100), 100 - ffmpeg.SEEK_OVERLAP);
ok('永远 <= 已下载秒数（不会越过已下内容）', ffmpeg.resumePointFrom(50) <= 50);
ok('非法输入 -> 0', ffmpeg.resumePointFrom(NaN) === 0);

console.log('[12] buildFfmpegArgs 的 startSeconds (暂停续传)');
const a5 = ffmpeg.buildFfmpegArgs('https://x.com/live.m3u8', '/out/v.mp4', null, '', { startSeconds: 0 });
ok('startSeconds=0 不加 -ss', a5.indexOf('-ss') === -1, JSON.stringify(a5));
const a6 = ffmpeg.buildFfmpegArgs('https://x.com/live.m3u8', '/out/v2.mp4', null, '', { startSeconds: 97.5 });
ok('startSeconds>0 加 -ss', a6.indexOf('-ss') >= 0);
eq('-ss 的值', a6[a6.indexOf('-ss') + 1], '00:01:37.500');
// ★ 回归守卫：-ss 必须在 -i **之前**（输入侧 seek）。
// 放在 -i 之后会变成输出 seek：前面被跳过的内容照样写进输出，等于没跳过，
// 而且会让每个分段文件都从 0 开始——concat 后内容重复。
ok('regression: -ss 在 -i 之前', a6.indexOf('-ss') < a6.indexOf('-i'),
  'ssIdx=' + a6.indexOf('-ss') + ' iIdx=' + a6.indexOf('-i'));
ok('regression: -ss 仍在 -user_agent 之后（都是输入选项）',
  a6.indexOf('-ss') > a6.indexOf('-user_agent'));
ok('startSeconds + reencode 同时生效',
  (() => {
    const a = ffmpeg.buildFfmpegArgs('https://x.com/c.webm', '/out/v.mp4', null, '', { reencode: true, startSeconds: 30 });
    return a.indexOf('-ss') < a.indexOf('-i') && a[a.indexOf('-c:v') + 1] === 'libx264';
  })());

console.log('[13] buildConcatArgs (分段拼接)');
eq('空分段抛错', (() => {
  try { ffmpeg.buildConcatArgs([], '/out/v.mp4'); return 'no-throw'; } catch (e) { return 'throw'; }
})(), 'throw');

const c1 = ffmpeg.buildConcatArgs(['/out/v.part-1.mp4', '/out/v.part-2.mp4'], '/out/v.mp4');
// 用 concat filter（-filter_complex），不是 concat demuxer。
// demuxer + -c copy 实测有两个绕不过去的问题：inpoint 对最后一段不生效、
// 以及交界处反复报 non-monotonical DTS。
ok('用 filter_complex', c1.args.indexOf('-filter_complex') >= 0, JSON.stringify(c1.args));
ok('不再用 concat demuxer', c1.args.indexOf('-f') === -1 || c1.args[c1.args.indexOf('-f') + 1] !== 'concat');
ok('不再往 stdin 写清单', c1.listFile === '', JSON.stringify(c1.listFile));
ok('无 -c copy（filter 必须解码）', c1.args.indexOf('-c') === -1 || c1.args[c1.args.indexOf('-c') + 1] !== 'copy');
ok('统一重编码为 libx264', c1.args[c1.args.indexOf('-c:v') + 1] === 'libx264');
ok('音频转 aac', c1.args[c1.args.indexOf('-c:a') + 1] === 'aac');
// 两个分段 = 两个 -i
eq('-i 数量=分段数', c1.args.filter((x, i) => x === '-i').length, 2);
ok('第 1 个输入是首段', c1.args[c1.args.indexOf('-i') + 1] === '/out/v.part-1.mp4');
ok('第 2 个输入是末段',
  c1.args[c1.args.indexOf('-i', c1.args.indexOf('-i') + 1) + 1] === '/out/v.part-2.mp4');
const fc = c1.args[c1.args.indexOf('-filter_complex') + 1];
ok('concat 节点按分段数声明 n', /concat=n=2:v=1:a=1/.test(fc), fc);
ok('成品是最后一个参数', c1.args[c1.args.length - 1] === '/out/v.mp4');
ok('丢弃附加流', c1.args.indexOf('-sn') >= 0 && c1.args.indexOf('-dn') >= 0);

// ★ 回归守卫：分段交界处故意重叠（关键帧对齐需要），拼接必须 trim 裁掉，
// 否则成品时长一段段虚长（实测 60s 源拼成 63s），重复的画面/声音也一起进去。
const c4 = ffmpeg.buildConcatArgs(
  [{ path: '/out/v.part-0.mp4', trimHead: 0 }, { path: '/out/v.part-1.mp4', trimHead: 17.34 }],
  '/out/v.mp4'
);
const fc4 = c4.args[c4.args.indexOf('-filter_complex') + 1];
ok('首段不裁（trim 从 0 起）', /\[0:v\]trim=start=0,/.test(fc4), fc4);
ok('非首段按 trimHead 裁视频', /\[1:v\]trim=start=17\.340,/.test(fc4), fc4);
ok('非首段按 trimHead 裁音频', /\[1:a\]atrim=start=17\.340,/.test(fc4), fc4);
// 每段都归零时间戳（concat filter 要求各段从 0 开始）
// 注意用 \b 词边界：setpts 是 asetpts 的子串，不加边界会把音频的也算进视频。
ok('每段视频都归零时间戳',
  (fc4.match(/\bsetpts=PTS-STARTPTS/g) || []).length === 2, fc4);
ok('每段音频都归零时间戳',
  (fc4.match(/\basetpts=PTS-STARTPTS/g) || []).length === 2, fc4);
// 字符串形式（无 trimHead）应兼容，且全从 0 起
const c5 = ffmpeg.buildConcatArgs(['/out/a.mp4', '/out/b.mp4'], '/out/v.mp4');
const fc5 = c5.args[c5.args.indexOf('-filter_complex') + 1];
ok('字符串形式向后兼容（都不裁）',
  /\[0:v\]trim=start=0,/.test(fc5) && /\[1:v\]trim=start=0,/.test(fc5), fc5);
// 路径含单引号/空格（Windows 允许）不能破坏 filter graph
const c2 = ffmpeg.buildConcatArgs(["C://out//it's v.mp4"], 'C://out//v.mp4');
ok('含单引号与反斜杠的路径原样传入 -i',
  c2.args[c2.args.indexOf('-i') + 1] === "C://out//it's v.mp4",
  JSON.stringify(c2.args.slice(0, 4)));

console.log('[14] video-vimeo (Vimeo config 解析)');
const vimeo = require('./video-vimeo');
ok('识别 config URL', vimeo.isVimeoConfigUrl('https://player.vimeo.com/video/1234190827/config'));
ok('识别带查询串的 config URL',
  vimeo.isVimeoConfigUrl('https://player.vimeo.com/video/1234190827/config?h=abc&autoplay=1'));
ok('同域非 config 路径不误判',
  !vimeo.isVimeoConfigUrl('https://player.vimeo.com/video/1234190827'));
ok('主站域名不误判', !vimeo.isVimeoConfigUrl('https://vimeo.com/1234190827/config'));
ok('CDN 分片 URL 不误判',
  !vimeo.isVimeoConfigUrl('https://vod-progressive.akamaized.net/vf/abc.mp4?range=1-2'));
ok('非字符串不抛错', !vimeo.isVimeoConfigUrl(null));

// 结构取自 yt-dlp 的 Vimeo extractor：config.request.files.{progressive,hls,dash}
const vimeoCfg = {
  request: {
    files: {
      progressive: [
        { url: 'https://cdn/540.mp4?pathsig=a', quality: '540p', width: 960, height: 540 },
        { url: 'https://cdn/1080.mp4?pathsig=b', quality: '1080p', width: 1920, height: 1080 },
        { url: 'https://cdn/720.mp4?pathsig=c', quality: '720p', width: 1280, height: 720 }
      ],
      hls: { cdn_url: 'https://cdn/master.m3u8' },
      dash: { cdn_url: 'https://cdn/manifest.mpd' }
    }
  }
};
const vimeoEx = vimeo.extractVimeoSources(vimeoCfg);
ok('解析出 5 个源', vimeoEx.sources.length === 5, JSON.stringify(vimeoEx.sources.map((s) => s.quality)));
ok('解析成功时 note 为空', vimeoEx.note === '', vimeoEx.note);
ok('最高清晰度排第一', vimeoEx.sources[0].quality === '1080p', vimeoEx.sources[0].quality);
ok('直链 kind 为 mp4', vimeoEx.sources[0].kind === 'mp4');
ok('次高为 720p', vimeoEx.sources[1].quality === '720p', vimeoEx.sources[1].quality);
ok('最低为 540p', vimeoEx.sources[2].quality === '540p', vimeoEx.sources[2].quality);
ok('HLS 兜底排在直链之后', vimeoEx.sources[3].kind === 'hls', vimeoEx.sources[3].kind);
ok('DASH 兜底排在最后', vimeoEx.sources[4].kind === 'dash', vimeoEx.sources[4].kind);
ok('直链 label 带清晰度', /1080p/.test(vimeoEx.sources[0].label), vimeoEx.sources[0].label);

// 只有 HLS 时也要能用（progressive 可能为空数组）
const onlyHls = vimeo.extractVimeoSources({ request: { files: { progressive: [], hls: { cdn_url: 'https://cdn/x.m3u8' } } } });
ok('仅 HLS 时返回 1 条', onlyHls.sources.length === 1 && onlyHls.sources[0].kind === 'hls');
// 旧版结构：files 直接挂在顶层
const legacy = vimeo.extractVimeoSources({ files: { progressive: [{ url: 'https://cdn/a.mp4', quality: '720p' }] } });
ok('兼容顶层 files 结构', legacy.sources.length === 1 && legacy.sources[0].quality === '720p');
// 重复 URL 去重
const dup = vimeo.extractVimeoSources({
  request: { files: { progressive: [{ url: 'https://cdn/a.mp4', quality: '720p' }, { url: 'https://cdn/a.mp4', quality: '720p' }] } }
});
ok('重复 URL 去重', dup.sources.length === 1, JSON.stringify(dup.sources.length));
// 没有 height 时从 quality 字符串推高度
const byQuality = vimeo.extractVimeoSources({
  request: { files: { progressive: [{ url: 'https://cdn/l.mp4', quality: '1080p' }, { url: 'https://cdn/s.mp4', quality: '480p' }] } }
});
ok('无 height 时按 quality 字符串排序', byQuality.sources[0].quality === '1080p', byQuality.sources[0].quality);

// ---- 真机反馈结构（2026-12-04）：顶层键 cdn_url/vimeo_api_url/request/player_url/video/user/view/vimeo_url，
// files 里只有 dash 和 hls、没有 progressive，且用 cdns 映射 + default_cdn ----
const realShape = vimeo.extractVimeoSources({
  cdn_url: 'https://f.vimeocdn.com',
  vimeo_api_url: 'https://api.vimeo.com',
  player_url: 'https://player.vimeo.com/video/1234190827',
  video: { id: 1234190827 },
  user: {},
  view: 1,
  vimeo_url: 'https://vimeo.com/1234190827',
  request: {
    files: {
      hls: {
        cdns: {
          akfire: { url: 'https://vod/ak/master.m3u8?pathsig=a~b', origin: 'https://vod' },
          fastly: { url: 'https://vod/fa/master.m3u8?pathsig=c~d', origin: 'https://vod' }
        },
        default_cdn: 'akfire'
      },
      dash: {
        cdns: { akfire: { url: 'https://vod/ak/master.mpd?pathsig=e~f' } },
        default_cdn: 'akfire'
      }
    }
  }
});
ok('真机结构能解析出源', realShape.sources.length > 0, realShape.note);
ok('真机结构 note 为空', realShape.note === '', realShape.note);
ok('真机结构 HLS 排第一（直链缺失时）', realShape.sources[0].kind === 'hls', realShape.sources[0].kind);
ok('HLS 取 default_cdn 的地址', /ak\/master\.m3u8/.test(realShape.sources[0].url), realShape.sources[0].url);
ok('HLS 签名参数未被改写', realShape.sources[0].url.indexOf('pathsig=a~b') >= 0, realShape.sources[0].url);
ok('备用 CDN 也被收集', realShape.sources.some((s) => /fa\/master\.m3u8/.test(s.url)));
ok('DASH 清单被收集', realShape.sources.some((s) => s.kind === 'dash' && /\.mpd/.test(s.url)));

// cdns 形态的各种变体
ok(
  'cdns 值直接是字符串',
  vimeo.collectManifestUrls({ cdns: { a: 'https://x/1.m3u8' }, default_cdn: 'a' })[0].url === 'https://x/1.m3u8'
);
ok(
  'default_cdn 不存在时按原顺序',
  vimeo.collectManifestUrls({ cdns: { a: { url: 'https://x/1.m3u8' }, b: { url: 'https://x/2.m3u8' } }, default_cdn: 'zzz' })[0].url ===
    'https://x/1.m3u8'
);
ok(
  'default_cdn 提到最前',
  vimeo.collectManifestUrls({ cdns: { a: { url: 'https://x/1.m3u8' }, b: { url: 'https://x/2.m3u8' } }, default_cdn: 'b' })[0].url ===
    'https://x/2.m3u8'
);
ok('link 字段也认', vimeo.collectManifestUrls({ link: 'https://x/l.mpd' })[0].url === 'https://x/l.mpd');
ok('节点本身是映射也认', vimeo.collectManifestUrls({ ak: { url: 'https://x/m.m3u8' } })[0].url === 'https://x/m.m3u8');
ok('数组形态也认', vimeo.collectManifestUrls([{ url: 'https://x/a.m3u8' }])[0].url === 'https://x/a.m3u8');
ok('字符串形态也认', vimeo.collectManifestUrls('https://x/s.m3u8')[0].url === 'https://x/s.m3u8');
ok('相同 URL 去重', vimeo.collectManifestUrls({ cdns: { a: { url: 'https://x/1.m3u8' }, b: { url: 'https://x/1.m3u8' } } }).length === 1);
ok('非 http 地址被丢弃', vimeo.collectManifestUrls({ url: 'blob:https://x/abc' }).length === 0);
ok('空节点返回空数组', vimeo.collectManifestUrls(null).length === 0);

// progressive 的对象映射形态
const progMap = vimeo.extractVimeoSources({
  request: { files: { progressive: { '1080p': { url: 'https://cdn/h.mp4', height: 1080 }, '720p': 'https://cdn/m.mp4' } } }
});
ok('progressive 对象映射可解析', progMap.sources.length === 2, JSON.stringify(progMap.sources));
ok('progressive 映射按高度排序', progMap.sources[0].height === 1080, String(progMap.sources[0].height));

// 类型优先级：直链 > HLS > DASH（即使 HLS 高度未知）
const prio = vimeo.extractVimeoSources({
  request: {
    files: {
      progressive: [{ url: 'https://cdn/360.mp4', quality: '360p', height: 360 }],
      hls: { cdn_url: 'https://cdn/m.m3u8' },
      dash: { cdn_url: 'https://cdn/m.mpd' }
    }
  }
});
ok('直链优先于 HLS/DASH', prio.sources[0].kind === 'mp4', prio.sources[0].kind);
ok('HLS 优先于 DASH', prio.sources[1].kind === 'hls' && prio.sources[2].kind === 'dash');

// 解析不出源时必须给出可诊断的 note（含键名）
const empty = vimeo.extractVimeoSources({ request: { files: {} }, video: { id: 1 } });
ok('无源时 note 非空', empty.sources.length === 0 && !!empty.note, empty.note);
ok('note 含 files 键信息', /files/.test(empty.note), empty.note);
ok('非对象输入不抛错', vimeo.extractVimeoSources(null).sources.length === 0);
// 真机失败形态：files 有 hls/dash 但内部结构完全不认识时，note 要带上下一层键名
const weird = vimeo.extractVimeoSources({ request: { files: { hls: { foo: 1, bar: 2 }, dash: { baz: 3 } } } });
ok('未知结构时 note 含 hls/dash 内部键', /hls 键: foo\/bar/.test(weird.note) && /dash 键: baz/.test(weird.note), weird.note);
ok('未知结构时 sources 为空', weird.sources.length === 0);

// ---- 请求头构造：真机 missav.ws 403 的根因就在这里 ----
// 浏览器真实发出的头（嗅探层 pickRequestHeaders 存下来的）必须**原样复现**，
// 而不是拿 origin 拼一个 Referer、再凭空虚构一个 Origin。
console.log('[15] buildRequestHeaders（原请求头复现）');
const sniffed = [
  { name: 'Referer', value: 'https://missav.ws/en/fc2-ppv-4744291' },
  { name: 'Origin', value: 'https://missav.ws' },
  { name: 'Cookie', value: 'sid=abc' },
  { name: 'Accept', value: '*/*' },
  { name: 'Sec-Fetch-Mode', value: 'cors' },
  { name: 'Sec-Fetch-Site', value: 'cross-site' },
  { name: 'Range', value: 'bytes=0-100' },
  { name: 'Accept-Encoding', value: 'gzip' }
];
const h1 = ffmpeg.buildRequestHeaders({
  ua: 'MB-UA/9',
  referer: 'https://missav.ws/en/fc2-ppv-4744291',
  pageUrl: 'https://missav.ws/en/fc2-ppv-4744291',
  cookie: 'session-from-store=zzz',
  extraHeaders: sniffed
});
eq('UA 来自 descriptor', h1.ua, 'MB-UA/9');
ok('Referer 用嗅探到的完整地址（带路径）',
  h1.headers.indexOf('Referer: https://missav.ws/en/fc2-ppv-4744291') >= 0, JSON.stringify(h1.headers));
ok('Origin 用嗅探到的值', h1.headers.indexOf('Origin: https://missav.ws') >= 0, JSON.stringify(h1.headers));
ok('Cookie 优先用嗅探到的原值', h1.headers.indexOf('Cookie: sid=abc') >= 0, JSON.stringify(h1.headers));
ok('session Cookie 不再重复发送', h1.headers.filter((x) => /^Cookie:/i.test(x)).length === 1, JSON.stringify(h1.headers));
ok('透传 sec-fetch-*', h1.headers.indexOf('Sec-Fetch-Mode: cors') >= 0 && h1.headers.indexOf('Sec-Fetch-Site: cross-site') >= 0);
ok('透传 Accept', h1.headers.indexOf('Accept: */*') >= 0);
ok('不透传 Range', !h1.headers.some((x) => /^Range:/i.test(x)));
ok('不透传 Accept-Encoding', !h1.headers.some((x) => /^Accept-Encoding:/i.test(x)));

// 浏览器没发 Origin 时不要编一个（多余的 Origin 可能触发 CORS 拒绝）
const h2 = ffmpeg.buildRequestHeaders({
  ua: 'UA',
  pageUrl: 'https://missav.ws/en/x',
  extraHeaders: [{ name: 'Referer', value: 'https://missav.ws/en/x' }]
});
ok('有嗅探头但无 Origin 时不虚构', !h2.headers.some((x) => /^Origin:/i.test(x)), JSON.stringify(h2.headers));

// 没有嗅探头（DOM 上报的 <video> 源）：保持原有 origin 形式行为，不能回归
const h3 = ffmpeg.buildRequestHeaders({
  ua: 'UA',
  referer: 'https://site.com/watch/1',
  pageUrl: 'https://site.com/watch/1',
  cookie: 'c=1'
});
ok('无嗅探头时 Referer 为 origin 形式', h3.headers.indexOf('Referer: https://site.com/') >= 0, JSON.stringify(h3.headers));
ok('无嗅探头时带 Origin（与旧行为一致）', h3.headers.indexOf('Origin: https://site.com') >= 0, JSON.stringify(h3.headers));
ok('无嗅探头时用 session Cookie', h3.headers.indexOf('Cookie: c=1') >= 0);

// 对象形态的 extraHeaders 也收
const h4 = ffmpeg.buildRequestHeaders({ extraHeaders: { Referer: 'https://a/b', 'X-Tok': 't' } });
ok('对象形态 extraHeaders 生效',
  h4.headers.indexOf('Referer: https://a/b') >= 0 && h4.headers.indexOf('X-Tok: t') >= 0, JSON.stringify(h4.headers));
ok('空 descriptor 不抛错', ffmpeg.buildRequestHeaders(null).headers.length === 0);

// ---- 内核代理的路径映射与清单重写（纯逻辑）----
console.log('[16] video-proxy-core（内核代理 URL 映射 / 清单重写）');
const proxy = require('./video-proxy-core');
const ENTRY = 'https://c.surrit.com';
ok('同源保留目录结构与 query',
  proxy.proxyPathFor('https://c.surrit.com/41fc/playlist.m3u8?a=1&b=2', ENTRY) === '/41fc/playlist.m3u8?a=1&b=2');
ok('跨源带协议与主机',
  proxy.proxyPathFor('https://other.cdn.net/x/seg.ts?k=v', ENTRY) === '/__mb/https/other.cdn.net/x/seg.ts?k=v');
ok('跨源 http 也保留协议',
  proxy.proxyPathFor('http://other.cdn.net/x.ts', ENTRY) === '/__mb/http/other.cdn.net/x.ts');
ok('非法地址返回空', proxy.proxyPathFor('not a url', ENTRY) === '');
ok('非 http 协议返回空', proxy.proxyPathFor('blob:https://x/abc', ENTRY) === '');
ok('同源映射可逆',
  proxy.targetUrlFor('/41fc/playlist.m3u8?a=1', ENTRY) === 'https://c.surrit.com/41fc/playlist.m3u8?a=1');
ok('跨源映射可逆',
  proxy.targetUrlFor('/__mb/https/other.cdn.net/x/seg.ts?k=v', ENTRY) === 'https://other.cdn.net/x/seg.ts?k=v');
ok('未知前缀返回空', proxy.targetUrlFor('/__mb/ftp/x', ENTRY) === '');
ok('相对路径返回空', proxy.targetUrlFor('x.ts', ENTRY) === '');

// m3u8 重写
const m3u8 = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-KEY:METHOD=AES-128,URI="https://c.surrit.com/k.key"',
  '#EXT-X-MAP:URI="init.mp4"',
  'seg-01.ts',
  'https://c.surrit.com/41fc/seg-02.ts',
  'https://cdn2.surrit.com/41fc/seg-03.ts',
  '#EXT-X-ENDLIST'
].join('\n');
const rw = proxy.rewriteM3u8(m3u8, 'https://c.surrit.com/41fc/playlist.m3u8', ENTRY);
ok('相对分片按原始清单地址解析并改写', /^\/41fc\/seg-01\.ts$/m.test(rw), rw);
ok('同源绝对地址去掉 origin', /^\/41fc\/seg-02\.ts$/m.test(rw), rw);
ok('跨源绝对地址带前缀', /^\/__mb\/https\/cdn2\.surrit\.com\/41fc\/seg-03\.ts$/m.test(rw), rw);
ok('KEY 的 URI 被改写', /URI="\/k\.key"/.test(rw), rw);
ok('MAP 的相对 URI 被解析', /URI="\/41fc\/init\.mp4"/.test(rw), rw);
ok('注释与标签行保持不变', /#EXTM3U/.test(rw) && /#EXT-X-ENDLIST/.test(rw) && /#EXT-X-VERSION:3/.test(rw));

// MPD 重写
const mpd = [
  '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '<BaseURL>https://cdn2.surrit.com/v/</BaseURL>',
  '<SegmentTemplate media="seg-$Number$.m4s" initialization="init.mp4"/>',
  '<SegmentURL media="https://c.surrit.com/v/a.ts"/>'
].join('\n');
const rwMpd = proxy.rewriteMpd(mpd, 'https://c.surrit.com/v/manifest.mpd', ENTRY);
ok('BaseURL 被改写', /<BaseURL>\/__mb\/https\/cdn2\.surrit\.com\/v\/<\/BaseURL>/.test(rwMpd), rwMpd);
ok('相对 media 按 BaseURL 所在目录解析', /media="\/v\/seg-\$Number\$\.m4s"/.test(rwMpd), rwMpd);
ok('relative initialization 被解析', /initialization="\/v\/init\.mp4"/.test(rwMpd), rwMpd);
ok('绝对 media 被改写', /media="\/v\/a\.ts"/.test(rwMpd), rwMpd);
ok('XML 命名空间不被改写', /xmlns:xsi="http:\/\/www\.w3\.org\/2001\/XMLSchema-instance"/.test(rwMpd), rwMpd);

// 清单类型判定
eq('m3u8 后缀', proxy.playlistKind('https://x/a.m3u8?token=1', ''), 'm3u8');
eq('mpegurl Content-Type', proxy.playlistKind('https://x/a', 'application/vnd.apple.mpegurl'), 'm3u8');
eq('mpd 后缀', proxy.playlistKind('https://x/a.mpd', ''), 'mpd');
eq('dash+xml Content-Type', proxy.playlistKind('https://x/a', 'application/dash+xml; charset=utf-8'), 'mpd');
eq('分片不是清单', proxy.playlistKind('https://x/seg.ts', 'video/mp2t'), '');
eq('非清单原样返回', proxy.rewritePlaylist('abc', '', 'https://x/', ENTRY), 'abc');

// net.request 不接受的头
const unsafe = proxy.filterNetRequestHeaders([
  { name: 'Referer', value: 'https://a/b' },
  { name: 'Sec-Fetch-Mode', value: 'cors' },
  { name: 'sec-fetch-site', value: 'cross-site' },
  { name: 'Accept', value: '*/*' }
]);
ok('sec-fetch-* 被丢弃', unsafe.length === 2 && unsafe.every((h) => !/^sec-fetch-/i.test(h.name)), JSON.stringify(unsafe));
ok('其余头保留', unsafe.some((h) => h.name === 'Referer') && unsafe.some((h) => h.name === 'Accept'));
ok('非数组输入返回空数组', proxy.filterNetRequestHeaders(null).length === 0);

// Referer 必须按内核的 referrer policy 归一化（实测：跨源带路径 → ERR_BLOCKED_BY_CLIENT）
eq('跨源只发 origin', proxy.safeReferer('https://missav.ws/en/fc2-ppv-4744291', 'https://c.surrit.com/x/playlist.m3u8'),
  'https://missav.ws/');
eq('同源保留完整路径', proxy.safeReferer('https://c.surrit.com/a/b', 'https://c.surrit.com/x/y.m3u8'),
  'https://c.surrit.com/a/b');
eq('同源不同端口算跨源', proxy.safeReferer('https://c.surrit.com/a/b', 'https://c.surrit.com:8443/x'),
  'https://c.surrit.com/');
eq('https→http 降级不发', proxy.safeReferer('https://missav.ws/en/x', 'http://c.surrit.com/x'), '');
eq('http→http 跨源只发 origin', proxy.safeReferer('http://missav.ws/en/x', 'http://127.0.0.1:8080/x'), 'http://missav.ws/');
eq('已是 origin 形式则不变', proxy.safeReferer('https://missav.ws/', 'https://c.surrit.com/x'), 'https://missav.ws/');
eq('空值返回空', proxy.safeReferer('', 'https://x/y'), '');
eq('非法地址返回空', proxy.safeReferer('not a url', 'https://x/y'), '');

console.log('[17] 智能标题（从视频元素周边文字提取文件名）');
// —— 文本清洗 ——
eq('折叠空白', det.normalizeTitleText('  视频   标题 \n '), '视频 标题');
eq('去末尾时长', det.normalizeTitleText('猫猫的一生 12:34'), '猫猫的一生');
eq('纯时长不被清空', det.normalizeTitleText('12:34'), '12:34');
eq('空值', det.normalizeTitleText(''), '');
eq('null 安全', det.normalizeTitleText(null), '');

// —— 站点名识别 ——
eq('去 www 取主域', det.siteKeyFromHost('www.bilibili.com'), 'bilibili');
eq('二级域名', det.siteKeyFromHost('www.example.com'), 'example');
eq('带端口', det.siteKeyFromHost('www.x.com:8080'), 'x');
eq('空 host', det.siteKeyFromHost(''), '');
ok('站点名本身没有区分度', det.isSiteOnlyText('B站', ['B站']));
ok('host 变体没有区分度', det.isSiteOnlyText('youtube', ['www.youtube.com']));
ok('正常标题不算站点名', !det.isSiteOnlyText('如何做红烧肉', ['www.youtube.com']));

// —— 剥离标题里的站点后缀 ——
eq('剥离 - 站点名', det.stripSiteSuffix('红烧肉做法 - YouTube', ['www.youtube.com']), '红烧肉做法');
eq('剥离 | 站点名', det.stripSiteSuffix('红烧肉做法 | bilibili', ['www.bilibili.com']), '红烧肉做法');
eq('无后缀不动', det.stripSiteSuffix('红烧肉做法', ['www.youtube.com']), '红烧肉做法');
eq('整段就是站点名时不动', det.stripSiteSuffix('YouTube', ['www.youtube.com']), 'YouTube');
// B 站真实写法：og:title 是「标题_哔哩哔哩_bilibili」（无空格下划线）
eq('剥离无空格下划线后缀', det.stripSiteSuffix('红烧肉的做法_哔哩哔哩_bilibili', ['www.bilibili.com', '哔哩哔哩']), '红烧肉的做法');
eq('下划线不是站点名就不动', det.stripSiteSuffix('深度解析_第2集', ['www.bilibili.com', '哔哩哔哩']), '深度解析_第2集');

// —— 候选择优 ——
const th = 'www.bilibili.com';
const tn = ['bilibili'];
eq('周边标题优先于页面标题',
  det.pickSmartTitle([
    { text: '红烧肉做法', source: 'heading', score: 87 },
    { text: '首页', source: 'docTitle', score: 20 }
  ], { host: th, siteNames: tn, fallback: '首页' }).text,
  '红烧肉做法');
eq('没有周边文字时用页面标题（剥后缀）',
  det.pickSmartTitle([
    { text: '红烧肉做法 - bilibili', source: 'docTitle', score: 20 }
  ], { host: th, siteNames: tn, fallback: '' }).text,
  '红烧肉做法');
eq('只剩网站名时退回域名',
  det.pickSmartTitle([
    { text: 'bilibili', source: 'docTitle', score: 20 }
  ], { host: th, siteNames: tn, fallback: 'bilibili' }).text,
  'www.bilibili.com');
eq('导航词被丢弃',
  det.pickSmartTitle([
    { text: '首页', source: 'heading', score: 87 },
    { text: '红烧肉做法', source: 'metaOg', score: 75 }
  ], { host: th, siteNames: tn, fallback: '' }).text,
  '红烧肉做法');
eq('超长段落不算标题',
  det.pickSmartTitle([
    { text: 'x'.repeat(200), source: 'heading', score: 87 },
    { text: '红烧肉做法', source: 'metaOg', score: 75 }
  ], { host: th, siteNames: tn, fallback: '' }).text,
  '红烧肉做法');
eq('权重高的胜出',
  det.pickSmartTitle([
    { text: 'A 标题', source: 'metaOg', score: 75 },
    { text: 'B 标题', source: 'heading', score: 87 }
  ], { host: th, siteNames: tn, fallback: '' }).text,
  'B 标题');
eq('标题超长被截断',
  det.pickSmartTitle([
    { text: 'y'.repeat(150), source: 'metaOg', score: 75 }
  ], { host: th, siteNames: tn, fallback: '', maxLen: 40 }).text.length,
  40);
// —— 真实站点实测场景（Wikimedia 文件页）——
// 页面标题/og:title = "File:Big Buck Bunny medium.ogv - Wikimedia Commons"
// h1 = "File:Big Buck Bunny medium.ogv"；播放器下方还有 <h2>Captions</h2>（字幕区标题）
eq('页面标题以周边标题开头时用更具体的周边标题',
  det.pickSmartTitle([
    { text: 'File:Big Buck Bunny medium.ogv - Wikimedia Commons', source: 'metaOg', score: det.TITLE_SCORE.metaOg },
    { text: 'File:Big Buck Bunny medium.ogv', source: 'heading', score: det.TITLE_SCORE.heading - 15 }
  ], { host: 'commons.wikimedia.org', siteNames: [], fallback: '' }).text,
  'File:Big Buck Bunny medium.ogv');
eq('后置标题权重低于 og:title',
  det.TITLE_SCORE.headingAfter < det.TITLE_SCORE.metaOg, true);
eq('后置标题不会盖过页面标题',
  det.pickSmartTitle([
    { text: 'Captions', source: 'heading', score: det.TITLE_SCORE.headingAfter - 6 },
    { text: 'File:Big Buck Bunny medium.ogv - Wikimedia Commons', source: 'metaOg', score: det.TITLE_SCORE.metaOg }
  ], { host: 'commons.wikimedia.org', siteNames: [], fallback: '' }).text,
  'File:Big Buck Bunny medium.ogv - Wikimedia Commons');
eq('靠近视频的前置标题优先于页面标题',
  det.pickSmartTitle([
    { text: '猫猫的一生', source: 'heading', score: det.TITLE_SCORE.heading - 3 },
    { text: '红烧肉的做法', source: 'metaOg', score: det.TITLE_SCORE.metaOg }
  ], { host: 'www.bilibili.com', siteNames: [], fallback: '' }).text,
  '猫猫的一生');
eq('周边标题离得太远时让位给页面标题',
  det.pickSmartTitle([
    { text: '参考资料', source: 'heading', score: det.TITLE_SCORE.heading - 30 },
    { text: '红烧肉的做法', source: 'metaOg', score: det.TITLE_SCORE.metaOg }
  ], { host: 'www.bilibili.com', siteNames: [], fallback: '' }).text,
  '红烧肉的做法');
eq('空候选且无兜底返回空串',
  det.pickSmartTitle([], { host: '', siteNames: [], fallback: '' }).text,
  '');

// —— 微博实测场景（本轮修复）——
// 独立视频页：播放器容器 title 是「视频播放器」，真正的标题是播放器旁边的文案；
// 博文页：<h3> 是博主昵称（署名栏），正文首句才是视频的说明文字。
console.log('[18] 微博场景（描述文案取标题 / 相对时间 / 署名栏降权）');

// 相对时间：以相对时间开头的是「发布于 xx」这类元数据，不是标题
ok('相对时间开头判为元数据', det.isRelativeTimeText('1分钟前 来自 华为Mate XT 非凡大师'));
ok('「8分钟前 来自 …」也是元数据', det.isRelativeTimeText('8分钟前 来自 华为Mate XT 非凡大师'));
ok('正常标题不是相对时间', !det.isRelativeTimeText('猫：烤肉什么时候上'));
ok('正文首句不是相对时间', !det.isRelativeTimeText('当你意识到，人生本来就是由苦难'));
ok('容器含相对时间', det.containsRelativeTime('价值缠绕 8分钟前 来自 华为Mate XT 非凡大师'));
ok('普通文案不含相对时间', !det.containsRelativeTime('猫：烤肉什么时候上'));

// 播放器 UI 文案没有区分度
ok('播放器 UI 词被丢弃', det.isTitleBlockWord('视频播放器'));
ok('播放器 UI 词（英文）被丢弃', det.isTitleBlockWord('video player'));

// 描述文案取标题
eq('正文首句取标题（贪婪逗号，不会砍成「当你意识到」）',
  det.titleFromDescription(
    '当你意识到，人生本来就是由苦难、误解和遗憾共同铸造的，你反而更容易乐观地活在这个世界上。悲观是清醒，乐观是选择。',
    40),
  '当你意识到，人生本来就是由苦难、误解和遗憾共同铸造的');
eq('首句不超长时整句保留',
  det.titleFromDescription('小猫会用手探主人鼻息。都是猫狗5', 40),
  '小猫会用手探主人鼻息');
eq('链接之前的文字才是标题',
  det.titleFromDescription('小猫会用手探主人鼻息 http://t.cn/AXQODGCR 都是猫狗5', 40),
  '小猫会用手探主人鼻息');
eq('短描述原样返回',
  det.titleFromDescription('猫：烤肉什么时候上', 40),
  '猫：烤肉什么时候上');

// 权重关系：描述文案 > class 标题 > 署名栏 > 容器属性
ok('描述文案权重高于 class 标题', det.TITLE_SCORE.desc > det.TITLE_SCORE.classTitle, true);
ok('描述文案权重高于署名栏', det.TITLE_SCORE.desc > det.TITLE_SCORE.headingByline, true);
ok('容器属性权重低于描述文案', det.TITLE_SCORE.containerAttr < det.TITLE_SCORE.desc, true);
ok('署名栏权重低于普通标题', det.TITLE_SCORE.headingByline < det.TITLE_SCORE.heading, true);

// 微博独立视频页：真实候选集合下的择优
eq('微博视频页取播放器旁边的文案',
  det.pickSmartTitle([
    { text: '视频播放器', source: 'containerAttr', score: det.TITLE_SCORE.containerAttr },
    { text: '猫：烤肉什么时候上', source: 'desc', score: det.TITLE_SCORE.desc },
    { text: '都是猫狗的微博视频 - @都是猫狗 的视频 - 视频 - 微博', source: 'docTitle', score: det.TITLE_SCORE.docTitle },
    { text: 'weibo.com', source: 'host', score: det.TITLE_SCORE.host }
  ], { host: 'weibo.com', siteNames: [], fallback: '都是猫狗的微博视频 - @都是猫狗 的视频 - 视频 - 微博' }).text,
  '猫：烤肉什么时候上');

// 微博博文页：署名栏昵称不能盖过正文文案
eq('微博博文页取正文首句',
  det.pickSmartTitle([
    { text: '视频播放器', source: 'containerAttr', score: det.TITLE_SCORE.containerAttr },
    { text: '价值缠绕', source: 'heading', score: det.TITLE_SCORE.headingByline },
    { text: '当你意识到，人生本来就是由苦难、误解和遗憾共同铸造的', source: 'desc', score: det.TITLE_SCORE.desc },
    { text: '微博', source: 'docTitle', score: det.TITLE_SCORE.docTitle }
  ], { host: 'm.weibo.cn', siteNames: [], fallback: '微博' }).text,
  '当你意识到，人生本来就是由苦难、误解和遗憾共同铸造的');


// —— 微博信息流实测场景（用户下载出「ColorWhiteBlackRedGreenBlueYellowMagenta.mp4」）——
// 那个名字是 video.js 字幕设置弹窗里 <select> 的选项拼成的类名串。
console.log('[19] 类名串过滤（微博信息流实测）');
ok('颜色名拼接的类名被判为标识符',
  det.looksLikeIdentifier('ColorWhiteBlackRedGreenBlueYellowMagenta'));
ok('带 Cyan 的同样判为标识符',
  det.looksLikeIdentifier('ColorWhiteBlackRedGreenBlueYellowMagentaCyan'));
ok('普通英文标题不是标识符', !det.looksLikeIdentifier('How to cook steak'));
ok('单个长单词不是标识符', !det.looksLikeIdentifier('Internationalization'));
ok('短词不是标识符', !det.looksLikeIdentifier('iPhone'));
ok('中文不是标识符', !det.looksLikeIdentifier('当你意识到，人生本来'));
ok('空串按标识符处理', det.looksLikeIdentifier(''));

// 类名串不得成为文件名
eq('类名串被丢弃，取真正的标题',
  det.pickSmartTitle([
    { text: 'ColorWhiteBlackRedGreenBlueYellowMagenta', source: 'desc', score: det.TITLE_SCORE.desc },
    { text: '本来是想认真拍条VCR的', source: 'desc', score: det.TITLE_SCORE.desc - 1 }
  ], { host: 'weibo.com', siteNames: [], fallback: '' }).text,
  '本来是想认真拍条VCR的');
eq('只有类名串时退回页面标题',
  det.pickSmartTitle([
    { text: 'ColorWhiteBlackRedGreenBlueYellowMagenta', source: 'desc', score: det.TITLE_SCORE.desc }
  ], { host: 'weibo.com', siteNames: [], fallback: '微博 – 随时随地发现新鲜事' }).text,
  '微博 – 随时随地发现新鲜事');


console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail === 0 ? 0 : 1);
