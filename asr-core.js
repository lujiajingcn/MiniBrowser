'use strict';

/**
 * 语音识别主进程模块（Electron）。
 *
 * 职责：
 *  - 独立配置 asr-config.json（接口地址 / 模型 / 协议模式 / 语言 / 密钥），
 *    密钥用 safeStorage（Windows DPAPI）加密；IPC 只回脱敏预览，绝不回明文。
 *  - 接收渲染层采集到的 PCM16，统一封成 WAV 后调 ASR 接口。
 *  - IPC：mb-asr-config-get / mb-asr-config-set / mb-asr-transcribe / mb-asr-test
 *
 * 纯逻辑（校验 / WAV 封装 / 请求体 / 响应解析）在 asr-protocol.js。
 *
 * 【为什么不复用智能体那套配置】智能体的模型接口（DeepSeek / OpenAI / Ollama）
 * 都不提供语音识别，ASR 是另一家服务、另一把密钥，混在一起会让「删模型 key」
 * 顺手删掉识别服务。这里单独存一份，界面上的「语音识别」是独立区块。
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain, net, safeStorage, session } = require('electron');
const P = require('./asr-protocol.js');

const CONFIG_NAME = 'asr-config.json';
const TRANSCRIBE_TIMEOUT_MS = 60000;
const TEST_TIMEOUT_MS = 30000;
// 测试用的静音片段：0.3 秒 16kHz 单声道，用来验证「地址通、密钥对、模型在」。
const TEST_SILENCE_SECONDS = 0.3;

let configCache = null;
// 已保存的加密密钥解不出明文（换机器 / 换用户目录 / 系统加密不可用）：
// UI 必须能区分「从未配置」与「已保存但读不出来」。
let keyUnreadable = false;

function configFile() {
  return path.join(app.getPath('userData'), CONFIG_NAME);
}

function readRawConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function loadConfig() {
  if (configCache) return configCache;
  const raw = readRawConfig();
  let key = '';
  keyUnreadable = false;
  if (raw.apiKeyEnc && safeStorage.isEncryptionAvailable()) {
    try {
      key = safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, 'base64'));
    } catch (_) {
      key = '';
    }
    keyUnreadable = !key;
  } else if (typeof raw.apiKey === 'string') {
    key = raw.apiKey; // 仅当系统无加密能力时的降级路径，UI 会提示
  } else if (raw.apiKeyEnc) {
    keyUnreadable = true;
  }
  configCache = Object.assign({}, P.DEFAULT_CONFIG, raw, { apiKey: key });
  return configCache;
}

function saveConfig(next) {
  const toWrite = Object.assign({}, next);
  delete toWrite.apiKey;
  delete toWrite.apiKeyEnc;
  if (next.apiKey && safeStorage.isEncryptionAvailable()) {
    toWrite.apiKeyEnc = safeStorage.encryptString(next.apiKey).toString('base64');
    toWrite.apiKeyPlain = false;
  } else if (next.apiKey) {
    toWrite.apiKey = next.apiKey;
    toWrite.apiKeyPlain = true;
  } else {
    toWrite.apiKeyPlain = false;
  }
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(toWrite, null, 2), 'utf8', { mode: 0o600 });
  configCache = Object.assign({}, next);
  keyUnreadable = false;
  return getPublicConfig();
}

const AGENT_CONFIG_NAME = 'agent-config.json';

/**
 * 读取智能体那份配置（同一份 agent-config.json），用于「复用它的接口与密钥」。
 * 只读不写；解密规则与 agent-core.js 一致（safeStorage 优先，明文只是降级路径）。
 */
function readAgentConfig() {
  const out = { baseUrl: '', model: '', apiKey: '', hasKey: false, keyPreview: '', readable: false };
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), AGENT_CONFIG_NAME), 'utf8')) || {};
  } catch (_) {
    return out;
  }
  out.baseUrl = String(raw.baseUrl || '');
  out.model = String(raw.model || '');
  let key = '';
  if (raw.apiKeyEnc && safeStorage.isEncryptionAvailable()) {
    try { key = safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, 'base64')); } catch (_) { key = ''; }
  } else if (typeof raw.apiKey === 'string') {
    key = raw.apiKey;
  }
  out.apiKey = key;
  out.hasKey = !!key;
  out.keyPreview = P.maskApiKey(key);
  out.readable = true;
  return out;
}

/**
 * 实际用于请求的配置。
 * 开了「复用智能体的接口与密钥」就把智能体的 baseUrl / key 换进来；
 * 协议模式按接口地址判定（DeepSeek 走 /tools/asr，其余按 OpenAI 兼容），
 * 模型名留空时按服务商的推荐值填。
 */
function effectiveConfig(cfg) {
  const c = Object.assign({}, cfg);
  if (!c.inheritAgent) return c;
  const agent = readAgentConfig();
  if (agent.baseUrl) c.baseUrl = agent.baseUrl;
  if (agent.apiKey) c.apiKey = agent.apiKey;
  const cap = P.detectAsrCapability(c.baseUrl);
  if (cap.supported && cap.mode) {
    c.mode = cap.mode;
    c.model = cap.mode === 'deepseek' ? '' : cap.model;
  } else if (!c.model && cap.model) {
    c.model = cap.model;
  }
  return c;
}

function getPublicConfig() {
  const cfg = loadConfig();
  const raw = readRawConfig();
  const pub = P.publicConfig(cfg, raw);
  pub.keyUnreadable = !!keyUnreadable && !cfg.apiKey;
  return pub;
}

/** 解析渲染层送来的 PCM16（base64），算出时长供上限校验。 */
function decodePcm(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const b64 = String(p.pcmBase64 || '');
  if (!b64) return null;
  const buffer = Buffer.from(b64, 'base64');
  if (!buffer.length) return null;
  const sampleRate = Math.max(8000, Math.min(48000, parseInt(p.sampleRate, 10) || 16000));
  const channels = Math.max(1, Math.min(2, parseInt(p.channels, 10) || 1));
  const seconds = buffer.length / (sampleRate * channels * 2);
  return { buffer, sampleRate, channels, seconds };
}

/**
 * 调一次识别接口。
 * 返回 { ok, text } 或 { ok:false, error }。
 */
async function runTranscription(cfg, pcm) {
  const wav = P.encodeWavPcm16(pcm.buffer, pcm.sampleRate, pcm.channels);
  const req = P.buildRequest(cfg, wav);
  const headers = Object.assign({}, req.headers);
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
  try {
    const resp = await net.fetch(req.url, {
      method: 'POST',
      headers,
      body: req.body,
      signal: controller.signal
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      // 错误响应里常常也是 JSON 化的 message，尽量取人话。
      let msg = 'HTTP ' + resp.status;
      try {
        const j = JSON.parse(rawText);
        if (j && j.error) {
          msg = typeof j.error === 'string' ? j.error : (j.error.message || msg);
        }
      } catch (_) {
        if (rawText && rawText.length < 200 && rawText.slice(0, 1) !== '{') msg = msg + '：' + rawText;
      }
      return { ok: false, error: String(msg).slice(0, 200) };
    }
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {
      json = null;
    }
    return P.parseResponse(cfg.mode, json, rawText);
  } finally {
    clearTimeout(timer);
  }
}

/** 用一段静音测试连通性：HTTP 200 即视为地址 / 密钥 / 模型都可用。 */
async function runTest(cfg) {
  const rate = 16000;
  const samples = Math.floor(rate * TEST_SILENCE_SECONDS);
  const pcm = {
    buffer: Buffer.alloc(samples * 2),
    sampleRate: rate,
    channels: 1,
    seconds: TEST_SILENCE_SECONDS
  };
  const wav = P.encodeWavPcm16(pcm.buffer, rate, 1);
  const req = P.buildRequest(cfg, wav);
  const headers = Object.assign({}, req.headers);
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  try {
    const resp = await net.fetch(req.url, {
      method: 'POST',
      headers,
      body: req.body,
      signal: controller.signal
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      let msg = 'HTTP ' + resp.status;
      try {
        const j = JSON.parse(rawText);
        if (j && j.error) msg = typeof j.error === 'string' ? j.error : (j.error.message || msg);
      } catch (_) {
        if (rawText && rawText.length < 200 && rawText.slice(0, 1) !== '{') msg = msg + '：' + rawText;
      }
      return { ok: false, error: String(msg).slice(0, 200) };
    }
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {
      json = null;
    }
    const parsed = P.parseResponse(cfg.mode, json, rawText);
    // 静音通常识别不出字，但只要 HTTP 200 就说明链路是通的。
    return { ok: true, text: parsed.text || '', note: '连接正常（静音片段不产生文字）' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 麦克风权限：只给主窗口开「媒体采集」，访客页面（webview）一律拒绝，
 * 免得网页在没有提示的情况下偷偷录音。其它权限（通知 / 定位等）继续拒绝。
 *
 * 【为什么必须显式处理】Electron 默认会放行权限请求；这里收窄成「只有主窗口
 * 且只有 media 类」，麦克风权限才算被真正管起来。
 */
function setupAsrPermission(ses) {
  const target = ses || session.defaultSession;
  if (!target) return false;
  const allow = (wc) => {
    try { return !!wc && wc.getType() === 'window'; } catch (_) { return false; }
  };
  target.setPermissionRequestHandler((wc, permission, callback) => {
    callback(allow(wc) && (permission === 'media' || permission === 'audioCapture'));
  });
  target.setPermissionCheckHandler((wc, permission) => {
    return allow(wc) && (permission === 'media' || permission === 'audioCapture');
  });
  return true;
}

function setupAsr() {
  ipcMain.handle('mb-asr-config-get', (_e, fresh) => {
    if (fresh) configCache = null;
    return getPublicConfig();
  });

  ipcMain.handle('mb-asr-config-set', (_e, patch) => {
    const checked = P.normalizeConfig(patch, loadConfig());
    if (!checked.ok) return { ok: false, error: checked.error };
    try {
      return { ok: true, config: saveConfig(checked.config) };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 复用信息：智能体当前的接口 / 密钥状态，以及这个接口能不能顺带做语音识别。
  ipcMain.handle('mb-asr-inherit-info', () => {
    const agent = readAgentConfig();
    const cap = P.detectAsrCapability(agent.baseUrl);
    return {
      agentBaseUrl: agent.baseUrl,
      agentModel: agent.model,
      hasAgentKey: agent.hasKey,
      agentKeyPreview: agent.keyPreview,
      capability: cap
    };
  });

  ipcMain.handle('mb-asr-transcribe', async (_e, payload) => {
    const cfg = effectiveConfig(loadConfig());
    // DeepSeek 官方语音识别不需要模型名（接口只收 file 字段）。
    if (!cfg.baseUrl || (!cfg.model && cfg.mode !== 'deepseek')) {
      return { ok: false, error: '尚未配置语音识别服务' };
    }
    if (!cfg.apiKey) return { ok: false, error: '尚未配置语音识别 API key' };
    const pcm = decodePcm(payload);
    if (!pcm) return { ok: false, error: '没有收到音频数据' };
    if (pcm.seconds < 0.2) return { ok: false, error: '录音太短，没有识别到内容' };
    const limit = Number(cfg.maxSeconds) || 60;
    if (pcm.seconds > limit + 2) {
      return { ok: false, error: '录音超过 ' + limit + ' 秒上限' };
    }
    try {
      const r = await runTranscription(cfg, pcm);
      if (!r.ok) return r;
      return { ok: true, text: r.text, seconds: pcm.seconds };
    } catch (e) {
      const msg = (e && e.name === 'AbortError')
        ? '语音识别超时'
        : ((e && e.message) || String(e));
      return { ok: false, error: msg };
    }
  });

  // 测试：用表单当前值（可能含未保存的 key）跑一段静音，不落盘。
  ipcMain.handle('mb-asr-test', async (_e, patch) => {
    const base = loadConfig();
    const checked = P.normalizeConfig(patch || {}, base);
    if (!checked.ok) return { ok: false, error: checked.error };
    // 测试也按「生效配置」来：开了复用就用智能体那把 key。
    const cfg = effectiveConfig(checked.config);
    if (!cfg.baseUrl || (!cfg.model && cfg.mode !== 'deepseek')) {
      return { ok: false, error: '请先填写接口地址与模型' };
    }
    if (!cfg.apiKey) return { ok: false, error: '请先填写 API key' };
    try {
      return await runTest(cfg);
    } catch (e) {
      const msg = (e && e.name === 'AbortError')
        ? '连接超时'
        : ((e && e.message) || String(e));
      return { ok: false, error: msg };
    }
  });
}

module.exports = { setupAsr, setupAsrPermission };
