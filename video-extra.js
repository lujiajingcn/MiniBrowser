'use strict';

/**
 * 视频相关的新增能力（Electron 主进程）：字幕下载 + 播放列表批量下载。
 *
 * 字幕走独立通道：video-sniff-core.js 明确把 vtt/srt/ass 排除在视频源之外，
 * 所以这里自己识别、自己下载，产物是与视频同目录的字幕文件。
 * 批量下载复用 video-download.js 的 startVideoDownload，不另起一套下载管线。
 */

const { ipcMain, webContents, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const subCore = require('./video-subtitle-core');
const settingsStore = require('./settings-store');

const MAX_BATCH = 20;
const MAX_SUBTITLE_BYTES = 8 * 1024 * 1024;

function uniquePath(file) {
  if (!fs.existsSync(file)) return file;
  const dir = path.dirname(file);
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  for (let i = 1; i < 500; i++) {
    const candidate = path.join(dir, base + ' (' + i + ')' + ext);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return file;
}

function buildHeaders(referer, ua) {
  const headers = { accept: '*/*' };
  if (referer) headers.referer = String(referer);
  if (ua) headers['user-agent'] = String(ua);
  return headers;
}

function downloadTo(url, file, referer, ua) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let req = null;
    try {
      req = net.request({ url: url, headers: buildHeaders(referer, ua) });
    } catch (e) {
      return done({ ok: false, error: (e && e.message) || String(e) });
    }
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        try { req.abort(); } catch (_) { /* ignore */ }
        return done({ ok: false, error: 'HTTP ' + res.statusCode });
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_SUBTITLE_BYTES) {
          try { req.abort(); } catch (_) { /* ignore */ }
          return done({ ok: false, error: '字幕文件过大' });
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          fs.writeFileSync(file, buf);
          done({ ok: true, path: file, bytes: buf.length });
        } catch (e) {
          done({ ok: false, error: (e && e.message) || String(e) });
        }
      });
      res.on('error', (e) => done({ ok: false, error: (e && e.message) || String(e) }));
    });
    req.on('error', (e) => done({ ok: false, error: (e && e.message) || String(e) }));
    req.end();
  });
}

function setupVideoExtra() {
  ipcMain.handle('mb-subtitle-download', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const track = subCore.normalizeTrack(p.track || { url: p.url, lang: p.lang, label: p.label });
    if (!track) return { ok: false, error: '不是可识别的字幕地址' };
    let dir = '';
    try { dir = settingsStore.getDownloadDir(); } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* 已存在 */ }
    const file = uniquePath(path.join(dir, subCore.fileNameFor(p.title || 'subtitle', track)));
    const r = await downloadTo(track.url, file, p.referer, p.ua);
    if (!r.ok) return r;
    return { ok: true, path: r.path, bytes: r.bytes, lang: track.lang, ext: track.ext };
  });

  // 批量下载：把当前页面上检测到的多个视频依次交给既有下载管线。
  ipcMain.handle('mb-video-download-batch', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const items = Array.isArray(p.items) ? p.items.slice(0, MAX_BATCH) : [];
    if (!items.length) return { ok: false, error: '没有可下载的视频' };
    let wc = null;
    try { wc = webContents.fromId(Number(p.webContentsId)) || null; } catch (_) { wc = null; }
    if (!wc || wc.isDestroyed()) return { ok: false, error: '页面不存在或已关闭' };

    let startVideoDownload = null;
    try { startVideoDownload = require('./video-download').startVideoDownload; } catch (_) { startVideoDownload = null; }
    if (typeof startVideoDownload !== 'function') return { ok: false, error: '下载管线不可用' };

    const fakeEvent = { sender: wc };
    const results = [];
    for (const item of items) {
      try {
        const r = await startVideoDownload(fakeEvent, item);
        results.push({ url: item && item.url, ok: !!(r && r.ok), error: (r && r.error) || '' });
      } catch (e) {
        results.push({ url: item && item.url, ok: false, error: (e && e.message) || String(e) });
      }
    }
    return { ok: true, results: results };
  });
}

module.exports = { setupVideoExtra };
