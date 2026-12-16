'use strict';
/**
 * OCR 单元测试（Node 环境）。
 * 纯逻辑部分总是跑；系统 OCR 的真实调用只在 Windows + PowerShell 可用时跑。
 */
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const OCR = require('./ocr.js');
const pdfRender = require('./pdf-render.js');

let realTests = 0;

// --- ocr.js 基础契约 ---
assert.strictEqual(typeof OCR.isAvailable, 'function');
assert.strictEqual(typeof OCR.recognize, 'function');
assert.ok(OCR.OCR_TIMEOUT_MS > 0);
assert.strictEqual(typeof OCR.scriptPath, 'function');
const script = OCR.scriptPath();
assert.ok(path.isAbsolute(script));
assert.ok(fs.existsSync(script), 'ocr-win.ps1 应存在：' + script);
// 脚本必须纯 ASCII（PowerShell 5.1 无 BOM 会按 ANSI 解析）
const psSrc = fs.readFileSync(script, 'utf8');
assert.ok(/^[\x00-\x7F]*$/.test(psSrc), 'ocr-win.ps1 必须是纯 ASCII');
assert.ok(psSrc.includes('Windows.Media.Ocr'), '脚本应调用 Windows.Media.Ocr');
assert.ok(psSrc.includes('InMemoryRandomAccessStream'), '脚本应用内存流绕开路径 marshal 坑');
console.log('[ocr] 基础契约 OK');

// --- pdf-render.js 基础契约 ---
assert.strictEqual(typeof pdfRender.available, 'function');
assert.strictEqual(typeof pdfRender.renderPagePng, 'function');
assert.strictEqual(typeof pdfRender.documentOptions, 'function');
const opts = pdfRender.documentOptions();
assert.ok(opts && typeof opts.canvasFactory === 'object');
assert.strictEqual(typeof opts.canvasFactory.create, 'function');
assert.strictEqual(typeof opts.canvasFactory.reset, 'function');
assert.strictEqual(typeof opts.canvasFactory.destroy, 'function');
if (pdfRender.available()) {
  const f = opts.canvasFactory.create(100, 100);
  assert.ok(f.canvas && f.context, 'canvasFactory.create 应返回 canvas+context');
  opts.canvasFactory.destroy(f);
}
console.log('[ocr] pdf-render 契约 OK, canvas可用=' + pdfRender.available());

// --- 非 Windows / 无脚本时的降级 ---
const screenshot = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG 魔数
if (!OCR.isAvailable()) {
  OCR.recognize(screenshot).then((r) => {
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /不可用|not available/);
    console.log('[ocr] 降级路径 OK');
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

// --- 真实 OCR（Windows + canvas 可用）---
if (OCR.isAvailable() && pdfRender.available()) {
  (async () => {
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(900, 200);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 900, 200);
    ctx.fillStyle = '#000'; ctx.font = 'bold 52px sans-serif';
    ctx.fillText('OCR 测试 中文识别', 20, 90);
    ctx.font = '36px sans-serif';
    ctx.fillText('Economics 2026', 20, 160);
    const png = c.toBuffer('image/png');

    const r = await OCR.recognize(png);
    assert.strictEqual(r.ok, true, 'OCR 应成功：' + (r.error || ''));
    assert.ok(String(r.text).length > 5, '应识别出文字');
    assert.ok(String(r.text).includes('OCR'), '应识别出 OCR：' + r.text);
    assert.ok(String(r.text).includes('Economics'), '应识别出 Economics：' + r.text);
    assert.ok(!/\s*[\u4e00-\u9fff]\s+[\u4e00-\u9fff]\s*/.test(String(r.text)), '相邻汉字间不应残留空格');
    realTests++;

    // 缓存命中：同一张图第二次应走缓存
    const r2 = await OCR.recognize(png);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.cached, true, '第二次应命中缓存');
    realTests++;

    // 空 buffer 应报错而非崩溃
    const r3 = await OCR.recognize(Buffer.alloc(0));
    assert.strictEqual(r3.ok, false);
    realTests++;

    console.log('[ocr] 真实 OCR OK: ' + JSON.stringify(r.text) + ' (含 ' + realTests + ' 项)');
  })().catch((e) => { console.error('[ocr] 真实 OCR 失败:', e); process.exitCode = 1; });
} else {
  console.log('[ocr] 跳过真实 OCR（非 Windows 或 canvas 不可用），纯逻辑测试通过');
}
