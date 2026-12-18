'use strict';

/**
 * 带音频的区域录屏（renderer 侧，运行在主窗口的隔离世界）。
 *
 * 采集链路（与 CDP screencast 的本质区别：CDP 只有帧，没有音频）：
 *   desktopCapturer 源（主进程 IPC 提供）
 *     → getUserMedia({ video: chromeMediaSource:desktop, audio: chromeMediaSource:desktop })
 *     → 隐藏 <video> 播放视频轨
 *     → canvas 按用户选区 drawImage 裁剪
 *     → canvas.captureStream(30) 得到裁剪后的视频轨
 *     → 混入原流的音频轨
 *     → MediaRecorder(vp9/vp8 + opus) → webm blob
 *     → 主进程 IPC 写盘
 *
 * 音频说明：Windows 上 chromeMediaSource:'desktop' 抓的是系统默认输出设备的回环
 * （loopback），所以能录到网页里视频的声音。若系统没有可用音频设备，拿不到
 * 音频轨；此时仍然录画面，并在结果里标 hasAudio:false，由 UI 提示用户。
 *
 * 本文件以普通 <script> 加载，只暴露 window.VideoAudioRecorder 全局对象，
 * 不依赖 require（renderer 是 contextIsolation + nodeIntegration:false）。
 */
(function () {
  function api(name) {
    return window.electronAPI && typeof window.electronAPI[name] === 'function'
      ? window.electronAPI[name]
      : null;
  }

  let session = null;
  let rafId = 0;

  function pickMime() {
    if (!window.MediaRecorder) return '';
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ];
    for (let i = 0; i < candidates.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
      } catch (_) {}
    }
    return '';
  }

  /**
   * 纯函数：webview 内选区 → 桌面采集流的像素裁剪矩形。
   * 抽出来便于单测；start() 内部直接复用。
   */
  function computeCrop(region, wvRect, viewport, streamW, streamH) {
    const vw = Number(viewport && viewport.width) || 0;
    const vh = Number(viewport && viewport.height) || 0;
    const sw0 = Number(streamW) || 0;
    const sh0 = Number(streamH) || 0;
    const scaleX = vw > 0 ? sw0 / vw : 1;
    const scaleY = vh > 0 ? sh0 / vh : 1;
    const absX = (wvRect && wvRect.left) || 0;
    const absY = (wvRect && wvRect.top) || 0;
    let sx = Math.round((absX + ((region && region.x) || 0)) * scaleX);
    let sy = Math.round((absY + ((region && region.y) || 0)) * scaleY);
    let sw = Math.round(((region && region.width) || 0) * scaleX);
    let sh = Math.round(((region && region.height) || 0) * scaleY);
    sx = Math.max(0, Math.min(sx, sw0 - 1));
    sy = Math.max(0, Math.min(sy, sh0 - 1));
    sw = Math.max(2, Math.min(sw, sw0 - sx));
    sh = Math.max(2, Math.min(sh, sh0 - sy));
    return { sx, sy, sw, sh, width: sw, height: sh, scaleX, scaleY };
  }

  function status() {
    if (!session) return { active: false };
    return {
      active: true,
      seconds: Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000)),
      bytes: session.chunks.reduce((n, b) => n + (b.size || 0), 0),
      hasAudio: session.hasAudio,
      width: session.width,
      height: session.height
    };
  }

  /**
   * 启动录制。
   * opts = {
   *   region:       {x,y,width,height}  相对 webview 的 CSS 像素选区
   *   webviewRect:  {left,top,width,height} webview 在窗口中的位置（CSS 像素）
   *   viewport:     {width,height}      主窗口 CSS 视口尺寸
   *   dpr:          number              设备像素比（仅用于限制输出上限）
   *   title:        string
   * }
   */
  async function start(opts) {
    if (session) throw new Error('已有录屏进行中');
    const o = opts || {};
    const region = o.region;
    const wvRect = o.webviewRect || { left: 0, top: 0 };
    const viewport = o.viewport || { width: window.innerWidth, height: window.innerHeight };
    const dpr = Number(o.dpr) || 1;
    if (!region || !(region.width > 8) || !(region.height > 8)) {
      throw new Error('选区无效');
    }

    // 1) 拿桌面采集源
    const sourcesFn = api('fallbackRecordSources');
    if (!sourcesFn) throw new Error('当前版本不支持桌面采集');
    const sources = await sourcesFn();
    if (!Array.isArray(sources) || !sources.length) throw new Error('没有可用的桌面采集源');

    // 优先窗口源（应用自身），其次任意窗口，最后整个屏幕。
    const isWindow = (s) => !!(s && (s.windowId || s.type === 'window'));
    const source = sources.find((s) => isWindow(s) && /mini.?browser/i.test(s.name || '')) ||
      sources.find(isWindow) ||
      sources[0];

    // 2) 视频 + 系统音频（一条 getUserMedia 同时拿，保证时间轴同步）
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'desktop'
          }
        },
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
            maxWidth: 1920,
            maxHeight: 1080
          }
        }
      });
    } catch (e) {
      // 部分系统音频回环不可用：降级为纯画面，仍可录制
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: source.id,
              maxWidth: 1920,
              maxHeight: 1080
            }
          }
        });
      } catch (e2) {
        throw new Error('无法启动桌面采集：' + ((e2 && e2.message) || e2 || '未知错误'));
      }
    }

    const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
    const videoTracks = stream.getVideoTracks ? stream.getVideoTracks() : [];
    if (!videoTracks.length) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      throw new Error('桌面采集没有返回视频轨');
    }

    // 3) 隐藏 video 播放视频轨（muted 避免把自己录进去形成回音）
    const video = document.createElement('video');
    video.srcObject = new MediaStream(videoTracks);
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    try { await video.play(); } catch (_) {}
    // videoWidth 在 play 后才有值；等一小会儿
    if (!video.videoWidth) {
      await new Promise((resolve) => {
        let tries = 0;
        const tick = () => {
          if (video.videoWidth || ++tries > 40) return resolve();
          setTimeout(tick, 50);
        };
        tick();
      });
    }
    const streamW = video.videoWidth || 1280;
    const streamH = video.videoHeight || 720;

    // 4) 选区从 webview 坐标换算到采集流坐标。
    // desktopCapturer 的窗口源覆盖整个应用窗口（含无框窗口内容），
    // streamW/streamH 是物理像素；viewport 是 CSS 像素，比例即 物理/CSS。
    const crop = computeCrop(region, wvRect, viewport, streamW, streamH);
    const sx = crop.sx;
    const sy = crop.sy;
    const sw = crop.sw;
    const sh = crop.sh;
    // 输出尺寸直接用源像素，避免二次缩放损失清晰度
    const outW = sw;
    const outH = sh;

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);
    const canvasStream = canvas.captureStream(30);

    // 5) 视频（裁剪后）+ 音频（原始）混流
    const mixed = new MediaStream();
    const cvTrack = canvasStream.getVideoTracks()[0];
    if (cvTrack) mixed.addTrack(cvTrack);
    audioTracks.forEach((t) => mixed.addTrack(t));

    const mime = pickMime();
    let recorder;
    try {
      recorder = mime ? new MediaRecorder(mixed, {
        mimeType: mime,
        videoBitsPerSecond: 4000000
      }) : new MediaRecorder(mixed);
    } catch (e) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      try { canvasStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      throw new Error('MediaRecorder 初始化失败：' + ((e && e.message) || e));
    }

    const chunks = [];
    session = {
      stream, canvasStream, mixed, video, canvas, ctx,
      sx, sy, sw, sh, outW, outH,
      recorder, chunks, mime: recorder.mimeType || mime,
      hasAudio: audioTracks.length > 0,
      startedAt: Date.now(),
      cancelled: false,
      title: o.title || 'recording',
      sourceName: source.name || ''
    };

    recorder.ondataavailable = (ev) => {
      if (ev && ev.data && ev.data.size) chunks.push(ev.data);
    };
    recorder.onerror = (ev) => {
      // 先清兜底绘制 interval 再置空 session：stop/cancel 都靠 s.drawTimer 引用清理，
      // session=null 后该引用不可达，100ms 的 interval 会一直空转到页面关闭。
      if (session && session.drawTimer) clearInterval(session.drawTimer);
      session = null;
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      try { canvasStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      if (ev && ev.error) console.error('[video-record-audio] recorder error', ev.error);
    };

    // 逐帧绘制。rAF 跟随合成节奏，但窗口隐藏/最小化时 rAF 会暂停，
    // canvas.captureStream 就产不出帧、MediaRecorder 会录到空文件。
    // 所以额外挂一个 setInterval 兜底（10fps），保证录制期间持续有帧。
    const drawFrame = () => {
      if (!session || session.cancelled) return;
      try {
        if (video.readyState >= 2) {
          ctx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);
        }
      } catch (_) {}
    };
    const rafDraw = () => {
      if (!session || session.cancelled) return;
      drawFrame();
      rafId = requestAnimationFrame(rafDraw);
    };
    rafId = requestAnimationFrame(rafDraw);
    session.drawTimer = setInterval(drawFrame, 100);

    // 每 500ms 切一个 chunk，避免内存里攒一个超大 blob， also 便于中途停止
    recorder.start(500);

    return {
      ok: true,
      hasAudio: session.hasAudio,
      width: outW,
      height: outH,
      mime: session.mime,
      source: session.sourceName
    };
  }

  /** 停止并保存。返回主进程写盘结果。 */
  async function stop() {
    if (!session) return { ok: false, error: '没有进行中的录屏' };
    const s = session;
    session = null;
    cancelAnimationFrame(rafId);
    if (s.drawTimer) clearInterval(s.drawTimer);

    const result = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      s.recorder.onstop = () => done({ ok: true, chunks: s.chunks.slice(), cancelled: s.cancelled });
      try { s.recorder.stop(); } catch (e) { done({ ok: false, error: String(e) }); }
      // 兜底超时：MediaRecorder 异常时不要卡死 UI
      setTimeout(() => done({ ok: false, error: '停止录屏超时' }), 15000);
    });

    // 释放采集资源
    try { s.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { s.canvasStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { s.video.srcObject = null; } catch (_) {}

    if (!result.ok || result.cancelled) {
      return result.cancelled ? { ok: false, cancelled: true } : result;
    }
    if (!result.chunks.length) return { ok: false, error: '没有录到任何数据' };

    const blob = new Blob(result.chunks, { type: s.mime || 'video/webm' });
    const buf = await blob.arrayBuffer();
    const saveFn = api('fallbackRecordSave');
    if (!saveFn) return { ok: false, error: '当前版本不支持保存录屏' };

    try {
      const saved = await saveFn({
        buffer: new Uint8Array(buf),
        title: s.title || 'recording',
        mime: s.mime || 'video/webm',
        hasAudio: s.hasAudio,
        width: s.outW,
        height: s.outH
      });
      return Object.assign({}, saved, {
        hasAudio: s.hasAudio,
        width: s.outW,
        height: s.outH,
        mime: s.mime
      });
    } catch (e) {
      return { ok: false, error: '保存录屏失败：' + ((e && e.message) || e) };
    }
  }

  /** 取消：丢弃已录数据，不写盘。 */
  function cancel() {
    if (!session) return;
    session.cancelled = true;
    cancelAnimationFrame(rafId);
    if (session.drawTimer) clearInterval(session.drawTimer);
    try { session.recorder.stop(); } catch (_) {}
    const s = session;
    session = null;
    try { s.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { s.canvasStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { s.video.srcObject = null; } catch (_) {}
  }

  window.VideoAudioRecorder = {
    start,
    stop,
    cancel,
    status,
    computeCrop,
    isSupported: function () {
      return !!(window.MediaRecorder && navigator.mediaDevices &&
        navigator.mediaDevices.getUserMedia && api('fallbackRecordSources'));
    }
  };
})();
