'use strict';

/**
 * WebDAV 多设备同步：纯逻辑 + WebDAV 客户端（无 Electron 依赖，Node 可直接单测）。
 *
 * 远端布局（每个数据类型一份「与本地文件同构」的 JSON，方便其他端直接读写）：
 *   <base>/bookmarks.json      书签树（与 userData/bookmarks.json 同构）
 *   <base>/history.json        历史记录数组
 *   <base>/ui-settings.json    界面设置对象
 *   <base>/wordbook.json       单词本（{type:'wordbook', items:[...]}）
 *   <base>/kb-meta.json        知识库标签/笔记（{version, entries:{...}}）
 *   <base>/clips/<文件名>.json 文字收藏（一文件一条，保持原文件名）
 *   <base>/annotations/<hash>.json 文档标注（按 docKey 哈希分文件）
 *   <base>/notes/<id>.json        用户笔记（一文件一条，按 updatedAt 择优）
 *   <base>/progress/<hash>.json    阅读进度（按 docKey 哈希分文件）
 *
 * 合并模型：三路合并（base = 上次同步成功时两端一致的内容，存本地状态文件）。
 *  - 只有一端相对 base 变化 → 取变化的一端（改动可自动传播，含删除）；
 *  - 两端都变 → 记录级按 updatedAt/条目内容择优，冲突时本地优先；
 *  - 没有 base（首次同步）→ 两端并集，本地优先。
 * 这样无需改动各业务模块的存储格式，就能把删除正确传播到其他设备。
 *
 * 安全：只拼接固定目录名与经过 isSafeSyncName 校验的文件名，不信任远端 href 的任意路径。
 */

const http = require('node:http');
const https = require('node:https');

const HISTORY_CAP = 200;
const WORDBOOK_CAP = 5000;

// ---------------- 通用工具 ----------------

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function asObj(v) {
  return isObj(v) ? v : {};
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

/** 稳定序列化（对象键排序），用于比较两份 JSON 是否等价。 */
function canonical(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) {
    return '[' + v.map((x) => canonical(x === undefined ? null : x)).join(',') + ']';
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

function sameJson(a, b) {
  return canonical(a) === canonical(b);
}

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * 三路选择单个值：返回 undefined 表示「删除」。
 *  - 两端都有：相同直接取；只有一端相对 base 变了就取变了的一端；两端都变则本地优先。
 *  - 只有本地有：base 没有 = 本地新增；base 有且未变 = 远端删除；base 有且变了 = 保留本地改动。
 *  - 只有远端有：对称处理。
 */
function choose3(baseHas, baseVal, localHas, localVal, remoteHas, remoteVal, cmp) {
  const eq = cmp || sameJson;
  if (localHas && remoteHas) {
    if (eq(localVal, remoteVal)) return localVal;
    if (baseHas && eq(localVal, baseVal)) return remoteVal;
    if (baseHas && eq(remoteVal, baseVal)) return localVal;
    return localVal;
  }
  if (localHas) {
    if (!baseHas) return localVal;
    return eq(localVal, baseVal) ? undefined : localVal;
  }
  if (remoteHas) {
    if (!baseHas) return remoteVal;
    return eq(remoteVal, baseVal) ? undefined : remoteVal;
  }
  return undefined;
}

/** 带时间戳的记录：两端都改时按时间取新（相同则本地优先）。 */
function timeOfItem(it) {
  return String((it && (it.updatedAt || it.createdAt)) || '');
}

function chooseItem3(baseVal, localVal, remoteVal, timeOf) {
  const hb = baseVal != null;
  const hl = localVal != null;
  const hr = remoteVal != null;
  if (hl && hr) {
    if (sameJson(localVal, remoteVal)) return localVal;
    if (hb && sameJson(localVal, baseVal)) return remoteVal;
    if (hb && sameJson(remoteVal, baseVal)) return localVal;
    const lt = timeOf(localVal);
    const rt = timeOf(remoteVal);
    return lt >= rt ? localVal : remoteVal;
  }
  if (hl) {
    if (!hb) return localVal;
    return sameJson(localVal, baseVal) ? undefined : localVal;
  }
  if (hr) {
    if (!hb) return remoteVal;
    return sameJson(remoteVal, baseVal) ? undefined : remoteVal;
  }
  return undefined;
}

/** 以 id 为键的对象三路合并（知识库 meta 条目、界面设置里的映射表）。 */
function mergeMap3(base, local, remote, cmp) {
  const b = asObj(base);
  const l = asObj(local);
  const r = asObj(remote);
  const keys = new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]);
  const out = {};
  for (const k of keys) {
    const v = choose3(hasOwn(b, k), b[k], hasOwn(l, k), l[k], hasOwn(r, k), r[k], cmp);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// ---------------- 历史记录 ----------------

/** 合并历史：按 url 去重，3-way 传播删除，按时间倒序保留最近 HISTORY_CAP 条。 */
function mergeHistory(base, local, remote, cap) {
  if (base == null && local == null && remote == null) return null;
  const toMap = (arr) => {
    const m = new Map();
    for (const it of asArray(arr)) {
      if (!isObj(it) || typeof it.url !== 'string' || !it.url) continue;
      if (!m.has(it.url)) m.set(it.url, it);
    }
    return m;
  };
  const bm = toMap(base);
  const lm = toMap(local);
  const rm = toMap(remote);
  const keys = new Set([...bm.keys(), ...lm.keys(), ...rm.keys()]);
  const out = [];
  for (const k of keys) {
    const v = choose3(bm.has(k), bm.get(k), lm.has(k), lm.get(k), rm.has(k), rm.get(k));
    if (v !== undefined) out.push(v);
  }
  out.sort((x, y) => (Number(y.time) || 0) - (Number(x.time) || 0));
  return out.slice(0, cap || HISTORY_CAP);
}

// ---------------- 书签树 ----------------

function normTree(data) {
  if (isObj(data) && data.type === 'folder') return data;
  if (Array.isArray(data)) {
    // 兼容旧版 flat 数组形态
    const root = { type: 'folder', title: '', children: [] };
    for (const b of data) {
      if (isObj(b) && typeof b.url === 'string' && b.url) {
        root.children.push({ type: 'bookmark', title: String(b.title || ''), url: b.url });
      }
    }
    return root;
  }
  return null;
}

/**
 * 把书签树拍平成有序记录：
 *  - 书签键 = 'b:' + url（两端书签都按 url 全局去重）
 *  - 文件夹键 = 'f:' + 标题路径（同级同名文件夹用 #序号 区分）
 *  - parent 指向父文件夹的键，根为 'root'
 */
function flattenBookmarks(root) {
  const out = [];
  if (!isObj(root)) return out;
  const pathCount = new Map();
  const seen = new Set();
  const walk = (folder, parentKey, parentPath) => {
    asArray(folder.children).forEach((c, i) => {
      if (!isObj(c)) return;
      if (c.type === 'folder') {
        const title = String(c.title == null ? '' : c.title);
        const p = parentPath ? parentPath + '/' + title : title;
        const occ = (pathCount.get(p) || 0) + 1;
        pathCount.set(p, occ);
        const key = 'f:' + p + (occ > 1 ? '#' + occ : '');
        out.push({ key, kind: 'folder', parent: parentKey, order: i, data: { title } });
        walk(c, key, p);
      } else if (c.type === 'bookmark' && typeof c.url === 'string' && c.url) {
        const key = 'b:' + c.url;
        if (seen.has(key)) return;
        seen.add(key);
        const data = { title: String(c.title == null ? '' : c.title), url: c.url };
        if (c.icon) data.icon = String(c.icon);
        out.push({ key, kind: 'bookmark', parent: parentKey, order: i, data });
      }
    });
  };
  walk(root, 'root', '');
  return out;
}

/** 合并书签树（三路）：支持新增、重命名、移动、删除，顺序以本地为准、远端新增追加在后。 */
function mergeBookmarks(base, local, remote) {
  const bRoot = normTree(base);
  const lRoot = normTree(local);
  const rRoot = normTree(remote);
  if (!bRoot && !lRoot && !rRoot) return null;

  const toMap = (arr) => {
    const m = new Map();
    for (const x of arr) if (!m.has(x.key)) m.set(x.key, x);
    return m;
  };
  const lb = flattenBookmarks(lRoot);
  const rb = flattenBookmarks(rRoot);
  const bb = flattenBookmarks(bRoot);
  const bm = toMap(bb);
  const lm = toMap(lb);
  const rm = toMap(rb);

  const order = [];
  const used = new Set();
  for (const x of lb) if (!used.has(x.key)) { used.add(x.key); order.push(x.key); }
  for (const x of rb) if (!used.has(x.key)) { used.add(x.key); order.push(x.key); }
  for (const k of bm.keys()) if (!used.has(k)) { used.add(k); order.push(k); }

  const nodeEq = (x, y) => x.parent === y.parent && sameJson(x.data, y.data);
  const recs = [];
  for (const k of order) {
    const b = bm.get(k);
    const l = lm.get(k);
    const r = rm.get(k);
    let rec;
    if (l && r) {
      if (nodeEq(l, r)) rec = l;
      else if (b && nodeEq(l, b)) rec = r;
      else if (b && nodeEq(r, b)) rec = l;
      else rec = l; // 两端都改：本地优先
    } else if (l) {
      if (!b) rec = l;
      else if (nodeEq(l, b)) rec = undefined; // 远端删除
      else rec = l;
    } else if (r) {
      if (!b) rec = r;
      else if (nodeEq(r, b)) rec = undefined; // 本地删除
      else rec = r;
    }
    if (rec) recs.push(rec);
  }

  const root = { type: 'folder', title: (lRoot && lRoot.title) || (rRoot && rRoot.title) || '', children: [] };
  const folders = new Map();
  for (const rec of recs) {
    const parent = folders.get(rec.parent) || root;
    if (rec.kind === 'folder') {
      const node = { type: 'folder', title: rec.data.title, children: [] };
      folders.set(rec.key, node);
      parent.children.push(node);
    } else {
      const node = { type: 'bookmark', title: rec.data.title, url: rec.data.url };
      if (rec.data.icon) node.icon = rec.data.icon;
      parent.children.push(node);
    }
  }
  return root;
}

// ---------------- 带 id 的条目数组（单词本 / 文档标注） ----------------

function mergeItemList(base, local, remote) {
  const toMap = (doc) => {
    const m = new Map();
    for (const it of asArray(doc && doc.items)) {
      if (!isObj(it) || typeof it.id !== 'string' || !it.id) continue;
      if (!m.has(it.id)) m.set(it.id, it);
    }
    return m;
  };
  const bm = toMap(base);
  const lm = toMap(local);
  const rm = toMap(remote);
  const order = [];
  const used = new Set();
  for (const doc of [local, remote]) {
    for (const it of asArray(doc && doc.items)) {
      if (!isObj(it) || typeof it.id !== 'string' || !it.id) continue;
      if (used.has(it.id)) continue;
      used.add(it.id);
      order.push(it.id);
    }
  }
  for (const k of bm.keys()) if (!used.has(k)) { used.add(k); order.push(k); }
  const items = [];
  for (const k of order) {
    const v = chooseItem3(bm.get(k), lm.get(k), rm.get(k), timeOfItem);
    if (v !== undefined) items.push(v);
  }
  return items;
}

function mergeWordbook(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  let items = mergeItemList(base, local, remote);
  if (items.length > WORDBOOK_CAP) items = items.slice(0, WORDBOOK_CAP);
  const src = local || remote || base || {};
  return { type: 'wordbook', schemaVersion: Number(src.schemaVersion) || 1, items };
}

function mergeAnnotationsDoc(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  const items = mergeItemList(base, local, remote);
  if (!items.length) return null; // 空文档没有保存价值，同时用于传播删除
  let title = '';
  let docKey = '';
  let schemaVersion = 1;
  for (const d of [local, remote, base]) {
    if (!isObj(d)) continue;
    if (!title && typeof d.title === 'string' && d.title) title = d.title;
    if (!docKey && typeof d.docKey === 'string' && d.docKey) docKey = d.docKey;
    if (schemaVersion === 1 && Number(d.schemaVersion)) schemaVersion = Number(d.schemaVersion);
  }
  return { type: 'annotations-doc', schemaVersion, docKey, title, items };
}

// ---------------- 阅读进度 / 知识库 / 界面设置 ----------------

function mergeProgress(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  const v = chooseItem3(base, local, remote, (r) => String((r && r.updatedAt) || ''));
  return v === undefined ? null : v;
}

function mergeKbMeta(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  const entries = mergeMap3(
    base && base.entries,
    local && local.entries,
    remote && remote.entries,
    (a, b) => sameJson(a, b)
  );
  const src = local || remote || base || {};
  return { version: Number(src.version) || 1, entries };
}

/**
 * 合并一条笔记（一文件一条）。
 *  - 只有一端相对 base 变化 → 取变化的一端（删除也能传播）；
 *  - 两端都改了同一篇 → 取 updatedAt 更新的一端（相同则本地优先）。
 *    笔记正文是自由文本，无法按记录级拼接，这里明确选择「整篇取新」，
 *    避免把两端各写了一半的内容拼成一篇谁都不认识的笔记。
 */
function mergeNote(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  const v = chooseItem3(base, local, remote, (r) => String((r && (r.updatedAt || r.createdAt)) || ''));
  return v === undefined ? null : v;
}

const UI_MAP_KEYS = ['zoomLevels', 'fitWidthDocs'];

function mergeUiSettings(base, local, remote) {
  if (base == null && local == null && remote == null) return null;
  const b = asObj(base);
  const l = asObj(local);
  const r = asObj(remote);
  const out = {};
  const keys = new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]);
  for (const k of keys) {
    if (UI_MAP_KEYS.indexOf(k) >= 0) {
      // 映射表按条目做三路合并，避免整张表二选一
      if (hasOwn(b, k) || hasOwn(l, k) || hasOwn(r, k)) {
        out[k] = mergeMap3(b[k], l[k], r[k], (x, y) => sameJson(x, y));
      }
      continue;
    }
    const v = choose3(hasOwn(b, k), b[k], hasOwn(l, k), l[k], hasOwn(r, k), r[k]);
    if (v !== undefined) out[k] = v;
  }
  // 旧版本遗留字段：PDF 按文档夜间记忆已移除（统一跟随全局开关），不再同步传播。
  delete out.docDarkDocs;
  // 旧版本遗留字段：外观主题（theme）已移除（外壳深浅固定跟随系统），不再同步传播。
  delete out.theme;
  return out;
}

// ---------------- 一文件一条的集合（文字收藏） ----------------

function toSet(v) {
  if (v instanceof Set) return v;
  if (Array.isArray(v)) return new Set(v);
  if (isObj(v)) return new Set(Object.keys(v));
  return new Set();
}

/**
 * 决定每个文件名该做什么：文件内容不可变，按「存在性」做三路即可。
 * 返回 { both, upload, download, deleteRemote, deleteLocal }。
 */
function planFileSet(baseNames, localNames, remoteNames) {
  const b = toSet(baseNames);
  const l = toSet(localNames);
  const r = toSet(remoteNames);
  const plan = { both: [], upload: [], download: [], deleteRemote: [], deleteLocal: [] };
  const names = new Set([...b, ...l, ...r]);
  for (const n of names) {
    const hb = b.has(n);
    const hl = l.has(n);
    const hr = r.has(n);
    if (hl && hr) plan.both.push(n);
    else if (hl && !hr) (hb ? plan.deleteLocal : plan.upload).push(n);
    else if (!hl && hr) (hb ? plan.deleteRemote : plan.download).push(n);
  }
  return plan;
}

// ---------------- 校验与解析 ----------------

/** 同步文件名白名单：只允许纯文件名（无路径分隔符/非法字符），必须以 .json 结尾。 */
function isSafeSyncName(name) {
  const s = String(name || '');
  if (!s || s.length > 200) return false;
  if (!/\.json$/i.test(s)) return false;
  if (s.charAt(0) === '.') return false;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(s)) return false;
  return true;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 从 PROPFIND 响应里提取文件名（忽略目录与不安全的名称）。 */
function parsePropfindNames(xml) {
  const text = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml || '');
  const re = /<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/gi;
  const names = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    let href = decodeXmlEntities(m[1].trim());
    if (!href) continue;
    if (href.endsWith('/')) continue; // 目录自身 / 子目录
    // 先取路径末段再解码：避免 %2F 解码成斜杠后被当成路径分隔符（把非法名洗成合法名）
    let seg = href.split('/').filter(Boolean).pop() || '';
    try { seg = decodeURIComponent(seg); } catch (_) { continue; }
    if (!isSafeSyncName(seg)) continue;
    names.add(seg);
  }
  return Array.from(names);
}

/** 规范化 WebDAV 地址：只接受 http(s)，去掉末尾斜杠；返回 { ok, url } 或 { ok:false, error }。 */
function normalizeBaseUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, error: '请填写 WebDAV 地址' };
  let u;
  try { u = new URL(s); } catch (_) { return { ok: false, error: 'WebDAV 地址格式不正确' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: 'WebDAV 地址必须以 http:// 或 https:// 开头' };
  }
  if (!u.hostname) return { ok: false, error: 'WebDAV 地址缺少主机名' };
  const clean = u.origin + u.pathname.replace(/\/+$/, '');
  return { ok: true, url: clean };
}

// ---------------- WebDAV 客户端 ----------------

function headerOf(headers, name) {
  if (!headers) return '';
  const key = String(name).toLowerCase();
  let v;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === key) { v = headers[k]; break; }
  }
  if (Array.isArray(v)) v = v[0];
  return v == null ? '' : String(v);
}

function authError(status) {
  if (status === 401) return 'WebDAV 认证失败（HTTP 401），请检查用户名和应用密码';
  if (status === 403) {
    return 'WebDAV 拒绝访问（HTTP 403）：请确认同步目录已在云端建好且有读写权限；坚果云还需在网页端「账户信息 → 安全选项」关闭微信二次验证，并使用「第三方应用管理」生成的应用密码';
  }
  return 'WebDAV 请求失败：HTTP ' + status;
}

/** Node 内置 http/https 传输（测试与无 Electron 环境用）。 */
function nodeTransport(opts) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(opts.url); } catch (_) { reject(new Error('WebDAV 地址无效')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    // Node http 不会自动补 Content-Length（会走 chunked），这里根据 body 显式补上
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body != null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(opts.body.length);
    }
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: opts.method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (opts.body && opts.body.length) req.write(opts.body);
    req.end();
  });
}

/**
 * 创建 WebDAV 客户端。
 * @param {{baseUrl:string, username:string, password:string, transport?:Function, timeoutMs?:number}} opts
 */
function createWebdavClient(opts) {
  const o = opts || {};
  const baseUrl = String(o.baseUrl || '').replace(/\/+$/, '');
  const user = String(o.username || '');
  const pass = String(o.password || '');
  const auth = 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
  const transport = o.transport || nodeTransport;
  const timeoutMs = o.timeoutMs || 20000;

  function urlOf(p, withSlash) {
    const segs = String(p == null ? '' : p).split('/').filter(Boolean).map(encodeURIComponent);
    // 目录类请求（MKCOL/PROPFIND）带尾斜杠：部分服务（如坚果云）对不带斜杠的目录直接拒绝或重定向
    return baseUrl + (segs.length ? '/' + segs.join('/') : '') + (withSlash ? '/' : '');
  }

  async function call(method, p, reqOpts) {
    const ro = reqOpts || {};
    const headers = Object.assign({ authorization: auth }, ro.headers || {});
    const body = ro.body;
    // 不手动设置 content-length：Electron net.request 会直接报 ERR_INVALID_ARGUMENT，
    // 由传输层自行补（nodeTransport 补长度，Chromium 自动计算）
    let timer = null;
    try {
      const result = await Promise.race([
        transport({ url: urlOf(p, ro.slash), method, headers, body: body == null ? undefined : body }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）')), timeoutMs);
        })
      ]);
      return result || { status: 0, headers: {}, body: Buffer.alloc(0) };
    } catch (e) {
      return { status: 0, headers: {}, body: Buffer.alloc(0), __netError: (e && e.message) || String(e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function netErr(r) {
    return '网络请求失败：' + r.__netError;
  }

  return {
    baseUrl,
    urlOf,

    /** 读取文件：{ ok, exists, body?, etag? }；404 视为不存在。 */
    async get(p) {
      const r = await call('GET', p);
      if (r.__netError) return { ok: false, error: netErr(r) };
      if (r.status === 404) return { ok: true, exists: false };
      if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, error: authError(r.status) };
      if (r.status !== 200) return { ok: false, status: r.status, error: '读取失败：HTTP ' + r.status };
      return { ok: true, exists: true, body: r.body || Buffer.alloc(0), etag: headerOf(r.headers, 'etag') };
    },

    /** 上传文件：带 ifMatch 时做乐观并发控制，412 返回 conflict:true 由调用方重试。 */
    async put(p, data, putOpts) {
      const po = putOpts || {};
      const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data == null ? '' : data), 'utf8');
      const headers = { 'content-type': po.contentType || 'application/json; charset=utf-8' };
      if (po.ifMatch) headers['if-match'] = po.ifMatch;
      else if (po.ifNoneMatch) headers['if-none-match'] = po.ifNoneMatch;
      const r = await call('PUT', p, { headers, body });
      if (r.__netError) return { ok: false, error: netErr(r) };
      if (r.status === 200 || r.status === 201 || r.status === 204) {
        return { ok: true, etag: headerOf(r.headers, 'etag') };
      }
      if (r.status === 412) return { ok: false, conflict: true, status: 412, error: '远端文件已被其他设备修改' };
      if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, error: authError(r.status) };
      if (r.status === 409) return { ok: false, status: 409, error: '远端目录不存在，请先在云端创建同步目录' };
      if (r.status === 507) return { ok: false, status: 507, error: '云端空间不足或超出配额（HTTP 507）' };
      return { ok: false, status: r.status, error: '上传失败：HTTP ' + r.status };
    },

    /**
     * 创建集合（目录）。已存在（RFC 为 405，部分服务返回 301/403）视为成功。
     * 注意：403 不在这里当成权限错误上报，由调用方用 PROPFIND 复核目录是否其实已存在
     * （坚果云对已存在目录/受限位置 MKCOL 会返回 403）。
     */
    async mkcol(p) {
      const r = await call('MKCOL', p, { slash: true });
      if (r.__netError) return { ok: false, error: netErr(r) };
      if (r.status === 200 || r.status === 201 || r.status === 204 || r.status === 405 || r.status === 301) return { ok: true };
      if (r.status === 401) return { ok: false, status: 401, error: authError(401) };
      if (r.status === 403) return { ok: false, status: 403, error: '创建远端目录被拒绝（HTTP 403）' };
      if (r.status === 409) return { ok: false, status: 409, error: '上级目录不存在，请检查 WebDAV 地址' };
      return { ok: false, status: r.status, error: '创建远端目录失败：HTTP ' + r.status };
    },

    async del(p) {
      const r = await call('DELETE', p);
      if (r.__netError) return { ok: false, error: netErr(r) };
      if (r.status === 200 || r.status === 204 || r.status === 404) return { ok: true };
      if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, error: authError(r.status) };
      return { ok: false, status: r.status, error: '删除远端文件失败：HTTP ' + r.status };
    },

    /**
     * 列出目录下的 .json 文件名（PROPFIND Depth:1）。
     * 返回 { ok, exists, names }：404 表示目录不存在（ok 为真、exists 为假）。
     */
    async list(p) {
      const body = Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?>' +
        '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>',
        'utf8'
      );
      const r = await call('PROPFIND', p, {
        headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
        body,
        slash: true
      });
      if (r.__netError) return { ok: false, exists: false, error: netErr(r) };
      if (r.status === 404) return { ok: true, exists: false, names: [] };
      if (r.status === 401 || r.status === 403) return { ok: false, exists: false, status: r.status, error: authError(r.status) };
      if (r.status !== 207 && r.status !== 200) return { ok: false, exists: false, status: r.status, error: '列出远端目录失败：HTTP ' + r.status };
      return { ok: true, exists: true, names: parsePropfindNames(r.body) };
    }
  };
}

module.exports = {
  HISTORY_CAP,
  WORDBOOK_CAP,
  canonical,
  sameJson,
  choose3,
  chooseItem3,
  mergeMap3,
  mergeHistory,
  flattenBookmarks,
  mergeBookmarks,
  mergeWordbook,
  mergeAnnotationsDoc,
  mergeProgress,
  mergeNote,
  mergeKbMeta,
  mergeUiSettings,
  planFileSet,
  isSafeSyncName,
  parsePropfindNames,
  normalizeBaseUrl,
  createWebdavClient,
  nodeTransport
};
