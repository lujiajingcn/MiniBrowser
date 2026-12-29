(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UserscriptCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 用户脚本的元数据解析与匹配（纯逻辑，可在 Node 中单测）。
   *
   * 只解析「能决定是否注入」的部分：@name / @description / @version /
   * @match / @include / @exclude / @run-at。@grant / @require 等运行期字段
   * 暂不支持——本实现只在页面主世界执行脚本正文，不提供 GM_* API。
   */

  const META_RE = /\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/i;

  function escapeRe(s) {
    return String(s).replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  }

  function normalizeRunAt(v) {
    const s = String(v || '').toLowerCase();
    if (s === 'document-start' || s === 'document-end' || s === 'document-idle') return s;
    return 'document-idle';
  }

  /** 解析脚本头部元数据；没有元数据块时用首行兜底命名。 */
  function parseMeta(source) {
    const src = String(source == null ? '' : source);
    const meta = {
      name: '', description: '', version: '',
      match: [], include: [], exclude: [],
      runAt: 'document-idle'
    };
    const m = META_RE.exec(src);
    if (!m) {
      const first = (src.split(/\r?\n/)[0] || '').replace(/^\/\/\s*/, '').trim();
      meta.name = (first || '未命名脚本').slice(0, 60);
      return meta;
    }
    m[1].split(/\r?\n/).forEach(function (line) {
      const mm = /^\s*\/\/\s*@([A-Za-z-]+)\s+(.*)$/.exec(line);
      if (!mm) return;
      const key = mm[1].toLowerCase();
      const val = mm[2].trim();
      if (key === 'name') meta.name = val.slice(0, 60);
      else if (key === 'description') meta.description = val.slice(0, 200);
      else if (key === 'version') meta.version = val.slice(0, 30);
      else if (key === 'match') meta.match.push(val);
      else if (key === 'include') meta.include.push(val);
      else if (key === 'exclude') meta.exclude.push(val);
      else if (key === 'run-at') meta.runAt = normalizeRunAt(val);
    });
    if (!meta.name) meta.name = '未命名脚本';
    return meta;
  }

  /** Chrome 风格的 @match 模式转正则；非法模式返回 null。 */
  function patternToRegExp(pattern) {
    const p = String(pattern || '').trim();
    if (!p) return null;
    if (p === '<all_urls>') return /^(https?|file|ftp):\/\/[\s\S]*$/i;
    const m = /^(\*|https?|file|ftp):\/\/([^/]*)\/(.*)$/i.exec(p);
    if (!m) return null;
    const scheme = m[1] === '*' ? 'https?' : m[1];
    const host = m[2];
    const path = m[3];
    let hostRe;
    if (host === '*') hostRe = '[^/]*';
    else if (host.slice(0, 2) === '*.') hostRe = '(?:[^/]*\\.)?' + escapeRe(host.slice(2));
    else hostRe = escapeRe(host);
    const pathRe = escapeRe(path).replace(/\\\*/g, '.*');
    return new RegExp('^' + scheme + '://' + hostRe + '/' + pathRe + '$', 'i');
  }

  /** @include 的通配（* 匹配任意字符）转正则。 */
  function globToRegExp(glob) {
    const s = String(glob == null ? '' : glob);
    return new RegExp('^' + s.split('*').map(escapeRe).join('.*') + '$', 'i');
  }

  function anyMatch(patterns, url, toRe) {
    for (let i = 0; i < patterns.length; i++) {
      const re = toRe(patterns[i]);
      if (re && re.test(url)) return true;
    }
    return false;
  }

  /**
   * 判断脚本是否应在该 URL 上运行。
   * 没有 @match / @include 的脚本默认不注入——宁可漏注入，也不要把脚本
   * 撒到所有页面上去。
   */
  function shouldRun(meta, url) {
    if (!meta || !url) return false;
    const u = String(url);
    if (!/^(https?|file):/i.test(u)) return false;
    if (meta.exclude && meta.exclude.length && anyMatch(meta.exclude, u, patternToRegExp)) return false;
    const hasMatch = meta.match && meta.match.length > 0;
    const hasInclude = meta.include && meta.include.length > 0;
    if (!hasMatch && !hasInclude) return false;
    if (hasMatch && anyMatch(meta.match, u, patternToRegExp)) return true;
    if (hasInclude && anyMatch(meta.include, u, globToRegExp)) return true;
    return false;
  }

  return {
    parseMeta: parseMeta,
    patternToRegExp: patternToRegExp,
    globToRegExp: globToRegExp,
    shouldRun: shouldRun,
    normalizeRunAt: normalizeRunAt
  };
});
