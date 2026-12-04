'use strict';

/**
 * DASH 分轨下载的纯逻辑：解析 ffprobe 对 MPD 的流枚举、按用户所选 Representation 挑流。
 *
 * 【为什么需要它】
 * DASH 的高码率视频普遍音视频分离：一个 .mpd 里有若干视频 Representation（各分辨率/码率）
 * 和音频 Representation。直接 `ffmpeg -i x.mpd` 只会拿到 ffmpeg 自己挑的一路，
 * 既不一定是你要的清晰度，也经常没有声音。所以要：
 *   ① ffprobe 枚举 MPD 的全部流（拿到流索引）；
 *   ② 按 Representation ID（ffprobe 把它放在 tags.id 里）精确选中视频流与音频流；
 *   ③ 分别下载两条轨道（-map 0:<idx>），最后 mux 合成。
 *
 * 实测（ffmpeg 8.1，dash demuxer）：ffprobe -show_streams 对 MPD 会为每条 Representation
 * 输出一条流，tags.id = MPD 里 Representation 的 id，tags.variant_bitrate = 其 bandwidth。
 * 输入侧 -ss 在 dash demuxer 上可用，因此每条轨道都能沿用「暂停=杀进程+断点续传」的语义。
 *
 * 本模块不依赖 electron / 子进程，可在 Node 里直接单测。
 */

/**
 * 解析 `ffprobe -show_streams -of json` 的输出。
 *
 * @param {string|object} input JSON 文本或已解析对象
 * @returns {Array<{index:number,type:string,codec:string,width:number,height:number,
 *   bitrate:number,repId:string,variantBitrate:number}>}
 *   解析失败返回空数组（调用方据此退化为「自动选流」）。
 */
function parseProbeStreams(input) {
  let j = input;
  if (typeof input === 'string') {
    try {
      j = JSON.parse(input);
    } catch (_) {
      return [];
    }
  }
  const list = j && Array.isArray(j.streams) ? j.streams : [];
  return list
    .filter((s) => s && (s.codec_type === 'video' || s.codec_type === 'audio'))
    .map((s, i) => {
      const tags = s.tags || {};
      return {
        index: Number.isFinite(Number(s.index)) ? Number(s.index) : i,
        type: s.codec_type || '',
        codec: s.codec_name || '',
        width: Number(s.width) || 0,
        height: Number(s.height) || 0,
        bitrate: Number(s.bit_rate) || 0,
        // MPD 里 Representation 的 id —— 精确选流全靠它
        repId: String(tags.id != null ? tags.id : tags.ID != null ? tags.ID : ''),
        // MPD 声明的带宽（比 bit_rate 更接近清单里的 bandwidth）
        variantBitrate: Number(tags.variant_bitrate) || 0
      };
    });
}

/** 该流的「有效带宽」：优先用清单声明值，其次用探测到的码率。 */
function effectiveBandwidth(s) {
  return (s && (s.variantBitrate || s.bitrate)) || 0;
}

/**
 * 在候选流里挑一条：先按 Representation ID 精确匹配，再按分辨率/带宽找最接近的。
 *
 * @param {Array} list  同类型的候选流
 * @param {object} want { repId, height, bandwidth }
 * @returns {object|null}
 */
function matchStream(list, want) {
  if (!list || !list.length) return null;
  const w = want || {};
  if (w.repId) {
    const exact = list.find((s) => String(s.repId) === String(w.repId));
    if (exact) return exact;
  }
  if (w.height > 0 || w.bandwidth > 0) {
    // 找不到 ID 时退化为「最接近」：分辨率差权重更高（用户认的是清晰度），
    // 带宽差按相对值算，避免大码率档位天然吃亏。
    let best = null;
    let bestScore = Infinity;
    list.forEach((s) => {
      const dh = w.height > 0 ? Math.abs((s.height || 0) - w.height) : 0;
      const db =
        w.bandwidth > 0
          ? Math.abs(effectiveBandwidth(s) - w.bandwidth) / Math.max(1, w.bandwidth)
          : 0;
      const score = dh * 10 + db;
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    });
    if (best) return best;
  }
  return null;
}

/** 「自动选流」：分辨率最高优先，其次带宽最大。 */
function bestStream(list) {
  if (!list || !list.length) return null;
  return list.slice().sort((a, b) => {
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    return effectiveBandwidth(b) - effectiveBandwidth(a);
  })[0];
}

/**
 * 选出要下载的视频流与音频流。
 *
 * @param {Array} streams parseProbeStreams 的结果
 * @param {object} [want]
 *   videoRepId / videoHeight / videoBandwidth：用户所选视频 Representation 的信息（可全空 = 自动）
 *   audioRepId：指定音频 Representation（一般不指定，取码率最高的一条）
 * @returns {{video: object|null, audio: object|null, videoFallback: boolean, audioFallback: boolean}}
 *   fallback 表示「没能按所选精确匹配，退化成了自动选流」，调用方可在界面上提示。
 */
function pickDashStreams(streams, want) {
  const list = Array.isArray(streams) ? streams : [];
  const w = want || {};
  const videos = list.filter((s) => s.type === 'video');
  const audios = list.filter((s) => s.type === 'audio');

  const wantedVideo = matchStream(videos, {
    repId: w.videoRepId,
    height: Number(w.videoHeight) || 0,
    bandwidth: Number(w.videoBandwidth) || 0
  });
  const video = wantedVideo || bestStream(videos);
  const videoFallback = !!(wantedVideo === null && (w.videoRepId || w.videoHeight || w.videoBandwidth) && video);

  const wantedAudio = matchStream(audios, { repId: w.audioRepId });
  const audio = wantedAudio || bestStream(audios);
  const audioFallback = !!(wantedAudio === null && w.audioRepId && audio);

  return { video, audio, videoFallback, audioFallback };
}

/**
 * 生成 `-map` 用的流说明符。
 * 有流索引时用 `0:<index>`（精确），否则退化为 `0:v:0` / `0:a:0`（交给 ffmpeg 自己挑）。
 */
function mapSpecOf(stream, kind) {
  if (stream && Number.isFinite(stream.index)) return '0:' + stream.index;
  return kind === 'audio' ? '0:a:0' : '0:v:0';
}

module.exports = {
  parseProbeStreams,
  effectiveBandwidth,
  matchStream,
  bestStream,
  pickDashStreams,
  mapSpecOf
};
