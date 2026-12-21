'use strict';

/**
 * agent-search.js 的纯逻辑单测（无 Electron / 无网络 / 无真实浏览器）。
 *
 * 重点有三块：
 *  1) 引擎选择：中文查询必须把百度排在必应前面（必应对中文长查询会退化成
 *     单字字面匹配，这是「搜不到」的根因）；英文与视频各有自己的优先级。
 *  2) 注入 guest 的抽取脚本**真的能跑**：用最小假 DOM 把百度 / 360 / 必应 /
 *     必应视频 / DDG 的真实页面结构喂进去，验证抽出来的标题、链接、摘要都对。
 *  3) 归一化与格式化：脏数据、重复条目、非 http 链接都要被处理掉。
 *
 * 运行：node test-agent-search.js
 */

const assert = require('node:assert/strict');
const vm = require('node:vm');
const S = require('./agent-search.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('  FAIL ' + name);
    console.error('       ' + ((e && e.stack) || String(e)));
    process.exitCode = 1;
  }
}

// ---------- 最小假 DOM ----------

function parseSimple(part) {
  const m = { tag: null, id: null, cls: [], attrs: [] };
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g;
  let x;
  while ((x = re.exec(part))) {
    if (x[1]) m.tag = x[1].toLowerCase();
    else if (x[2]) m.id = x[2];
    else if (x[3]) m.cls.push(x[3]);
    else if (x[4]) m.attrs.push([x[4], x[5] == null ? null : x[5]]);
  }
  return m;
}

function matchSimple(node, p) {
  if (p.tag && String(node.tagName || '').toLowerCase() !== p.tag) return false;
  if (p.id && node.getAttribute('id') !== p.id) return false;
  for (const c of p.cls) {
    if (String(node.getAttribute('class') || '').split(/\s+/).indexOf(c) < 0) return false;
  }
  for (const kv of p.attrs) {
    const v = node.getAttribute(kv[0]);
    if (v == null) return false;
    if (kv[1] != null && v !== kv[1]) return false;
  }
  return true;
}

function matchesSelector(node, parts) {
  if (!matchSimple(node, parts[parts.length - 1])) return false;
  let idx = parts.length - 2;
  let cur = node.parentNode;
  while (idx >= 0) {
    let found = false;
    while (cur) {
      if (matchSimple(cur, parts[idx])) {
        found = true;
        cur = cur.parentNode;
        break;
      }
      cur = cur.parentNode;
    }
    if (!found) return false;
    idx--;
  }
  return true;
}

function makeEl(spec, parent) {
  const node = {
    tagName: String(spec.tag || 'div').toUpperCase(),
    _attrs: Object.assign({}, spec.attrs || {}),
    _text: spec.text == null ? '' : String(spec.text),
    childNodes: [],
    parentNode: parent || null
  };
  node.classList = String(node._attrs.class || '').split(/\s+/).filter(Boolean);
  node.getAttribute = (k) => (k in node._attrs ? node._attrs[k] : null);
  node.setAttribute = (k, v) => { node._attrs[k] = String(v); };
  node.hasAttribute = (k) => k in node._attrs;
  for (const c of spec.children || []) node.childNodes.push(makeEl(c, node));
  return node;
}

function addSelectors(node) {
  node.querySelectorAll = function (sel) {
    // 支持逗号分组（'.result, .web-result'），与真实 DOM 一致
    const groups = String(sel).split(',').map((g) => g.trim()).filter(Boolean);
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        for (const g of groups) {
          const parts = g.split(/\s+/).filter(Boolean).map(parseSimple);
          if (matchesSelector(c, parts)) { out.push(c); break; }
        }
        walk(c);
      }
    };
    walk(node);
    return out;
  };
  node.querySelector = function (sel) {
    const list = node.querySelectorAll(sel);
    return list.length ? list[0] : null;
  };
  node.textContent = getterText(node);
  node.innerText = getterText(node);
  for (const c of node.childNodes) addSelectors(c);
  return node;
}

function getterText(node) {
  let s = node._text || '';
  for (const c of node.childNodes) s += ' ' + getterText(c);
  return s.replace(/\s+/g, ' ').trim();
}

/** 建一个 document（带 title / body）与 location，跑 guest 抽取脚本。 */
function runGuest(engine, bodySpec, pageUrl) {
  const body = addSelectors(makeEl({ tag: 'body', children: bodySpec || [] }, null));
  const doc = {
    title: '测试页',
    body: body,
    readyState: 'complete',
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel)
  };
  const ctx = {
    document: doc,
    location: { href: pageUrl || 'https://example.com/' },
    URL: URL,
    JSON: JSON,
    console: console
  };
  const src = S.buildExtractScript(engine);
  const out = vm.runInNewContext(src, ctx, { timeout: 5000 });
  return JSON.parse(out);
}

// ---------- 引擎选择 ----------

test('hasChinese：识别中文查询', () => {
  assert.equal(S.hasChinese('毛大庆 房子质量'), true);
  assert.equal(S.hasChinese('vue reactivity'), false);
  assert.equal(S.hasChinese(''), false);
});

test('中文查询：百度排在必应前面（必应对中文长查询会退化成单字匹配）', () => {
  const ids = S.pickEngines('毛大庆 房子质量').map((e) => e.id);
  assert.equal(ids[0], 'baidu');
  assert.ok(ids.indexOf('baidu') < ids.indexOf('bing'), '百度必须在必应之前');
  assert.ok(ids.indexOf('so360') < ids.indexOf('bing'), '360 也应排在必应之前');
});

test('英文查询：必应排在最前', () => {
  const ids = S.pickEngines('vue reactivity guide').map((e) => e.id);
  assert.equal(ids[0], 'bing');
  assert.ok(ids.indexOf('bing') < ids.indexOf('baidu'));
});

test('视频检索：走必应视频垂类', () => {
  const ids = S.pickEngines('毛大庆 房子质量', 'video').map((e) => e.id);
  assert.equal(ids[0], 'bing-video');
});

test('buildUrl：各引擎拼出可用地址', () => {
  assert.ok(S.buildUrl('baidu', '测试').indexOf('https://www.baidu.com/s?wd=') === 0);
  assert.ok(S.buildUrl('so360', '测试').indexOf('https://www.so.com/s?q=') === 0);
  assert.ok(S.buildUrl('bing', '测试').indexOf('https://cn.bing.com/search?q=') === 0);
  assert.ok(S.buildUrl('bing-video', '测试').indexOf('https://cn.bing.com/videos/search?q=') === 0);
  assert.ok(S.buildUrl('不存在的引擎', '测试').indexOf('cn.bing.com') > 0, '未知引擎回落到必应');
  assert.ok(S.buildUrl('baidu', 'a b&c').indexOf('a%20b%26c') > 0, '关键词要转义');
});

// ---------- 抽取脚本：按各引擎真实页面结构 ----------

test('百度：抽标题 + 真实链接(mu) + 摘要 + 显示来源', () => {
  const out = runGuest('baidu', [
    {
      tag: 'div', attrs: { id: 'content_left' }, children: [
        {
          tag: 'div', attrs: { class: 'result c-container', mu: 'https://k.sina.com.cn/article_1.html' },
          children: [
            { tag: 'h3', children: [{ tag: 'a', attrs: { href: 'http://www.baidu.com/link?url=XYZ' }, text: '万科前副总捅破窗户纸' }] },
            { tag: 'div', attrs: { class: 'c-abstract' }, text: '2018年后新房，我劝你慎买' },
            { tag: 'span', attrs: { class: 'c-showurl' }, text: 'k.sina.com.cn' }
          ]
        },
        {
          tag: 'div', attrs: { class: 'result c-container' },
          children: [
            { tag: 'h3', children: [{ tag: 'a', attrs: { href: 'http://www.baidu.com/link?url=ABC' }, text: '第二条结果' }] },
            { tag: 'div', attrs: { class: 'c-abstract' }, text: '摘要二' }
          ]
        }
      ]
    }
  ], 'https://www.baidu.com/s?wd=x');
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].title, '万科前副总捅破窗户纸');
  assert.equal(out.results[0].url, 'https://k.sina.com.cn/article_1.html', '要优先用 mu 里的真实链接');
  assert.equal(out.results[0].snippet, '2018年后新房，我劝你慎买');
  assert.equal(out.results[0].displayUrl, 'k.sina.com.cn');
  assert.equal(out.results[1].title, '第二条结果');
});

test('百度：没有 mu 时退回跳转链接', () => {
  const out = runGuest('baidu', [
    {
      tag: 'div', attrs: { id: 'content_left' }, children: [
        {
          tag: 'div', attrs: { class: 'result c-container' },
          children: [
            { tag: 'h3', children: [{ tag: 'a', attrs: { href: 'http://www.baidu.com/link?url=ABC' }, text: '标题' }] },
            { tag: 'div', attrs: { class: 'c-abstract' }, text: '摘要' }
          ]
        }
      ]
    }
  ]);
  assert.equal(out.results.length, 1);
  assert.ok(out.results[0].url.indexOf('baidu.com/link?url=ABC') > 0);
});

test('百度：AI 直答卡片与相关搜索不算结果（它们没有 h3 标题）', () => {
  const out = runGuest('baidu', [
    {
      tag: 'div', attrs: { id: 'content_left' }, children: [
        {
          // AI 直答卡片：tpl=wenda_generate，没有 h3 a
          tag: 'div', attrs: { class: 'result-op c-container', tpl: 'wenda_generate', mu: 'http://nourl.ubs.baidu.com/279' },
          children: [
            { tag: 'div', attrs: { class: 'ai-entry' }, text: '毛大庆的核心观点是：2013到2016年建的房子质量最好' },
            { tag: 'a', attrs: { href: 'https://example.com/ai' }, text: '复制链接' }
          ]
        },
        {
          // 相关搜索：tpl=recommend_list，没有 h3 a
          tag: 'div', attrs: { class: 'result-op c-container', tpl: 'recommend_list', mu: 'http://28608.recommend_list.baidu.com' },
          children: [
            { tag: 'a', attrs: { href: 'https://www.baidu.com/s?wd=x' }, text: '大家还在搜 毛大庆女儿杜怡霖年龄多大了' }
          ]
        },
        {
          // 真结果
          tag: 'div', attrs: { class: 'result c-container', tpl: 'www_index', mu: 'https://news.example.com/real' },
          children: [
            { tag: 'h3', children: [{ tag: 'a', attrs: { href: 'http://www.baidu.com/link?url=Z' }, text: '真结果标题' }] },
            { tag: 'div', attrs: { class: 'c-abstract' }, text: '真结果摘要' }
          ]
        }
      ]
    }
  ]);
  assert.equal(out.results.length, 1, '只应保留真结果');
  assert.equal(out.results[0].title, '真结果标题');
  assert.equal(out.results[0].url, 'https://news.example.com/real');
});

test('360：优先取 a[data-mdurl] 的真实链接', () => {
  const out = runGuest('so360', [
    {
      tag: 'ul', children: [
        {
          tag: 'li', attrs: { class: 'res-list' }, children: [
            {
              tag: 'h3', attrs: { class: 'res-title' }, children: [
                {
                  tag: 'a',
                  attrs: {
                    href: 'https://www.so.com/link?m=XYZ',
                    'data-mdurl': 'https://k.sina.com.cn/article_7879849375.html'
                  },
                  text: '毛大庆对2018年后房屋质量有何担忧'
                }
              ]
            },
            { tag: 'span', attrs: { class: 'res-list-summary' }, text: '主要开发商以质量为核心竞争指标' }
          ]
        }
      ]
    }
  ], 'https://www.so.com/s?q=x');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].title, '毛大庆对2018年后房屋质量有何担忧');
  assert.equal(out.results[0].url, 'https://k.sina.com.cn/article_7879849375.html');
  assert.equal(out.results[0].snippet, '主要开发商以质量为核心竞争指标');
});

test('必应：抽 h2 a 的标题与直链 + b_caption 摘要', () => {
  const out = runGuest('bing', [
    {
      tag: 'ol', children: [
        {
          tag: 'li', attrs: { class: 'b_algo' }, children: [
            { tag: 'h2', children: [{ tag: 'a', attrs: { href: 'https://news.example.com/a' }, text: '某条新闻标题' }] },
            { tag: 'div', attrs: { class: 'b_caption' }, children: [{ tag: 'p', attrs: { class: 'b_lineclamp2' }, text: '这是摘要内容' }] },
            { tag: 'div', attrs: { class: 'b_attribution' }, children: [{ tag: 'cite', text: 'news.example.com' }] }
          ]
        }
      ]
    }
  ], 'https://cn.bing.com/search?q=x');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].title, '某条新闻标题');
  assert.equal(out.results[0].url, 'https://news.example.com/a');
  assert.equal(out.results[0].snippet, '这是摘要内容');
  assert.equal(out.results[0].displayUrl, 'news.example.com');
});

test('必应视频：从 aria-label 拆出标题与来源，链接指向视频页', () => {
  const out = runGuest('bing-video', [
    {
      tag: 'div', attrs: { class: 'mc_vtvc' }, children: [
        {
          tag: 'a',
          attrs: {
            class: 'mc_vtvc_link',
            href: 'https://www.douyin.com/video/7696308648234297546',
            'aria-label': '影视大全，汇聚全网影视剧来源: douyin.com · 时长: 1 分钟21 秒 · 上传时间: 4 个月之前'
          },
          text: ''
        }
      ]
    }
  ], 'https://cn.bing.com/videos/search?q=x');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].url, 'https://www.douyin.com/video/7696308648234297546');
  assert.equal(out.results[0].kind, 'video');
  assert.equal(out.results[0].title, '影视大全，汇聚全网影视剧');
  assert.equal(out.results[0].displayUrl, 'douyin.com');
});

test('DuckDuckGo：解开 /l/?uddg= 跳转拿真实地址', () => {
  const target = 'https://example.org/real/page';
  const out = runGuest('duckduckgo', [
    {
      tag: 'div', attrs: { class: 'result' }, children: [
        {
          tag: 'a',
          attrs: { class: 'result__a', href: 'https://duckduckgo.com/l/?uddg=' + encodeURIComponent(target) },
          text: 'DDG result'
        },
        { tag: 'a', attrs: { class: 'result__snippet' }, text: 'snippet text' }
      ]
    }
  ], 'https://duckduckgo.com/html/?q=x');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].url, target);
  assert.equal(out.results[0].title, 'DDG result');
});

test('抽取脚本：页面结构不认识时不产出假条目', () => {
  const out = runGuest('bing', [
    { tag: 'div', attrs: { class: 'something-else' }, text: '跟搜索无关的内容' }
  ]);
  assert.equal(out.results.length, 0);
});

// ---------- 归一化 ----------

test('normalizeResults：去重、剔脏、限长', () => {
  const list = [
    { title: '标题一', url: 'https://a.com/1', snippet: '摘要一' },
    { title: '标题一', url: 'https://a.com/1', snippet: '重复条目' },
    { title: '', url: '', snippet: '' },
    { title: '坏链接', url: 'javascript:alert(1)', snippet: '不该出现的链接' },
    { title: '', url: '', snippet: '只有摘要' },
    { title: '带标签', url: 'https://b.com/2', snippet: '<b>加粗</b>文本' }
  ];
  const out = S.normalizeResults(list, 'bing');
  // 留 3 条：重复条目被去重；「既没标题也没链接」的条目被丢掉；
  // 非 http 的链接被清空但条目本身保留（标题和摘要还有用）。
  assert.equal(out.length, 3);
  assert.equal(out[0].title, '标题一');
  assert.equal(out[1].title, '坏链接');
  assert.equal(out[1].url, '', '非 http 链接要被丢掉');
  assert.equal(out[2].snippet, '加粗文本', '摘要里的标签要清掉');
});

test('normalizeResults：条目数上限生效', () => {
  const list = [];
  for (let i = 0; i < 40; i++) list.push({ title: 't' + i, url: 'https://x.com/' + i, snippet: 's' + i });
  assert.equal(S.normalizeResults(list, 'bing').length, S.MAX_RESULTS);
});

test('normalizeResults：不是数组时返回空', () => {
  assert.deepEqual(S.normalizeResults(null, 'bing'), []);
  assert.deepEqual(S.normalizeResults(undefined, 'bing'), []);
});

// ---------- 格式化 ----------

test('formatResults：输出标题/链接/来源/摘要', () => {
  const text = S.formatResults({
    query: '毛大庆 房子质量',
    engine: 'baidu',
    engineLabel: '百度',
    results: [
      { title: '标题甲', url: 'https://a.com/1', displayUrl: 'a.com', snippet: '摘要甲' }
    ]
  });
  assert.ok(text.indexOf('搜索：毛大庆 房子质量') >= 0);
  assert.ok(text.indexOf('百度') >= 0);
  assert.ok(text.indexOf('1. 标题甲') >= 0);
  assert.ok(text.indexOf('链接：https://a.com/1') >= 0);
  assert.ok(text.indexOf('来源：a.com') >= 0);
  assert.ok(text.indexOf('摘要：摘要甲') >= 0);
});

test('formatResults：没有条目时返回空串', () => {
  assert.equal(S.formatResults({ query: 'x', results: [] }), '');
  assert.equal(S.formatResults(null), '');
});

test('cleanText：解实体 + 去标签 + 压空白', () => {
  assert.equal(S.cleanText('<b>加粗</b>&nbsp;文本'), '加粗 文本');
  assert.equal(S.cleanText('a &amp; b'), 'a & b');
  assert.equal(S.cleanText('  多个   空白  '), '多个 空白');
});

console.log('[agent-search] 通过 ' + passed + ' 项');
