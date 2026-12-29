'use strict';

/**
 * WebDAV 多设备同步（Electron 主进程）。
 *
 * 职责：
 *  - 配置：<userData>/webdav-sync.json（地址、用户名、safeStorage 加密的应用密码、开关、上次结果）
 *  - 状态：<userData>/webdav-sync-state.json（上次同步成功时的 base 快照，用于三路合并）
 *  - 编排：把本地数据与远端 <base>/ 下的同名文件逐个做三路合并（算法在 webdav-core.js）
 *  - 调度：开启后启动延迟同步一次 + 每 10 分钟检查一次；设置页可手动「立即同步」
 *  - 通知：本地数据被远端更新时向渲染层广播 mb-sync-applied，让书签/历史/界面设置刷新内存缓存
 *
 * 同步范围（与自动备份一致的核心小数据）：
 *   书签、历史、界面设置、单词本、知识库标签笔记、文字收藏、文档标注、阅读进度。
 * 不同步：SavedPages/AgentSessions/BookIndex 等大体积或可重建数据；settings.json 里的
 *   设备相关项；智能体 API Key（safeStorage/DPAPI 绑本机，传过去也解不开，且不应上传）。
 *
 * 安全边界：
 *  - 密码只以 safeStorage 密文落盘，IPC 只回 hasPassword，绝不回传明文
 *  - 远端文件名来自固定目录名 + 校验过的本地文件名，不信任服务端返回的任意路径
 *  - 远端 JSON 损坏时跳过该数据集，不用本地覆盖远端，也不拿损坏内容覆盖本地
 *  - 远端被其他设备并发修改时用 If-Match/ETag 检测（412）并重新拉取合并，最多重试 2 次
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, safeStorage, shell, net, BrowserWindow } = require('electron');
const userStore = require('./user-store');
const core = require('./webdav-core');
const { createPollScheduler } = require('./poll-scheduler');

const SYNC_INTERVAL_MS = 10 * 60 * 1000; // 每 10 分钟检查一次
const STARTUP_DELAY_MS = 6000; // 启动后稍等再同步，避免拖慢首屏
const REMOTE_DIRS = ['clips', 'annotations', 'progress', 'notes'];

let running = false;

// ---------------- 配置与状态文件 ----------------

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function dataDir() {
  if (process.env.MB_SYNC_DIR) return path.resolve(process.env.MB_SYNC_DIR);
  return app.getPath('userData');
}

function configFile() {
  if (process.env.MB_SYNC_CONFIG_FILE) return path.resolve(process.env.MB_SYNC_CONFIG_FILE);
  return path.join(dataDir(), 'webdav-sync.json');
}

function stateFile() {
  if (process.env.MB_SYNC_STATE_FILE) return path.resolve(process.env.MB_SYNC_STATE_FILE);
  return path.join(dataDir(), 'webdav-sync-state.json');
}

function readConfigFile() {
  try {
    const obj = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch (_) {
    return {};
  }
}

function writeConfigFile(cfg) {
  const file = configFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: '保存同步配置失败：' + ((e && e.message) || String(e)) };
  }
}

function encryptPassword(pw) {
  if (!pw) return '';
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return safeStorage.encryptString(String(pw)).toString('base64');
    }
  } catch (_) { /* ignore */ }
  return '';
}

function decryptPassword(enc) {
  if (!enc) return '';
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(String(enc), 'base64'));
    }
  } catch (_) { /* 换机/换用户后旧密文解不开，按未配置密码处理 */ }
  return '';
}

function readState() {
  try {
    const obj = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (obj && typeof obj === 'object') {
      return {
        version: 1,
        base: obj.base && typeof obj.base === 'object' ? obj.base : {},
        layout: obj.layout === 'flat' ? 'flat' : 'dirs'
      };
    }
  } catch (_) { /* 首次同步或状态文件损坏：按无 base 做并集 */ }
  return { version: 1, base: {}, layout: 'dirs' };
}

function saveState(state) {
  const file = stateFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) { /* 状态写失败只会让下次做并集，不阻断同步 */ }
}

// ---------------- 本地 JSON 读写 ----------------

function readLocalJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, exists: false, data: null };
    return { ok: false, exists: false, data: null, error: '读取失败：' + ((e && e.message) || String(e)) };
  }
  try {
    return { ok: true, exists: true, data: JSON.parse(raw) };
  } catch (_) {
    return { ok: false, exists: true, data: null, error: path.basename(file) + ' 损坏（不是合法 JSON），已跳过' };
  }
}

function writeLocalJsonFile(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建目录：' + ((e && e.message) || String(e)) };
  }
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

function readFileBuffer(file) {
  try {
    return fs.readFileSync(file);
  } catch (_) {
    return null;
  }
}

function writeLocalBuffer(file, buf) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建目录：' + ((e && e.message) || String(e)) };
  }
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

/** 删除本地文件（优先回收站，失败回退直接删除）；返回是否已不存在。 */
async function trashLocalFile(file) {
  if (!fs.existsSync(file)) return true;
  if (shell && typeof shell.trashItem === 'function') {
    try { await shell.trashItem(file); } catch (_) { /* 回收站不可用则回退 */ }
    if (!fs.existsSync(file)) return true;
  }
  try { fs.unlinkSync(file); } catch (_) { /* ignore */ }
  return !fs.existsSync(file);
}

function getLocalDirs() {
  return {
    clips: require('./text-clips').getTextClipsDir(),
    annotations: require('./annotations').getAnnotationsDir(),
    progress: require('./reading-progress').getProgressDir(),
    wordbook: require('./wordbook').getWordbookDir(),
    notes: require('./notes').getNotesDir(),
    kb: require('./knowledge-base').getKnowledgeBaseDir()
  };
}

// ---------------- 单个数据集同步 ----------------

function readUserStore(name) {
  const r = userStore.readStore(name);
  if (!r.ok) return { ok: false, exists: false, data: null, error: r.error || '读取失败' };
  return { ok: true, exists: !!r.exists, data: r.data };
}

/**
 * 整文件 JSON 数据集（书签/历史/界面设置/单词本/知识库 meta）：
 * 拉取远端 → 三路合并 → 必要时写远端（If-Match 冲突重试）→ 必要时写本地 → 更新 base。
 */
async function syncJsonDataset(ds, ctx) {
  const { client, state, changed, errors } = ctx;
  const localRes = ds.readLocal();
  if (!localRes.ok) {
    errors.push(ds.label + '：' + localRes.error);
    return;
  }
  const localExists = !!localRes.exists;
  const local = localExists ? localRes.data : null;
  const hadBase = hasOwn(state.base, ds.id);
  const base = hadBase ? state.base[ds.id] : null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const rr = await client.get(ds.remote);
    if (!rr.ok) {
      errors.push(ds.label + '：' + rr.error);
      return;
    }
    let remoteExists = !!rr.exists;
    let remote = null;
    let etag = '';
    if (remoteExists) {
      try {
        remote = JSON.parse(rr.body.toString('utf8'));
      } catch (_) {
        errors.push(ds.label + '：远端文件不是合法 JSON，已跳过（未覆盖）');
        return;
      }
      etag = rr.etag || '';
    }

    const merged = ds.merge(base, local, remote);

    if (merged == null) {
      if (remoteExists) {
        const d = await client.del(ds.remote);
        if (!d.ok) { errors.push(ds.label + '：' + d.error); return; }
      }
      if (localExists) {
        const rm = await ds.removeLocal();
        if (rm && rm.ok === false) { errors.push(ds.label + '：' + (rm.error || '删除本地数据失败')); return; }
        changed.add(ds.id);
      }
      delete state.base[ds.id];
      return;
    }

    if (!remoteExists || !core.sameJson(merged, remote)) {
      // 首次创建用 If-None-Match: *（远端若已被另一设备并发创建则 412 → 重新 GET 合并）；
      // 已存在的文件用 If-Match 做乐观并发控制。
      const putOpts = remoteExists ? { ifMatch: etag } : { ifNoneMatch: '*' };
      const pr = await client.put(ds.remote, JSON.stringify(merged, null, 2), putOpts);
      if (!pr.ok && pr.conflict) continue; // 远端被并发修改：重新 GET 后按同一 base 再合并
      if (!pr.ok) { errors.push(ds.label + '：' + pr.error); return; }
    }

    if (!localExists || !core.sameJson(merged, local)) {
      const wr = ds.writeLocal(merged);
      if (wr && wr.ok === false) { errors.push(ds.label + '：' + (wr.error || '写入本地失败')); return; }
      changed.add(ds.id);
    }

    state.base[ds.id] = merged;
    return;
  }
  errors.push(ds.label + '：远端文件并发冲突，稍后会自动重试');
}

/** 同步单个「按 docKey 分文件」的文档（标注 / 阅读进度）。 */
async function syncOneDoc(dc, name, baseDoc, localInfo, remoteInfo, ctx) {
  let localDoc = localInfo.doc;
  const localExists = localInfo.exists;
  let remoteDoc = remoteInfo.doc;
  let remoteExists = remoteInfo.exists;
  let etag = remoteInfo.etag || '';
  const remotePath = ctx.remotePath(dc, name);
  const localPath = path.join(dc.dir, name);

  for (let attempt = 0; attempt < 3; attempt++) {
    const merged = dc.merge(baseDoc, localDoc, remoteDoc);

    if (merged == null) {
      if (remoteExists) {
        const d = await ctx.client.del(remotePath);
        if (!d.ok) return { error: dc.label + '：' + d.error };
      }
      if (localExists) {
        const ok = await ctx.removeLocal(localPath);
        if (!ok) return { error: dc.label + '：无法删除本地文件 ' + name + '（可能被占用）' };
        ctx.changed.add(dc.id);
      }
      return { base: undefined };
    }

    if (!remoteExists || !core.sameJson(merged, remoteDoc)) {
      // 首次创建用 If-None-Match: *，并发创建时返回 412 并重新拉取合并；已存在则用 If-Match。
      const putOpts = remoteExists ? { ifMatch: etag } : { ifNoneMatch: '*' };
      const pr = await ctx.client.put(remotePath, JSON.stringify(merged, null, 2), putOpts);
      if (!pr.ok && pr.conflict) {
        const rr = await ctx.client.get(remotePath);
        if (!rr.ok) return { error: dc.label + '：' + rr.error };
        if (rr.exists) {
          try {
            remoteDoc = JSON.parse(rr.body.toString('utf8'));
          } catch (_) {
            return { error: dc.label + '：远端 ' + name + ' 不是合法 JSON，已跳过' };
          }
          remoteExists = true;
          etag = rr.etag || '';
        } else {
          remoteExists = false;
          remoteDoc = null;
          etag = '';
        }
        continue;
      }
      if (!pr.ok) return { error: dc.label + '：' + pr.error };
    }

    if (!localExists || !core.sameJson(merged, localDoc)) {
      const wr = writeLocalJsonFile(localPath, merged);
      if (!wr.ok) return { error: dc.label + '：' + wr.error };
      ctx.changed.add(dc.id);
    }
    return { base: merged };
  }
  return { error: dc.label + '：' + name + ' 并发冲突，已跳过' };
}

/** 文档目录数据集（标注 / 阅读进度）：枚举本地 + 远端文件名，逐个文件三路合并。 */
async function syncDocDir(dc, ctx) {
  const { client, state, errors } = ctx;
  const localNames = new Set();
  try {
    for (const ent of fs.readdirSync(dc.dir, { withFileTypes: true })) {
      if (ent.isFile() && dc.accept(ent.name)) localNames.add(ent.name);
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') { errors.push(dc.label + '：无法读取本地目录'); return; }
  }
  const lr = await ctx.listDataset(dc);
  if (!lr.ok) { errors.push(dc.label + '：' + lr.error); return; }
  const remoteNames = lr.names;

  const baseObj = (state.base[dc.id] && typeof state.base[dc.id] === 'object') ? state.base[dc.id] : {};
  const names = new Set([...Object.keys(baseObj), ...localNames, ...remoteNames]);
  const nextBase = {};

  for (const name of names) {
    const hadBase = hasOwn(baseObj, name);
    const baseDoc = hadBase ? baseObj[name] : null;

    let localExists = localNames.has(name);
    let localDoc = null;
    if (localExists) {
      const rd = readLocalJsonFile(path.join(dc.dir, name));
      if (!rd.ok) {
        errors.push(dc.label + '：' + rd.error);
        if (hadBase) nextBase[name] = baseDoc;
        continue;
      }
      localExists = !!rd.exists;
      localDoc = rd.data;
    }

    let remoteExists = remoteNames.has(name);
    let remoteDoc = null;
    let etag = '';
    if (remoteExists) {
      const rr = await client.get(ctx.remotePath(dc, name));
      if (!rr.ok) {
        errors.push(dc.label + '：' + rr.error);
        if (hadBase) nextBase[name] = baseDoc;
        continue;
      }
      remoteExists = !!rr.exists;
      if (remoteExists) {
        try {
          remoteDoc = JSON.parse(rr.body.toString('utf8'));
        } catch (_) {
          errors.push(dc.label + '：远端 ' + name + ' 不是合法 JSON，已跳过');
          if (hadBase) nextBase[name] = baseDoc;
          continue;
        }
        etag = rr.etag || '';
      }
    }

    const out = await syncOneDoc(
      dc, name, baseDoc,
      { exists: localExists, doc: localDoc },
      { exists: remoteExists, doc: remoteDoc, etag },
      ctx
    );
    if (out.error) {
      errors.push(out.error);
      if (hadBase) nextBase[name] = baseDoc;
    } else if (out.base !== undefined) {
      nextBase[name] = out.base;
    }
  }
  state.base[dc.id] = nextBase;
}

/** 文字收藏数据集：一文件一条且内容不可变，按文件名存在性做三路集合合并。 */
async function syncClips(dc, ctx) {
  const { client, state, changed, errors } = ctx;
  const localNames = new Set();
  try {
    for (const ent of fs.readdirSync(dc.dir, { withFileTypes: true })) {
      if (ent.isFile() && dc.accept(ent.name)) localNames.add(ent.name);
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') { errors.push(dc.label + '：无法读取本地目录'); return; }
  }
  const lr = await ctx.listDataset(dc);
  if (!lr.ok) { errors.push(dc.label + '：' + lr.error); return; }
  const remoteNames = lr.names;

  const baseObj = (state.base[dc.id] && typeof state.base[dc.id] === 'object') ? state.base[dc.id] : {};
  const plan = core.planFileSet(baseObj, localNames, remoteNames);
  const nextBase = {};

  for (const n of plan.both) nextBase[n] = true;

  for (const n of plan.upload) {
    const buf = readFileBuffer(path.join(dc.dir, n));
    if (buf == null) {
      errors.push(dc.label + '：读取本地文件 ' + n + ' 失败');
      if (hasOwn(baseObj, n)) nextBase[n] = true;
      continue;
    }
    const r = await client.put(ctx.remotePath(dc, n), buf, { contentType: 'application/json; charset=utf-8' });
    if (!r.ok) {
      errors.push(dc.label + '：' + n + ' 上传失败：' + r.error);
      if (hasOwn(baseObj, n)) nextBase[n] = true;
      continue;
    }
    nextBase[n] = true;
  }

  for (const n of plan.download) {
    const r = await client.get(ctx.remotePath(dc, n));
    if (!r.ok) {
      errors.push(dc.label + '：' + r.error);
      if (hasOwn(baseObj, n)) nextBase[n] = true;
      continue;
    }
    if (!r.exists) {
      if (hasOwn(baseObj, n)) nextBase[n] = true;
      continue;
    }
    const w = writeLocalBuffer(path.join(dc.dir, n), r.body);
    if (!w.ok) {
      errors.push(dc.label + '：' + w.error);
      if (hasOwn(baseObj, n)) nextBase[n] = true;
      continue;
    }
    nextBase[n] = true;
    changed.add(dc.id);
  }

  for (const n of plan.deleteRemote) {
    const r = await client.del(ctx.remotePath(dc, n));
    if (!r.ok) {
      errors.push(dc.label + '：' + n + ' 删除失败：' + r.error);
      if (hasOwn(baseObj, n)) nextBase[n] = true;
    }
  }

  for (const n of plan.deleteLocal) {
    const ok = await ctx.removeLocal(path.join(dc.dir, n));
    if (!ok) {
      errors.push(dc.label + '：无法删除本地文件 ' + n + '（可能被占用）');
      nextBase[n] = true;
    } else {
      changed.add(dc.id);
    }
  }

  state.base[dc.id] = nextBase;
}

function buildDatasets(dirs, ctx) {
  const wbFile = path.join(dirs.wordbook, 'wordbook.json');
  const kbMetaFile = path.join(dirs.kb, 'meta.json');
  return {
    json: [
      {
        id: 'bookmarks', label: '书签', remote: 'bookmarks.json',
        readLocal: () => readUserStore('bookmarks'),
        writeLocal: (d) => userStore.writeStore('bookmarks', d),
        removeLocal: () => userStore.removeStore('bookmarks'),
        merge: core.mergeBookmarks
      },
      {
        id: 'history', label: '历史记录', remote: 'history.json',
        readLocal: () => readUserStore('history'),
        writeLocal: (d) => userStore.writeStore('history', d),
        removeLocal: () => userStore.removeStore('history'),
        merge: core.mergeHistory
      },
      {
        id: 'ui-settings', label: '界面设置', remote: 'ui-settings.json',
        readLocal: () => readUserStore('uiSettings'),
        writeLocal: (d) => userStore.writeStore('uiSettings', d),
        removeLocal: () => userStore.removeStore('uiSettings'),
        merge: core.mergeUiSettings
      },
      {
        id: 'wordbook', label: '单词本', remote: 'wordbook.json',
        readLocal: () => readLocalJsonFile(wbFile),
        writeLocal: (d) => writeLocalJsonFile(wbFile, d),
        removeLocal: async () => ({ ok: await ctx.removeLocal(wbFile) }),
        merge: core.mergeWordbook
      },
      {
        id: 'kb-meta', label: '知识库标签', remote: 'kb-meta.json',
        readLocal: () => readLocalJsonFile(kbMetaFile),
        writeLocal: (d) => writeLocalJsonFile(kbMetaFile, d),
        removeLocal: async () => ({ ok: await ctx.removeLocal(kbMetaFile) }),
        merge: core.mergeKbMeta
      }
    ],
    docs: [
      {
        id: 'annotations', label: '文档标注', dir: dirs.annotations, remoteDir: 'annotations', prefix: 'annotations~',
        accept: (name) => /^[0-9a-f]{24}\.json$/i.test(name),
        merge: core.mergeAnnotationsDoc
      },
      {
        id: 'progress', label: '阅读进度', dir: dirs.progress, remoteDir: 'progress', prefix: 'progress~',
        accept: (name) => /^[0-9a-f]{24}\.json$/i.test(name),
        merge: core.mergeProgress
      },
      {
        id: 'notes', label: '笔记', dir: dirs.notes, remoteDir: 'notes', prefix: 'notes~',
        accept: (name) => /^\d{8}-\d{6}-[0-9a-f]{6}\.json$/i.test(name),
        merge: core.mergeNote
      }
    ],
    clips: {
      id: 'clips', label: '文字收藏', dir: dirs.clips, remoteDir: 'clips', prefix: 'clips~',
      accept: (name) => core.isSafeSyncName(name)
    }
  };
}

// ---------------- 同步主流程 ----------------

/**
 * 确保远端目录可用，兼容坚果云等服务对 MKCOL 的非常规返回：
 *  - 先 PROPFIND 探测：目录已存在就直接用，不做多余的 MKCOL（有的服务对已存在目录 MKCOL 返回 403）；
 *  - 不存在再 MKCOL；MKCOL 失败后用 PROPFIND 复核（目录可能已被别的设备建好）；
 *  - 仍不可用返回 { ok:false, status, error }，status 为 401/0 表示认证或网络问题（不该降级布局）。
 */
async function ensureRemoteDir(client, p) {
  const first = await client.list(p);
  if (first.ok && first.exists) return { ok: true };
  if (first.ok) {
    const mk = await client.mkcol(p);
    if (mk.ok) return { ok: true };
    if (mk.status === 401) return { ok: false, status: 401, error: mk.error };
    const again = await client.list(p);
    if (again.ok && again.exists) return { ok: true };
    if (mk.status === 403 || mk.status === 405) {
      const what = p ? '子目录「' + p + '」' : '同步目录';
      return {
        ok: false,
        status: mk.status,
        error: '远端' + what + '不存在，且无法通过 WebDAV 自动创建（HTTP ' + mk.status + '）：请先在坚果云等云端的网页端手动创建该文件夹，并把 WebDAV 地址填为它的完整路径'
      };
    }
    return { ok: false, status: mk.status || 0, error: mk.error };
  }
  if (first.status === 401) return { ok: false, status: 401, error: first.error };
  const mk = await client.mkcol(p);
  if (mk.ok) return { ok: true };
  const again = await client.list(p);
  if (again.ok && again.exists) return { ok: true };
  if (!mk.status) return { ok: false, status: 0, error: mk.error };
  return { ok: false, status: mk.status, error: mk.status === 403 ? first.error : mk.error };
}

async function syncWithClient(client, opts) {
  const o = opts || {};
  const changed = new Set();
  const errors = [];

  // ---- 远端目录准备 ----
  // 基础目录：先探测是否存在，不存在再创建；都不行就按失败返回（403 已带排查指引）。
  const baseDir = await ensureRemoteDir(client, '');
  if (!baseDir.ok) return { ok: false, error: baseDir.error, changed: [], errors: [baseDir.error] };

  // 子目录：支持创建就用「子目录布局」；服务端禁止 MKCOL（如返回 403）时降级为
  // 「全部放基础目录 + 文件名前缀」的扁平布局，避免整个同步被目录创建卡死。
  let layout = 'dirs';
  for (const d of REMOTE_DIRS) {
    const r = await ensureRemoteDir(client, d);
    if (r.ok) continue;
    if (r.status === 401 || r.status === 0) {
      return { ok: false, error: r.error, changed: [], errors: [r.error] };
    }
    layout = 'flat';
    break;
  }

  const state = readState();
  if (state.layout !== layout) {
    // 布局变化会整体改变远端文件路径：这些数据集按首次同步做并集，避免把旧布局文件误判成被删除
    for (const id of ['annotations', 'progress', 'clips', 'notes']) delete state.base[id];
    state.layout = layout;
  }
  const dirs = getLocalDirs();
  const ctx = {
    client,
    state,
    changed,
    errors,
    layout,
    removeLocal: o.removeLocal || trashLocalFile,
    remotePath(dc, name) {
      return layout === 'flat' ? dc.prefix + name : dc.remoteDir + '/' + name;
    },
    /** 列出某个数据集的远端文件名（集合），扁平布局下按前缀过滤并还原原始文件名。 */
    async listDataset(dc) {
      const lr = await client.list(layout === 'flat' ? '' : dc.remoteDir);
      if (!lr.ok) return { ok: false, error: lr.error };
      const names = new Set();
      for (const n of lr.names) {
        if (layout === 'flat') {
          if (!n.startsWith(dc.prefix)) continue;
          const raw = n.slice(dc.prefix.length);
          if (dc.accept(raw)) names.add(raw);
        } else if (dc.accept(n)) {
          names.add(n);
        }
      }
      return { ok: true, names };
    }
  };
  const sets = buildDatasets(dirs, ctx);

  for (const ds of sets.json) {
    try {
      await syncJsonDataset(ds, ctx);
    } catch (e) {
      errors.push(ds.label + '：' + ((e && e.message) || String(e)));
    }
  }
  for (const dc of sets.docs) {
    try {
      await syncDocDir(dc, ctx);
    } catch (e) {
      errors.push(dc.label + '：' + ((e && e.message) || String(e)));
    }
  }
  try {
    await syncClips(sets.clips, ctx);
  } catch (e) {
    errors.push(sets.clips.label + '：' + ((e && e.message) || String(e)));
  }

  saveState(state);

  const changedList = Array.from(changed);
  if (changedList.length && BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.webContents.send('mb-sync-applied', { changed: changedList }); } catch (_) { /* ignore */ }
    }
  }

  if (errors.length) {
    return { ok: false, error: errors[0], errors, changed: changedList };
  }
  const summary = changedList.length ? '已同步，更新 ' + changedList.length + ' 项数据' : '已是最新';
  return { ok: true, summary, changed: changedList, errors: [] };
}

/** Electron 主进程传输：走 Chromium 网络栈，自动使用系统代理。 */
function electronTransport(req) {
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = net.request({ url: req.url, method: req.method, headers: req.headers, redirect: 'follow' });
    } catch (e) {
      reject(e);
      return;
    }
    request.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    request.on('error', (e) => reject(e));
    if (req.body && req.body.length) request.write(req.body);
    request.end();
  });
}

function recordResult(result) {
  try {
    const cfg = readConfigFile();
    cfg.lastAt = Date.now();
    cfg.lastOk = !!result.ok;
    cfg.lastMessage = result.ok
      ? (result.summary || '同步成功')
      : String(result.error || (result.errors && result.errors[0]) || '同步失败');
    writeConfigFile(cfg);
  } catch (_) { /* ignore */ }
}

/**
 * 执行一次同步。opts 仅供测试注入：
 *   { config:{url,username,password,enabled}, transport, timeoutMs, removeLocal }
 */
async function runSync(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (running) return { ok: false, busy: true, error: '正在同步中，请稍候' };
  running = true;
  try {
    const cfg = o.config ? Object.assign({}, o.config) : readConfigFile();
    const n = core.normalizeBaseUrl(cfg.url);
    if (!n.ok) {
      const r = { ok: false, error: n.error };
      if (!o.config) recordResult(r);
      return r;
    }
    if (!cfg.username) {
      const r = { ok: false, error: '请填写 WebDAV 用户名' };
      if (!o.config) recordResult(r);
      return r;
    }
    const password = cfg.password || decryptPassword(cfg.passEnc);
    if (!password) {
      const r = { ok: false, error: '请填写 WebDAV 应用密码' };
      if (!o.config) recordResult(r);
      return r;
    }
    const transport = o.transport || (net && typeof net.request === 'function' ? electronTransport : core.nodeTransport);
    const client = core.createWebdavClient({
      baseUrl: n.url,
      username: cfg.username,
      password,
      transport,
      timeoutMs: o.timeoutMs
    });
    const result = await syncWithClient(client, o);
    if (!o.config) recordResult(result);
    return result;
  } catch (e) {
    const r = { ok: false, error: '同步异常：' + ((e && e.message) || String(e)) };
    if (!o.config) recordResult(r);
    return r;
  } finally {
    running = false;
  }
}

// 调度：启动后延迟首轮同步一次，之后每 10 分钟轮询；保存配置只重建轮询定时器，
// 不再顺带安排“6 秒后同步”，避免改地址/密码时与手动「立即同步」抢跑。
const scheduler = createPollScheduler({
  intervalMs: SYNC_INTERVAL_MS,
  startupDelayMs: STARTUP_DELAY_MS,
  shouldRun: () => !!readConfigFile().enabled,
  run: () => { runSync().catch(() => {}); }
});

// ---------------- 调度与 IPC ----------------

function getStatus() {
  const cfg = readConfigFile();
  return {
    ok: true,
    enabled: !!cfg.enabled,
    url: cfg.url || '',
    username: cfg.username || '',
    hasPassword: !!cfg.passEnc,
    lastAt: Number(cfg.lastAt) || 0,
    lastOk: cfg.lastOk !== false,
    lastMessage: String(cfg.lastMessage || ''),
    syncing: running
  };
}

function setConfig(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const cfg = readConfigFile();
  const wasEnabled = !!cfg.enabled;
  if (hasOwn(p, 'url')) {
    const raw = String(p.url == null ? '' : p.url).trim();
    if (raw) {
      const n = core.normalizeBaseUrl(raw);
      if (!n.ok) return Object.assign({}, getStatus(), { ok: false, error: n.error });
      cfg.url = n.url;
    } else {
      cfg.url = '';
    }
  }
  if (hasOwn(p, 'username')) cfg.username = String(p.username == null ? '' : p.username).trim().slice(0, 200);
  if (typeof p.password === 'string' && p.password) {
    const enc = encryptPassword(p.password);
    if (!enc) return Object.assign({}, getStatus(), { ok: false, error: '当前系统不支持安全存储密码（safeStorage 不可用）' });
    cfg.passEnc = enc;
  }
  if (p.clearPassword) cfg.passEnc = '';
  if (hasOwn(p, 'enabled')) {
    const want = !!p.enabled;
    if (want && (!cfg.url || !cfg.username || !cfg.passEnc)) {
      return Object.assign({}, getStatus(), { ok: false, error: '请先填写 WebDAV 地址、用户名和应用密码，再开启同步' });
    }
    cfg.enabled = want;
  }
  const w = writeConfigFile(cfg);
  if (!w.ok) return Object.assign({}, getStatus(), { ok: false, error: w.error });
  reschedule();
  // 仅「关闭 → 开启」时立即试同步一次；改地址/密码不再自动定时同步，
  // 由用户点「立即同步」触发，避免与手动同步抢跑。
  if (cfg.enabled && !wasEnabled) {
    setTimeout(() => { runSync().catch(() => {}); }, 500);
  }
  return getStatus();
}

function reschedule(opts) {
  scheduler.reschedule(opts);
}

function setupWebdavSync() {
  ipcMain.handle('mb-sync-status', () => getStatus());
  ipcMain.handle('mb-sync-set', (_e, patch) => setConfig(patch));
  ipcMain.handle('mb-sync-run', () => runSync());
  reschedule({ startup: true });
}

module.exports = {
  setupWebdavSync,
  getStatus,
  setConfig,
  runSync,
  syncWithClient,
  readConfigFile,
  writeConfigFile,
  readState,
  saveState,
  trashLocalFile,
  configFile,
  stateFile,
  SYNC_INTERVAL_MS,
  STARTUP_DELAY_MS
};
