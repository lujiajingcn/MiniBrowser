'use strict';

/**
 * asr-protocol.js 的纯逻辑单测（无 Electron / 无网络 / 无磁盘）。
 * 运行：node test-asr-protocol.js
 */

const assert = require('node:assert/strict');
const P = require('./asr-protocol.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('  FAIL ' + name);
    console.error('       ' + ((e && e.stack) || String(e)));
    process.exitCode = 1;
  }
}

console.log('[asr-protocol] 开始单测');

test('配置校验：地址必须是 http(s)，非 deepseek 模式模型不能为空', () => {
  assert.equal(P.normalizeConfig({ baseUrl: 'ftp://x/v1' }).ok, false);
  assert.equal(P.normalizeConfig({ baseUrl: 'https://api.x.com/v1' }).ok, true);
  // 默认 deepseek 模式无需模型名（接口只收 file 字段）。
  assert.equal(P.normalizeConfig({ model: '  ' }).ok, true);
  // 同一次补丁切换 mode 并清空 model 时，必须按更新后的 mode 校验。
  assert.equal(P.normalizeConfig({ mode: 'openai', model: '' }).ok, false);
  assert.equal(P.normalizeConfig({ mode: 'qwen', model: '  ' }).ok, false);
  assert.equal(P.normalizeConfig({ mode: 'deepseek', model: '' }).ok, true);
});

test('配置校验：地址去掉尾部斜杠', () => {
  const r = P.normalizeConfig({ baseUrl: 'https://api.x.com/v1///' });
  assert.equal(r.config.baseUrl, 'https://api.x.com/v1');
});

test('配置校验：协议模式只能是 openai / qwen / deepseek', () => {
  assert.equal(P.normalizeConfig({ mode: 'whisper' }).ok, false);
  assert.equal(P.normalizeConfig({ mode: 'qwen' }).config.mode, 'qwen');
  assert.equal(P.normalizeConfig({ mode: 'deepseek' }).config.mode, 'deepseek');
});

test('配置校验：录音上限 5~300 秒', () => {
  assert.equal(P.normalizeConfig({ maxSeconds: 4 }).ok, false);
  assert.equal(P.normalizeConfig({ maxSeconds: 400 }).ok, false);
  assert.equal(P.normalizeConfig({ maxSeconds: 90 }).config.maxSeconds, 90);
});

test('配置校验：apiKey 不在补丁里就保持原值，空串表示清除', () => {
  const cur = Object.assign({}, P.DEFAULT_CONFIG, { apiKey: 'old-key' });
  const keep = P.normalizeConfig({ enabled: true }, cur);
  assert.equal(keep.config.apiKey, 'old-key');
  const cleared = P.normalizeConfig({ apiKey: '' }, cur);
  assert.equal(cleared.config.apiKey, '');
});

test('密钥脱敏：不回明文', () => {
  assert.equal(P.maskApiKey(''), '');
  assert.equal(P.maskApiKey('short'), '****');
  assert.equal(P.maskApiKey('sk-1234567890'), 'sk-****7890');
});

test('公开配置：只暴露布尔与脱敏字段', () => {
  const pub = P.publicConfig({ apiKey: 'sk-1234567890', enabled: true, baseUrl: 'https://x/v1' }, {});
  assert.equal(pub.hasKey, true);
  assert.equal(pub.keyPreview, 'sk-****7890');
  assert.equal(pub.apiKey, undefined);
});

test('WAV 封装：44 字节头，采样率与数据长度正确', () => {
  const pcm = Buffer.alloc(1000); // 500 个 Int16 采样
  const wav = P.encodeWavPcm16(pcm, 16000, 1);
  assert.equal(wav.length, 44 + 1000);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(4), 36 + 1000);
  assert.equal(wav.readUInt16LE(20), 1);      // PCM
  assert.equal(wav.readUInt16LE(22), 1);      // 单声道
  assert.equal(wav.readUInt32LE(24), 16000);  // 采样率
  assert.equal(wav.readUInt32LE(28), 32000);  // 字节率
  assert.equal(wav.readUInt16LE(34), 16);     // 位深
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 1000);
});

test('multipart：含模型字段与文件头，边界首尾完整', () => {
  const wav = P.encodeWavPcm16(Buffer.alloc(8), 16000, 1);
  const mp = P.buildMultipart({ model: 'whisper-1', response_format: 'json', language: '' }, {
    name: 'file', filename: 'audio.wav', contentType: 'audio/wav', buffer: wav
  });
  assert.ok(mp.contentType.startsWith('multipart/form-data; boundary='));
  const body = mp.body.toString('latin1');
  assert.ok(body.includes('name="model"'));
  assert.ok(body.includes('whisper-1'));
  assert.ok(body.includes('filename="audio.wav"'));
  assert.ok(body.includes('Content-Type: audio/wav'));
  // 空值字段不进请求体
  assert.ok(!body.includes('name="language"'));
  assert.ok(body.trimEnd().endsWith('--'));
});

test('OpenAI 兼容请求：URL 与表单字段', () => {
  const cfg = { baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', language: 'zh' };
  const req = P.buildOpenAiRequest(cfg, P.encodeWavPcm16(Buffer.alloc(8), 16000, 1));
  assert.equal(req.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.ok(req.headers['Content-Type'].startsWith('multipart/form-data;'));
  assert.ok(req.body.toString('latin1').includes('name="language"'));
});

test('Qwen 兼容请求：JSON + input_audio data URL', () => {
  const cfg = { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash', language: 'zh' };
  const req = P.buildQwenRequest(cfg, P.encodeWavPcm16(Buffer.alloc(8), 16000, 1));
  assert.equal(req.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(req.headers['Content-Type'], 'application/json');
  const body = JSON.parse(req.body.toString('utf8'));
  assert.equal(body.model, 'qwen3-asr-flash');
  assert.equal(body.messages[0].content[0].type, 'input_audio');
  assert.ok(body.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,'));
  assert.equal(body.asr_options.language, 'zh');
});

test('buildRequest：按 mode 选构造器', () => {
  const wav = P.encodeWavPcm16(Buffer.alloc(8), 16000, 1);
  assert.ok(P.buildRequest({ mode: 'qwen', baseUrl: 'https://x/v1', model: 'm' }, wav).url.endsWith('/chat/completions'));
  assert.ok(P.buildRequest({ mode: 'openai', baseUrl: 'https://x/v1', model: 'm' }, wav).url.endsWith('/audio/transcriptions'));
});

test('响应解析：OpenAI 的 text 字段', () => {
  const r = P.parseResponse('openai', { text: '你好世界' });
  assert.equal(r.ok, true);
  assert.equal(r.text, '你好世界');
});

test('响应解析：Qwen 的 choices[0].message.content', () => {
  const r = P.parseResponse('qwen', { choices: [{ message: { content: '今天天气不错' } }] });
  assert.equal(r.ok, true);
  assert.equal(r.text, '今天天气不错');
});

test('响应解析：Qwen 的 output.text 与数组 content', () => {
  assert.equal(P.parseResponse('qwen', { output: { text: '甲' } }).text, '甲');
  assert.equal(P.parseResponse('qwen', { choices: [{ message: { content: [{ text: '甲' }, { text: '乙' }] } }] }).text, '甲乙');
});

test('响应解析：错误结构与空响应', () => {
  const e = P.parseResponse('openai', { error: { message: 'invalid api key' } });
  assert.equal(e.ok, false);
  assert.equal(e.error, 'invalid api key');
  assert.equal(P.parseResponse('openai', null, '').ok, false);
  assert.equal(P.parseResponse('openai', null, '裸文本').text, '裸文本');
});

test('DeepSeek 语音识别：POST /tools/asr，只发 file 字段', () => {
  const cfg = { baseUrl: 'https://api.deepseek.com/v1', mode: 'deepseek', model: '' };
  const wav = P.encodeWavPcm16(Buffer.alloc(64), 16000, 1);
  const req = P.buildDeepSeekRequest(cfg, wav);
  assert.equal(req.url, 'https://api.deepseek.com/v1/tools/asr');
  const body = req.body.toString('latin1');
  assert.ok(body.includes('name="file"'));
  assert.ok(body.includes('filename="audio.wav"'));
  // DeepSeek 的接口只收 file：不能多发 model / language / response_format
  assert.ok(!body.includes('name="model"'));
  assert.ok(!body.includes('name="language"'));
  assert.ok(!body.includes('name="response_format"'));
});

test('buildRequest：deepseek 走 /tools/asr', () => {
  const wav = P.encodeWavPcm16(Buffer.alloc(8), 16000, 1);
  const req = P.buildRequest({ mode: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: '' }, wav);
  assert.ok(req.url.endsWith('/tools/asr'));
});

test('响应解析：DeepSeek 的 {request_id,text,duration_ms}', () => {
  const r = P.parseResponse('deepseek', { request_id: 'x', text: '上海今天天气怎么样？', duration_ms: 3200 });
  assert.equal(r.ok, true);
  assert.equal(r.text, '上海今天天气怎么样？');
});

test('能力探测：DeepSeek / OpenAI 可复用同一把 key', () => {
  const ds = P.detectAsrCapability('https://api.deepseek.com/v1');
  assert.equal(ds.supported, true);
  assert.equal(ds.mode, 'deepseek');
  assert.equal(ds.model, '');
  const oa = P.detectAsrCapability('https://api.openai.com/v1');
  assert.equal(oa.supported, true);
  assert.equal(oa.mode, 'openai');
  assert.ok(oa.model);
});

test('能力探测：本地 Ollama 不支持，未知服务商按兼容协议试', () => {
  const lo = P.detectAsrCapability('http://localhost:11434/v1');
  assert.equal(lo.unsupported, true);
  assert.equal(lo.supported, false);
  const un = P.detectAsrCapability('https://my-proxy.example.com/v1');
  assert.equal(un.uncertain, true);
  assert.equal(un.mode, 'openai');
});

test('配置校验：deepseek 模式可以没有模型名，其它模式必须有', () => {
  const base = Object.assign({}, P.DEFAULT_CONFIG, { mode: 'deepseek' });
  assert.equal(P.normalizeConfig({ model: '' }, base).ok, true);
  const openai = Object.assign({}, P.DEFAULT_CONFIG, { mode: 'openai' });
  assert.equal(P.normalizeConfig({ model: '' }, openai).ok, false);
});

test('配置校验：inheritAgent 默认开启，可被补丁覆盖', () => {
  assert.equal(P.DEFAULT_CONFIG.inheritAgent, true);
  assert.equal(P.normalizeConfig({ inheritAgent: false }).config.inheritAgent, false);
});

console.log('[asr-protocol] 通过 ' + passed + ' 项');
