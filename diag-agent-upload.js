'use strict';

/**
 * upload_file / paste_image 端到端诊断（Electron）。
 *
 * 覆盖「把本地文件挂到网页的文件输入框」「把图片粘进网页」两条链路：
 *  1. 主进程 mb-agent-doc-command → preload → agent-panel → renderer.js mbDocCommand
 *     → window.electronAPI.agentUploadFile / agentPasteImage → 主进程 CDP；
 *  2. upload_file：页面真的收到了文件（change 事件、input.files 内容），
 *     并且返回的诊断字段（changeEvents / stillInInput / inputs）如实；
 *  3. paste_image：剪贴板里的图片能被页面以真实的 paste 事件收到
 *     （这正是「程序化赋值的 File 被上传组件清空」时的替代路径）；
 *  4. 失败路径如实回传：文件不存在、selector 匹配不到，都必须 ok:false 而不是假装成功。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-agent-upload.js
 * 结果：%TEMP%/mb-agent-upload-diag/result.json
 */

const { app, BrowserWindow, protocol, ipcMain, clipboard, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-agent-upload-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const UPLOAD_FILE = path.join(OUT_DIR, 'minibrowser-shot.png');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);

// 4×4 红色 PNG（用 nativeImage 生成，保证是真 PNG 而不是手写的字节流）：
// 用来验证「网页拿到的就是这个文件」，以及「图片能被写进剪贴板」。
function makePng() {
  const w = 4;
  const h = 4;
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = 220;
    buf[i * 4 + 1] = 40;
    buf[i * 4 + 2] = 40;
    buf[i * 4 + 3] = 255;
  }
  return nativeImage.createFromBitmap(buf, { width: w, height: h }).toPNG();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = { at: new Date().toISOString(), checks: [], errors: [], pass: false };
function check(name, cond, detail) {
  result.checks.push({ name, ok: !!cond, detail: detail || '' });
  if (!cond) result.errors.push(name + (detail ? ' — ' + detail : ''));
}
function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 90000);

app.whenReady().then(async () => {
  // 诊断会写系统剪贴板：先存后还，别把用户剪贴板里的东西弄丢。
  let restoreClip = () => {};
  try {
    try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(UPLOAD_FILE, makePng());
    cp.registerHandler(protocol);
    require('./agent-core.js').setupAgent();
    // 渲染层启动时问的「新窗口启动参数」：真实 app 由 main.js 注册，诊断里给个空实现免得刷错误。
    ipcMain.handle('mb-take-window-launch', () => null);

    const savedClip = { text: '', image: null };
    try { savedClip.text = clipboard.readText(); } catch (_) { /* ignore */ }
    try { const im = clipboard.readImage(); savedClip.image = im && !im.isEmpty() ? im : null; } catch (_) { /* ignore */ }
    restoreClip = () => {
      try {
        clipboard.clear();
        if (savedClip.text) clipboard.writeText(savedClip.text);
        if (savedClip.image) clipboard.writeImage(savedClip.image);
      } catch (_) { /* ignore */ }
    };

    let guest = null;
    app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

    const win = new BrowserWindow({
      width: 1000, height: 720, show: false,
      webPreferences: {
        webviewTag: true,
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
        backgroundThrottling: false
      }
    });
    const js = (code) => win.webContents.executeJavaScript(code);

    function roundTrip(args) {
      return new Promise((resolve) => {
        const token = 'diag-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
        const onResp = (_e, payload) => {
          if (!payload || payload.token !== token) return;
          ipcMain.removeListener('mb-agent-doc-command-response', onResp);
          clearTimeout(timer);
          resolve(payload.payload);
        };
        const timer = setTimeout(() => {
          ipcMain.removeListener('mb-agent-doc-command-response', onResp);
          resolve({ ok: false, error: '往返超时' });
        }, 15000);
        ipcMain.on('mb-agent-doc-command-response', onResp);
        win.webContents.send('mb-agent-doc-command', { token, args });
      });
    }

    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1500);

    // 建一个带文件输入框 + 发帖输入框的页面（模拟微博的发帖器）
    await js("createTab('data:text/html;charset=utf-8,' + " + JSON.stringify(encodeURIComponent('<!doctype html><html><body></body></html>')) + "); true");
    for (let i = 0; i < 50 && !guest; i++) await sleep(200);
    await sleep(700);
    await guest.executeJavaScript([
      'document.body.innerHTML = ',
      JSON.stringify('<input type="file" id="pick"><textarea id="say"></textarea><div id="preview"></div><div id="state">未选择</div>'),
      '; window.__picked = ""; window.__pasted = "";',
      // 模拟站点上传组件：change 后把缩略图挂进预览区（用 CDN 风格的假链接，不依赖网络加载）。
      'document.getElementById("pick").addEventListener("change", function(){',
      '  window.__picked = this.files && this.files[0] ? this.files[0].name : "";',
      '  document.getElementById("state").textContent = window.__picked;',
      '  var im = document.createElement("img"); im.src = "https://wx1.sinaimg.cn/bmiddle/fake-preview.jpg";',
      '  document.getElementById("preview").appendChild(im);',
      '});',
      'document.getElementById("say").addEventListener("paste", function(e){',
      '  var f = e.clipboardData && e.clipboardData.files && e.clipboardData.files[0];',
      '  window.__pasted = f ? (f.name + "|" + f.size) : "none";',
      '  var im2 = document.createElement("img"); im2.src = "https://wx1.sinaimg.cn/bmiddle/fake-paste.jpg";',
      '  document.getElementById("preview").appendChild(im2);',
      '});',
      'true'
    ].join(''));
    const hasInput = await js('(function(){var wv=activeWebview();return wv?wv.executeJavaScript(\'!!document.getElementById("pick")\'):Promise.resolve(false);})()');
    check('测试页面已就绪（存在 file input 与发帖框）', hasInput === true, String(hasInput));

    // ---- upload_file ----
    const up = await roundTrip({
      action: 'upload_file', selector: '#pick', path: UPLOAD_FILE
    });
    check('upload_file 执行成功', !!(up && up.ok), JSON.stringify(up));

    await sleep(400);
    const picked = await guest.executeJavaScript('window.__picked');
    check('页面的 change 事件被触发（上传组件能收到文件）', picked === 'minibrowser-shot.png', String(picked));

    const files = await guest.executeJavaScript(
      '(function(){var el=document.getElementById("pick");' +
      'return el.files ? el.files.length + "|" + el.files[0].size : "none";})()'
    );
    check('input.files 里就是那个文件', /^1\|/.test(String(files)), String(files));

    const size = fs.statSync(UPLOAD_FILE).size;
    check('文件大小一致', String(files) === '1|' + size, String(files) + ' 期望 1|' + size);

    check('诊断字段如实：changeEvents 大于 0', !!(up && up.changeEvents > 0), String(up && up.changeEvents));
    check('诊断字段如实：inputs 列出页面上的 file input', !!(up && Array.isArray(up.inputs) && up.inputs.length === 1),
      JSON.stringify(up && up.inputs));
    check('诊断字段如实：stillInInput 反映输入框当前文件数',
      up && (up.stillInInput === 0 || up.stillInInput === 1), String(up && up.stillInInput));
    // 预览区出现新图（站点转成的 CDN 缩略图）是模型判断上传成功的依据。
    check('预览区新增图片被识别：previewReady 为 true 且 previews 列出新图',
      !!(up && up.previewReady === true && Array.isArray(up.previews) && up.previews.length === 1 &&
        /fake-preview/.test(String(up.previews[0].src))), JSON.stringify(up && up.previews));

    // 失败路径：文件不存在
    const miss = await roundTrip({
      action: 'upload_file', selector: '#pick', path: path.join(OUT_DIR, 'no-such-file.png')
    });
    check('文件不存在时如实报错', !!(miss && miss.ok === false && /不存在|不可读/.test(miss.error || '')), JSON.stringify(miss));

    // 失败路径：selector 匹配不到
    const noInput = await roundTrip({
      action: 'upload_file', selector: '#not-exist', path: UPLOAD_FILE
    });
    check('找不到输入框时如实报错', !!(noInput && noInput.ok === false && /找不到/.test(noInput.error || '')), JSON.stringify(noInput));

    // ---- paste_image：图片进剪贴板 → 页面收到真实 paste 事件 ----
    const paste = await roundTrip({
      action: 'paste_image', path: UPLOAD_FILE, selector: '#say'
    });
    check('paste_image 执行成功', !!(paste && paste.ok), JSON.stringify(paste));
    check('焦点已放到指定输入框', !!(paste && paste.focused === 'textarea'), String(paste && paste.focused));
    check('粘贴后预览区新增图片被识别',
      !!(paste && paste.previewReady === true && Array.isArray(paste.previews) && paste.previews.length === 1 &&
        /fake-paste/.test(String(paste.previews[0].src))), JSON.stringify(paste && paste.previews));

    await sleep(500);
    const pasted = await guest.executeJavaScript('window.__pasted');
    // 剪贴板里的图片被粘贴时，浏览器会重新编码成 image.png，文件名不必与源文件一致。
    check('页面通过 paste 事件收到了剪贴板里的图片', /\.png\|\d+/.test(String(pasted)), String(pasted));

    result.pass = result.errors.length === 0;
  } catch (e) {
    result.errors.push('exception: ' + (e && e.stack || String(e)));
  } finally {
    restoreClip();
    save();
    console.log('DIAG_AGENT_UPLOAD ' + JSON.stringify(result));
    app.exit(result.pass ? 0 : 1);
  }
});
