'use strict';

/**
 * 站点专属功能（Electron 主进程）。
 *
 * 职责：
 *  - 存取「站点 → 功能列表」注册表（userData/site-tools.json）
 *  - 按 URL 匹配出该页面应生效的功能（复用 userscript-core 的 @match 语义）
 *  - 把「勾选保存」类功能收集到的条目写成 JSON（通用校验，不写死任何站点结构）
 *
 * 两类功能：
 *  - pick-save      页面内挂勾选框 + 宿主悬浮工具栏，勾选后存 JSON
 *  - inject-style   给匹配页面注入一段 CSS
 *
 * 任意脚本注入统一走「用户脚本」（userscript.js，支持 @match/@include/@exclude）；
 * 旧版数据里的 inject-script 功能在首次加载时由 site-tools-migrate.js 迁移过去。
 *
 * 安全边界：
 *  - 注册表里的 id / 目录名 / 字段名一律走白名单正则，绝不接受路径片段
 *  - 保存目录固定在程序同级，目录名只允许 [A-Za-z0-9_-]
 *  - 渲染进程传来的条目逐层校验：类型、长度、协议（只收 http/https）、数组与嵌套上限
 *  - 不记录、不落盘任何 cookie / 登录态；不发起任何网络请求
 */

const { ipcMain, app, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./userscript-core');
const migrate = require('./site-tools-migrate');

const FILE = 'site-tools.json';
const SCHEMA_VERSION = 1;

const MAX_SITES = 100;
const MAX_FEATURES = 20;
const MAX_MATCH = 20;
const MAX_FIELDS = 40;
const MAX_NESTED = 5;
const MAX_CODE = 512 * 1024;
const MAX_CSS = 256 * 1024;
const MAX_SHORT = 300;
const MAX_TEXT_LEN = 50000;
const MAX_ITEMS = 200;
const MAX_ARRAY = 200;
const MAX_DEPTH = 6;
const MAX_KEYS = 60;

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const KEY_RE = /^[A-Za-z0-9_.-]{1,60}$/;
const DIR_RE = /^[A-Za-z0-9_-]{1,40}$/;
const TYPE_RE = /^[A-Za-z0-9_-]{1,40}$/;
const FEATURE_TYPES = ['pick-save', 'inject-style'];

let cache = null;

/* ------------------------------------------------------------------ 内置站点 */

/**
 * 内置条目：知乎与微博的「勾选保存」。
 * 全部用声明式字段表达，用户可以在面板里改、停用或删除；
 * 也可以用「恢复内置站点」把删掉的加回来。
 */
const BUILTIN_SITES = [
  {
    id: 'zhihu',
    name: '知乎',
    match: ['https://www.zhihu.com/question/*', 'https://zhihu.com/question/*'],
    features: [
      {
        id: 'zhihu-answers',
        type: 'pick-save',
        name: '勾选回答保存为 JSON',
        config: {
          cardSelector: '.AnswerItem',
          idField: 'answerId',
          label: '选中这条回答',
          accent: '#0969da',
          toolbarTitle: '知乎 · 选中回答',
          saveLabel: '保存为 JSON',
          dirName: 'ZhihuClips',
          recordType: 'zhihu-answers',
          note: '只读取本页已加载的回答，不发送任何额外请求；仅供个人学习使用。',
          fields: [
            { key: 'answerId', label: '回答 id', selector: '.ContentItem-time a', take: 'attr:href', url: true, regex: '/answer/([0-9]+)$', group: 1 },
            { key: 'url', label: '永久链接', selector: '.ContentItem-time a', take: 'attr:href', url: true },
            { key: 'isAccepted', label: '是否被采纳', selector: '[itemprop="acceptedAnswer"]', take: 'exists' },
            { key: 'collapsed', label: '是否折叠', selector: '.ContentItem-more, .RichText--collapsed', take: 'exists' },
            { key: 'author.name', label: '作者昵称', selector: 'meta[itemprop="name"]', take: 'attr:content' },
            { key: 'author.url', label: '作者主页', selector: 'meta[itemprop="url"]', take: 'attr:content', url: true },
            { key: 'author.headline', label: '作者头衔', selector: '.AuthorInfo-badge, .AuthorInfo-detail', take: 'text', oneLine: true },
            { key: 'author.memberHashId', label: '作者 hash', selector: '', take: 'attr:data-za-extra-module', json: 'card.content.author_member_hash_id' },
            { key: 'voteCount', label: '赞同数', selector: '', take: 'attr:data-za-extra-module', json: 'card.content.upvote_num', number: true },
            { key: 'commentCount', label: '评论数', selector: '', take: 'attr:data-za-extra-module', json: 'card.content.comment_num', number: true },
            { key: 'publishedAt', label: '发布时间', selector: '.ContentItem-time a', take: 'attr:data-tooltip', regex: '^发布于(.+)$', group: 1 },
            { key: 'updatedText', label: '时间文案', selector: '.ContentItem-time a', take: 'text' },
            { key: 'text', label: '正文', selector: '.RichText', take: 'text' },
            { key: 'images', label: '图片', selector: '.RichText img', take: ['attr:data-original', 'attr:data-actualsrc', 'attr:src'], all: true, url: true, skip: ['^data:'] }
          ],
          nested: [],
          script: ''
        }
      }
    ]
  },
  {
    id: 'weibo',
    name: '微博',
    match: ['https://weibo.com/*'],
    features: [
      {
        id: 'weibo-posts',
        type: 'pick-save',
        name: '勾选微博保存为 JSON',
        config: {
          cardSelector: 'article.woo-panel-main',
          idField: 'id',
          label: '选中这条微博',
          accent: '#f5222d',
          toolbarTitle: '微博 · 选中微博',
          saveLabel: '保存为 JSON',
          dirName: 'WeiboClips',
          recordType: 'weibo-posts',
          note: '只读取本页已加载的微博，不发送任何额外请求；仅供个人学习使用。',
          fields: [
            { key: 'id', label: '微博 id', selector: 'a[title^="20"]', exclude: '.retweet', take: 'attr:href', url: true, regex: 'weibo[.]com/[0-9]+/([A-Za-z0-9]+)$', group: 1 },
            { key: 'url', label: '永久链接', selector: 'a[title^="20"]', exclude: '.retweet', take: 'attr:href', url: true },
            { key: 'author.name', label: '作者昵称', selector: 'header a[href*="/u/"], header a[href*="weibo.com/"]', exclude: '.retweet', take: ['attr:aria-label', 'text'], regex: '^@?(.*)$', group: 1 },
            { key: 'author.uid', label: '作者 uid', selector: '[usercard], a[href*="/u/"]', exclude: '.retweet', take: ['attr:usercard', 'attr:href'], regex: '([0-9]+)', group: 1 },
            { key: 'author.url', label: '作者主页', template: 'https://weibo.com/u/{author.uid}' },
            { key: 'publishedAt', label: '发布时间', selector: 'a[title^="20"]', exclude: '.retweet', take: 'attr:title' },
            { key: 'relativeTime', label: '相对时间', selector: 'a[title^="20"]', exclude: '.retweet', take: 'text' },
            { key: 'client', label: '来源客户端', selector: 'header div, header span, header a', exclude: '.retweet', take: 'text', match: '^来自 *(.+)$', regex: '^来自 *(.+)$', group: 1 },
            { key: 'text', label: '正文', selector: '.wbpro-feed-content', exclude: '.retweet', take: 'text', imgAlt: true },
            { key: 'images', label: '图片', selector: 'img', exclude: '.retweet', skipNode: '.woo-avatar-img, [class*="icon"], [class*="vip"], [class*="auth"]', take: ['attr:data-original', 'attr:data-actualsrc', 'attr:src'], all: true, url: true, skip: ['^data:', 'face[.]t[.]sinajs[.]cn', 'sinaimg[.]cn/upload', 'd[.]sinaimg[.]cn/prd/'], rewrite: { pattern: '^(https?://[^/]*sinaimg[.]cn)/([A-Za-z0-9]+)/(.+)$', replace: '$1/large/$3' }, keepRenderedAs: 'imagesRendered' },
            { key: 'repostCount', label: '转发数', selector: '.woo-font--retweet', exclude: '.retweet', closest: '.woo-box-item-flex, .woo-box-item-inlineBlock', take: 'text', number: true, emptyNumber: 0 },
            { key: 'commentCount', label: '评论数', selector: '.woo-font--comment', exclude: '.retweet', closest: '.woo-box-item-flex, .woo-box-item-inlineBlock', take: 'text', number: true, emptyNumber: 0 },
            { key: 'likeCount', label: '赞数', selector: 'button.woo-like-main', exclude: '.retweet', take: 'text', number: true, emptyNumber: 0 },
            { key: 'hasVideo', label: '含视频', selector: '.woo-font--play, video', exclude: '.retweet', take: 'exists' }
          ],
          nested: [
            {
              key: 'repost',
              label: '被转发的原微博',
              selector: '.retweet',
              fields: [
                { key: 'id', label: '微博 id', selector: 'a[title^="20"]', take: 'attr:href', url: true, regex: 'weibo[.]com/[0-9]+/([A-Za-z0-9]+)$', group: 1 },
                { key: 'url', label: '永久链接', selector: 'a[title^="20"]', take: 'attr:href', url: true },
                { key: 'author.name', label: '作者昵称', selector: 'a[href*="/u/"], a[href*="weibo.com/"]', take: ['attr:aria-label', 'text'], regex: '^@?(.*)$', group: 1 },
                { key: 'author.uid', label: '作者 uid', selector: '[usercard], a[href*="/u/"]', take: ['attr:usercard', 'attr:href'], regex: '([0-9]+)', group: 1 },
                { key: 'author.url', label: '作者主页', template: 'https://weibo.com/u/{author.uid}' },
                { key: 'publishedAt', label: '发布时间', selector: 'a[title^="20"]', take: 'attr:title' },
                { key: 'relativeTime', label: '相对时间', selector: 'a[title^="20"]', take: 'text' },
                { key: 'text', label: '正文', selector: '.wbpro-feed-reText', take: 'text', imgAlt: true },
                { key: 'images', label: '图片', selector: 'img', skipNode: '.woo-avatar-img, [class*="icon"], [class*="vip"], [class*="auth"]', take: ['attr:data-original', 'attr:data-actualsrc', 'attr:src'], all: true, url: true, skip: ['^data:', 'face[.]t[.]sinajs[.]cn', 'sinaimg[.]cn/upload', 'd[.]sinaimg[.]cn/prd/'], rewrite: { pattern: '^(https?://[^/]*sinaimg[.]cn)/([A-Za-z0-9]+)/(.+)$', replace: '$1/large/$3' }, keepRenderedAs: 'imagesRendered' },
                { key: 'repostCount', label: '转发数', selector: '.woo-font--retweet', closest: '.woo-box-item-flex, .woo-box-item-inlineBlock', take: 'text', number: true, emptyNumber: 0 },
                { key: 'commentCount', label: '评论数', selector: '.woo-font--comment', closest: '.woo-box-item-flex, .woo-box-item-inlineBlock', take: 'text', number: true, emptyNumber: 0 },
                { key: 'likeCount', label: '赞数', selector: 'button.woo-like-main', take: 'text', number: true, emptyNumber: 0 },
                { key: 'hasVideo', label: '含视频', selector: '.woo-font--play, video', take: 'exists' }
              ]
            }
          ],
          script: ''
        }
      }
    ]
  }
];

/* ------------------------------------------------------------------ 校验 */

function str(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function bool(v) { return v === true; }

function strList(v, max, each) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (let i = 0; i < v.length && out.length < max; i++) {
    const s = str(v[i], each);
    if (s) out.push(s);
  }
  return out;
}

/** 单个字段规格；非法返回 null。 */
function normalizeField(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = str(raw.key, 60);
  if (!KEY_RE.test(key)) return null;
  const take = raw.take;
  let takeOut;
  if (Array.isArray(take)) takeOut = strList(take, 8, 200);
  else takeOut = str(take, 200) || 'text';
  if (Array.isArray(takeOut) && !takeOut.length) takeOut = 'text';
  const f = {
    key: key,
    label: str(raw.label, 60),
    selector: str(raw.selector, MAX_SHORT),
    take: takeOut
  };
  if (bool(raw.all)) f.all = true;
  if (bool(raw.number)) f.number = true;
  if (bool(raw.url)) f.url = true;
  if (bool(raw.imgAlt)) f.imgAlt = true;
  if (bool(raw.oneLine)) f.oneLine = true;
  if (typeof raw.emptyNumber === 'number' && Number.isFinite(raw.emptyNumber)) f.emptyNumber = raw.emptyNumber;
  const match = str(raw.match, 300);
  if (match) f.match = match;
  const regex = str(raw.regex, 300);
  if (regex) {
    f.regex = regex;
    const g = Number(raw.group);
    f.group = Number.isInteger(g) && g >= 0 && g <= 20 ? g : 0;
  }
  const json = str(raw.json, 200);
  if (json) f.json = json;
  const closest = str(raw.closest, MAX_SHORT);
  if (closest) f.closest = closest;
  const exclude = raw.exclude;
  if (Array.isArray(exclude)) {
    const e = strList(exclude, 8, MAX_SHORT);
    if (e.length) f.exclude = e;
  } else {
    const e = str(exclude, MAX_SHORT);
    if (e) f.exclude = e;
  }
  const skipNode = str(raw.skipNode, MAX_SHORT);
  if (skipNode) f.skipNode = skipNode;
  const skip = strList(raw.skip, 12, 300);
  if (skip.length) f.skip = skip;
  const template = str(raw.template, MAX_SHORT);
  if (template) f.template = template;
  if (raw.rewrite && typeof raw.rewrite === 'object') {
    const p = str(raw.rewrite.pattern, 300);
    const r = str(raw.rewrite.replace, 300);
    if (p) f.rewrite = { pattern: p, replace: r };
  }
  const keep = str(raw.keepRenderedAs, 60);
  if (keep && KEY_RE.test(keep)) f.keepRenderedAs = keep;
  return f;
}

function normalizeFields(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_FIELDS; i++) {
    const f = normalizeField(raw[i]);
    if (!f || seen.has(f.key)) continue;
    seen.add(f.key);
    out.push(f);
  }
  return out;
}

function normalizeNested(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_NESTED; i++) {
    const b = raw[i];
    if (!b || typeof b !== 'object') continue;
    const key = str(b.key, 60);
    const selector = str(b.selector, MAX_SHORT);
    if (!KEY_RE.test(key) || !selector || seen.has(key)) continue;
    seen.add(key);
    out.push({ key: key, label: str(b.label, 60), selector: selector, fields: normalizeFields(b.fields) });
  }
  return out;
}

function normalizeConfig(type, raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  if (type === 'inject-style') {
    return { css: str(c.css, MAX_CSS) };
  }
  // pick-save
  const cardSelector = str(c.cardSelector, MAX_SHORT);
  const out = {
    cardSelector: cardSelector,
    idField: str(c.idField, 60),
    label: str(c.label, 40) || '选中这一条',
    accent: str(c.accent, 20) || '#0969da',
    toolbarTitle: str(c.toolbarTitle, 40) || '选中保存',
    saveLabel: str(c.saveLabel, 20) || '保存为 JSON',
    dirName: DIR_RE.test(str(c.dirName, 40)) ? str(c.dirName, 40) : 'SiteClips',
    recordType: TYPE_RE.test(str(c.recordType, 40)) ? str(c.recordType, 40) : 'site-items',
    note: str(c.note, MAX_SHORT),
    fields: normalizeFields(c.fields),
    nested: normalizeNested(c.nested),
    script: str(c.script, MAX_CODE)
  };
  return out;
}

function normalizeFeature(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id, 40);
  const type = str(raw.type, 40);
  if (!ID_RE.test(id) || FEATURE_TYPES.indexOf(type) < 0) return null;
  const cfg = normalizeConfig(type, raw.config);
  if (type === 'pick-save' && !cfg.cardSelector) return null;
  if (type === 'inject-style' && !cfg.css) return null;
  return {
    id: id,
    type: type,
    name: str(raw.name, 60) || id,
    enabled: raw.enabled !== false,
    config: cfg
  };
}

function normalizeSite(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id, 40);
  if (!ID_RE.test(id)) return null;
  const match = strList(raw.match, MAX_MATCH, MAX_SHORT).filter(function (p) {
    return !!core.patternToRegExp(p);
  });
  const features = [];
  const seen = new Set();
  const rawFeatures = Array.isArray(raw.features) ? raw.features : [];
  for (let i = 0; i < rawFeatures.length && features.length < MAX_FEATURES; i++) {
    const f = normalizeFeature(rawFeatures[i]);
    if (!f || seen.has(f.id)) continue;
    seen.add(f.id);
    features.push(f);
  }
  return {
    id: id,
    name: str(raw.name, 60) || id,
    enabled: raw.enabled !== false,
    builtin: bool(raw.builtin),
    match: match,
    features: features
  };
}

function normalizeDoc(raw) {
  const sites = [];
  const seen = new Set();
  const rawSites = raw && Array.isArray(raw.sites) ? raw.sites : [];
  for (let i = 0; i < rawSites.length && sites.length < MAX_SITES; i++) {
    const s = normalizeSite(rawSites[i]);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    sites.push(s);
  }
  return { version: SCHEMA_VERSION, sites: sites };
}

/** 严格校验：给渲染进程保存时用，任何一条不合法就整体拒绝并说明原因。 */
function validateDoc(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sites)) {
    return { ok: false, error: '数据格式不对（缺少 sites 数组）' };
  }
  if (raw.sites.length > MAX_SITES) return { ok: false, error: '站点数量超过上限 ' + MAX_SITES };
  const ids = new Set();
  for (let i = 0; i < raw.sites.length; i++) {
    const s = raw.sites[i];
    if (!s || typeof s !== 'object') return { ok: false, error: '第 ' + (i + 1) + ' 个站点格式不对' };
    const sid = str(s.id, 40);
    if (!ID_RE.test(sid)) return { ok: false, error: '站点 id 只能含字母数字下划线短横（' + (s.name || sid || '未命名') + '）' };
    if (ids.has(sid)) return { ok: false, error: '站点 id 重复：' + sid };
    ids.add(sid);
    const m = Array.isArray(s.match) ? s.match : [];
    if (!m.length) return { ok: false, error: '站点「' + (s.name || sid) + '」没有填写匹配地址' };
    for (let j = 0; j < m.length; j++) {
      if (!core.patternToRegExp(str(m[j], MAX_SHORT))) {
        return { ok: false, error: '站点「' + (s.name || sid) + '」的匹配地址不是合法的 @match 写法：' + m[j] };
      }
    }
    const fs2 = Array.isArray(s.features) ? s.features : [];
    if (fs2.length > MAX_FEATURES) return { ok: false, error: '站点「' + (s.name || sid) + '」的功能数超过上限 ' + MAX_FEATURES };
    const fids = new Set();
    for (let k = 0; k < fs2.length; k++) {
      const f = fs2[k];
      if (!f || typeof f !== 'object') return { ok: false, error: '功能格式不对' };
      const fid = str(f.id, 40);
      if (!ID_RE.test(fid)) return { ok: false, error: '功能 id 只能含字母数字下划线短横（' + (f.name || fid || '未命名') + '）' };
      if (fids.has(fid)) return { ok: false, error: '功能 id 重复：' + fid };
      fids.add(fid);
      if (FEATURE_TYPES.indexOf(str(f.type, 40)) < 0) return { ok: false, error: '未知功能类型：' + f.type };
      const cfg = f.config && typeof f.config === 'object' ? f.config : {};
      if (f.type === 'pick-save') {
        if (!str(cfg.cardSelector, MAX_SHORT)) return { ok: false, error: '功能「' + (f.name || fid) + '」缺少卡片选择器' };
        if (cfg.dirName && !DIR_RE.test(str(cfg.dirName, 40))) {
          return { ok: false, error: '功能「' + (f.name || fid) + '」的保存目录名只能含字母数字下划线短横' };
        }
        if (cfg.recordType && !TYPE_RE.test(str(cfg.recordType, 40))) {
          return { ok: false, error: '功能「' + (f.name || fid) + '」的记录类型名只能含字母数字下划线短横' };
        }
      }
      if (f.type === 'inject-style' && !str(cfg.css, MAX_CSS)) {
        return { ok: false, error: '功能「' + (f.name || fid) + '」的样式内容为空' };
      }
    }
  }
  return { ok: true, doc: normalizeDoc(raw) };
}

/* ------------------------------------------------------------------ 存取 */

function storeFile() {
  return path.join(app.getPath('userData'), FILE);
}

function writeDoc(doc) {
  const tmp = storeFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmp, storeFile());
}

function backupStore() {
  try {
    fs.copyFileSync(storeFile(), storeFile() + '.bak');
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 一次性迁移：把注册表里旧的 inject-script 功能转成用户脚本（userscripts.json）。
 * 顺序是「先写用户脚本，成功后再改写站点注册表」；改写前留一份 site-tools.json.bak。
 * 迁移失败时原注册表保持不动（用户脚本数量超上限等），并打印错误，不静默丢数据。
 */
function migrateLegacyInjectScripts(doc) {
  const plan = migrate.collect(doc);
  if (!plan.count) return doc;
  let r = null;
  try {
    r = require('./userscript').importScripts(plan.scripts);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || String(e) };
  }
  if (!r || !r.ok) {
    backupStore();
    console.error('[mb-site-tools] 旧注入脚本迁移失败，保留原注册表：' + ((r && r.error) || '未知错误'));
    return doc;
  }
  backupStore();
  try {
    writeDoc(normalizeDoc(plan.doc));
    return plan.doc;
  } catch (e) {
    console.error('[mb-site-tools] 迁移后改写站点注册表失败：' + ((e && e.message) || String(e)));
    return doc;
  }
}

function load() {
  if (cache) return cache;
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
  } catch (_) {
    doc = null;
  }
  if (!doc || !Array.isArray(doc.sites)) {
    // 首次运行（或文件损坏）：把内置站点写盘，之后的改动才持久。
    cache = normalizeDoc({ sites: BUILTIN_SITES });
    try { writeDoc(cache); } catch (_) { /* 写不进去也不影响本次运行 */ }
    return cache;
  }
  doc = migrateLegacyInjectScripts(doc);
  cache = normalizeDoc(doc);
  return cache;
}

/* ------------------------------------------------------------------ 条目净化与落盘 */

function urlStr(v) {
  let s = str(v, 2000);
  if (!s) return '';
  if (s.indexOf('//') === 0) s = 'https:' + s;
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

const KEY_IS_URL = /^(url|.*Url|.*Urls)$/;
const KEY_IS_URL_LIST = /^(images|imagesRendered|.*Urls)$/;
const KEY_IS_COUNT = /(Count|Num)$/;

/**
 * 递归净化一条记录；只保留字符串 / 数字 / 布尔 / 数组 / 对象。
 * 按字段名做语义归一，任意深度都生效：
 *  - url / xxxUrl / xxxUrls 只收 http(s)，其余清空
 *  - images / imagesRendered / xxxUrls 里的元素同样只收 http(s)，非法元素直接丢掉
 *  - xxxCount / xxxNum 归一成非负整数，取不到就记 null
 */
function sanitizeValue(v, depth, key) {
  const k = String(key || '');
  if (depth > MAX_DEPTH) return null;
  if (typeof v === 'string') {
    if (KEY_IS_URL.test(k)) return urlStr(v);
    if (KEY_IS_COUNT.test(k)) {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }
    return str(v, MAX_TEXT_LEN);
  }
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (KEY_IS_COUNT.test(k)) return Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
    return Number.isFinite(v) ? v : null;
  }
  if (Array.isArray(v)) {
    const isUrlList = KEY_IS_URL_LIST.test(k);
    const out = [];
    for (let i = 0; i < v.length && out.length < MAX_ARRAY; i++) {
      const e = sanitizeValue(v[i], depth + 1, isUrlList ? 'url' : '');
      if (isUrlList && !e) continue; // 非法地址不进数组，保证与配对数组长度一致
      out.push(e);
    }
    return out;
  }
  if (v && typeof v === 'object') {
    const out = {};
    let n = 0;
    for (const kk of Object.keys(v)) {
      if (n >= MAX_KEYS) break;
      const childKey = str(kk, 60);
      if (!KEY_RE.test(childKey)) continue;
      out[childKey] = sanitizeValue(v[kk], depth + 1, childKey);
      n++;
    }
    return out;
  }
  return null;
}

function sanitizeItem(raw) {
  const obj = sanitizeValue(raw, 0, '');
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return obj;
}

function getSaveDir(dirName) {
  const root = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, dirName);
}

/**
 * 读保存目录里已有 JSON 的条目 id：判断「这条是不是已经存过」。
 * 只统计同一功能（recordType + idField）范围内的条目。
 */
function readSavedIds(dirName, recordType, idField) {
  const out = new Set();
  let dir;
  try { dir = getSaveDir(dirName); } catch (_) { return out; }
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return out; }
  for (const f of files) {
    if (!String(f).toLowerCase().endsWith('.json')) continue;
    let doc = null;
    try { doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { continue; }
    if (!doc || typeof doc !== 'object') continue;
    if (doc.type && recordType && doc.type !== recordType) continue;
    const items = Array.isArray(doc.items) ? doc.items : [];
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const v = it[idField];
      if (v === undefined || v === null || v === '') continue;
      out.add(String(v));
    }
  }
  return out;
}

/** 在注册表里按功能 id 找到功能条目。 */
function findFeature(featureId) {
  const fid = str(featureId, 60);
  if (!fid) return null;
  const doc = load();
  const sites = doc && Array.isArray(doc.sites) ? doc.sites : [];
  for (const site of sites) {
    if (!site || !Array.isArray(site.features)) continue;
    for (const f of site.features) {
      if (f && f.id === fid) return f;
    }
  }
  return null;
}

/**
 * 某个功能已经保存过的条目 id：宿主用它给页面上的卡片打「已保存」标记。
 */
function savedIdsFor(featureId) {
  const feat = findFeature(featureId);
  if (!feat) return { ok: false, error: '没有这个功能', ids: [] };
  const cfg = feat.config || {};
  const dirName = str(cfg.dirName, 40) || 'SiteClips';
  const recordType = str(cfg.recordType, 40) || 'site-items';
  const idField = str(cfg.idField, 60) || 'id';
  const ids = Array.from(readSavedIds(dirName, recordType, idField));
  return { ok: true, ids: ids };
}

/**
 * 保存一次「勾选保存」收集到的条目。
 * @param {{dirName?:string, recordType?:string, tool?:string, pageUrl?:string, page?:object, items?:Array}} payload
 */
function saveItems(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const dirName = str(src.dirName, 40);
  if (!DIR_RE.test(dirName)) return { ok: false, error: '保存目录名不合法' };
  const recordType = TYPE_RE.test(str(src.recordType, 40)) ? str(src.recordType, 40) : 'site-items';

  const rawItems = Array.isArray(src.items) ? src.items : [];
  const idField = KEY_RE.test(str(src.idField, 60)) ? str(src.idField, 60) : 'id';
  const items = [];
  const seen = new Set();
  const writtenIds = [];
  let skipped = 0;
  // 磁盘上已经存过的条目：同一条不再重复入库（跨文件去重）。
  const existing = readSavedIds(dirName, recordType, idField);
  for (let i = 0; i < rawItems.length && items.length < MAX_ITEMS; i++) {
    const it = sanitizeItem(rawItems[i]);
    if (!it) continue;
    const raw = it[idField];
    const idKey = (raw !== undefined && raw !== null && raw !== '')
      ? String(raw)
      : (typeof it.id === 'string' && it.id ? it.id : null);
    if (idKey) {
      if (existing.has(idKey)) { skipped++; continue; } // 已经保存过
      if (seen.has(idKey)) continue; // 同一次保存里不重复
      seen.add(idKey);
      writtenIds.push(idKey);
    }
    items.push(it);
  }
  if (!items.length) {
    return {
      ok: false,
      skipped: skipped,
      error: skipped ? ('这 ' + skipped + ' 条已经保存过了') : '没有可保存的内容'
    };
  }

  const pg = src.page && typeof src.page === 'object' ? src.page : {};
  const page = { title: str(pg.title, MAX_SHORT), url: urlStr(pg.url) };

  const dir = getSaveDir(dirName);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建保存目录：' + ((e && e.message) || String(e)) };
  }

  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) + '-' +
    p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds());
  const safePart = String(page.title || recordType)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30) || recordType;
  let file = path.join(dir, stamp + '-0-' + safePart + '.json');
  for (let seq = 1; fs.existsSync(file); seq++) {
    file = path.join(dir, stamp + '-' + seq + '-' + safePart + '.json');
  }

  const record = {
    type: recordType,
    schemaVersion: SCHEMA_VERSION,
    savedAt: now.toISOString(),
    source: {
      app: 'MiniBrowser',
      tool: str(src.tool, 60),
      pageUrl: urlStr(src.pageUrl),
      note: '内容取自页面已渲染的 DOM，未发起任何额外请求'
    },
    page: page,
    count: items.length,
    items: items
  };

  try {
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    return { ok: true, file: file, name: path.basename(file), dir: dir, count: items.length, skipped: skipped, savedIds: writtenIds };
  } catch (e) {
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

function openSaveDir(dirName) {
  const name = str(dirName, 40);
  if (!DIR_RE.test(name)) return { ok: false, error: '保存目录名不合法' };
  const dir = getSaveDir(name);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建保存目录：' + ((e && e.message) || String(e)) };
  }
  try {
    shell.openPath(dir);
    return { ok: true, dir: dir };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/* ------------------------------------------------------------------ IPC */

function featuresForUrl(url) {
  const u = String(url || '');
  const out = [];
  if (!/^https?:/i.test(u)) return out;
  const sites = load().sites;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (!s.enabled) continue;
    let hit = false;
    for (let j = 0; j < s.match.length; j++) {
      const re = core.patternToRegExp(s.match[j]);
      if (re && re.test(u)) { hit = true; break; }
    }
    if (!hit) continue;
    for (let k = 0; k < s.features.length; k++) {
      const f = s.features[k];
      if (!f.enabled) continue;
      out.push({
        siteId: s.id,
        siteName: s.name,
        featureId: f.id,
        type: f.type,
        name: f.name,
        config: f.config
      });
    }
  }
  return out;
}

function setupSiteTools() {
  ipcMain.handle('mb-site-tools-get', () => ({ ok: true, doc: load() }));

  ipcMain.handle('mb-site-tools-save', (_e, doc) => {
    const r = validateDoc(doc);
    if (!r.ok) return r;
    try {
      writeDoc(r.doc);
    } catch (e) {
      return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
    }
    cache = r.doc;
    return { ok: true, doc: cache };
  });

  // 恢复内置站点：siteId 为空则补回全部缺失的内置站点；否则只补这一个。
  ipcMain.handle('mb-site-tools-reset', (_e, siteId) => {
    const want = str(siteId, 40);
    const doc = load();
    const have = new Set(doc.sites.map(function (s) { return s.id; }));
    const add = BUILTIN_SITES.filter(function (s) {
      return want ? s.id === want : !have.has(s.id);
    });
    if (!add.length) return { ok: true, doc: doc, added: 0 };
    const merged = { version: SCHEMA_VERSION, sites: doc.sites.concat(add) };
    const next = normalizeDoc(merged);
    try {
      writeDoc(next);
    } catch (e) {
      return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
    }
    cache = next;
    return { ok: true, doc: cache, added: add.length };
  });

  ipcMain.handle('mb-site-tools-for-url', (_e, url) => ({
    ok: true,
    features: featuresForUrl(url)
  }));

  ipcMain.handle('mb-site-tools-saved-ids', (_e, featureId) => savedIdsFor(featureId));

  ipcMain.handle('mb-site-tools-save-items', (_e, payload) => saveItems(payload));
  ipcMain.handle('mb-site-tools-dir', (_e, dirName) => openSaveDir(dirName));
}

module.exports = {
  setupSiteTools,
  storeFile,
  saveItems,
  openSaveDir,
  getSaveDir,
  normalizeDoc,
  validateDoc,
  featuresForUrl,
  savedIdsFor,
  readSavedIds,
  BUILTIN_SITES,
  FEATURE_TYPES,
  MAX_SITES,
  MAX_FEATURES,
  MAX_FIELDS,
  MAX_NESTED,
  SCHEMA_VERSION
};
