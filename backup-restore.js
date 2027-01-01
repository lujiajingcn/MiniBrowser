'use strict';

/**
 * 从自动备份 ZIP 恢复（纯 Node，无 Electron 依赖，可在 Node 下直接单测）。
 *
 * 与 auto-backup.js 的分工：
 *  - 本模块只负责「解析备份 ZIP → 校验条目 → 计划 → 写回数据目录」；
 *  - auto-backup.js 负责弹选择框 / 确认框、恢复前安全备份、恢复后重启应用。
 *
 * 数据范围与备份共用 data-manifest.js 的 backup 字段：
 *  - kind:'dir'       备份内 <zipDir>/<文件名>.json  → 对应数据目录下同名文件
 *  - kind:'file'      备份内固定 zipName             → 对应目录内 fileName
 *  - kind:'storeFile' 备份内 bookmarks.json 等       → userData 下同名文件
 *  - kind:'settings'  备份内 settings.json           → userData/settings.json
 *
 * 恢复语义（与手动解压一致）：
 *  - 备份里有的文件写回并覆盖同名文件；备份里不存在的数据集保持不变；
 *  - 不删除备份之后新增的文件（不做破坏性的「清空再还原」）；
 *  - 备份里完全找不到任何可识别数据文件时视为不是 MiniBrowser 备份并拒绝。
 *
 * 安全边界：
 *  - 只按 data-manifest 的固定路径把条目写到固定目录，ZIP 条目名不能决定落盘路径；
 *  - 拒绝绝对路径、反斜杠、'.' / '..' 段、非法文件名字符；
 *  - 每个条目都必须是合法 JSON，损坏的备份整包拒绝，不写半个文件；
 *  - 写入用临时文件 + rename，单个文件失败不影响已写出的其它文件（调用方另有安全备份）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { readZip } = require('./zip-reader');
const manifest = require('./data-manifest');

// Windows 文件名非法字符 + 控制字符；另外要求以 .json 结尾
const SAFE_JSON_NAME_RE = /^[^\\/:*?"<>|\u0000-\u001f]+\.json$/i;
const MAX_NAME_LEN = 240;

/** 把 data-manifest 的备份描述映射为本次恢复的具体目标路径。 */
function buildTargets(dirs) {
  const d = dirs || {};
  const targets = [];
  for (const ds of manifest.backupDatasets()) {
    const b = ds.backup;
    if (b.kind === 'dir') {
      if (!d[b.dirKey]) throw new Error('缺少恢复目录配置：' + b.dirKey);
      targets.push({ id: ds.id, label: ds.label, kind: 'dir', zipDir: b.zipDir, dir: d[b.dirKey] });
    } else if (b.kind === 'file') {
      if (!d[b.dirKey]) throw new Error('缺少恢复目录配置：' + b.dirKey);
      targets.push({ id: ds.id, label: ds.label, kind: 'file', zipName: b.zipName, file: path.join(d[b.dirKey], b.fileName) });
    } else if (b.kind === 'storeFile') {
      if (!d.storeDir) throw new Error('缺少恢复目录配置：storeDir');
      targets.push({ id: ds.id, label: ds.label, kind: 'file', zipName: b.zipName, file: path.join(d.storeDir, b.zipName) });
    } else if (b.kind === 'settings') {
      if (!d.settingsFile) throw new Error('缺少恢复目录配置：settingsFile');
      targets.push({ id: ds.id, label: ds.label, kind: 'file', zipName: b.zipName, file: d.settingsFile });
    }
  }
  return targets;
}

function isSafeJsonName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_LEN && SAFE_JSON_NAME_RE.test(name);
}

/** 解析备份 ZIP 并生成恢复计划；不写任何磁盘文件。 */
function planRestore(buffer, targets) {
  const list = Array.isArray(targets) ? targets : [];
  let zip;
  try {
    zip = readZip(buffer);
  } catch (e) {
    return { ok: false, error: '读取备份 ZIP 失败：' + ((e && e.message) || String(e)) };
  }

  const entries = zip.entries;
  // 先整体拦下可疑路径：备份由本应用生成，正常条目不会出现反斜杠 / '.' / '..' 段
  for (const name of entries.keys()) {
    const parts = name.split('/');
    if (!name || name.startsWith('/') || name.indexOf('\\') >= 0 ||
        parts.some((p) => p === '..' || p === '.')) {
      return { ok: false, error: '备份内含非法路径：' + name };
    }
  }

  const fileTargets = new Map();
  const dirTargets = [];
  for (const t of list) {
    if (t.kind === 'file') fileTargets.set(t.zipName, t);
    else if (t.kind === 'dir') dirTargets.push(t);
  }

  /** @type {Map<string, {id,label,kind,files:Array<{name:string,buf:Buffer}>}>} */
  const datasets = new Map();
  const skipped = [];

  function bucket(t) {
    let ds = datasets.get(t.id);
    if (!ds) {
      ds = { id: t.id, label: t.label, kind: t.kind, files: [] };
      datasets.set(t.id, ds);
    }
    return ds;
  }

  for (const [name, buf] of entries) {
    let target = fileTargets.get(name);
    let fileName = '';
    if (target) {
      fileName = path.basename(name);
    } else {
      for (const dt of dirTargets) {
        const prefix = dt.zipDir + '/';
        if (name.indexOf(prefix) !== 0) continue;
        const rest = name.slice(prefix.length);
        if (!isSafeJsonName(rest)) {
          return { ok: false, error: '备份内含非法文件名：' + name };
        }
        target = dt;
        fileName = rest;
        break;
      }
    }
    if (!target) {
      skipped.push(name);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return { ok: false, error: '备份内文件不是合法 JSON：' + name + '（' + ((e && e.message) || String(e)) + '）' };
    }
    void parsed;
    bucket(target).files.push({ name: fileName, buf });
  }

  // 按清单顺序输出，保证确认框里的数据集顺序稳定（与设置面板文案一致）
  const ordered = [];
  for (const t of list) {
    const ds = datasets.get(t.id);
    if (ds && ds.files.length) ordered.push(ds);
  }
  if (!ordered.length) {
    return { ok: false, error: '所选 ZIP 中没有可恢复的 MiniBrowser 数据（不是本应用生成的备份？）' };
  }
  return {
    ok: true,
    datasets: ordered,
    skipped,
    totalFiles: ordered.reduce((n, ds) => n + ds.files.length, 0)
  };
}

function writeFileAtomic(dest, buf) {
  const tmp = dest + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}

/** 执行恢复计划：把文件写回各数据目标。不删除备份之后新增的文件。 */
function applyRestore(plan, targets) {
  if (!plan || !plan.ok || !Array.isArray(plan.datasets) || !plan.datasets.length) {
    return { ok: false, error: '没有可恢复的数据' };
  }
  const byId = new Map();
  for (const t of (targets || [])) byId.set(t.id, t);
  const applied = [];
  let files = 0;

  for (const ds of plan.datasets) {
    const t = byId.get(ds.id);
    if (!t) return { ok: false, error: '内部错误：未知数据集 ' + ds.id, applied, files };
    const base = path.resolve(t.kind === 'dir' ? t.dir : path.dirname(t.file));
    for (const f of ds.files) {
      let dest;
      if (t.kind === 'dir') {
        if (!isSafeJsonName(f.name)) return { ok: false, error: '非法文件名：' + f.name, applied, files };
        dest = path.resolve(t.dir, f.name);
        if (path.dirname(dest) !== base) {
          return { ok: false, error: '非法目标路径：' + f.name, applied, files };
        }
      } else {
        dest = path.resolve(t.file);
      }
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        writeFileAtomic(dest, f.buf);
        files += 1;
      } catch (e) {
        return {
          ok: false,
          error: '写入 ' + path.basename(dest) + ' 失败：' + ((e && e.message) || String(e)),
          applied, files
        };
      }
    }
    applied.push({ id: ds.id, label: ds.label, files: ds.files.length });
  }
  return { ok: true, applied, files };
}

module.exports = {
  buildTargets,
  planRestore,
  applyRestore,
  isSafeJsonName
};
