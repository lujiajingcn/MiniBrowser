'use strict';

/**
 * 自动备份模块（Electron 主进程）。
 *
 * 把用户核心数据打包成 ZIP 备份到用户指定的目录：
 *   - TextClips/       文字收藏（含智能体对话收藏）
 *   - Notes/           用户笔记（Markdown 笔记，单条 JSON）
 *   - Annotations/     文档标注（高亮/下划线/批注/书签）
 *   - ReadingProgress/ 阅读进度
 *   - WordBook/        单词本（收藏的单词及其在正文中的位置）
 *   - KnowledgeBase/meta.json（标签与笔记；index-cache 是可重建缓存，不备份）
 *   - 用户数据 JSON：bookmarks.json / history.json / ui-settings.json / settings.json
 *
 * 备份范围统一声明在 data-manifest.js（backup 字段），与 WebDAV 同步（webdav-sync.js）
 * 共用同一份清单；本模块只负责「怎么打包 / 轮转 / 调度」。目录内 JSON 全部收集，
 * 不按同步的严格文件名规则过滤（例如阅读进度的测试文件 prog.json 也会进备份）。
 *
 * 触发策略：
 *   - 设置开启且配置了目录后，按周期（1 / 7 / 30 天）检查；启动后延迟检查一次，
 *     之后每小时检查一次；到期自动写出一份 MiniBrowser-backup-YYYYMMDD-HHmmss.zip
 *   - 同一目录只保留最近 10 份备份，旧的自动清理
 *   - 配置与上次备份时间记录在 settings.json（autoBackup* 键）
 *
 * 说明：ZIP 使用 zip-writer.js 的 store 模式（不压缩），换来零第三方依赖；
 * 备份文件体积约等于原始数据大小。SavedPages/AgentSessions 等大体积或可重建数据
 * 不在自动备份范围内，需要时仍可手动复制对应目录。
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, dialog, BrowserWindow } = require('electron');
const { writeZip } = require('./zip-writer');
const settingsStore = require('./settings-store');
const userStore = require('./user-store');
const { createPollScheduler } = require('./poll-scheduler');
const manifest = require('./data-manifest');

const INTERVAL_CHOICES = [1, 7, 30]; // 天
const DEFAULT_INTERVAL_DAYS = 7;
const KEEP_BACKUPS = 10;
const BACKUP_RE = /^MiniBrowser-backup-(\d{8})-(\d{6})(?:-(\d+))?\.zip$/;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 每小时检查一次是否到期
const STARTUP_DELAY_MS = 8000; // 启动后稍等再检查，避免拖慢首屏

function normalizeIntervalDays(v) {
  const n = parseInt(v, 10);
  return INTERVAL_CHOICES.includes(n) ? n : DEFAULT_INTERVAL_DAYS;
}

function stampName(now) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function addJsonDir(entries, zipPrefix, dir) {
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  let count = 0;
  for (const ent of list) {
    if (!ent.isFile() || !/\.json$/i.test(ent.name)) continue;
    try {
      const buf = fs.readFileSync(path.join(dir, ent.name));
      entries.set(zipPrefix + '/' + ent.name, buf);
      count += 1;
    } catch (_) { /* 单个文件读失败跳过，不阻断整份备份 */ }
  }
  return count;
}

function addFileIfExists(entries, zipName, filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return 0;
    entries.set(zipName, fs.readFileSync(filePath));
    return 1;
  } catch (_) {
    return 0;
  }
}

/** 收集要备份的文件：返回 Map<zip 内路径, Buffer>。范围见 data-manifest.js。 */
function collectBackupEntries() {
  const entries = new Map();
  const TC = require('./text-clips');
  const NT = require('./notes');
  const AN = require('./annotations');
  const KB = require('./knowledge-base');
  const RP = require('./reading-progress');
  const WB = require('./wordbook');
  const dirs = {
    clips: TC.getTextClipsDir(),
    notes: NT.getNotesDir(),
    annotations: AN.getAnnotationsDir(),
    progress: RP.getProgressDir(),
    wordbook: WB.getWordbookDir(),
    kb: KB.getKnowledgeBaseDir()
  };

  for (const ds of manifest.backupDatasets()) {
    const b = ds.backup;
    if (b.kind === 'dir') {
      addJsonDir(entries, b.zipDir, dirs[b.dirKey]);
    } else if (b.kind === 'file') {
      addFileIfExists(entries, b.zipName, path.join(dirs[b.dirKey], b.fileName));
    } else if (b.kind === 'storeFile') {
      addFileIfExists(entries, b.zipName, path.join(userStore.getStoreDir(), userStore.STORE_FILES[b.storeKey]));
    } else if (b.kind === 'settings') {
      // settings.json 由 settings-store 固定写到 app.getPath('userData')，不能用 userStore.getStoreDir()
      // （后者在设置 MB_USER_STORE_DIR 时会分叉成不同目录，导致备份里丢 settings.json）。
      addFileIfExists(entries, b.zipName, settingsStore.settingsFile());
    }
  }
  return entries;
}

/** 在目录中找最近一份符合命名规则的备份文件（返回 {file, mtimeMs} 或 null）。 */
function latestBackupInDir(dir) {
  let best = null;
  let list;
  try {
    list = fs.readdirSync(dir);
  } catch (_) {
    return null;
  }
  for (const name of list) {
    if (!BACKUP_RE.test(name)) continue;
    try {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: full, mtimeMs: st.mtimeMs };
    } catch (_) { /* ignore */ }
  }
  return best;
}

/** 清理目录中的旧备份，只保留最近 KEEP_BACKUPS 份。 */
function rotateBackups(dir) {
  let list;
  try {
    list = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  const items = [];
  for (const name of list) {
    const m = BACKUP_RE.exec(name);
    if (!m) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) items.push({ full, name, mtimeMs: st.mtimeMs });
    } catch (_) { /* ignore */ }
  }
  // 文件名本身就是时间戳，按名字倒序即可；mtime 作为兜底排序
  items.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : b.mtimeMs - a.mtimeMs));
  for (const it of items.slice(KEEP_BACKUPS)) {
    try { fs.unlinkSync(it.full); } catch (_) { /* ignore */ }
  }
}

/** 把条目写成 ZIP 备份文件并轮转旧备份。 */
function writeBackupZip(dir, entries) {
  const rawDir = String(dir || '').trim();
  if (!rawDir) return { ok: false, error: '尚未设置备份目录' };
  const outDir = path.resolve(rawDir);
  if (!entries || !entries.size) return { ok: false, error: '没有可备份的数据' };
  let buf;
  try {
    buf = writeZip(entries);
  } catch (e) {
    return { ok: false, error: '生成备份失败：' + ((e && e.message) || String(e)) };
  }
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建备份目录：' + ((e && e.message) || String(e)) };
  }
  const now = new Date();
  let file = path.join(outDir, 'MiniBrowser-backup-' + stampName(now) + '.zip');
  // 同一秒内重复点击「立即备份」时加序号，避免覆盖上一份
  if (fs.existsSync(file)) {
    let seq = 1;
    while (fs.existsSync(path.join(outDir, 'MiniBrowser-backup-' + stampName(now) + '-' + seq + '.zip'))) seq += 1;
    file = path.join(outDir, 'MiniBrowser-backup-' + stampName(now) + '-' + seq + '.zip');
  }
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入备份失败：' + ((e && e.message) || String(e)) };
  }
  rotateBackups(outDir);
  return { ok: true, path: file, bytes: buf.length, files: entries.size };
}

function getStatus() {
  const enabled = !!settingsStore.getSetting('autoBackupEnabled');
  const dir = String(settingsStore.getSetting('autoBackupDir') || '');
  const intervalDays = normalizeIntervalDays(settingsStore.getSetting('autoBackupIntervalDays'));
  const lastAt = Number(settingsStore.getSetting('autoBackupLastAt')) || 0;
  const lastFile = String(settingsStore.getSetting('autoBackupLastFile') || '');
  // 目录里已有备份（比如 settings 被重置）时用最新文件时间兜底判断是否到期
  const latest = dir ? latestBackupInDir(dir) : null;
  const effectiveLastAt = Math.max(lastAt, latest ? latest.mtimeMs : 0);
  return {
    ok: true,
    enabled,
    dir,
    intervalDays,
    lastAt,
    lastFile,
    effectiveLastAt
  };
}

function performBackup() {
  const dir = String(settingsStore.getSetting('autoBackupDir') || '').trim();
  if (!dir) return { ok: false, error: '请先在设置里选择备份目录' };
  const entries = collectBackupEntries();
  const r = writeBackupZip(dir, entries);
  if (!r.ok) return r;
  settingsStore.setSetting('autoBackupLastAt', Date.now());
  settingsStore.setSetting('autoBackupLastFile', r.path);
  return r;
}

/** 到点则自动执行一次备份；返回 { skipped / due:false } 或 performBackup 结果。 */
function checkDue() {
  const st = getStatus();
  if (!st.enabled || !st.dir) return { ok: true, skipped: true };
  const intervalMs = st.intervalDays * 24 * 60 * 60 * 1000;
  if (st.effectiveLastAt && Date.now() - st.effectiveLastAt < intervalMs) return { ok: true, due: false };
  return performBackup();
}

const scheduler = createPollScheduler({
  intervalMs: CHECK_INTERVAL_MS,
  startupDelayMs: STARTUP_DELAY_MS,
  run: checkDue
});

/** 重建定时检查。只有显式 { startup: true }（应用启动）才额外安排启动延迟检查。 */
function reschedule(opts) {
  scheduler.reschedule(opts);
}

function setBackupConfig(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const nextEnabled = Object.prototype.hasOwnProperty.call(p, 'enabled')
    ? !!p.enabled
    : !!settingsStore.getSetting('autoBackupEnabled');
  let nextDir = Object.prototype.hasOwnProperty.call(p, 'dir')
    ? String(p.dir == null ? '' : p.dir).trim()
    : String(settingsStore.getSetting('autoBackupDir') || '');
  if (nextDir.length > 1000) return { ok: false, error: '备份目录路径过长' };
  let nextInterval = Object.prototype.hasOwnProperty.call(p, 'intervalDays')
    ? parseInt(p.intervalDays, 10)
    : normalizeIntervalDays(settingsStore.getSetting('autoBackupIntervalDays'));
  if (!INTERVAL_CHOICES.includes(nextInterval)) {
    return { ok: false, error: '备份周期只支持 1（每天）/ 7（每周）/ 30（每月）天' };
  }
  if (nextEnabled && !nextDir) {
    return { ok: false, error: '请先选择备份目录，再开启自动备份' };
  }
  settingsStore.setSetting('autoBackupEnabled', nextEnabled);
  settingsStore.setSetting('autoBackupDir', nextDir);
  settingsStore.setSetting('autoBackupIntervalDays', nextInterval);
  reschedule();
  if (nextEnabled) setTimeout(() => { try { checkDue(); } catch (_) {} }, 500);
  return getStatus();
}

function setupAutoBackup() {
  ipcMain.handle('mb-backup-status', () => getStatus());
  ipcMain.handle('mb-backup-set', (_e, patch) => setBackupConfig(patch));
  ipcMain.handle('mb-backup-choose-dir', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
    const options = {
      title: '选择自动备份目录',
      properties: ['openDirectory', 'createDirectory']
    };
    const picked = win ? dialog.showOpenDialogSync(win, options) : dialog.showOpenDialogSync(options);
    if (!picked || !picked.length) return { ok: true, canceled: true, dir: '' };
    settingsStore.setSetting('autoBackupDir', String(picked[0]));
    return { ok: true, dir: String(picked[0]) };
  });
  ipcMain.handle('mb-backup-run', () => performBackup());
  reschedule({ startup: true });
}

module.exports = {
  setupAutoBackup,
  collectBackupEntries,
  writeBackupZip,
  rotateBackups,
  latestBackupInDir,
  performBackup,
  checkDue,
  getStatus,
  setBackupConfig,
  normalizeIntervalDays,
  INTERVAL_CHOICES,
  KEEP_BACKUPS,
  BACKUP_RE
};
