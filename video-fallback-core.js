'use strict';

/**
 * 视频下载兜底的纯逻辑：DRM 判定 + 分片拼接方案。
 * 不依赖 electron / DOM / 网络，可在 Node 中直接单测（test-video-fallback-core.js）。
 *
 * 兜底分两条路：
 *   ① 无 DRM —— 捕获播放器实际收到的媒体分片（SourceBuffer.appendBuffer / fetch），
 *      按序拼接成一个本地文件（fMP4 直接 concat 即可播放；TS 交给 ffmpeg 转封装）。
 *   ② 有 DRM —— 明文不经过 JS，捕获不到；改为区域录屏（见 video-recorder.js）。
 */

/**
 * 判定当前页面/视频是否受 DRM(EME) 保护。
 *
 * 证据分级（任一命中即判为 DRM）：
 *  - mediaKeys：video.mediaKeys 非 null，说明已绑定 CDM —— 最强证据
 *  - encrypted事件：页面收到过 encrypted 事件（WebM/CENC 初始化数据）
 *  - emeCalls：页面调用过 requestMediaKeySystemAccess / generateRequest
 *  - srcScheme：源地址使用 drm:// 或带明显 DRM 参数（兜底线索，避免误判）
 *
 * @param {object} signals
 * @param {boolean} [signals.mediaKeys]
 * @param {boolean} [signals.encryptedEvent]
 * @param {number|boolean} [signals.emeCalls]
 * @param {string} [signals.srcScheme]
 * @returns {{drm:boolean, reasons:string[], confidence:'high'|'medium'|'low'}}
 */
function assessDrm(signals) {
  const s = signals || {};
  const reasons = [];
  if (s.mediaKeys) reasons.push('video.mediaKeys 已绑定 CDM');
  if (s.encryptedEvent) reasons.push('收到 encrypted 事件（CENC 加密媒体）');
  if (Number(s.emeCalls) > 0) reasons.push('页面调用过 EME API ' + s.emeCalls + ' 次');
  if (typeof s.srcScheme === 'string' && /^(drm|widevine|fairplay|playready):/i.test(s.srcScheme)) {
    reasons.push('源地址使用 DRM 协议: ' + s.srcScheme);
  }
  let confidence = 'low';
  if (s.mediaKeys || s.encryptedEvent) confidence = 'high';
  else if (Number(s.emeCalls) > 0) confidence = 'medium';
  return { drm: reasons.length > 0, reasons, confidence };
}

/**
 * 依据捕获到的分片内容推断容器格式，决定拼接方式。
 *
 * 判据（只读前若干字节，不做完整解析）：
 *  - fMP4：出现 'ftyp'(init) 或 'moof'(media segment) box
 *  - TS  ：0x47 同步字节，且 (0x47 出现位置间隔约 188 字节)
 *  - unknown：兜底按二进制拼接，交给 ffmpeg 探测
 *
 * @param {Array<Buffer|Uint8Array>} chunks 分片字节数组
 * @returns {{format:'fmp4'|'ts'|'unknown', strategy:'concat-mp4'|'concat-ts'|'ffmpeg-probe',
 *            initSegments:number, mediaSegments:number, note:string}}
 */
function planFragmentMerge(chunks) {
  const list = Array.isArray(chunks) ? chunks.filter((c) => c && c.length) : [];
  if (!list.length) {
    return {
      format: 'unknown', strategy: 'ffmpeg-probe', initSegments: 0, mediaSegments: 0,
      note: '没有捕获到任何分片'
    };
  }
  let fmp4 = 0;
  let ts = 0;
  let init = 0;
  let media = 0;
  for (const c of list) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    const ascii4 = b.length >= 8 ? b.toString('latin1', 4, 8) : '';
    const ascii0 = b.length >= 8 ? b.toString('latin1', 0, 4) : '';
    if (ascii4 === 'ftyp' || ascii0 === 'ftyp' || ascii4 === 'styp') {
      fmp4++;
      init++;
    } else if (ascii4 === 'moof' || ascii0 === 'moof' || ascii4 === 'mdat') {
      fmp4++;
      media++;
    } else if (b[0] === 0x47 && (b.length < 188 || b[188] === 0x47)) {
      ts++;
    }
  }
  let format = 'unknown';
  let strategy = 'ffmpeg-probe';
  let note = '分片格式未识别，按二进制拼接，产物可能无法播放';
  if (fmp4 > 0 && fmp4 >= ts) {
    format = 'fmp4';
    // fMP4 的分片（init + moof/mdat）按序 concat 后本身就是合法 MP4；
    // init 缺失（捕获启动太晚）时拼接产物没有 moov 元数据，实际无从修复——
    // 文案如实说明风险，不再承诺「ffmpeg 尝试修复」（finishCapture 并没有这一步）。
    strategy = init > 0 ? 'concat-mp4' : 'ffmpeg-probe';
    note = init > 0
      ? 'fMP4 分片含 init segment，按序拼接后即为可播放 MP4'
      : 'fMP4 分片缺少 init segment，拼接产物缺少 moov 元数据，可能无法播放';
  } else if (ts > 0) {
    format = 'ts';
    strategy = 'concat-ts';
    note = 'TS 分片按序拼接后用 ffmpeg -c copy 转封装为 MP4';
  }
  return { format, strategy, initSegments: init, mediaSegments: media, note };
}

/**
 * 拼接分片为单个 Buffer（不做格式转换，只按顺序连接字节）。
 * @param {Array<Buffer|Uint8Array>} chunks
 * @returns {Buffer}
 */
function concatFragments(chunks) {
  const list = Array.isArray(chunks) ? chunks.filter((c) => c && c.length) : [];
  const parts = list.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)));
  return Buffer.concat(parts);
}

/**
 * 把录屏选区（CSS 像素，相对 webview 视口）换算为 ffmpeg crop 参数。
 *
 * 注意：CDP screencast 输出的帧尺寸是设备像素（deviceScaleFactor 参与），
 * 而页面里 getBoundingClientRect 给的是 CSS 像素 —— 必须乘 scale，
 * 否则高分屏上裁剪区域会偏到左上角。
 *
 * @param {{x:number,y:number,width:number,height:number}} region CSS 像素选区
 * @param {number} deviceScaleFactor 设备像素比
 * @param {{width:number,height:number}} frameSize screencast 帧尺寸（设备像素）
 * @returns {{crop:string, width:number, height:number, x:number, y:number}}
 */
function regionToCrop(region, deviceScaleFactor, frameSize) {
  const r = region || {};
  const scale = Number(deviceScaleFactor) > 0 ? Number(deviceScaleFactor) : 1;
  const frame = frameSize || { width: 0, height: 0 };
  let x = Math.max(0, Math.round((Number(r.x) || 0) * scale));
  let y = Math.max(0, Math.round((Number(r.y) || 0) * scale));
  let w = Math.round((Number(r.width) || 0) * scale);
  let h = Math.round((Number(r.height) || 0) * scale);
  // 偶数化：H.264 的 yuv420p 要求宽高为偶数，否则 ffmpeg 会自动减 1，
  // 这里先对齐，避免输出尺寸与选区不一致。
  w = w - (w % 2);
  h = h - (h % 2);
  if (frame.width > 0) x = Math.min(x, Math.max(0, frame.width - 2));
  if (frame.height > 0) y = Math.min(y, Math.max(0, frame.height - 2));
  if (frame.width > 0 && w > frame.width - x) w = frame.width - x;
  if (frame.height > 0 && h > frame.height - y) h = frame.height - y;
  w = Math.max(2, w - (w % 2));
  h = Math.max(2, h - (h % 2));
  return { crop: `${w}:${h}:${x}:${y}`, width: w, height: h, x, y };
}

/**
 * 选区是否足够大（小于阈值的选区通常是误拖，不应开始录制）。
 * @param {{width:number,height:number}} region
 * @param {number} [minEdge=32]
 */
function isValidRegion(region, minEdge) {
  const r = region || {};
  const min = Number(minEdge) > 0 ? Number(minEdge) : 32;
  return (Number(r.width) || 0) >= min && (Number(r.height) || 0) >= min;
}

/** 生成捕获会话 id（不带随机性以外语义）。 */
function makeSessionId(now, rand) {
  return 'cap-' + (Number(now) || Date.now()).toString(36) + '-' + String(rand || '').slice(0, 6);
}

module.exports = {
  assessDrm,
  planFragmentMerge,
  concatFragments,
  regionToCrop,
  isValidRegion,
  makeSessionId
};
