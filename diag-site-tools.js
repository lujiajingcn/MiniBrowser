'use strict';
/**
 * 站点专属功能面板的诊断。
 *
 * 覆盖：
 *  1) 面板只属于当前标签页（切站点后旧面板收起）；
 *  2) 计数文案不出现 undefined；
 *  3) 保存后：卡片标成「已保存」、勾选被取消，且不会重复入库。
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const BR = String.fromCharCode(10);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const failures = [];
const report = [];
function say(line) {
  report.push(line);
  console.log(line);
}
function check(name, ok, extra) {
  say((ok ? '  OK  ' : '  FAIL ') + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
}
function flushReport() {
  try {
    fs.writeFileSync(path.join(ROOT, 'diag-site-tools-report.txt'), report.join(BR) + BR, 'utf8');
  } catch (_) { /* 写不出来就算了，终端里还有一份 */ }
}

// 所有面板的归属与文案
const JS_BARS = '(function(){var host=document.getElementById("mb-st-bars");if(!host)return[];var out=[];var bs=host.querySelectorAll(".mb-st-bar");for(var i=0;i<bs.length;i++){var c=bs[i].querySelector("[data-role=count]");out.push({fid:bs[i].getAttribute("data-fid"),hidden:bs[i].classList.contains("hidden"),count:c?c.textContent:""});}return out;})()';
// 卡片上的「已保存」标记与勾选状态
const JS_MARKS = '(function(){var out=[];var cs=document.querySelectorAll(".card");for(var i=0;i<cs.length;i++){var lab=cs[i].querySelector("[data-mb-st-pick-zhihu-answers]");var box=cs[i].querySelector("[data-mb-st-box-zhihu-answers]");var sp=lab?lab.querySelector("span"):null;out.push({id:cs[i].getAttribute("data-id"),label:sp?sp.textContent:"",checked:box?!!box.checked:null,disabled:box?!!box.disabled:null,done:lab?lab.className.indexOf("mb-st-done-zhihu-answers")>=0:false});}return out;})()';
const JS_SWITCH = 'window.activeTabId = ';
const JS_SWITCH_HOOK = '; if (typeof window.__mbOnTabActivated === "function") window.__mbOnTabActivated(window.activeTab());';
const JS_CLICK_ALL = '(function(){var b=document.querySelector("#mb-st-bar-zhihu-answers [data-act=all]");if(b){b.click();return true;}return false;})()';
const JS_CLICK_SAVE = '(function(){var b=document.querySelector("#mb-st-bar-zhihu-answers [data-act=save]");if(b){b.click();return true;}return false;})()';
const JS_TOAST = 'window.__lastToast || ""';
const JS_SAVED_COUNT = 'Object.keys(window.SAVED).length';
const JS_POS = '(function(){var h=document.getElementById("mb-st-bars");if(!h)return null;var b=h.querySelector(".mb-st-bar");return {left:h.style.left,top:h.style.top,right:h.style.right,bottom:h.style.bottom,compact:b?b.className.indexOf("compact")>=0:false};})()';

function visible(bars) {
  return bars.filter(function (b) { return !b.hidden; });
}
function findBar(bars, fid) {
  for (var i = 0; i < bars.length; i++) if (bars[i].fid === fid) return bars[i];
  return null;
}
function hasUndefined(bars) {
  for (var i = 0; i < bars.length; i++) {
    if (String(bars[i].count).indexOf('undefined') >= 0) return true;
  }
  return false;
}

async function main() {
  say(BR + '========== 站点专属功能面板 诊断 ==========');
  if (!app.isReady()) await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1200, height: 820,
    webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false, sandbox: false }
  });
  await win.loadFile(path.join(ROOT, 'diag-site-tools.page.html'));
  await wait(800);
  const js = (code) => win.webContents.executeJavaScript(code, true);

  const loaded = await js('typeof window.__mbSiteTools');
  check('站点工具运行时已加载', loaded === 'object', loaded);

  // 1) 初始停在知乎问题页：应只有知乎面板可见
  await wait(2200);
  let bars = await js(JS_BARS);
  let vis = visible(bars);
  const zhihu = findBar(bars, 'zhihu-answers');
  check('知乎页只显示知乎面板', vis.length === 1 && zhihu && !zhihu.hidden, vis.map(function (b) { return b.fid; }));
  check('知乎面板计数正确（5 条）', zhihu && String(zhihu.count).indexOf('5') >= 0, zhihu && zhihu.count);

  // 2) 切到微博页（不触发标签切换钩子，模拟钩子没调到的情况）：知乎面板必须收起
  await js(JS_SWITCH + '2;');
  await wait(2200);
  bars = await js(JS_BARS);
  vis = visible(bars);
  const zhihu2 = findBar(bars, 'zhihu-answers');
  const weibo = findBar(bars, 'weibo-posts');
  check('切到微博后知乎面板已收起', zhihu2 && zhihu2.hidden === true, zhihu2);
  check('切到微博后只显示微博面板', vis.length === 1 && weibo && !weibo.hidden, vis.map(function (b) { return b.fid; }));
  check('微博面板计数正确（6 条）', weibo && String(weibo.count).indexOf('6') >= 0, weibo && weibo.count);

  // 3) 切到另一个知乎问题页（同一功能、不同标签页）：计数按标签页独立
  await js(JS_SWITCH + '3' + JS_SWITCH_HOOK);
  await wait(2200);
  bars = await js(JS_BARS);
  vis = visible(bars);
  const zhihu3 = findBar(bars, 'zhihu-answers');
  const weibo3 = findBar(bars, 'weibo-posts');
  check('切到另一个知乎页后微博面板已收起', weibo3 && weibo3.hidden === true, weibo3);
  check('切到另一个知乎页后知乎面板可见', zhihu3 && zhihu3.hidden === false, zhihu3);
  check('同一功能在不同标签页计数独立（8 条）', zhihu3 && String(zhihu3.count).indexOf('8') >= 0, zhihu3 && zhihu3.count);

  // 4) 任何面板都不该出现 undefined
  check('面板文案没有 undefined', !hasUndefined(bars), bars);

  // 5) 页面里没有实例时点「全选本页」：不能显示 undefined，且要有提示
  await js(JS_SWITCH + '1' + JS_SWITCH_HOOK);
  await wait(2200);
  await js('window.FAKE_NO_INSTANCE = true;');
  await js(JS_CLICK_ALL);
  await wait(600);
  await js('window.FAKE_NO_INSTANCE = false;');
  bars = await js(JS_BARS);
  const toastMsg = await js(JS_TOAST);
  check('缺少页面实例时计数不显示 undefined', !hasUndefined(bars), bars);
  check('缺少页面实例时给出提示', String(toastMsg).length > 0, toastMsg);

  // 6) 勾选后保存：卡片应标成「已保存」并取消勾选
  await js(JS_SWITCH + '1' + JS_SWITCH_HOOK);
  await wait(2200);
  await js(JS_CLICK_ALL);
  await wait(2000);
  const pos = await js(JS_POS);
  check('面板挪到已勾选的复选框旁边', pos && pos.left && pos.right === 'auto' && pos.compact === true, pos);
  await js(JS_CLICK_SAVE);
  await wait(900);
  const marks = await js(JS_MARKS);
  const allMarked = marks.length === 3 && marks.every(function (m) {
    return m.label === '已保存' && m.checked === false && m.disabled === true && m.done === true;
  });
  check('保存后卡片标成「已保存」并取消勾选', allMarked, marks);
  bars = await js(JS_BARS);
  const zhihuAfter = findBar(bars, 'zhihu-answers');
  check('保存后面板计数回到已选 0', zhihuAfter && String(zhihuAfter.count).indexOf('已选 0') >= 0, zhihuAfter && zhihuAfter.count);

  // 7) 已保存的条目不能再被勾选，也不会重复入库
  await js(JS_CLICK_ALL);
  await wait(600);
  const marks2 = await js(JS_MARKS);
  const stillSaved = marks2.every(function (m) { return m.checked === false && m.disabled === true; });
  check('已保存的条目无法再被勾选', stillSaved, marks2);
  const savedCount = await js(JS_SAVED_COUNT);
  check('已保存条目没有重复入库', Number(savedCount) === 3, savedCount);

  // 8) 重新加载页面后，仍然能识别出「已保存」的条目
  await js('window.__mbSiteTools = {};'); // 模拟页面刷新：主世界重置
  await js('window.__mbOnGuestReady && window.__mbOnGuestReady(window.activeTab());');
  await wait(2600);
  const marks3 = await js(JS_MARKS);
  const stillSaved2 = marks3.length === 3 && marks3.every(function (m) {
    return m.label === '已保存' && m.checked === false;
  });
  check('页面重新加载后仍标记为已保存', stillSaved2, marks3);

  say(BR + '========== 结果 ==========');
  if (failures.length) {
    say('失败 ' + failures.length + ' 项：');
    failures.forEach(function (f) { say('  - ' + f); });
  } else {
    say('全部通过');
  }
  flushReport();
}

main().then(() => {
  try { app.exit(failures.length ? 1 : 0); } catch (_) { app.quit(); }
}).catch((e) => {
  say('诊断异常：' + String((e && e.stack) || e));
  flushReport();
  try { app.exit(2); } catch (_) { app.quit(); }
});
