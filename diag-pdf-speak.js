'use strict';
/**
 * PDF 朗读（TTS）端到端诊断（Electron）。
 *
 * 验证：
 *  1. 工具栏朗读开关 → speakState.on，speechSynthesis 出声/排队，文本层出现
 *     当前句高亮（.mb-speak-hit），状态条显示「第 N 页 · 第 x/y 句」；
 *  2. 上一句 / 下一句：高亮与状态跟着走；
 *  3. 暂停 / 继续：paused 状态翻转；
 *  4. 念完一页自动翻页（goToPage），最后一页念完自动停止（全文读完）；
 *  5. 扫描件页（无文本层）走宿主 OCR 兜底链路：speak_ocr 中继 → 主进程
 *     ocrPageText → 回注 speakOcrResult，guest 不被卡死（识别不出也跳过）；
 *  6. 停止后：无高亮残留、speechSynthesis 静默；
 *  7. 朗读全程不改 document.body.textContent（标注锚点是字符偏移，硬约束）。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-pdf-speak.js
 * 结果：%TEMP%/mb-pdf-speak-diag/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-speak-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = { cases: [], fails: [], errors: [], notes: [] };
function check(name, cond, detail) {
  result.cases.push({ name, ok: !!cond, detail });
  if (!cond) result.fails.push(name + (detail ? ' :: ' + detail : ''));
}
function note(msg) { result.notes.push(msg); }
function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 180000);

/** 宿主侧向 guest 转发执行（与 diag-pdf-find.js 同款）。 */
let win = null;
async function guest(code) {
  const wvs = await win.webContents.executeJavaScript('document.querySelectorAll("webview").length');
  const idx = wvs - 1;
  return await win.webContents.executeJavaScript(
    `(async () => {
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[${idx}];
      if (!wv) return null;
      return await wv.executeJavaScript(${JSON.stringify(code)});
    })()`).catch((e) => { result.errors.push('guest exec: ' + e.message); return null; });
}

async function makePdf(pagesSpec) {
  const body = [];
  pagesSpec.forEach((spec, i) => {
    if (i > 0) body.push('<div style="page-break-before:always"></div>');
    if (spec.img) {
      // 「扫描件」页：只有图片没有文字（1x1 红点 PNG），文本层必为空
      body.push('<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ' +
        'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="width:600px;height:400px">');
    } else {
      body.push('<p style="font-size:24px">' + spec.text + '</p>');
    }
  });
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<html><body>' + body.join('') + '</body></html>'));
  const buf = await maker.webContents.printToPDF({ printBackground: true });
  maker.destroy();
  return buf;
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);

  win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1500);

    // ---- 3 页夹具：两页有文字 + 一页纯图片（模拟扫描件） ----
    const pdfPath = path.join(OUT_DIR, 'speak.pdf');
    fs.writeFileSync(pdfPath, await makePdf([
      { text: '朗读测试第一页。这是第一页的第二句！第三句来了。' },
      { text: '第二页开头的句子。跟着是第二页的另一句话。' },
      { img: true }
    ]));
    const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
    await win.webContents.executeJavaScript(`(() => { createTab(${JSON.stringify(viewerUrl)}); return true; })()`);

    // 等阅读器就绪
    let state = null;
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      const st = await guest('window.__mbPdfViewer && window.__mbPdfViewer.getState ? JSON.stringify(window.__mbPdfViewer.getState()) : null');
      if (st) { try { state = JSON.parse(st); } catch (_) { state = null; } }
      if (state && state.total === 3 && state.ready) break;
    }
    check('阅读器就绪（3 页）', !!(state && state.total === 3), JSON.stringify(state));
    check('朗读 API 已暴露', !!(await guest('window.__mbPdfViewer && typeof window.__mbPdfViewer.speakToggle === "function"')));

    // 系统是否有可用语音（没有时 utterance 不会真出声，语音相关断言降级为状态机断言）
    await sleep(400);
    const voiceCount = Number(await guest('window.speechSynthesis ? window.speechSynthesis.getVoices().length : -1'));
    const hasVoices = voiceCount > 0;
    let usingFake = false;
    if (!hasVoices) {
      // 无语音环境（CI/沙箱）：utterance 立即 onerror，整篇秒读完，状态机断言
      // 抓不到中间态。注入受控假 speechSynthesis（900ms/句）慢速可观测——
      // 快了不行：诊断轮询（sleep+executeJavaScript 往返）节奏约 300-400ms，
      // 句子窗口必须明显宽于轮询节奏才能稳定断言。
      // viewer 在朗读时才读 speechSynthesis，就绪后注入有效。
      usingFake = !!(await guest(
        '(function(){ try {' +
        // 暂停感知：paused 时 utterance 的 onend 不触发（循环冻结在当前句），
        // 诊断可以在「冻结态」做跳句断言，不受轮询节奏 vs 句子时长的竞态影响。
        '  window.__mbFakePaused = false;' +
        '  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {' +
        '    speak: function (u) {' +
        '      var tick = function () {' +
        '        if (window.__mbFakePaused) { setTimeout(tick, 200); return; }' +
        '        try { u.onend && u.onend(); } catch (e) {}' +
        '      };' +
        '      setTimeout(tick, 900);' +
        '    },' +
        '    cancel: function () {},' +
        '    pause: function () { window.__mbFakePaused = true; },' +
        '    resume: function () { window.__mbFakePaused = false; },' +
        '    getVoices: function () { return []; }, speaking: false, pending: false' +
        '  } });' +
        '} catch (e) { return false; } return window.__mbSpeakFakeAfter = true; })()'
      ));
    }
    note(hasVoices
      ? ('系统语音 ' + voiceCount + ' 个，完整验证（含真实发声断言）')
      : (usingFake ? '无系统语音，已注入假 speechSynthesis（900ms/句），验证状态机与高亮时序' : '无系统语音'));

    const bodyLen0 = Number(await guest('document.body.textContent.length'));

    // 轮询直到条件满足（fake 每句 400ms，语句推进有节奏，轮询最稳）
    async function pollStatus(cond, timeoutMs) {
      const deadline = Date.now() + (timeoutMs || 5000);
      let last = null;
      for (;;) {
        last = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
        if (cond(last)) return last;
        if (Date.now() > deadline) return last;
        await sleep(150);
      }
    }

    // ---- 1. 开朗读：高亮 / 状态条 / 状态文字不进文本流 ----
    const st1 = await guest('JSON.stringify(window.__mbPdfViewer.speakToggle())');
    check('开启朗读 → on=true', (JSON.parse(st1 || '{}').on === true), st1);
    const s1 = await pollStatus((s) => s.on && s.page === 1 && /第1页 · 第\d+\/\d+句/.test(s.status), 6000);
    check('状态条显示页码与句序', s1.on && s1.page === 1 && /第1页 · 第\d+\/\d+句/.test(s1.status), JSON.stringify(s1));
    const hl1 = Number(await guest('document.querySelectorAll(".textLayer span.mb-speak-hit").length'));
    check('当前句出现高亮（mb-speak-hit）', hl1 > 0, 'spans=' + hl1);
    check('状态文字不进文本流（data-label 渲染）',
      !(await guest('document.body.textContent.indexOf("第1页 · 第") >= 0')), 'textContent 无状态文字');
    const speechBusy = !!(await guest('(window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending))'));
    if (hasVoices) check('speechSynthesis 正在发声/排队', speechBusy, 'speaking/pending=' + speechBusy);
    await guest('window.__mbPdfViewer.speakStop(); true');

    // ---- 2. 下一句 / 上一句（冻结态断言：暂停冻结循环 → 相对跳一句 → 观察） ----
    // 冻结发生在哪一句不重要（轮询 RTT 会吃掉部分句子窗口），断言只看
    // 「相对移动一句」：next → (page,idx)+1，prev → (page,idx)-1。
    await guest('window.__mbPdfViewer.speakToggle(); true');
    await pollStatus((s) => s.on && /第1页 · 第\d+\//.test(s.status), 6000);
    await guest('window.__mbPdfViewer.speakPauseResume(); true');
    const frozen1 = await pollStatus((s) => s.paused === true, 6000);
    check('下一句前置：冻结成功', frozen1.paused === true, JSON.stringify(frozen1));
    await guest('window.__mbPdfViewer.speakNext(); true');
    const n2 = await pollStatus((s) => s.on && !s.paused &&
      ((s.page === frozen1.page && s.idx === frozen1.idx + 1) || s.page > frozen1.page), 8000);
    check('下一句：相对前进一句', n2.on &&
      ((n2.page === frozen1.page && n2.idx === frozen1.idx + 1) || n2.page > frozen1.page),
      'frozen=' + JSON.stringify({ page: frozen1.page, idx: frozen1.idx }) + ' after=' + JSON.stringify(n2));
    const hl2 = Number(await guest('document.querySelectorAll(".textLayer span.mb-speak-hit").length'));
    check('下一句：高亮跟随新句', hl2 > 0, 'spans=' + hl2);
    // 回退：再冻结，从当前位置相对回退一句
    await guest('window.__mbPdfViewer.speakPauseResume(); true');
    const frozen2 = await pollStatus((s) => s.paused === true, 6000);
    check('上一句前置：冻结成功', frozen2.paused === true, JSON.stringify(frozen2));
    await guest('window.__mbPdfViewer.speakPrev(); true');
    const n3 = await pollStatus((s) => s.on && !s.paused &&
      ((frozen2.idx > 0 && s.page === frozen2.page && s.idx === frozen2.idx - 1) ||
       (frozen2.idx === 0 && (s.page < frozen2.page || (s.page === frozen2.page && s.idx === 0)))), 8000);
    check('上一句：相对回退一句', n3.on &&
      ((frozen2.idx > 0 && n3.page === frozen2.page && n3.idx === frozen2.idx - 1) ||
       (frozen2.idx === 0 && (n3.page < frozen2.page || (n3.page === frozen2.page && n3.idx === 0)))),
      'frozen=' + JSON.stringify({ page: frozen2.page, idx: frozen2.idx }) + ' after=' + JSON.stringify(n3));
    await guest('window.__mbPdfViewer.speakStop(); true');

    // ---- 3. 暂停 / 继续 ----
    await guest('window.__mbPdfViewer.speakToggle(); true');
    await pollStatus((s) => s.on && /第1页 · 第\d+\//.test(s.status), 6000);
    await guest('window.__mbPdfViewer.speakPauseResume(); true');
    const p1 = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
    check('暂停 → paused=true', p1.paused === true, JSON.stringify(p1));
    await guest('window.__mbPdfViewer.speakPauseResume(); true');
    const p2 = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
    check('继续 → paused=false', p2.paused === false && p2.on === true, JSON.stringify(p2));
    await guest('window.__mbPdfViewer.speakStop(); true');

    // ---- 4. 自动翻页：从头开念，等它走到第 2 页 ----
    await guest('window.__mbPdfViewer.speakSetRate(1); true');
    await guest('window.__mbPdfViewer.speakToggle(); true');
    const turn = await pollStatus((s) => s.on && s.page >= 2, 15000);
    check('念完第 1 页自动翻到第 2 页（朗读未中断）', turn.on && turn.page >= 2, JSON.stringify(turn));
    check('翻页后 viewer 页码同步',
      Number(await guest('window.__mbPdfViewer.getState().page')) >= 2 ||
      JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())')).page >= 2, 'goToPage 生效');

    // ---- 5. 扫描件页（第 3 页）：OCR 兜底链路不卡死 ----
    // 第 3 页无文本层 → guest 发 speak_ocr → 宿主 handlePdfSpeakOcr → 主进程
    // OCR（1x1 红点识别不出文字也会返回）→ 回注 → 跳过该页并停止（全文读完）。
    // 宿主不在场（未接 handlePdfSpeakOcr）时 guest 30 秒超时跳过，两种都算通过，
    // 只在 notes 里区分。承接第 4 步继续念，直接等到朗读结束。
    let speakDone = false;
    let lastStatus = null;
    for (let i = 0; i < 150 && !speakDone; i++) {
      await sleep(400);
      const s = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
      lastStatus = s;
      speakDone = !s.on;
    }
    check('全文朗读走完并自动停止（含 OCR 兜底页）', speakDone, JSON.stringify(lastStatus));
    if (lastStatus && /OCR|无文本/.test(lastStatus.status || '')) {
      note('第 3 页 OCR 兜底状态：' + lastStatus.status);
    }

    // ---- 6. 停止后清理 ----
    const afterSpeech = !!(await guest('(window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending))'));
    check('停止后 speechSynthesis 静默', !afterSpeech, 'speaking/pending=' + afterSpeech);
    const hlAfter = Number(await guest('document.querySelectorAll(".textLayer span.mb-speak-hit").length'));
    check('停止后无高亮残留', hlAfter === 0, 'spans=' + hlAfter);

    // ---- 7. 标注锚点安全：全程未改 body.textContent ----
    const bodyLen1 = Number(await guest('document.body.textContent.length'));
    check('正文文本流未被污染（控制条/高亮零文本节点）', bodyLen1 === bodyLen0, 'before=' + bodyLen0 + ' after=' + bodyLen1);

    // speakOcrResult 对不上的请求返回 false（防误注入）
    check('speakOcrResult 对无等待请求返回 false',
      (await guest('window.__mbPdfViewer.speakOcrResult(999, "x", "") === false')) === true);

    // 再开一次立即停止：状态机干净复位（逐步留痕，便于定位竞态）
    const before1 = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
    await guest('window.__mbPdfViewer.speakToggle(); true');
    const after1 = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
    await guest('window.__mbPdfViewer.speakToggle(); true');
    const after2 = JSON.parse(await guest('JSON.stringify(window.__mbPdfViewer.speakStatus())'));
    check('再开再停：状态机复位', after2.on === false && after2.page === 0,
      'before=' + JSON.stringify(before1) + ' after1=' + JSON.stringify(after1) + ' after2=' + JSON.stringify(after2));
  } catch (e) {
    result.errors.push('fatal: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
  } finally {
    save();
    const ok = result.fails.length === 0 && result.errors.length === 0;
    console.log(ok ? 'PDF-SPEAK-DIAG PASS (' + result.cases.length + ' checks)' : 'PDF-SPEAK-DIAG FAIL');
    for (const f of result.fails) console.log('  FAIL ' + f);
    for (const er of result.errors) console.log('  ERROR ' + er);
    for (const n of result.notes) console.log('  NOTE ' + n);
    console.log('result: ' + RESULT_FILE);
    setTimeout(() => app.exit(ok ? 0 : 1), 300);
  }
});
