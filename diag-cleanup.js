'use strict';

/**
 * 一次性修复脚本：清理诊断脚本在【真实用户配置】里留下的痕迹。
 *
 * 背景：diag-features.js 早期版本没有隔离 userData（main.js 会用 appData/MiniBrowser
 * 覆盖 app.setPath），导致测试标签组与测试标签被写进真实配置。
 *
 * 默认只导出不动数据；加 --apply 才真正清理。清理前会把原值备份到 %TEMP%。
 * 用法：electron --disable-gpu --no-sandbox diag-cleanup.js [--apply]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APPLY = process.argv.includes('--apply');
const BACKUP = path.join(os.tmpdir(), 'mb-cleanup-backup.json');

const { app, BrowserWindow } = require('electron');
require('./main.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  try {
    await wait(4000);
    const isMain = (w) => (w.webContents.getURL() || '').indexOf('index.html') >= 0;
    const win = BrowserWindow.getAllWindows().find(isMain);
    if (!win) throw new Error('主窗口未创建');
    const js = (c) => win.webContents.executeJavaScript(c, true);
    win.webContents.on('console-message', function (a, b, c) {
      const msg = (a && a.message) ? a.message : (typeof b === 'string' ? b : String(c || ''));
      if (msg) console.log('[renderer] ' + msg);
    });

    const dump = await js('(function(){' +
      'var out={tabs:[],activeIndex:-1,feat:{}};' +
      'try{var d=JSON.parse(localStorage.getItem("mb_tabs")||"{}");out.tabs=d.tabs||[];out.activeIndex=d.activeIndex;}catch(e){}' +
      'for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf("mb_feat")===0)out.feat[k]=localStorage.getItem(k);}' +
      'return out;})()');

    console.log('=== 当前持久化的标签（' + dump.tabs.length + ' 个）===');
    dump.tabs.forEach(function (t, i) {
      console.log('  [' + i + '] ' + JSON.stringify(t.title || '') + '  ' + (t.url || ''));
    });
    console.log('=== 新增功能写入的 localStorage 键 ===');
    Object.keys(dump.feat).forEach(function (k) { console.log('  ' + k + ' = ' + dump.feat[k]); });

    fs.writeFileSync(BACKUP, JSON.stringify(dump, null, 2));
    console.log('备份已写入：' + BACKUP);

    if (!APPLY) {
      console.log('\n（只读模式：未做任何修改。确认无误后加 --apply 重跑）');
    } else {
      // 只删「确定是诊断产物」的东西：
      //  1) URL 指向诊断用的本地测试服务器（127.0.0.1）的标签；
      //  2) 标题为「新标签页」且地址为 about:blank 的空标签（休眠 + 会话保存的副作用）。
      const kill = await js('(function(){try{' +
        'var killIds=[];var kept=0;' +
        'try{t=tabs;}catch(e){return {error:"no tabs"};}' +
        'var act=null;try{act=activeTabId;}catch(e){}' +
        'var list=t.slice();' +
        'for(var i=0;i<list.length;i++){var x=list[i];' +
        '  var u=String(x.url||"");' +
        // 不能用正则：注入代码里的 // 会被当成行注释，整段脚本直接语法错误。
        '  var isLocal=(u.indexOf("http://127.0.0.1:")===0)||(u.indexOf("https://127.0.0.1:")===0);' +
        '  var isBlank=(u==="about:blank"||u==="")&&(String(x.title||"")==="新标签页"||!x.title);' +
        '  if(isLocal||isBlank){killIds.push(x.id);}else{kept++;}}' +
        'for(var j=0;j<killIds.length;j++){try{closeTab(killIds[j]);}catch(e){}}' +
        'return {killed:killIds.length,kept:kept};}catch(err){return {error:String(err&&err.stack||err)};}})()');
      console.log('关闭标签：' + JSON.stringify(kill));

      const feat = await js('(function(){var n=0;var ks=[];' +
        'for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);' +
        'if(k&&k.indexOf("mb_feat")===0){ks.push(k);localStorage.removeItem(k);n++;}}' +
        'return {removed:n,keys:ks};})()');
      console.log('删除测试键：' + JSON.stringify(feat));

      await wait(800);
      const after = await js('(function(){var out={tabs:[],feat:{}};' +
        'try{out.tabs=(JSON.parse(localStorage.getItem("mb_tabs")||"{}").tabs)||[];}catch(e){}' +
        'for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf("mb_feat")===0)out.feat[k]=1;}' +
        'return out;})()');
      console.log('=== 清理后 ===');
      console.log('  剩余标签 ' + after.tabs.length + ' 个：');
      after.tabs.forEach(function (t, i) { console.log('   [' + i + '] ' + JSON.stringify(t.title || '') + '  ' + (t.url || '')); });
      console.log('  剩余 mb_feat 键：' + JSON.stringify(Object.keys(after.feat)));
    }
  } catch (e) {
    console.error('清理脚本异常：', e && e.stack);
    process.exitCode = 1;
  }
  setTimeout(function () { try { app.quit(); } catch (_) { /* ignore */ } }, 600);
}).catch(function (e) { console.error(e && e.stack); process.exitCode = 1; });
