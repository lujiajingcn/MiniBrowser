'use strict';

/**
 * DASH 分轨下载的纯逻辑单测（不需要 electron / ffmpeg）。
 *
 * 覆盖三块：
 *  1) video-dash.js：ffprobe 流枚举解析、按 Representation 选流、-map 说明符
 *  2) video-ffmpeg.js 的分轨参数：buildTrackArgs / buildMuxArgs
 *  3) buildConcatArgs 的纯音频拼接（音频轨自己被暂停过时要把分段拼起来）
 *
 * 跑法：node test-video-dash.js
 */

const dash = require('./video-dash');
const { buildTrackArgs, buildMuxArgs, buildConcatArgs } = require('./video-ffmpeg');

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

// ffprobe 对 MPD 的真实输出形态（实测 ffmpeg 8.1：tags.id = Representation id，
// tags.variant_bitrate = MPD 里的 bandwidth）
const PROBE = {
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 640, height: 360, bit_rate: '114688', tags: { id: '0', variant_bitrate: '193078' } },
    { index: 1, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, bit_rate: '364596', tags: { id: '1', variant_bitrate: '752448' } },
    { index: 2, codec_type: 'audio', codec_name: 'aac', bit_rate: '120570', tags: { id: '2', variant_bitrate: '125867', language: 'und' } }
  ]
};

console.log('[1] parseProbeStreams');
{
  const list = dash.parseProbeStreams(JSON.stringify(PROBE));
  ok('解析出 3 条流', list.length === 3, JSON.stringify(list));
  ok('流索引保留', list[0].index === 0 && list[1].index === 1 && list[2].index === 2);
  ok('Representation ID 来自 tags.id', list[1].repId === '1', list[1].repId);
  ok('清单带宽来自 tags.variant_bitrate', list[1].variantBitrate === 752448, String(list[1].variantBitrate));
  ok('分辨率解析为数字', list[1].width === 1920 && list[1].height === 1080);
  ok('音频流没有分辨率', list[2].width === 0 && list[2].height === 0);

  ok('非法 JSON 返回空数组', dash.parseProbeStreams('not json').length === 0);
  ok('缺 streams 字段返回空数组', dash.parseProbeStreams('{}').length === 0);
  ok('直接传对象也能解析', dash.parseProbeStreams(PROBE).length === 3);
  ok('非音视频流被过滤', dash.parseProbeStreams({ streams: [{ index: 0, codec_type: 'subtitle' }] }).length === 0);
  ok('缺 index 时按下标兜底', dash.parseProbeStreams({ streams: [{ codec_type: 'video', width: 10, height: 20 }] })[0].index === 0);
}

console.log('[2] pickDashStreams');
{
  const list = dash.parseProbeStreams(PROBE);

  const byId = dash.pickDashStreams(list, { videoRepId: '1' });
  ok('按 Representation ID 精确选中视频流', byId.video && byId.video.repId === '1' && byId.video.index === 1);
  ok('音频默认取码率最高的一条', byId.audio && byId.audio.index === 2);
  ok('精确命中不算降级', byId.videoFallback === false && byId.audioFallback === false);

  const low = dash.pickDashStreams(list, { videoRepId: '0' });
  ok('选中低清档时不会拿成高清', low.video && low.video.height === 360, JSON.stringify(low.video));

  const byHeight = dash.pickDashStreams(list, { videoHeight: 1080, videoBandwidth: 752448 });
  ok('按分辨率+带宽也能命中', byHeight.video && byHeight.video.repId === '1');

  const auto = dash.pickDashStreams(list, {});
  ok('自动选流取最高分辨率', auto.video && auto.video.height === 1080);
  ok('自动选流也有音频', auto.audio && auto.audio.type === 'audio');

  const missing = dash.pickDashStreams(list, { videoRepId: 'no-such-rep' });
  ok('ID 找不到时退化为自动选流并标记 fallback', missing.video && missing.video.height === 1080 && missing.videoFallback === true);

  const noAudio = dash.pickDashStreams(list.filter((s) => s.type === 'video'), {});
  ok('没有音频流时 audio 为 null', noAudio.audio === null);

  ok('空列表不抛错', dash.pickDashStreams([], {}).video === null);
  ok('非数组输入不抛错', dash.pickDashStreams(null, null).video === null);

  // 只有一条视频流时，即使指定了不存在的分辨率也该选它
  const single = dash.pickDashStreams([list[0]], { videoHeight: 1080 });
  ok('单条视频流时退化为它', single.video && single.video.index === 0);
}

console.log('[3] mapSpecOf');
{
  const list = dash.parseProbeStreams(PROBE);
  ok('有索引时用 0:<index>', dash.mapSpecOf(list[1], 'video') === '0:1');
  ok('音频同理', dash.mapSpecOf(list[2], 'audio') === '0:2');
  ok('无流对象时视频退化为 0:v:0', dash.mapSpecOf(null, 'video') === '0:v:0');
  ok('无流对象时音频退化为 0:a:0', dash.mapSpecOf(null, 'audio') === '0:a:0');
}

console.log('[4] buildTrackArgs');
{
  const args = buildTrackArgs('https://x/manifest.mpd', 'C:\\out\\a.track-v.mp4',
    { ua: 'UA/1', referer: 'https://page.example/p', cookie: 'k=v' }, '127.0.0.1:7890',
    { trackKind: 'video', mapSpec: '0:1' });

  const iIdx = args.indexOf('-i');
  ok('-i 在输入选项之后', iIdx > args.indexOf('-user_agent'));
  ok('带 -map 0:1', args[args.indexOf('-map') + 1] === '0:1');
  ok('默认 -c copy', args.includes('-c') && args[args.indexOf('-c') + 1] === 'copy');
  ok('带 UA', args[args.indexOf('-user_agent') + 1] === 'UA/1');
  ok('带 Cookie 头', args.join(' ').includes('Cookie: k=v'));
  ok('带 Referer/Origin（origin 形式）', args.join(' ').includes('Referer: https://page.example/'));
  ok('带代理', args[args.indexOf('-http_proxy') + 1] === 'http://127.0.0.1:7890');
  ok('输出路径在最后', args[args.length - 1] === 'C:\\out\\a.track-v.mp4');
  ok('丢弃字幕与数据流', args.includes('-sn') && args.includes('-dn'));

  const seek = buildTrackArgs('https://x/m.mpd', 'o.mp4', {}, '', { trackKind: 'audio', mapSpec: '0:2', startSeconds: 12.5 });
  ok('输入侧 -ss 在 -i 之前', seek.indexOf('-ss') < seek.indexOf('-i'));
  ok('-ss 时间格式正确', seek[seek.indexOf('-ss') + 1] === '00:00:12.500', seek[seek.indexOf('-ss') + 1]);

  const reVideo = buildTrackArgs('u', 'o.mp4', {}, '', { trackKind: 'video', mapSpec: '0:1', reencode: true });
  ok('视频轨重编码用 libx264', reVideo.includes('libx264') && !reVideo.includes('aac'));
  const reAudio = buildTrackArgs('u', 'o.mp4', {}, '', { trackKind: 'audio', mapSpec: '0:2', reencode: true });
  ok('音频轨重编码用 aac', reAudio.includes('aac') && !reAudio.includes('libx264'));

  const noSpec = buildTrackArgs('u', 'o.mp4', {}, '', { trackKind: 'audio' });
  ok('缺 mapSpec 时按轨道类型兜底', noSpec[noSpec.indexOf('-map') + 1] === '0:a:0');
}

console.log('[5] buildMuxArgs');
{
  const args = buildMuxArgs('v.mp4', 'a.mp4', 'out.mp4');
  ok('两个输入', args.filter((a) => a === '-i').length === 2);
  ok('映射视频与音频', args[args.indexOf('-map') + 1] === '0:v:0' && args.includes('1:a:0'));
  ok('默认不重编码', args[args.indexOf('-c') + 1] === 'copy');
  ok('faststart', args.includes('+faststart'));
  ok('输出路径在最后', args[args.length - 1] === 'out.mp4');

  const videoOnly = buildMuxArgs('v.mp4', '', 'out.mp4');
  ok('无音频轨时只有一个输入', videoOnly.filter((a) => a === '-i').length === 1);
  ok('无音频轨时不映射音频', !videoOnly.includes('1:a:0'));

  const re = buildMuxArgs('v.mp4', 'a.mp4', 'out.mp4', { reencode: true });
  ok('重编码时用 libx264 + aac', re.includes('libx264') && re.includes('aac'));

  let threw = false;
  try {
    buildMuxArgs('', 'a.mp4', 'out.mp4');
  } catch (_) {
    threw = true;
  }
  ok('缺视频轨时抛错', threw);
}

console.log('[6] buildConcatArgs 纯音频拼接');
{
  const built = buildConcatArgs(
    [{ path: 'a1.mp4', trimHead: 0 }, { path: 'a2.mp4', trimHead: 3 }],
    'audio.mp4',
    { audioOnly: true }
  );
  const fc = built.args[built.args.indexOf('-filter_complex') + 1];
  ok('只拼音频流', fc.includes('[0:a]') && fc.includes('[1:a]') && !fc.includes(':v]'));
  ok('第二段裁掉重叠头', fc.includes('atrim=start=3.000'));
  ok('concat 为 v=0:a=1', fc.includes('concat=n=2:v=0:a=1'));
  ok('只映射音频', built.args[built.args.indexOf('-map') + 1] === '[a]' && !built.args.includes('[v]'));
  ok('音频重编码为 aac', built.args.includes('aac') && !built.args.includes('libx264'));

  // 视频轨分段：必须走纯视频 concat，否则 filter 去 map 不存在的音轨会失败
  const v = buildConcatArgs([{ path: 'v1.mp4' }, { path: 'v2.mp4', trimHead: 2 }], 'video.mp4',
    { audioModes: [false, false] });
  const vfc = v.args[v.args.indexOf('-filter_complex') + 1];
  ok('视频轨分段走纯视频 concat', vfc.includes('concat=n=2:v=1:a=0') && !vfc.includes('[0:a]'));
  ok('视频轨拼接带 -an', v.args.includes('-an'));

  // 默认（音视频都有）行为不能被改坏
  const av = buildConcatArgs([{ path: 'p1.mp4' }, { path: 'p2.mp4', trimHead: 1 }], 'out.mp4');
  const avfc = av.args[av.args.indexOf('-filter_complex') + 1];
  ok('默认仍是音视频双流 concat', avfc.includes('concat=n=2:v=1:a=1'));
  ok('默认映射 [v] 与 [a]', av.args.includes('[v]') && av.args.includes('[a]'));
}

console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail === 0 ? 0 : 1);
