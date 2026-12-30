(function () {
  'use strict';

  // 站点专属功能 · 管理面板（宿主侧）。
  //
  // 挂在「更多功能」面板的「站点功能」分区里，由 features-ui.js 调用
  // window.__mbSiteToolsRender(body) 渲染。
  //
  // 能做的事：
  //  - 看当前有哪些站点、每个站点有哪些功能
  //  - 添加 / 删除站点，编辑站点名与匹配地址
  //  - 添加 / 删除 / 编辑功能（勾选保存 / 注入脚本 / 注入样式）
  //  - 恢复被删掉的内置站点
  //
  // 保存一律交给主进程校验（site-tools.js），这里只负责收集表单。

  const ST = window.__mbSiteTools;
  const API = window.electronAPI;
  if (!ST || !API || typeof API.siteToolsSave !== 'function') return;

  const ROOT_ID = 'mb-st-panel-root';
  const STYLE_ID = 'mb-st-panel-style';
  const NL = String.fromCharCode(10);
  const CR = String.fromCharCode(13);

  let doc = { sites: [] };
  // view: { kind: 'list' } | { kind: 'site', idx, isNew } | { kind: 'feature', siteIdx, idx, isNew }
  let view = { kind: 'list' };
  let bodyEl = null;
  let wired = false;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function lines(s) {
    return String(s == null ? '' : s)
      .split(NL)
      .map(function (x) { return x.split(CR).join('').trim(); })
      .filter(Boolean);
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function toast(msg) { try { ST.toast(msg); } catch (_) { console.log('[mb-site-tools] ' + msg); } }

  function genId(prefix) {
    return prefix + '-' + Date.now().toString(36);
  }

  const TYPE_LABEL = {
    'pick-save': '勾选保存',
    'inject-script': '注入脚本',
    'inject-style': '注入样式'
  };

  function defaultConfig(type) {
    if (type === 'inject-script') return { code: '// 在匹配的页面主世界执行' + NL };
    if (type === 'inject-style') return { css: '/* 例如：.ad { display: none !important; } */' + NL };
    return {
      cardSelector: '',
      idField: 'id',
      label: '选中这一条',
      accent: '#0969da',
      toolbarTitle: '选中保存',
      saveLabel: '保存为 JSON',
      dirName: 'SiteClips',
      recordType: 'site-items',
      note: '',
      fields: [],
      nested: [],
      script: ''
    };
  }

  /* ---------------------------------------------------------------- 样式 */
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#' + ROOT_ID + ' .mb-st-sec{margin:10px 0 6px;font-size:12px;color:#57606a;font-weight:600}',
      '#' + ROOT_ID + ' .mb-st-site{border:1px solid #eaeef2;border-radius:8px;margin-bottom:8px;overflow:hidden}',
      '#' + ROOT_ID + ' .mb-st-site-head{display:flex;align-items:center;gap:6px;padding:7px 9px;background:#f6f8fa;border-bottom:1px solid #eaeef2}',
      '#' + ROOT_ID + ' .mb-st-site-head .mb-grow{flex:1 1 auto;min-width:0}',
      '#' + ROOT_ID + ' .mb-st-feat{display:flex;align-items:center;gap:6px;padding:6px 9px 6px 22px;border-bottom:1px solid #f0f2f4}',
      '#' + ROOT_ID + ' .mb-st-feat:last-child{border-bottom:0}',
      '#' + ROOT_ID + ' .mb-st-feat .mb-grow{flex:1 1 auto;min-width:0}',
      '#' + ROOT_ID + ' .mb-st-sub{font-size:11px;color:#8b949e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#' + ROOT_ID + ' .mb-st-frow{border:1px solid #eaeef2;border-radius:6px;padding:6px;margin-bottom:6px;background:#fbfcfd}',
      '#' + ROOT_ID + ' .mb-st-flist{margin-bottom:6px}',
      '#' + ROOT_ID + ' .mb-st-more{margin-top:6px;padding-top:6px;border-top:1px dashed #e0e4e8}',
      '#' + ROOT_ID + ' .mb-st-nested{border:1px solid #d0d7de;border-radius:6px;padding:7px;margin-bottom:8px;background:#f6f8fa}',
      '#' + ROOT_ID + ' input[type=text],#' + ROOT_ID + ' textarea,#' + ROOT_ID + ' select{border:1px solid #d0d7de;border-radius:6px;padding:4px 7px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none;min-width:0}',
      '#' + ROOT_ID + ' textarea{width:100%;font-family:ui-monospace,SFMono-Regular,Consolas,"Microsoft YaHei",monospace;line-height:1.55;resize:vertical}',
      '#' + ROOT_ID + ' input:focus,#' + ROOT_ID + ' textarea:focus,#' + ROOT_ID + ' select:focus{border-color:#0969da}',
      '#' + ROOT_ID + ' label.mb-st-chk{display:inline-flex;align-items:center;gap:3px;font-size:11px;color:#57606a}',
      '#' + ROOT_ID + ' .hidden{display:none}'
    ].join(NL);
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ---------------------------------------------------------------- 字段行 */
  function takeText(f) {
    return Array.isArray(f.take) ? f.take.join(' | ') : String(f.take == null ? 'text' : f.take);
  }

  function fieldRowHtml(f) {
    const c = f || {};
    const skip = Array.isArray(c.skip) ? c.skip.join(NL) : (c.skip || '');
    const exclude = Array.isArray(c.exclude) ? c.exclude.join(', ') : (c.exclude || '');
    const rw = c.rewrite || {};
    return '' +
      '<div class="mb-st-frow" data-kind="field">' +
      '<div class="mb-row">' +
      '<input type="text" data-f="key" placeholder="字段名" value="' + esc(c.key || '') + '" style="width:104px" />' +
      '<input type="text" data-f="label" placeholder="说明" value="' + esc(c.label || '') + '" style="width:84px" />' +
      '<input type="text" data-f="selector" placeholder="选择器（留空=卡片自身）" value="' + esc(c.selector || '') + '" style="flex:1 1 160px" />' +
      '<input type="text" data-f="take" placeholder="text / attr:href" value="' + esc(takeText(c)) + '" style="width:126px" />' +
      '<button class="mb-b" data-st="field-more">更多</button>' +
      '<button class="mb-b danger" data-st="field-del" title="删除字段">✕</button>' +
      '</div>' +
      '<div class="mb-st-more hidden">' +
      '<div class="mb-row">' +
      '<label class="mb-st-chk"><input type="checkbox" data-f="all"' + (c.all ? ' checked' : '') + ' />取全部</label>' +
      '<label class="mb-st-chk"><input type="checkbox" data-f="number"' + (c.number ? ' checked' : '') + ' />数字</label>' +
      '<label class="mb-st-chk"><input type="checkbox" data-f="url"' + (c.url ? ' checked' : '') + ' />绝对地址</label>' +
      '<label class="mb-st-chk"><input type="checkbox" data-f="imgAlt"' + (c.imgAlt ? ' checked' : '') + ' />表情转文字</label>' +
      '<label class="mb-st-chk"><input type="checkbox" data-f="oneLine"' + (c.oneLine ? ' checked' : '') + ' />折叠换行</label>' +
      '</div>' +
      '<div class="mb-row">' +
      '<input type="text" data-f="emptyNumber" placeholder="数字取不到时记（如 0）" value="' + esc(c.emptyNumber == null ? '' : c.emptyNumber) + '" style="width:150px" />' +
      '<input type="text" data-f="match" placeholder="只保留值匹配该正则的候选" value="' + esc(c.match || '') + '" style="flex:1 1 auto" />' +
      '</div>' +
      '<div class="mb-row">' +
      '<input type="text" data-f="regex" placeholder="从值里抽取（正则）" value="' + esc(c.regex || '') + '" style="flex:1 1 auto" />' +
      '<input type="text" data-f="group" placeholder="分组" value="' + esc(c.regex ? (c.group || 0) : '') + '" style="width:54px" />' +
      '<input type="text" data-f="json" placeholder="当 JSON 解析后取路径" value="' + esc(c.json || '') + '" style="flex:1 1 auto" />' +
      '</div>' +
      '<div class="mb-row">' +
      '<input type="text" data-f="closest" placeholder="取值前先向上找祖先（选择器）" value="' + esc(c.closest || '') + '" style="flex:1 1 auto" />' +
      '<input type="text" data-f="exclude" placeholder="丢弃：自身或祖先命中（逗号分隔）" value="' + esc(exclude) + '" style="flex:1 1 auto" />' +
      '<input type="text" data-f="skipNode" placeholder="丢弃：自身命中（选择器）" value="' + esc(c.skipNode || '') + '" style="flex:1 1 auto" />' +
      '</div>' +
      '<div class="mb-row"><textarea data-f="skip" rows="2" placeholder="丢弃：值命中正则，每行一条">' + esc(skip) + '</textarea></div>' +
      '<div class="mb-row"><input type="text" data-f="template" placeholder="模板（不取节点）：如 https://weibo.com/u/{author.uid}" value="' + esc(c.template || '') + '" style="flex:1 1 auto" /></div>' +
      '<div class="mb-row">' +
      '<input type="text" data-f="rewritePattern" placeholder="改写地址：正则" value="' + esc(rw.pattern || '') + '" style="flex:1 1 auto" />' +
      '<input type="text" data-f="rewriteReplace" placeholder="替换为（如 $1/large/$3）" value="' + esc(rw.replace || '') + '" style="flex:1 1 auto" />' +
      '<input type="text" data-f="keepRenderedAs" placeholder="改写前的值另存为" value="' + esc(c.keepRenderedAs || '') + '" style="width:140px" />' +
      '</div>' +
      '</div>' +
      '</div>';
  }

  function fieldsHtml(fields) {
    return (fields || []).map(fieldRowHtml).join('');
  }

  function readFieldRow(row) {
    function v(name) {
      const el = row.querySelector('[data-f="' + name + '"]');
      return el ? String(el.value || '').trim() : '';
    }
    function c(name) {
      const el = row.querySelector('[data-f="' + name + '"]');
      return !!(el && el.checked);
    }
    const f = { key: v('key'), label: v('label'), selector: v('selector') };
    const take = v('take');
    f.take = take.indexOf('|') >= 0
      ? take.split('|').map(function (s) { return s.trim(); }).filter(Boolean)
      : (take || 'text');
    if (c('all')) f.all = true;
    if (c('number')) f.number = true;
    if (c('url')) f.url = true;
    if (c('imgAlt')) f.imgAlt = true;
    if (c('oneLine')) f.oneLine = true;
    const en = v('emptyNumber');
    if (en !== '' && isFinite(Number(en))) f.emptyNumber = Number(en);
    if (v('match')) f.match = v('match');
    if (v('regex')) {
      f.regex = v('regex');
      const g = v('group');
      f.group = g === '' ? 0 : Number(g);
    }
    if (v('json')) f.json = v('json');
    if (v('closest')) f.closest = v('closest');
    if (v('exclude')) f.exclude = v('exclude').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (v('skipNode')) f.skipNode = v('skipNode');
    const skip = lines(v('skip'));
    if (skip.length) f.skip = skip;
    if (v('template')) f.template = v('template');
    if (v('rewritePattern')) {
      f.rewrite = { pattern: v('rewritePattern'), replace: v('rewriteReplace') };
    }
    if (v('keepRenderedAs')) f.keepRenderedAs = v('keepRenderedAs');
    return f;
  }

  function readFieldList(container) {
    const out = [];
    const rows = container.querySelectorAll(':scope > .mb-st-frow');
    for (let i = 0; i < rows.length; i++) {
      const f = readFieldRow(rows[i]);
      if (f.key) out.push(f);
    }
    return out;
  }

  /* ---------------------------------------------------------------- 视图 */
  function featureSummary(f) {
    const t = TYPE_LABEL[f.type] || f.type;
    if (f.type === 'pick-save') {
      const c = f.config || {};
      return t + ' · 卡片 ' + (c.cardSelector || '（未填）') + ' · ' + ((c.fields || []).length) + ' 个字段' +
        ((c.nested || []).length ? ' · ' + c.nested.length + ' 个嵌套块' : '') + ' → ' + (c.dirName || 'SiteClips');
    }
    if (f.type === 'inject-script') return t + ' · ' + ((f.config.code || '').length) + ' 字符';
    return t + ' · ' + ((f.config.css || '').length) + ' 字符';
  }

  function listHtml() {
    let html = '<h4>站点专属功能</h4>' +
      '<div class="mb-note">每个站点可以有多项功能。改动保存后立即生效；已经打开的页面需要刷新。</div>' +
      '<div class="mb-row">' +
      '<button class="mb-b primary" data-st="site-new">添加站点</button>' +
      '<button class="mb-b" data-st="reset-all">恢复内置站点</button>' +
      '</div>';
    if (!doc.sites.length) {
      html += '<div class="mb-empty">还没有任何站点</div>';
      return html;
    }
    doc.sites.forEach(function (s, si) {
      html += '<div class="mb-st-site">' +
        '<div class="mb-st-site-head">' +
        '<input type="checkbox" data-st="site-toggle" data-si="' + si + '"' + (s.enabled ? ' checked' : '') + ' title="启用/停用整个站点" />' +
        '<span class="mb-grow">' + esc(s.name) + (s.builtin ? ' <span class="mb-st-sub">内置</span>' : '') +
        '<div class="mb-st-sub">' + esc((s.match || []).join('  |  ')) + '</div></span>' +
        '<button class="mb-b" data-st="feat-new" data-si="' + si + '">加功能</button>' +
        '<button class="mb-b" data-st="site-edit" data-si="' + si + '">编辑</button>' +
        '<button class="mb-b danger" data-st="site-del" data-si="' + si + '">删除</button>' +
        '</div>';
      if (!s.features.length) {
        html += '<div class="mb-st-feat"><span class="mb-st-sub">这个站点还没有功能</span></div>';
      }
      s.features.forEach(function (f, fi) {
        html += '<div class="mb-st-feat">' +
          '<input type="checkbox" data-st="feat-toggle" data-si="' + si + '" data-fi="' + fi + '"' + (f.enabled ? ' checked' : '') + ' title="启用/停用" />' +
          '<span class="mb-grow">' + esc(f.name) + '<div class="mb-st-sub">' + esc(featureSummary(f)) + '</div></span>' +
          '<button class="mb-b" data-st="feat-edit" data-si="' + si + '" data-fi="' + fi + '">编辑</button>' +
          '<button class="mb-b danger" data-st="feat-del" data-si="' + si + '" data-fi="' + fi + '">删除</button>' +
          '</div>';
      });
      html += '</div>';
    });
    return html;
  }

  function siteEditorHtml() {
    const isNew = view.isNew;
    const s = isNew ? { id: genId('site'), name: '', match: [] } : doc.sites[view.idx];
    return '<h4>' + (isNew ? '添加站点' : '编辑站点') + '</h4>' +
      '<div class="mb-row"><span style="width:64px">名称</span>' +
      '<input type="text" data-s="name" value="' + esc(s.name) + '" placeholder="如：豆瓣" style="flex:1 1 auto" /></div>' +
      '<div class="mb-row"><span style="width:64px">id</span>' +
      '<input type="text" data-s="id" value="' + esc(s.id) + '"' + (isNew ? '' : ' readonly') + ' style="flex:1 1 auto" />' +
      '<span class="mb-st-sub">只能含字母数字下划线短横</span></div>' +
      '<div class="mb-st-sec">匹配地址（每行一条，@match 写法）</div>' +
      '<textarea data-s="match" rows="4" placeholder="https://www.example.com/question/*">' + esc((s.match || []).join(NL)) + '</textarea>' +
      '<div class="mb-note">支持 * 通配；留空则该站点不会在任何页面生效。</div>' +
      '<div class="mb-row" style="margin-top:8px">' +
      '<button class="mb-b primary" data-st="site-save">保存</button>' +
      '<button class="mb-b" data-st="back">取消</button>' +
      '</div>';
  }

  function featureEditorHtml() {
    const site = doc.sites[view.siteIdx];
    const isNew = view.isNew;
    const f = isNew
      ? { id: genId('feat'), type: 'pick-save', name: '', enabled: true, config: defaultConfig('pick-save') }
      : site.features[view.idx];
    const c = f.config || {};
    let html = '<h4>' + (isNew ? '添加功能' : '编辑功能') + ' · ' + esc(site.name) + '</h4>' +
      '<div class="mb-row"><span style="width:64px">名称</span>' +
      '<input type="text" data-g="name" value="' + esc(f.name) + '" placeholder="如：勾选回答保存为 JSON" style="flex:1 1 auto" /></div>' +
      '<div class="mb-row"><span style="width:64px">id</span>' +
      '<input type="text" data-g="id" value="' + esc(f.id) + '"' + (isNew ? '' : ' readonly') + ' style="flex:1 1 auto" /></div>' +
      '<div class="mb-row"><span style="width:64px">类型</span>' +
      '<select data-g="type"' + (isNew ? '' : ' disabled') + '>' +
      Object.keys(TYPE_LABEL).map(function (t) {
        return '<option value="' + t + '"' + (f.type === t ? ' selected' : '') + '>' + TYPE_LABEL[t] + '</option>';
      }).join('') +
      '</select>' +
      '<label class="mb-st-chk"><input type="checkbox" data-g="enabled"' + (f.enabled ? ' checked' : '') + ' />启用</label>' +
      '</div>';

    if (f.type === 'inject-script') {
      html += '<div class="mb-st-sec">脚本（在页面主世界执行，不提供 GM_* API）</div>' +
        '<textarea data-g="code" rows="16">' + esc(c.code || '') + '</textarea>';
    } else if (f.type === 'inject-style') {
      html += '<div class="mb-st-sec">样式（CSS）</div>' +
        '<textarea data-g="css" rows="16">' + esc(c.css || '') + '</textarea>';
    } else {
      html += '<div class="mb-st-sec">卡片与界面</div>' +
        '<div class="mb-row"><span style="width:76px">卡片选择器</span>' +
        '<input type="text" data-g="cardSelector" value="' + esc(c.cardSelector || '') + '" placeholder="如 article.woo-panel-main" style="flex:1 1 auto" /></div>' +
        '<div class="mb-row"><span style="width:76px">唯一 id 字段</span>' +
        '<input type="text" data-g="idField" value="' + esc(c.idField || '') + '" placeholder="如 id / answerId" style="width:120px" />' +
        '<span style="width:76px">勾选文案</span>' +
        '<input type="text" data-g="label" value="' + esc(c.label || '') + '" style="flex:1 1 auto" /></div>' +
        '<div class="mb-row"><span style="width:76px">工具栏标题</span>' +
        '<input type="text" data-g="toolbarTitle" value="' + esc(c.toolbarTitle || '') + '" style="flex:1 1 auto" />' +
        '<span style="width:56px">强调色</span>' +
        '<input type="text" data-g="accent" value="' + esc(c.accent || '') + '" style="width:92px" /></div>' +
        '<div class="mb-row"><span style="width:76px">按钮文字</span>' +
        '<input type="text" data-g="saveLabel" value="' + esc(c.saveLabel || '') + '" style="width:120px" />' +
        '<span style="width:76px">保存目录</span>' +
        '<input type="text" data-g="dirName" value="' + esc(c.dirName || '') + '" style="width:120px" />' +
        '<span style="width:56px">记录类型</span>' +
        '<input type="text" data-g="recordType" value="' + esc(c.recordType || '') + '" style="width:120px" /></div>' +
        '<div class="mb-row"><span style="width:76px">提示语</span>' +
        '<input type="text" data-g="note" value="' + esc(c.note || '') + '" style="flex:1 1 auto" /></div>' +
        '<div class="mb-st-sec">字段（按顺序提取；字段名支持 author.name 这种分组）</div>' +
        '<div class="mb-st-flist" data-scope="outer">' + fieldsHtml(c.fields) + '</div>' +
        '<div class="mb-row"><button class="mb-b" data-st="field-add" data-scope="outer">添加字段</button></div>' +
        '<div class="mb-st-sec">嵌套块（例如转发块；块内字段同样支持全部选项）</div>';
      (c.nested || []).forEach(function (b, bi) {
        html += '<div class="mb-st-nested" data-ni="' + bi + '">' +
          '<div class="mb-row">' +
          '<input type="text" data-n="key" placeholder="块字段名" value="' + esc(b.key || '') + '" style="width:104px" />' +
          '<input type="text" data-n="label" placeholder="说明" value="' + esc(b.label || '') + '" style="width:84px" />' +
          '<input type="text" data-n="selector" placeholder="块选择器" value="' + esc(b.selector || '') + '" style="flex:1 1 auto" />' +
          '<button class="mb-b danger" data-st="nested-del" data-ni="' + bi + '">删除块</button>' +
          '</div>' +
          '<div class="mb-st-flist" data-scope="nested:' + bi + '">' + fieldsHtml(b.fields) + '</div>' +
          '<div class="mb-row"><button class="mb-b" data-st="field-add" data-scope="nested:' + bi + '">添加字段</button></div>' +
          '</div>';
      });
      html += '<div class="mb-row"><button class="mb-b" data-st="nested-add">添加嵌套块</button></div>' +
        '<div class="mb-st-sec">高级提取脚本（可选；填了就完全以它为准，字段表单被忽略）</div>' +
        '<textarea data-g="script" rows="8" placeholder="function (card, ctx) { return { id: ..., text: ... }; }">' + esc(c.script || '') + '</textarea>';
    }

    html += '<div class="mb-row" style="margin-top:10px">' +
      '<button class="mb-b primary" data-st="feat-save">保存</button>' +
      '<button class="mb-b" data-st="back">取消</button>' +
      '</div>';
    return html;
  }

  function render() {
    if (!bodyEl) return;
    injectStyle();
    let html;
    if (view.kind === 'site') html = siteEditorHtml();
    else if (view.kind === 'feature') html = featureEditorHtml();
    else html = listHtml();
    bodyEl.innerHTML = '<div id="' + ROOT_ID + '">' + html + '</div>';
  }

  /* ---------------------------------------------------------------- 收集与保存 */
  function readSite() {
    const root = document.getElementById(ROOT_ID);
    function v(n) { const el = root.querySelector('[data-s="' + n + '"]'); return el ? String(el.value || '').trim() : ''; }
    const isNew = view.isNew;
    const base = isNew ? { features: [], enabled: true } : clone(doc.sites[view.idx]);
    base.name = v('name');
    base.id = v('id');
    base.match = lines(v('match'));
    return base;
  }

  function readFeature() {
    const root = document.getElementById(ROOT_ID);
    function v(n) { const el = root.querySelector('[data-g="' + n + '"]'); return el ? String(el.value || '').trim() : ''; }
    function c(n) { const el = root.querySelector('[data-g="' + n + '"]'); return !!(el && el.checked); }
    const isNew = view.isNew;
    const type = v('type') || 'pick-save';
    const f = isNew
      ? { id: v('id'), type: type, name: v('name'), enabled: c('enabled'), config: defaultConfig(type) }
      : clone(doc.sites[view.siteIdx].features[view.idx]);
    f.name = v('name');
    f.enabled = c('enabled');
    if (f.type === 'inject-script') {
      f.config = { code: v('code') };
    } else if (f.type === 'inject-style') {
      f.config = { css: v('css') };
    } else {
      const cfg = f.config || {};
      cfg.cardSelector = v('cardSelector');
      cfg.idField = v('idField');
      cfg.label = v('label');
      cfg.accent = v('accent');
      cfg.toolbarTitle = v('toolbarTitle');
      cfg.saveLabel = v('saveLabel');
      cfg.dirName = v('dirName');
      cfg.recordType = v('recordType');
      cfg.note = v('note');
      cfg.script = v('script');
      const outer = root.querySelector('.mb-st-flist[data-scope="outer"]');
      cfg.fields = outer ? readFieldList(outer) : [];
      const nested = [];
      root.querySelectorAll('.mb-st-nested').forEach(function (box) {
        function nv(n) { const el = box.querySelector('[data-n="' + n + '"]'); return el ? String(el.value || '').trim() : ''; }
        const list = box.querySelector('.mb-st-flist');
        const b = { key: nv('key'), label: nv('label'), selector: nv('selector'), fields: list ? readFieldList(list) : [] };
        if (b.key && b.selector) nested.push(b);
      });
      cfg.nested = nested;
      f.config = cfg;
    }
    return f;
  }

  async function persist(nextDoc, afterOk) {
    const r = await API.siteToolsSave(nextDoc);
    if (!r || !r.ok) {
      toast('保存失败：' + ((r && r.error) || '未知错误'));
      return false;
    }
    doc = r.doc || nextDoc;
    try { await ST.reload(); } catch (_) { /* 重新注入失败不影响已保存的配置 */ }
    afterOk();
    return true;
  }

  /* ---------------------------------------------------------------- 事件 */
  function fieldAdd(scope) {
    const root = document.getElementById(ROOT_ID);
    const list = root.querySelector('.mb-st-flist[data-scope="' + scope + '"]');
    if (!list) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = fieldRowHtml({ key: '', selector: '', take: 'text' });
    const row = tmp.firstChild;
    list.appendChild(row);
    const keyInput = row.querySelector('[data-f="key"]');
    if (keyInput) keyInput.focus();
  }

  async function onClick(e) {
    const t = e.target && e.target.closest ? e.target.closest('[data-st]') : null;
    if (!t) return;
    const root = document.getElementById(ROOT_ID);
    if (!root || !root.contains(t)) return;
    const act = t.getAttribute('data-st');
    const si = t.getAttribute('data-si');
    const fi = t.getAttribute('data-fi');

    if (act === 'back') { view = { kind: 'list' }; render(); return; }

    if (act === 'site-new') { view = { kind: 'site', idx: -1, isNew: true }; render(); return; }
    if (act === 'site-edit') { view = { kind: 'site', idx: Number(si), isNew: false }; render(); return; }
    if (act === 'site-toggle') {
      doc.sites[Number(si)].enabled = t.checked;
      await persist(clone(doc), function () { render(); });
      return;
    }
    if (act === 'site-del') {
      const s = doc.sites[Number(si)];
      if (!window.confirm('删除站点「' + s.name + '」及其全部功能？')) { render(); return; }
      const next = clone(doc);
      next.sites.splice(Number(si), 1);
      await persist(next, function () { view = { kind: 'list' }; render(); });
      return;
    }
    if (act === 'site-save') {
      const next = clone(doc);
      const site = readSite();
      if (view.isNew) next.sites.push(site);
      else next.sites[view.idx] = site;
      await persist(next, function () { view = { kind: 'list' }; render(); });
      return;
    }
    if (act === 'reset-all') {
      const r = await API.siteToolsReset('');
      if (!r || !r.ok) { toast('恢复失败：' + ((r && r.error) || '未知错误')); return; }
      doc = r.doc || doc;
      toast(r.added ? '已恢复 ' + r.added + ' 个内置站点' : '内置站点都在，没有需要恢复的');
      try { await ST.reload(); } catch (_) { /* ignore */ }
      render();
      return;
    }

    if (act === 'feat-new') { view = { kind: 'feature', siteIdx: Number(si), idx: -1, isNew: true }; render(); return; }
    if (act === 'feat-edit') { view = { kind: 'feature', siteIdx: Number(si), idx: Number(fi), isNew: false }; render(); return; }
    if (act === 'feat-toggle') {
      doc.sites[Number(si)].features[Number(fi)].enabled = t.checked;
      await persist(clone(doc), function () { render(); });
      return;
    }
    if (act === 'feat-del') {
      const f = doc.sites[Number(si)].features[Number(fi)];
      if (!window.confirm('删除功能「' + f.name + '」？')) { render(); return; }
      const next = clone(doc);
      next.sites[Number(si)].features.splice(Number(fi), 1);
      await persist(next, function () { view = { kind: 'list' }; render(); });
      return;
    }
    if (act === 'feat-save') {
      const next = clone(doc);
      const f = readFeature();
      if (view.isNew) next.sites[view.siteIdx].features.push(f);
      else next.sites[view.siteIdx].features[view.idx] = f;
      await persist(next, function () { view = { kind: 'list' }; render(); });
      return;
    }

    if (act === 'field-add') { fieldAdd(t.getAttribute('data-scope')); return; }
    if (act === 'field-del') {
      const row = t.closest('.mb-st-frow');
      if (row && row.parentNode) row.parentNode.removeChild(row);
      return;
    }
    if (act === 'field-more') {
      const row = t.closest('.mb-st-frow');
      if (!row) return;
      const more = row.querySelector('.mb-st-more');
      if (more) more.classList.toggle('hidden');
      return;
    }
    if (act === 'nested-add') {
      // 收集当前表单再重渲染，避免丢掉已经填好的内容。
      const draft = readFeature();
      doc.sites[view.siteIdx].features[view.isNew ? 0 : view.idx] = draft;
      if (view.isNew) {
        view.isNew = false;
        view.idx = 0;
        if (!doc.sites[view.siteIdx].features.length) doc.sites[view.siteIdx].features.push(draft);
      }
      (draft.config.nested = draft.config.nested || []).push({ key: '', label: '', selector: '', fields: [] });
      render();
      return;
    }
    if (act === 'nested-del') {
      const box = t.closest('.mb-st-nested');
      if (box && box.parentNode) box.parentNode.removeChild(box);
      return;
    }
  }

  function onChange(e) {
    const t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.getAttribute('data-g') !== 'type') return;
    // 新建功能时切换类型：保留已填的名称与 id，重渲染配置区。
    const root = document.getElementById(ROOT_ID);
    if (!root) return;
    const nameEl = root.querySelector('[data-g="name"]');
    const idEl = root.querySelector('[data-g="id"]');
    const type = t.value;
    const draft = { id: idEl ? idEl.value : genId('feat'), name: nameEl ? nameEl.value : '', type: type, enabled: true, config: defaultConfig(type) };
    const site = doc.sites[view.siteIdx];
    if (view.isNew) {
      site.features.push(draft);
      view.isNew = false;
      view.idx = site.features.length - 1;
    } else {
      site.features[view.idx] = draft;
    }
    render();
  }

  function wire() {
    if (wired) return;
    wired = true;
    document.addEventListener('click', function (e) {
      const root = document.getElementById(ROOT_ID);
      if (!root || !root.contains(e.target)) return;
      onClick(e).catch(function (err) { toast('操作失败：' + ((err && err.message) || String(err))); });
    });
    document.addEventListener('change', onChange);
  }

  window.__mbSiteToolsRender = function (body) {
    bodyEl = body;
    wire();
    const fresh = ST.getDoc();
    if (fresh && Array.isArray(fresh.sites)) doc = fresh;
    view = { kind: 'list' };
    render();
  };

})();
