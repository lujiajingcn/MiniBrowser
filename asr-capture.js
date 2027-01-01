'use strict';

/**
 * 麦克风采集（渲染层，普通 <script> 加载，暴露 window.MBAsrCapture）。
 *
 * 采集链路：
 *   getUserMedia({audio}) → AudioContext(16kHz) → ScriptProcessorNode
 *     → Float32 转 Int16（小端）→ 分块累积
 *     → stop() 时拼成一条 PCM16 并 base64 交给主进程
 *
 * 【为什么用 ScriptProcessor 而不是 AudioWorklet】
 * AudioWorklet.addModule 要加载一个独立脚本文件，而本项目的页面是 file:// 打开的，
 * file:// 下的模块脚本会被浏览器拦掉；ScriptProcessorNode 不需要额外文件，
 * 缺点是回调跑在渲染主线程上——录音片段很短，这点开销可以接受。
 *
 * 【为什么不在这里做 WAV 封装】
 * WAV 头是纯字节拼装，放在主进程 asr-protocol.js 里可以脱离浏览器单测
 * （见 test-asr-protocol.js），渲染层只负责把 PCM 原样送上去。
 *
 * 【隐私】这里只在本机采音频，不落盘、不上传；上传由主进程在用户点「停止」后一次性发起。
 */

(function () {
  const TARGET_RATE = 16000;   // 各家 ASR 通用采样率（16k 单声道）
  const FRAME_SIZE = 4096;

  let ctx = null;
  let stream = null;
  let source = null;
  let processor = null;
  let sink = null;
  let chunks = [];
  let sampleRate = TARGET_RATE;
  let startedAt = 0;
  let recording = false;
  let levelCb = null;

  function supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
      (window.AudioContext || window.webkitAudioContext));
  }

  function isRecording() {
    return recording;
  }

  /** 把浏览器的报错翻成人话：权限、设备、占用各说各的。 */
  function friendlyError(e) {
    const name = (e && e.name) || '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return '麦克风权限被拒绝。请在浏览器设置里允许本站使用麦克风；' +
        'Windows 还需要在「设置 → 隐私和安全性 → 麦克风」里打开「允许桌面应用访问麦克风」。';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return '没有找到麦克风设备。';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return '麦克风被其它程序占用，关闭占用后重试。';
    }
    return (e && e.message) ? String(e.message) : String(e);
  }

  function cleanup() {
    recording = false;
    if (processor) {
      try { processor.onaudioprocess = null; } catch (_) { /* ignore */ }
      try { processor.disconnect(); } catch (_) { /* ignore */ }
    }
    if (source) {
      try { source.disconnect(); } catch (_) { /* ignore */ }
    }
    if (sink) {
      try { sink.disconnect(); } catch (_) { /* ignore */ }
    }
    if (stream) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    }
    if (ctx) {
      try { ctx.close(); } catch (_) { /* ignore */ }
    }
    ctx = null;
    stream = null;
    source = null;
    processor = null;
    sink = null;
  }

  /** Float32 → Int16 小端（与 WAV 的 PCM 格式一致）。 */
  function floatToInt16(input) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  /** 累积的 PCM → base64（渲染层没有 Buffer，用 btoa 分块转）。 */
  function pcmToBase64() {
    let total = 0;
    for (const c of chunks) total += c.length;
    const all = new Int16Array(total);
    let off = 0;
    for (const c of chunks) {
      all.set(c, off);
      off += c.length;
    }
    const bytes = new Uint8Array(all.buffer, all.byteOffset, all.byteLength);
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + step, bytes.length)));
    }
    return btoa(bin);
  }

  /**
   * 开始录音。
   * @param {{onLevel?:function}} opts onLevel 收到 0~1 的音量值（用于画电平条）
   */
  async function start(opts) {
    if (recording) throw new Error('已经在录音了');
    if (!supported()) throw new Error('当前环境不支持麦克风采集');
    const o = (opts && typeof opts === 'object') ? opts : {};
    levelCb = typeof o.onLevel === 'function' ? o.onLevel : null;
    chunks = [];

    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ sampleRate: TARGET_RATE });
    // 以 context 实际采样率为准（个别设备不支持 16k 时内核会重采样）。
    sampleRate = ctx.sampleRate || TARGET_RATE;
    try {
      if (ctx.state === 'suspended') await ctx.resume();
    } catch (_) { /* ignore */ }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (e) {
      cleanup();
      throw new Error(friendlyError(e));
    }

    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(FRAME_SIZE, 1, 1);
    processor.onaudioprocess = (ev) => {
      if (!recording) return;
      const input = ev.inputBuffer.getChannelData(0);
      chunks.push(floatToInt16(input));
      if (levelCb) {
        let sum = 0;
        for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
        const rms = Math.sqrt(sum / (input.length || 1));
        try { levelCb(rms); } catch (_) { /* 忽略回调异常 */ }
      }
    };
    // 必须连到 destination 才会持续触发 onaudioprocess；
    // 中间挂一个增益为 0 的节点，麦克风声音不会从扬声器放出来。
    sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(processor);
    processor.connect(sink);
    sink.connect(ctx.destination);

    recording = true;
    startedAt = Date.now();
    return { sampleRate, channels: 1 };
  }

  /** 停止录音并交出音频数据（不负责上传）。 */
  function stop() {
    if (!recording) return null;
    recording = false;
    const durationMs = Date.now() - startedAt;
    const pcmBase64 = pcmToBase64();
    cleanup();
    chunks = [];
    return { pcmBase64, sampleRate, channels: 1, durationMs };
  }

  /** 放弃这次录音（不识别、不上传）。 */
  function cancel() {
    recording = false;
    cleanup();
    chunks = [];
  }

  window.MBAsrCapture = {
    start,
    stop,
    cancel,
    isRecording,
    supported
  };
})();
