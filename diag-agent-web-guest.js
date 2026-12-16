/**
 * 浏览器侧片段：诊断脚本把它注入渲染层，直接在 guest 页面里跑
 * agent-web-providers.js 的注入脚本（发送 / 读回答），用于定位是哪一步没生效。
 * 由 diag-agent-web-chat.js 读取后替换 __URL__ 再执行。
 */
(async function () {
  const P = window.MBWebProviders;
  const url = __URL__;
  const wv = document.createElement('webview');
  wv.className = 'webview';
  wv.style.cssText = 'position:absolute;left:-10000px;top:0;width:1200px;height:900px;opacity:0;';
  document.body.appendChild(wv);
  await new Promise(function (res, rej) {
    wv.addEventListener('did-finish-load', res);
    wv.addEventListener('did-fail-load', function (e, c, d) { rej(new Error('load fail ' + c + ' ' + d)); });
    wv.src = url;
  });
  const sendRes = await wv.executeJavaScript(P.buildSendScript('deepseek', '直接调用'), true);
  await new Promise(function (r) { setTimeout(r, 800); });
  const readRes = await wv.executeJavaScript(P.buildReadScript('deepseek', '直接调用'), true);
  const dump = await wv.executeJavaScript(
    '(function(){var ta=document.querySelector(\'textarea\');' +
    'return JSON.stringify({ta: ta?ta.value:null, boxes: document.querySelectorAll(\'.ds-markdown\').length,' +
    'body:(document.body.innerText||\'\').slice(0,200)});})()', true);
  try { wv.parentNode.removeChild(wv); } catch (e) {}
  return { sendRes: sendRes, readRes: readRes, dump: dump };
})()