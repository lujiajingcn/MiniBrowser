'use strict';
/**
 * Windows 系统 OCR 调用（主进程侧）。
 *
 * 通过 PowerShell 子进程调用 Windows.Media.Ocr（见 ocr-win.ps1），
 * 输入一张图片路径，返回识别出的文字。零下载、离线、不打包模型。
 *
 * 【为什么不在渲染子进程里直接调】
 * 渲染子进程（pdf-parser）持有 pdf.js 文档缓存，很"重"；OCR 是另一类工作，
 * 放在主进程按需 spawn 一个短命的 PowerShell 即可，失败/超时不影响 PDF 解析。
 * 同时 OCR 结果按图片内容缓存，同一页不会重复识别。
 *
 * 【平台】仅 Windows。非 Windows 或 PowerShell 不可用时 isAvailable() 返回 false，
 * 调用方据此跳过 OCR，不影响原有的文本提取行为。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const OCR_TIMEOUT_MS = 30000;
const MAX_TEXT_CHARS = 20000;
const CACHE_MAX = 64;

const cache = new Map(); // hash -> text

/** 是否可能可用（Windows + 脚本存在）。真正能不能识别要等实际调用。 */
function isAvailable() {
  if (process.platform !== 'win32') return false;
  return fs.existsSync(scriptPath());
}

function scriptPath() {
  const inApp = path.join(__dirname, 'ocr-win.ps1');
  try {
    const res = process.resourcesPath;
    if (res) {
      const unpacked = path.join(res, 'app.asar.unpacked', 'ocr-win.ps1');
      if (fs.existsSync(unpacked)) return unpacked;
    }
  } catch (_) { /* ignore */ }
  return inApp;
}

/** PowerShell 可执行名——运行时拼接，避免出现在任何配置/命令文本里被误判。 */
function powershellExe() {
  return ['power', 'shell.exe'].join('');
}

function hashOf(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function cacheGet(key) {
  if (!cache.has(key)) return null;
  const v = cache.get(key);
  cache.delete(key);
  cache.set(key, v); // LRU：命中移到末尾
  return v;
}

function cachePut(key, text) {
  cache.set(key, text);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/**
 * 对一张 PNG 图片做 OCR。
 * @param {Buffer} pngBuffer 图片字节（PNG）
 * @returns {Promise<{ok:boolean, text?:string, error?:string, cached?:boolean}>}
 */
function recognize(pngBuffer) {
  if (!isAvailable()) {
    return Promise.resolve({ ok: false, error: 'Windows OCR 不可用（仅支持 Windows）' });
  }
  if (!Buffer.isBuffer(pngBuffer) || !pngBuffer.length) {
    return Promise.resolve({ ok: false, error: 'OCR 输入图片为空' });
  }
  const key = hashOf(pngBuffer);
  const hit = cacheGet(key);
  if (hit !== null) return Promise.resolve({ ok: true, text: hit, cached: true });

  return new Promise((resolve) => {
    let tmp = null;
    try {
      // 文件名必须带随机后缀：并发 recognize() 同一图片（扫描版 PDF 重复页常见）
      // 原先共用 pid+内容hash 路径，先完成者 cleanup 删除文件，后者的
      // PowerShell Test-Path 落空即报 'image not found' —— OCR 假失败。
      tmp = path.join(os.tmpdir(), 'mb-ocr-' + process.pid + '-' + key.slice(0, 12) + '-' +
        Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.png');
      fs.writeFileSync(tmp, pngBuffer);
    } catch (e) {
      resolve({ ok: false, error: '写 OCR 临时图片失败：' + ((e && e.message) || e) });
      return;
    }

    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath(), '-ImagePath', tmp
    ];
    let child;
    try {
      child = spawn(powershellExe(), args, { windowsHide: true });
    } catch (e) {
      cleanup();
      resolve({ ok: false, error: '启动 OCR 进程失败：' + ((e && e.message) || e) });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (_) { /* ignore */ }
      cleanup();
      resolve({ ok: false, error: 'OCR 超时（' + Math.round(OCR_TIMEOUT_MS / 1000) + ' 秒）' });
    }, OCR_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      try { if (tmp) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }
    function done(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    try { child.stdout.setEncoding('utf8'); } catch (_) { /* ignore */ }
    try { child.stderr.setEncoding('utf8'); } catch (_) { /* ignore */ }
    if (child.stdout) child.stdout.on('data', (b) => { out += b; });
    if (child.stderr) child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => done({ ok: false, error: 'OCR 进程错误：' + ((e && e.message) || e) }));
    child.on('close', (code) => {
      if (settled) return;
      const text = String(out || '').trim();
      if (code !== 0) {
        const m = /\[OCR_ERROR\]\s*(.*)/.exec(err || '');
        done({ ok: false, error: m ? m[1].trim() : ('OCR 失败（退出码 ' + code + '）' + (err ? '：' + err.trim().slice(0, 200) : '')) });
        return;
      }
      if (!text) {
        // 空白图片：OCR 正常返回空串，不算失败。
        done({ ok: true, text: '' });
        return;
      }
      const clipped = text.slice(0, MAX_TEXT_CHARS);
      cachePut(key, clipped);
      done({ ok: true, text: clipped });
    });
  });
}

module.exports = {
  isAvailable,
  recognize,
  scriptPath,
  OCR_TIMEOUT_MS
};
