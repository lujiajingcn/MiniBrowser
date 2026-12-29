(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AdblockCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 广告 / 跟踪拦截的规则内核（纯逻辑，不依赖 Electron / DOM，可在 Node 中单测）。
   *
   * 只处理「网络请求」这一类规则，刻意不支持元素隐藏（## / #@#）：
   * 元素隐藏要改页面 DOM，属于另一条链路，混进来会让本模块难以单测。
   *
   * 支持三种写法：
   *   1. hosts 风格：    0.0.0.0 ads.example.com
   *   2. 简化 EasyList： ||ads.example.com^（可带 $third-party 限定）
   *   3. 子串：          ads-banner（匹配 URL 任意位置）
   * 例外规则以 @@ 开头，优先级高于拦截规则。
   */

  const BUILTIN_LINES = [
    '||doubleclick.net^',
    '||googlesyndication.com^',
    '||googleadservices.com^',
    '||googletagservices.com^',
    '||adservice.google.com^',
    '||adnxs.com^',
    '||criteo.com^',
    '||criteo.net^',
    '||taboola.com^',
    '||outbrain.com^',
    '||adsrvr.org^',
    '||moatads.com^',
    '||scorecardresearch.com^',
    '||ads-twitter.com^',
    '||connect.facebook.net^',
    '||bat.bing.com^',
    '||mc.yandex.ru^',
    '||ads.linkedin.com^',
    '||hm.baidu.com^',
    '||pos.baidu.com^',
    '||cpro.baidustatic.com^',
    '||tanx.com^',
    '||alimama.com^',
    '||mmstat.com^',
    '||cnzz.com^',
    '||umeng.com^',
    '||umengcloud.com^',
    '||gdt.qq.com^',
    '||l.qq.com^',
    '||pgdt.gtimg.cn^'
  ];

  const SKIP_SCHEME_RE = /^(file|mb-view|devtools|chrome-extension|about|data|blob):/i;

  /** 取可注册域（近似）：用于判断第三方。IPv4 原样返回。 */
  function registrableDomain(host) {
    const h = String(host || '').toLowerCase().replace(/\.$/, '');
    if (!h) return '';
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
    const parts = h.split('.');
    if (parts.length <= 2) return h;
    const last2 = parts.slice(-2).join('.');
    const last3 = parts.slice(-3).join('.');
    if (/^(com|net|org|gov|edu|ac)\.(cn|jp|uk|kr|tw|hk|br|in)$/.test(last2)) return last3;
    return last2;
  }

  /** 解析一行规则；无法识别或属于元素隐藏规则时返回 null。 */
  function parseRuleLine(line) {
    let s = String(line == null ? '' : line).trim();
    if (!s) return null;
    if (s[0] === '!' || s[0] === '#') return null;
    if (s[0] === '[' && s[s.length - 1] === ']') return null;
    if (s.indexOf('##') >= 0 || s.indexOf('#@#') >= 0 || s.indexOf('#?#') >= 0) return null;

    let allow = false;
    if (s.slice(0, 2) === '@@') { allow = true; s = s.slice(2).trim(); }
    const commentAt = s.indexOf(' #');
    if (commentAt > 0) s = s.slice(0, commentAt).trim();

    let thirdPartyOnly = false;
    const optAt = s.indexOf('$');
    if (optAt >= 0) {
      const opts = s.slice(optAt + 1).toLowerCase().split(',');
      thirdPartyOnly = opts.indexOf('third-party') >= 0;
      s = s.slice(0, optAt).trim();
    }
    if (!s) return null;

    const hosts = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1?)\s+(\S+)$/.exec(s);
    if (hosts) {
      const host = hosts[1].toLowerCase().replace(/^\|\|/, '').replace(/\^.*$/, '');
      if (!host || host === 'localhost') return null;
      return { type: 'host', value: host, allow: allow, thirdPartyOnly: thirdPartyOnly };
    }

    const domain = /^\|\|([a-z0-9.-]+)\^?/i.exec(s);
    if (domain) {
      return { type: 'host', value: domain[1].toLowerCase(), allow: allow, thirdPartyOnly: thirdPartyOnly };
    }

    return { type: 'substr', value: s.toLowerCase(), allow: allow, thirdPartyOnly: thirdPartyOnly };
  }

  /** 解析整份规则文本，返回 { block: [], allow: [] }。 */
  function parseRules(text) {
    const out = { block: [], allow: [] };
    String(text == null ? '' : text).split(/\r?\n/).forEach(function (line) {
      const rule = parseRuleLine(line);
      if (!rule) return;
      (rule.allow ? out.allow : out.block).push(rule);
    });
    return out;
  }

  function toUrl(u) {
    try { return new URL(String(u || '')); } catch (_) { return null; }
  }

  function ruleMatches(rule, urlObj, initiatorHost) {
    if (rule.thirdPartyOnly) {
      if (!initiatorHost) return false;
      if (registrableDomain(urlObj.hostname) === registrableDomain(initiatorHost)) return false;
    }
    if (rule.type === 'host') {
      const h = urlObj.hostname.toLowerCase();
      return h === rule.value || h.slice(-(rule.value.length + 1)) === '.' + rule.value;
    }
    return urlObj.href.toLowerCase().indexOf(rule.value) >= 0;
  }

  /**
   * 判断一个请求是否应被拦截。
   * @param {string} url 请求地址
   * @param {{rules?:object, initiatorUrl?:string, resourceType?:string}} opts
   * @returns {boolean}
   */
  function shouldBlock(url, opts) {
    const o = opts || {};
    const u = toUrl(url);
    if (!u) return false;
    if (SKIP_SCHEME_RE.test(u.protocol)) return false;
    // 顶层导航永远不拦：拦掉主框架等于把用户锁在空白页。
    if (o.resourceType === 'mainFrame') return false;

    const rules = o.rules || { block: [], allow: [] };
    const init = toUrl(o.initiatorUrl);
    const initiatorHost = init ? init.hostname : '';

    const allow = rules.allow || [];
    for (let i = 0; i < allow.length; i++) {
      if (ruleMatches(allow[i], u, initiatorHost)) return false;
    }
    const block = rules.block || [];
    for (let j = 0; j < block.length; j++) {
      if (ruleMatches(block[j], u, initiatorHost)) return true;
    }
    return false;
  }

  function builtinRules() {
    return parseRules(BUILTIN_LINES.join('\n'));
  }

  return {
    BUILTIN_LINES: BUILTIN_LINES,
    parseRuleLine: parseRuleLine,
    parseRules: parseRules,
    shouldBlock: shouldBlock,
    builtinRules: builtinRules,
    registrableDomain: registrableDomain
  };
});
