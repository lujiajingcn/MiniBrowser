'use strict';

/**
 * 密码管理器（Electron 主进程）。
 *
 * 安全口径：
 *  - 密码只以 safeStorage（Windows DPAPI）密文落盘；系统不支持加密时**拒绝保存**，
 *    绝不退化成明文写盘。
 *  - 列表类 IPC 一律回脱敏视图（用户名可见、密码只回掩码）。
 *  - 明文只在两处出现：用户显式点「显示」，以及自动填充——
 *    填充由主进程直接往 guest 页面注入，渲染进程拿不到明文。
 */

const { ipcMain, app, safeStorage, webContents, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./password-core');

const FILE = 'passwords.json';
const MAX_ENTRIES = 2000;

let cache = null;

// ---------- 登录凭据捕获（guest → 主进程；只驻留内存 pending 表，绝不落盘） ----------
const CAPTURE_MAX_PENDING = 20; // 待确认候选上限，超出淘汰最旧
const CAPTURE_TTL_MS = 5 * 60 * 1000; // 每条候选 5 分钟过期
const CAPTURE_DEDUP_MS = 30 * 1000; // 相同凭据 30 秒内只提示一次
const pendingCaptures = new Map(); // id -> { id, origin, url, username, password, createdAt, timer }
const lastCaptureNotify = new Map(); // sha256(凭据) -> 上次提示时间（不存明文，避免多留一份副本）

// origin 必须是合法 http(s)；复用 password-core.originOf，非法协议返回空串
function captureOriginOf(raw) {
  return core.originOf(String(raw == null ? '' : raw));
}

function removePendingCapture(id) {
  const key = String(id == null ? '' : id);
  const item = pendingCaptures.get(key);
  if (item && item.timer) {
    try { clearTimeout(item.timer); } catch (_) { /* ignore */ }
  }
  pendingCaptures.delete(key);
}

function purgeExpiredCaptures(now) {
  const t = Number.isFinite(now) ? now : Date.now();
  for (const [id, item] of pendingCaptures) {
    if (!item || t - item.createdAt >= CAPTURE_TTL_MS) removePendingCapture(id);
  }
}

// 只发给外壳窗口；消息里只有 id / origin / url / username，绝不带 password
function notifyPasswordCandidate(candidate) {
  const msg = {
    id: candidate.id,
    origin: candidate.origin,
    url: candidate.url,
    username: candidate.username
  };
  let wins = [];
  try { wins = BrowserWindow.getAllWindows(); } catch (_) { wins = []; }
  for (const w of wins) {
    try {
      if (!w || w.isDestroyed()) continue;
      const wc = w.webContents;
      if (wc && !wc.isDestroyed()) wc.send('mb-password-candidate', msg);
    } catch (_) {
      /* 单个窗口发送失败不影响其它窗口 */
    }
  }
}

function vaultFile() {
  return path.join(app.getPath('userData'), FILE);
}

function encryptionReady() {
  try {
    return !!(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable());
  } catch (_) {
    return false;
  }
}

function encrypt(pw) {
  try {
    return safeStorage.encryptString(String(pw)).toString('base64');
  } catch (_) {
    return '';
  }
}

function decrypt(enc) {
  try {
    return safeStorage.decryptString(Buffer.from(String(enc), 'base64'));
  } catch (_) {
    return '';
  }
}

function load() {
  if (cache) return cache;
  let raw = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultFile(), 'utf8'));
    raw = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch (_) {
    raw = [];
  }
  cache = raw.map(function (r) {
    return {
      id: r && r.id,
      origin: r && r.origin,
      url: r && r.url,
      username: r && r.username,
      password: r && r.passwordEnc ? decrypt(r.passwordEnc) : '',
      note: r && r.note,
      updatedAt: r && r.updatedAt
    };
  }).filter(function (e) { return !!core.normalizeEntry(e); });
  cache = core.normalizeVault(cache);
  return cache;
}

function save(vault) {
  cache = core.normalizeVault(vault);
  const entries = cache.map(function (e) {
    return {
      id: e.id,
      origin: e.origin,
      url: e.url,
      username: e.username,
      passwordEnc: encrypt(e.password),
      note: e.note,
      updatedAt: e.updatedAt
    };
  }).filter(function (e) { return !!e.passwordEnc; });
  try {
    const tmp = vaultFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: entries }, null, 2), 'utf8');
    fs.renameSync(tmp, vaultFile());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function publicEntry(e) {
  return {
    id: e.id,
    origin: e.origin,
    url: e.url,
    username: e.username,
    note: e.note,
    updatedAt: e.updatedAt,
    masked: core.mask(e.password)
  };
}

/**
 * 往 guest 页面注入的填充脚本：用原生 setter 赋值并派发 input/change，兼容 React 受控输入。
 * 加固点：① 只认「可见且可用」的密码框（避免命中隐藏蜜罐框）；② 用户名取密码框之前最近的
 * 可见文本/邮箱/电话框（优先 autocomplete*=username）；③ 找不到登录表单时明确报错，不假装成功。
 * 脚本只在 guest 内执行，明文不回传渲染进程（只回 { ok, filledUser } / error）。
 */
function fillScript(username, password) {
  return '(function(){try{' +
    'function vis(el){try{if(!el||!el.isConnected)return false;var r=el.getBoundingClientRect();if(!r||r.width<=0||r.height<=0)return false;var cs=window.getComputedStyle&&window.getComputedStyle(el);if(cs&&(cs.display==="none"||cs.visibility==="hidden"||cs.visibility==="collapse"))return false;return true;}catch(_){return false;}}' +
    'var all=document.querySelectorAll("input");var pw=null;' +
    'for(var i=0;i<all.length;i++){var p=all[i];if(String(p.type||"").toLowerCase()!=="password")continue;if(p.disabled||p.readOnly||!vis(p))continue;pw=p;break;}' +
    'if(!pw){return {ok:false,error:"页面上没找到登录表单"};}' +
    'var scope=pw.form||document;' +
    'var inputs=scope.querySelectorAll("input");var user=null;var userAuto=false;' +
    'for(var j=0;j<inputs.length;j++){var c=inputs[j];if(!c||c===pw||c.disabled||c.readOnly||!vis(c))continue;' +
    'var t=String(c.type||"").toLowerCase();if(t==="password"||t==="hidden")continue;' +
    'var pos=0;try{pos=pw.compareDocumentPosition(c);}catch(_){pos=0;}' +
    'if(!((pos&2)!==0&&(pos&4)===0))continue;' +
    'var ac=String(c.getAttribute("autocomplete")||"").toLowerCase();var isAuto=/(^|[\\s])username([\\s]|$)/.test(ac);var isText=(t===""||t==="text"||t==="email"||t==="tel");' +
    'if(!isAuto&&!isText)continue;' +
    'if(isAuto){user=c;userAuto=true;}else if(!userAuto){user=c;}' +
    '}' +
    'function setVal(el,v){if(!el)return;var proto=el.tagName==="TEXTAREA"?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;' +
    'var d=Object.getOwnPropertyDescriptor(proto,"value");' +
    'if(d&&d.set){d.set.call(el,v);}else{el.value=v;}' +
    'el.dispatchEvent(new Event("input",{bubbles:true}));' +
    'el.dispatchEvent(new Event("change",{bubbles:true}));}' +
    'var u=user||null;' +
    'setVal(u,' + JSON.stringify(String(username || '')) + ');' +
    'setVal(pw,' + JSON.stringify(String(password || '')) + ');' +
    'return {ok:true,filledUser:!!u};' +
    '}catch(e){return {ok:false,error:String(e&&e.message||e)};}})()';
}

function setupPasswordStore() {
  ipcMain.handle('mb-password-list', () => ({
    ok: true,
    available: encryptionReady(),
    entries: load().map(publicEntry)
  }));

  ipcMain.handle('mb-password-for-url', (_e, url) => ({
    ok: true,
    entries: core.findForUrl(load(), url).map(publicEntry)
  }));

  // 显式查看明文：仅在用户点「显示」时调用。
  ipcMain.handle('mb-password-reveal', (_e, id) => {
    const e = load().find(function (x) { return x.id === String(id); });
    if (!e) return { ok: false, error: '条目不存在' };
    return { ok: true, password: e.password };
  });

  ipcMain.handle('mb-password-save', (_e, payload) => {
    if (!encryptionReady()) {
      return { ok: false, error: '系统加密不可用，密码管理器已停用（不提供明文保存）' };
    }
    const vault = load();
    if (vault.length >= MAX_ENTRIES) return { ok: false, error: '密码库已达上限' };
    const r = core.upsert(vault, payload);
    if (!r.ok) return { ok: false, error: r.error };
    const w = save(r.vault);
    if (!w.ok) return { ok: false, error: w.error };
    return { ok: true, entry: publicEntry(r.entry), created: r.created };
  });

  ipcMain.handle('mb-password-remove', (_e, id) => {
    const r = core.remove(load(), id);
    if (!r.ok) return { ok: false, error: '条目不存在' };
    save(r.vault);
    return { ok: true };
  });

  // 自动填充：明文只进 guest 页面，不回渲染进程。
  ipcMain.handle('mb-password-fill', async (_e, id, webContentsId) => {
    const e = load().find(function (x) { return x.id === String(id); });
    if (!e) return { ok: false, error: '条目不存在' };
    let wc = null;
    try { wc = webContents.fromId(Number(webContentsId)) || null; } catch (_) { wc = null; }
    if (!wc || wc.isDestroyed()) return { ok: false, error: '页面不存在或已关闭' };
    try {
      const r = await wc.executeJavaScript(fillScript(e.username, e.password), true);
      if (r && r.ok) return { ok: true, filledUser: !!r.filledUser };
      // 注入脚本找不到可见密码框时明确回「页面上没找到登录表单」，不再假装成功；其他错误不含明文
      return { ok: false, error: (r && r.error) ? String(r.error) : '页面上没找到登录表单' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // 凭据捕获：guest 在用户提交登录表单时把凭据直接发给主进程（不经过渲染进程）。
  // 只驻留内存 pending 表 5 分钟，不落盘；通知外壳的消息里没有 password 字段；
  // 重复的 {origin, username, password} 30 秒内只提示一次。
  ipcMain.on('mb-password-capture', (_event, payload) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      const origin = captureOriginOf(payload.origin);
      if (!origin) return; // origin 不是 http(s) 直接静默丢弃
      const password = typeof payload.password === 'string' ? payload.password : '';
      if (!password) return; // 空密码丢弃
      const username = String(payload.username == null ? '' : payload.username).trim().slice(0, 200);
      let url = String(payload.url == null ? '' : payload.url).trim().slice(0, 2048);
      if (!core.originOf(url)) url = origin; // 只接受 http(s) 地址，非法时退回 origin
      const now = Date.now();
      purgeExpiredCaptures(now);
      // 30 秒去重：用 sha256 摘要做键，不在内存里多留一份明文字符串
      let dedupKey = '';
      try {
        dedupKey = crypto.createHash('sha256').update(origin + '\n' + username + '\n' + password).digest('hex');
      } catch (_) {
        dedupKey = '';
      }
      if (dedupKey) {
        for (const [k, at] of lastCaptureNotify) {
          if (now - at >= CAPTURE_DEDUP_MS) lastCaptureNotify.delete(k);
        }
        const lastAt = lastCaptureNotify.get(dedupKey);
        if (lastAt && now - lastAt < CAPTURE_DEDUP_MS) return;
      }
      // 超出上限时淘汰最旧的一条（Map 按插入顺序迭代）
      while (pendingCaptures.size >= CAPTURE_MAX_PENDING) {
        const oldest = pendingCaptures.keys().next();
        if (!oldest || oldest.done) break;
        removePendingCapture(oldest.value);
      }
      let id = '';
      try {
        id = crypto.randomUUID();
      } catch (_) {
        id = 'cand-' + now + '-' + Math.random().toString(36).slice(2, 10);
      }
      const item = { id: id, origin: origin, url: url, username: username, password: password, createdAt: now, timer: null };
      // 兜底定时清理；即使被提前保存/忽略，lazy purge 与这里都不会让内存无限增长
      try {
        item.timer = setTimeout(() => { pendingCaptures.delete(id); }, CAPTURE_TTL_MS);
        if (item.timer && typeof item.timer.unref === 'function') item.timer.unref();
      } catch (_) {
        item.timer = null;
      }
      pendingCaptures.set(id, item);
      if (dedupKey) lastCaptureNotify.set(dedupKey, now);
      notifyPasswordCandidate(item); // 消息里只有 id/origin/url/username，绝无 password
    } catch (_) {
      /* 捕获失败静默，不影响页面提交 */
    }
  });

  ipcMain.handle('mb-password-save-candidate', (_e, id) => {
    try {
      purgeExpiredCaptures();
      const key = String(id == null ? '' : id);
      const c = pendingCaptures.get(key);
      if (!c || Date.now() - c.createdAt >= CAPTURE_TTL_MS) {
        if (c) removePendingCapture(key);
        return { ok: false, error: '候选已过期' };
      }
      // 系统不支持 safeStorage 加密时拒绝保存，且不落盘（不退化为明文）
      if (!encryptionReady()) return { ok: false, error: '系统不支持安全存储' };
      // 用户名缺失时 upsert 会拒绝（密码库要求 origin + username 才成条目）
      const vault = load();
      if (vault.length >= MAX_ENTRIES) return { ok: false, error: '密码库已达上限' };
      const r = core.upsert(vault, {
        origin: c.origin,
        url: c.url,
        username: c.username,
        password: c.password
      });
      if (!r.ok) return { ok: false, error: r.error };
      const w = save(r.vault);
      if (!w.ok) return { ok: false, error: w.error };
      removePendingCapture(key);
      return { ok: true, entry: publicEntry(r.entry) };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  ipcMain.handle('mb-password-dismiss-candidate', (_e, id) => {
    removePendingCapture(String(id == null ? '' : id));
    return { ok: true };
  });
}

module.exports = { setupPasswordStore, vaultFile, encryptionReady };
