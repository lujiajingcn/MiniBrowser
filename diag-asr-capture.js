'use strict';

/**
 * 诊断：语音输入（方案 A）的采集与转写链路。
 *
 * 场景：
 *  - 主窗口里智能体面板是否出现麦克风按钮
 *  - 麦克风权限是否被放行（且只放行主窗口）
 *  - 采集 → PCM16 → 主进程 WAV 封装 是否真的能跑通
 *  - IPC（配置读取 / 转写入参校验）是否正常
 *
 * 注意：会真的打开麦克风采 1 秒多，音频只在本进程内转成 WAV 做校验，
 * 不落盘、不上传、不发给任何识别服务。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-asr-capture.js
 * 结果写入 %TEMP%\mb-diag-asr-capture.json
 */

const { app, BrowserWindow, session, safeStorage } = require('electron');
const { setupAsr, setupAsrPermission } = require('./asr-core');
const P = require('./asr-protocol.js');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

setupAsr();

const UD = path.join(os.tmpdir(), 'mb-diag-asr-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-asr-capture.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try {
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2), 'utf8');
  } catch (_) { /* ignore */ }
  console.log('DIAG_ASR ' + JSON.stringify(o.fails || []));
  setTimeout(() => app.exit(0), 300);
}

setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

async function main() {
  app.setPath('userData', UD);
  // 造一份「智能体配置」：同一把假 key 复用给语音识别，
  // 用来验证请求确实带着这把 key 打到了 DeepSeek 的语音识别接口
  //（预期返回鉴权失败，而不是「尚未配置 API key」）。
  const fakeKey = 'sk-test-fake-key-for-asr-inherit';
  const enc = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(fakeKey).toString('base64') : '';
  fs.mkdirSync(UD, { recursive: true });
  fs.writeFileSync(path.join(UD, 'agent-config.json'), JSON.stringify({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKeyEnc: enc,
    apiKeyPlain: false
  }, null, 2), 'utf8');

  const win = new BrowserWindow({
    width: 1280, height: 860, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1800);

  const out = { cases: [], fails: [], info: {}, __jsErrors: [] };
  const js = async (code) => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (e) {
      out.__jsErrors.push(String((e && e.message) || e));
      return { __err: String((e && e.message) || e) };
    }
  };
  const check = (name, cond, detail) => {
    out.cases.push({ name, ok: !!cond, detail });
    if (!cond) out.fails.push(name + (detail ? ' :: ' + detail : ''));
  };

  // 1) 面板里有没有麦克风按钮
  const micBtn = await js(
    "(function(){var b=document.querySelector('#sidebar-body .ag-mic-btn');" +
    "return b?{title:b.title, inComposer:!!b.closest('.ag-composer-actions')}:null;})()"
  );
  check('智能体输入框里有麦克风按钮', micBtn && micBtn.inComposer, JSON.stringify(micBtn));

  // 2) 采集模块在不在
  const capInfo = await js(
    "(function(){var c=window.MBAsrCapture;return c?{supported:c.supported()}:null;})()"
  );
  check('采集模块已加载且支持麦克风', capInfo && capInfo.supported, JSON.stringify(capInfo));

  // 3) 主窗口的麦克风权限状态
  const perm = await js(
    "navigator.permissions.query({name:'microphone'}).then(r=>r.state).catch(e=>'err:'+e.message)"
  );
  out.info.mainWindowMicPermission = perm;
  check('主窗口麦克风权限为 granted', perm === 'granted', String(perm));

  // 4) 真采 1.2 秒：验证 getUserMedia 通、回调有数据、PCM 长度合理
  const rec = await js(
    "(async function(){try{" +
    "var c=window.MBAsrCapture;" +
    "var info=await c.start({onLevel:function(){}});" +
    "await new Promise(r=>setTimeout(r,1200));" +
    "var d=c.stop();" +
    "return {ok:true,sampleRate:info.sampleRate,channels:info.channels,pcm:d?d.pcmBase64:''," +
    "durationMs:d?d.durationMs:0};" +
    "}catch(e){return {ok:false,error:String((e&&e.message)||e)};}})()"
  );
  check('麦克风采集成功（拿到 PCM 数据）', rec && rec.ok && rec.pcm && rec.pcm.length > 0, JSON.stringify(rec && { ok: rec.ok, sampleRate: rec.sampleRate, durationMs: rec.durationMs, pcmLen: (rec.pcm || '').length }));
  if (rec && rec.ok) {
    out.info.record = rec;
    // 采样率应为 16k（内核会把设备输入重采样到 context 采样率）
    check('采样率为 16kHz', Math.abs(rec.sampleRate - 16000) < 100, String(rec.sampleRate));

    // 5) 主进程把 PCM 封成 WAV：头是否正确
    const pcmBuf = Buffer.from(rec.pcm || '', 'base64');
    const wav = P.encodeWavPcm16(pcmBuf, rec.sampleRate, rec.channels || 1);
    out.info.wav = {
      bytes: wav.length,
      riff: wav.toString('ascii', 0, 4),
      wave: wav.toString('ascii', 8, 12),
      sampleRate: wav.readUInt32LE(24),
      bits: wav.readUInt16LE(34)
    };
    check('WAV 头正确（RIFF/WAVE/16bit）',
      wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE' && wav.readUInt16LE(34) === 16,
      JSON.stringify(out.info.wav));
  }

  // 6) IPC：配置读得到、没配密钥时转写给出人话错误而不是崩
  const cfg = await js("window.electronAPI.asrConfigGet().then(c=>c).catch(e=>({err:String(e)}))");
  check('IPC 能读到语音识别配置', cfg && !cfg.err && typeof cfg.hasKey === 'boolean', JSON.stringify(cfg));
  const tr = await js(
    "window.electronAPI.asrTranscribe({pcmBase64:'',sampleRate:16000,channels:1})" +
    ".then(r=>r).catch(e=>({ok:false,error:String(e)}))"
  );
  check('转写通道在缺配置时返回友好错误',
    tr && tr.ok === false && typeof tr.error === 'string' && tr.error.length > 0, JSON.stringify(tr));

  // 7) 复用：智能体的接口与密钥能不能直接给语音识别用
  const inh = await js("window.electronAPI.asrInheritInfo().then(c=>c).catch(e=>({err:String(e)}))");
  check('能读到智能体的接口与密钥状态', inh && !inh.err && inh.hasAgentKey === true, JSON.stringify(inh));
  check('DeepSeek 接口被判定为自带语音识别',
    inh && inh.capability && inh.capability.supported === true && inh.capability.mode === 'deepseek',
    JSON.stringify(inh && inh.capability));

  // 8) 复用后转写要真的带上那把 key：预期是服务端鉴权失败，而不是「没配 key」
  const pcmB64 = (rec && rec.ok && rec.pcm) ? rec.pcm : '';
  const tr2 = await js(
    'window.electronAPI.asrTranscribe({pcmBase64:' + JSON.stringify(pcmB64) +
    ',sampleRate:16000,channels:1}).then(r=>r).catch(e=>({ok:false,error:String(e)}))');
  out.info.inheritTranscribe = tr2;
  const inheritErr = (tr2 && tr2.error) || '';
  check('复用后不再提示「未配置 API key」', inheritErr.indexOf('API key') < 0, inheritErr);
  check('请求打到了 DeepSeek 语音识别接口（预期返回鉴权失败）',
    /Authentication Fails|401|无效的 API key/i.test(inheritErr), inheritErr);

  finish(out);
}

app.whenReady().then(() => {
  // 与主进程同一份权限实现：只给主窗口开 media（必须等 app ready）。
  setupAsrPermission(session.defaultSession);
  main().catch((e) => {
    console.error(e);
    finish({ fails: ['crash'], error: String((e && e.stack) || e) });
  });
});
