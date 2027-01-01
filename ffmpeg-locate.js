'use strict';

/**
 * ffmpeg 可执行文件定位（主进程视频下载 / 兜底录制共用，唯一一份实现）。
 * 优先级：设置项 ffmpegPath（userData/settings.json）→ 环境变量 MB_FFMPEG →
 * 随应用分发的 ffmpeg-static → 常见安装目录（video-ffmpeg.ffmpegCandidates）→ 系统 PATH。
 */
const fs = require('node:fs');
const path = require('node:path');
const { ffmpegCandidates } = require('./video-ffmpeg');
const { getSetting } = require('./settings-store');

function isFile(p) {
  try {
    return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

/** 在系统 PATH 里逐目录找 ffmpeg（Windows 取 ffmpeg.exe）；找不到返回空串。 */
function findInPath() {
  const raw = process.env.PATH || process.env.Path || '';
  if (!raw) return '';
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const dirs = raw.split(path.delimiter);
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i].trim();
    if (!dir) continue;
    const p = path.join(dir, exe);
    if (isFile(p)) return p;
  }
  return '';
}

/**
 * 定位 ffmpeg，返回 { path, source }：source 为 settings / env / bundled / auto / path；
 * 全部未命中时返回 { path: '', source: '' }。
 * source 供设置面板展示「当前用的是哪一个」，便于用户确认配置是否生效。
 */
function locateFfmpeg() {
  let configured = '';
  try {
    configured = String(getSetting('ffmpegPath') || '').trim();
  } catch (_) {
    /* settings 不可用时忽略 */
  }
  if (configured && isFile(configured)) return { path: configured, source: 'settings' };
  if (process.env && process.env.MB_FFMPEG && isFile(process.env.MB_FFMPEG)) {
    return { path: process.env.MB_FFMPEG, source: 'env' };
  }
  try {
    const p = require('ffmpeg-static');
    if (p && isFile(p)) return { path: p, source: 'bundled' };
  } catch (_) {
    /* 未安装 ffmpeg-static */
  }
  const cands = ffmpegCandidates(process.platform);
  for (let i = 0; i < cands.length; i++) {
    const p = cands[i];
    if (p !== 'ffmpeg' && isFile(p)) return { path: p, source: 'auto' };
  }
  const inPath = findInPath();
  if (inPath) return { path: inPath, source: 'path' };
  return { path: '', source: '' };
}

function findFfmpeg() {
  const info = locateFfmpeg();
  // 未命中时不返回空串：交给 spawn 去 PATH 解析，失败时由调用方按 ENOENT 给提示。
  return info.path || 'ffmpeg';
}

module.exports = { findFfmpeg, locateFfmpeg };
