'use strict';
/**
 * OCR 端到端诊断（Electron utility process + Windows 系统 OCR）。
 *
 * 用 --no-sandbox 单独跑：
 *   electron --no-sandbox diag-ocr.js
 *
 * 流程：
 *   1) 生成一个"扫描版 PDF"（白底中文图片，无文字层）——如果 --pdf 指定了则用它；
 *   2) fork pdf-parser.js，发 ocrPage 请求，断言拿到渲染 PNG 且 text 为空；
 *   3) 主进程调 ocr.js 识别该 PNG；
 *   4) 断言识别文本非空且命中预期关键词；
 *   5) 结果写到 --out 指定的 JSON（默认 %TEMP%/mb-ocr-result.json）。
 *
 * 注意：本脚本只验证「渲染 → OCR」链路，不启动完整应用、不碰用户数据。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, utilityProcess } = require('electron');

const nc = require('@napi-rs/canvas');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const OUT = arg('out', path.join(os.tmpdir(), 'mb-ocr-result.json'));
const PDF_ARG = arg('pdf', '');

function makeScanPdf() {
  const W = 1240, H = 1754;
  const canvas = nc.createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 56px "Microsoft YaHei", sans-serif';
  ctx.fillText('第三章  市场这只看不见的手', 80, 160);
  ctx.font = '40px "Microsoft YaHei", sans-serif';
  const lines = [
    '经济学研究的是稀缺资源如何配置。',
    '价格机制引导千千万万个独立的决策者，',
    '无需任何中央计划者，资源便流向最需要的地方。',
    '这是亚当斯密两百多年前提出的洞见。'
  ];
  lines.forEach((t, i) => ctx.fillText(t, 80, 300 + i * 110));
  const jpg = canvas.toBuffer('image/jpeg', 0.92);
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  objs[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>';
  const stream = 'q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ\n';
  objs[4] = '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream';
  objs[5] = '<< /Type /XObject /Subtype /Image /Width ' + W + ' /Height ' + H +
    ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpg.length + ' >>\nstream\n';
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 1; i <= 5; i++) {
    offsets[i] = Buffer.byteLength(pdf);
    if (i === 5) pdf += '5 0 obj\n' + objs[5];
    else pdf += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
  }
  const head = Buffer.from(pdf, 'latin1');
  const tail = Buffer.from('\nendstream\nendobj\n', 'latin1');
  const xrefPos = head.length + jpg.length + tail.length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  xref += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  const p = path.join(require('node:os').tmpdir(), 'mb-scan.pdf');
  fs.writeFileSync(p, Buffer.concat([head, jpg, tail, Buffer.from(xref, 'latin1')]));
  return p;
}

app.whenReady().then(async () => {
  const PDF = require('./pdf-text.js');
  const OCR = require('./ocr.js');
  const result = { at: new Date().toISOString(), steps: [], pass: false };
  let pdfPath = PDF_ARG;
  try {
    if (!pdfPath) pdfPath = makeScanPdf();
    result.pdfPath = pdfPath;
    result.steps.push({ step: 'pdf-ready', bytes: fs.statSync(pdfPath).size });

    // 断言 1：子进程能拿到 PNG（空文本页渲染）
    const child = utilityProcess.fork(path.join(__dirname, 'pdf-parser.js'), [], { serviceName: 'ocr-diag', stdio: 'pipe' });
    const parserRes = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('parser timeout')), 30000);
      child.on('message', (m) => { clearTimeout(t); resolve((m && m.data) || m); child.kill(); });
      child.on('exit', (c) => { clearTimeout(t); reject(new Error('parser exit ' + c)); });
      child.postMessage({ id: 1, filePath: pdfPath, ocrPage: 1 });
    });
    result.steps.push({
      step: 'parser',
      textLen: String(parserRes.text || '').length,
      hasPng: !!parserRes.renderedPng,
      pngBytes: parserRes.renderedPng ? Math.round(parserRes.renderedPng.length * 3 / 4) : 0,
      renderError: parserRes.renderError || ''
    });

    // 断言 2：OCR 能识别 PNG
    result.ocrAvailable = OCR.isAvailable();
    const png = Buffer.from(parserRes.renderedPng || '', 'base64');
    const ocrRes = await OCR.recognize(png);
    result.steps.push({ step: 'ocr', ok: ocrRes.ok, textLen: String(ocrRes.text || '').length, error: ocrRes.error || '' });
    result.ocrText = String(ocrRes.text || '');

    const wants = ['市场', '看不见', '经济学', '决策者'];
    result.hits = wants.filter((w) => result.ocrText.includes(w));
    result.pass = !!parserRes.renderedPng && ocrRes.ok && result.ocrText.length > 10 && result.hits.length >= 2;
    result.expectHits = wants;
  } catch (e) {
    result.error = String((e && e.stack) || e);
  }
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log('DIAG_OCR_RESULT:', JSON.stringify({ pass: result.pass, hits: result.hits, textLen: result.ocrText && result.ocrText.length, error: result.error }));
  app.quit();
});
