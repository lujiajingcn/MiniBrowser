'use strict';

/**
 * 语音识别（ASR）纯逻辑。
 *
 * 负责：
 *  - 配置校验与服务商预设（接口地址 / 模型 / 协议模式 / 语言 / 单次时长上限）
 *  - PCM16 → WAV 封装（各家 ASR 接口都收 wav，统一在主进程封装）
 *  - 两种请求体的构造：OpenAI 兼容 multipart / Qwen 兼容 JSON
 *  - 响应解析（各家返回结构不同：text / choices[0].message.content / output.text）
 *
 * 不依赖 Electron 与 DOM，可在 Node 中直接单测（test-asr-protocol.js）。
 * 网络、密钥加密与 IPC 都在 asr-core.js。
 */

// 协议模式：
//  openai   —— POST {baseUrl}/audio/transcriptions，multipart/form-data（OpenAI / 硅基流动 / Groq 等）
//  qwen     —— POST {baseUrl}/chat/completions，JSON + input_audio（阿里云百炼 Qwen3-ASR-Flash 等）
//  deepseek —— POST {baseUrl}/tools/asr，multipart/form-data（DeepSeek 官方语音识别，只要 file 字段）
const MODES = ['openai', 'qwen', 'deepseek'];

const PRESETS = [
  { id: 'deepseek', label: 'DeepSeek（语音识别）', baseUrl: 'https://api.deepseek.com/v1', model: '', mode: 'deepseek' },
  { id: 'dashscope', label: '阿里云百炼（Qwen3-ASR-Flash）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash', mode: 'qwen' },
  { id: 'openai', label: 'OpenAI（语音识别）', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', mode: 'openai' },
  { id: 'siliconflow', label: '硅基流动（SenseVoice）', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', mode: 'openai' },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '', mode: 'openai' }
];

const DEFAULT_CONFIG = {
  enabled: false,
  provider: 'deepseek',
  baseUrl: PRESETS[0].baseUrl,
  model: PRESETS[0].model,
  mode: PRESETS[0].mode,
  apiKey: '',
  language: 'zh',
  maxSeconds: 60,
  // 复用智能体的接口与密钥：同一把 API key 同时用于对话和语音识别。
  // DeepSeek / OpenAI / 硅基流动 / 百炼都支持，这里默认打开。
  inheritAgent: true
};

const MIN_AUDIO_SECONDS = 5;
const MAX_AUDIO_SECONDS = 300;

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function trimSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** 密钥脱敏：只给渲染层看头尾，绝不回明文。 */
function maskApiKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

/**
 * 配置补丁校验。
 * apiKey === undefined 表示「不修改密钥」；空串表示清除。
 */
function normalizeConfig(patch, current) {
  const base = Object.assign({}, DEFAULT_CONFIG, current || {});
  const next = Object.assign({}, base);
  const p = (patch && typeof patch === 'object') ? patch : {};
  if ('enabled' in p) next.enabled = !!p.enabled;
  if ('provider' in p) {
    const id = String(p.provider || '').trim();
    if (!/^[a-z0-9_-]{1,32}$/i.test(id)) return { ok: false, error: '服务商 id 不合法' };
    next.provider = id;
  }
  if ('baseUrl' in p) {
    const raw = trimSlash(p.baseUrl == null ? '' : p.baseUrl);
    if (raw && !safeHttpUrl(raw)) return { ok: false, error: '接口地址必须是 http(s) URL' };
    next.baseUrl = raw;
  }
  // 先应用 mode，再按「更新后的模式」校验 model，避免同一次补丁里
  // { mode: 'openai', model: '' } 借用旧模式 deepseek 绕过非空校验。
  if ('mode' in p) {
    const m = String(p.mode || '').trim();
    if (MODES.indexOf(m) < 0) return { ok: false, error: '协议模式只能是 openai / qwen / deepseek' };
    next.mode = m;
  }
  if ('model' in p) {
    const m = String(p.model == null ? '' : p.model).trim();
    // DeepSeek 语音识别不需要模型名（接口只收 file 字段），其余模式必须有。
    if (!m && next.mode !== 'deepseek') return { ok: false, error: '模型名不能为空' };
    next.model = m;
  }
  if ('inheritAgent' in p) next.inheritAgent = !!p.inheritAgent;
  if (p.apiKey !== undefined && p.apiKey !== null) {
    next.apiKey = String(p.apiKey).trim();
  }
  if ('language' in p) {
    const l = String(p.language == null ? '' : p.language).trim();
    if (l && !/^[a-zA-Z-]{1,16}$/.test(l)) return { ok: false, error: '语言代码不合法' };
    next.language = l;
  }
  if ('maxSeconds' in p) {
    const n = parseInt(p.maxSeconds, 10);
    if (!Number.isFinite(n) || n < MIN_AUDIO_SECONDS || n > MAX_AUDIO_SECONDS) {
      return { ok: false, error: '单次录音上限需在 ' + MIN_AUDIO_SECONDS + ' ~ ' + MAX_AUDIO_SECONDS + ' 秒之间' };
    }
    next.maxSeconds = n;
  }
  return { ok: true, config: next };
}

/** 给渲染层的公开配置：密钥只有布尔值与脱敏预览。 */
function publicConfig(cfg, raw) {
  const c = cfg || DEFAULT_CONFIG;
  const r = raw || {};
  return {
    enabled: !!c.enabled,
    provider: c.provider || 'dashscope',
    baseUrl: c.baseUrl || '',
    model: c.model || '',
    mode: c.mode || 'qwen',
    language: c.language || 'zh',
    maxSeconds: Number(c.maxSeconds) || 60,
    inheritAgent: c.inheritAgent !== false,
    hasKey: !!c.apiKey,
    keyPreview: maskApiKey(c.apiKey),
    keyPlain: !!r.apiKeyPlain,
    presets: PRESETS
  };
}

/**
 * PCM16 → WAV（44 字节头 + 原始采样）。
 * pcm 必须是 Int16 小端字节流；WAV 本身就是小端 PCM，直接拼即可。
 */
function encodeWavPcm16(pcm, sampleRate, channels) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const rate = Math.max(1, parseInt(sampleRate, 10) || 16000);
  const ch = Math.max(1, parseInt(channels, 10) || 1);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);        // fmt chunk 大小
  header.writeUInt16LE(1, 20);         // 1 = PCM
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * ch * 2, 28); // 字节率
  header.writeUInt16LE(ch * 2, 32);    // 块对齐
  header.writeUInt16LE(16, 34);        // 位深
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * 构造 multipart/form-data 请求体（手动拼，不依赖 FormData，行为确定可单测）。
 * 字段顺序固定，便于测试比对。
 */
function buildMultipart(fields, file) {
  const boundary = '----MiniBrowserAsr' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
  const parts = [];
  for (const name of Object.keys(fields || {})) {
    const value = fields[name];
    if (value === undefined || value === null || value === '') continue;
    parts.push(Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="' + name + '"\r\n\r\n' +
      String(value) + '\r\n', 'utf8'));
  }
  if (file && file.buffer && file.buffer.length) {
    parts.push(Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="' + (file.name || 'file') + '"; filename="' +
      (file.filename || 'audio.wav') + '"\r\n' +
      'Content-Type: ' + (file.contentType || 'audio/wav') + '\r\n\r\n', 'utf8'));
    parts.push(Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.buffer));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from('--' + boundary + '--\r\n', 'utf8'));
  return {
    contentType: 'multipart/form-data; boundary=' + boundary,
    body: Buffer.concat(parts)
  };
}

/** OpenAI 兼容：multipart 上传到 {baseUrl}/audio/transcriptions。 */
function buildOpenAiRequest(cfg, wavBuffer) {
  const fields = { model: cfg.model, response_format: 'json' };
  if (cfg.language) fields.language = cfg.language;
  const mp = buildMultipart(fields, {
    name: 'file', filename: 'audio.wav', contentType: 'audio/wav', buffer: wavBuffer
  });
  return {
    url: trimSlash(cfg.baseUrl) + '/audio/transcriptions',
    headers: { 'Content-Type': mp.contentType },
    body: mp.body
  };
}

/**
 * DeepSeek 官方语音识别：POST {baseUrl}/tools/asr。
 * 只收一个 file 字段（16 位 PCM WAV / Ogg Opus），没有 model、没有语种参数，
 * 语种自动识别；响应是 { request_id, text, duration_ms }。
 * 关键点：和对话接口同一把 API key、同一套 baseUrl，不用另配密钥。
 */
function buildDeepSeekRequest(cfg, wavBuffer) {
  const mp = buildMultipart({}, {
    name: 'file', filename: 'audio.wav', contentType: 'audio/wav', buffer: wavBuffer
  });
  return {
    url: trimSlash(cfg.baseUrl) + '/tools/asr',
    headers: { 'Content-Type': mp.contentType },
    body: mp.body
  };
}

/** Qwen 兼容：JSON 走 {baseUrl}/chat/completions，音频用 data URL 内联。 */
function buildQwenRequest(cfg, wavBuffer) {
  const dataUrl = 'data:audio/wav;base64,' + wavBuffer.toString('base64');
  const body = {
    model: cfg.model,
    messages: [{
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: dataUrl } }]
    }]
  };
  const asrOptions = {};
  if (cfg.language) asrOptions.language = cfg.language;
  if (Object.keys(asrOptions).length) body.asr_options = asrOptions;
  return {
    url: trimSlash(cfg.baseUrl) + '/chat/completions',
    headers: { 'Content-Type': 'application/json' },
    body: Buffer.from(JSON.stringify(body), 'utf8')
  };
}

/** 按协议模式选请求构造器。 */
function buildRequest(cfg, wavBuffer) {
  if (cfg.mode === 'qwen') return buildQwenRequest(cfg, wavBuffer);
  if (cfg.mode === 'deepseek') return buildDeepSeekRequest(cfg, wavBuffer);
  return buildOpenAiRequest(cfg, wavBuffer);
}

/**
 * 探测某个接口地址能不能顺带做语音识别（也就是「能不能复用同一把 key」）。
 * supported=true 表示确定支持；unsupported=true 表示确定不支持；
 * 其余按 OpenAI 兼容协议先试一把（uncertain=true）。
 */
function detectAsrCapability(baseUrl) {
  const url = trimSlash(baseUrl).toLowerCase();
  if (!url) {
    return { supported: false, unsupported: false, uncertain: false, mode: '', model: '', label: '', reason: '还没有接口地址' };
  }
  if (url.indexOf('api.deepseek.com') >= 0) {
    return {
      supported: true, unsupported: false, uncertain: false,
      mode: 'deepseek', model: '', label: 'DeepSeek 语音识别',
      reason: '同一把 API key 直接可用（/v1/tools/asr），按音频时长计费'
    };
  }
  if (url.indexOf('api.openai.com') >= 0) {
    return {
      supported: true, unsupported: false, uncertain: false,
      mode: 'openai', model: 'gpt-4o-mini-transcribe', label: 'OpenAI 语音识别',
      reason: '同一把 API key 直接可用（/v1/audio/transcriptions）'
    };
  }
  if (url.indexOf('api.siliconflow.cn') >= 0) {
    return {
      supported: true, unsupported: false, uncertain: false,
      mode: 'openai', model: 'FunAudioLLM/SenseVoiceSmall', label: '硅基流动语音识别',
      reason: '同一把 API key 直接可用'
    };
  }
  if (url.indexOf('dashscope.aliyuncs.com') >= 0 || url.indexOf('maas.aliyuncs.com') >= 0) {
    return {
      supported: true, unsupported: false, uncertain: false,
      mode: 'qwen', model: 'qwen3-asr-flash', label: '百炼语音识别',
      reason: '同一把 API key 直接可用（/chat/completions + input_audio）'
    };
  }
  if (url.indexOf('localhost') >= 0 || url.indexOf('127.0.0.1') >= 0) {
    return {
      supported: false, unsupported: true, uncertain: false,
      mode: '', model: '', label: '本地模型服务',
      reason: '本地 Ollama 没有 OpenAI 兼容的语音识别接口，语音要另配一家识别服务'
    };
  }
  return {
    supported: false, unsupported: false, uncertain: true,
    mode: 'openai', model: 'whisper-1', label: '自定义接口',
    reason: '未识别的服务商：先按 OpenAI 兼容接口试（whisper-1），不通再单独配置'
  };
}

/**
 * 解析识别结果。
 * 兼容三种形状：{text} / {choices[0].message.content} / {output.text}。
 */
function parseResponse(mode, json, rawText) {
  if (!json || typeof json !== 'object') {
    const t = String(rawText || '').trim();
    if (!t) return { ok: false, error: '接口没有返回内容' };
    return { ok: true, text: t };
  }
  if (json.error) {
    const msg = typeof json.error === 'string' ? json.error : (json.error.message || '接口返回错误');
    return { ok: false, error: String(msg).slice(0, 200) };
  }
  let text = '';
  if (mode === 'qwen') {
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    const content = choice && choice.message ? choice.message.content : '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
    }
    if (!text && json.output && typeof json.output === 'object' && typeof json.output.text === 'string') {
      text = json.output.text;
    }
  }
  if (!text && typeof json.text === 'string') text = json.text;
  if (!text && json.data && typeof json.data === 'object' && typeof json.data.text === 'string') text = json.data.text;
  if (!text && typeof json.result === 'string') text = json.result;
  return { ok: true, text: String(text || '').trim() };
}

module.exports = {
  MODES,
  PRESETS,
  DEFAULT_CONFIG,
  MIN_AUDIO_SECONDS,
  MAX_AUDIO_SECONDS,
  safeHttpUrl,
  trimSlash,
  maskApiKey,
  normalizeConfig,
  publicConfig,
  encodeWavPcm16,
  buildMultipart,
  buildOpenAiRequest,
  buildQwenRequest,
  buildDeepSeekRequest,
  buildRequest,
  detectAsrCapability,
  parseResponse
};
