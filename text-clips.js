'use strict';

/**
 * 文字收藏模块（Electron 主进程）。
 *
 * 职责：
 *  - 把网页里选中的文字以 JSON 文件形式保存到程序同级 TextClips/ 目录
 *  - 每条记录单文件，含原文、来源网址、页面标题、保存时间
 *
 * 目录来源（与 saved-pages.js 同一约定）：
 *  - 打包版：<exe 所在目录>/TextClips
 *  - 开发版：<main.js 所在目录>/TextClips
 *  - MB_TEXT_CLIPS_DIR 环境变量可覆盖（供诊断/高级用法，默认不需要设置）
 *
 * 安全边界：
 *  - 文件名由主进程生成，绝不采用渲染进程传入的路径；净化标题中的非法字符
 *  - 写入目标始终是本模块生成的、位于 TextClips 目录内的路径
 *  - 文本长度上限，避免异常大内容占满磁盘
 */

const { ipcMain, app, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const CLIPS_DIR_NAME = 'TextClips';
const MAX_TEXT_LEN = 200000; // 单条选中文字上限（字符）

/** 文字收藏目录的权威来源。 */
function getTextClipsDir() {
  if (process.env.MB_TEXT_CLIPS_DIR) {
    return path.resolve(process.env.MB_TEXT_CLIPS_DIR);
  }
  const root = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, CLIPS_DIR_NAME);
}

/** 把任意字符串净化成可作文件名的片段（去掉 Windows 非法字符/控制字符）。 */
function safeFilePart(s, maxLen) {
  let out = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > (maxLen || 40)) out = out.slice(0, maxLen || 40);
  return out || 'clip';
}

/** 生成时间戳文件名：YYYYMMDD-HHmmss-<序号>-<标题片段>.json */
function clipFileName(title, now, seq) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return stamp + '-' + (seq || 0) + '-' + safeFilePart(title, 30) + '.json';
}

/**
 * 保存一条文字收藏。
 * @param {{text:string, url?:string, title?:string}} payload
 * @returns {{ok:boolean, file?:string, error?:string}}
 */
function saveTextClip(payload) {
  const raw = payload && typeof payload.text === 'string' ? payload.text : '';
  const text = raw.trim();
  if (!text) return { ok: false, error: '没有选中的文字' };
  if (text.length > MAX_TEXT_LEN) {
    return { ok: false, error: '选中文字过长（上限 ' + MAX_TEXT_LEN + ' 字）' };
  }

  const dir = getTextClipsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建文字收藏目录：' + ((e && e.message) || String(e)) };
  }

  const pageTitle = String((payload && payload.title) || '');
  const url = String((payload && payload.url) || '');
  const now = new Date();
  let file = path.join(dir, clipFileName(pageTitle || text.slice(0, 30), now, 0));
  // 同一秒内多次保存时加序号避重名
  for (let seq = 1; fs.existsSync(file); seq++) {
    file = path.join(dir, clipFileName(pageTitle || text.slice(0, 30), now, seq));
  }

  const record = {
    type: 'text-clip',
    text,
    url,
    title: pageTitle,
    savedAt: now.toISOString()
  };
  try {
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

/** 在文件管理器中定位已保存的 JSON 文件（主进程生成路径，拒绝外部路径）。 */
function revealTextClip(filePath) {
  const dir = path.resolve(getTextClipsDir());
  const target = path.resolve(String(filePath || ''));
  if (path.dirname(target) !== dir || !/\.json$/i.test(target)) {
    return { ok: false, error: '只允许定位文字收藏目录中的 JSON 文件' };
  }
  if (!fs.existsSync(target)) return { ok: false, error: '文件不存在' };
  try {
    shell.showItemInFolder(target);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function setupTextClips() {
  ipcMain.handle('mb-text-clip-save', (_e, payload) => saveTextClip(payload));
  ipcMain.handle('mb-text-clip-reveal', (_e, filePath) => revealTextClip(filePath));
}

module.exports = {
  setupTextClips,
  saveTextClip,
  revealTextClip,
  getTextClipsDir,
  safeFilePart,
  clipFileName,
  MAX_TEXT_LEN
};
