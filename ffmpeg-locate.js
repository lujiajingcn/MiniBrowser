'use strict';

/**
 * ffmpeg 可执行文件定位（主进程视频下载 / 兜底录制共用，唯一一份实现）。
 * 优先级：设置项 ffmpegPath（userData/settings.json）→ 环境变量 MB_FFMPEG →
 * 随应用分发的 ffmpeg-static → 常见安装目录（video-ffmpeg.ffmpegCandidates）→ PATH 兜底 'ffmpeg'。
 */
const fs = require('node:fs');
const { ffmpegCandidates } = require('./video-ffmpeg');
const { getSetting } = require('./settings-store');

function isFile(p) {
  try {
    return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function findFfmpeg() {
  const list = [];
  try {
    const configured = getSetting('ffmpegPath');
    if (configured) list.push(configured);
  } catch (_) {
    /* settings 不可用时忽略 */
  }
  if (process.env && process.env.MB_FFMPEG) list.push(process.env.MB_FFMPEG);
  try {
    const p = require('ffmpeg-static');
    if (p) list.push(p);
  } catch (_) {
    /* 未安装 ffmpeg-static */
  }
  ffmpegCandidates(process.platform).forEach((p) => list.push(p));
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== 'ffmpeg' && isFile(list[i])) return list[i];
  }
  return 'ffmpeg';
}

module.exports = { findFfmpeg };
