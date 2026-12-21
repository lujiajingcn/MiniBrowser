'use strict';

/**
 * 把本地文件挂到网页的文件输入框（主进程，CDP）。
 *
 * 【为什么不能用 guest 里的 DataTransfer 注入】
 * guest 脚本可以用 DataTransfer 造一个 File 再塞进 input，但网页自己的上传组件
 * （微博、知乎这类 Vue/React 实现的图片上传器）常常不认这种「假」文件：
 * input.files 会被组件立刻清空、也不出预览，最后什么也没传上去——
 * 这正是「用 DataTransfer 给 file input 赋值后 input.files 立即被清空」的原因。
 *
 * 浏览器自动化里真正可靠的做法是 DevTools 协议的 DOM.setFileInputFiles：
 * 它走的是和用户手动选文件一样的内核路径，网页的 change 事件照常触发，
 * 上传组件能正常收到文件。guest 里没有这个权限，所以必须由主进程用 CDP 完成。
 *
 * 渲染层负责定位「当前标签页的 guest」（它才知道哪个 webview 是活动的），
 * 主进程负责真正的赋值。
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, webContents, clipboard, nativeImage } = require('electron');

const DEBUGGER_PROTOCOL = '1.3';
const MAX_SELECTOR_LEN = 300;

/** 校验本地文件：必须是存在的普通文件。 */
function checkFile(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return { ok: false, error: '缺少要上传的文件路径' };
  if (!path.isAbsolute(p)) return { ok: false, error: '只接受本地文件的绝对路径' };
  let st = null;
  try { st = fs.statSync(p); } catch (_) { st = null; }
  if (!st || !st.isFile()) return { ok: false, error: '文件不存在或不可读：' + p };
  return { ok: true, path: p, size: st.size, name: path.basename(p) };
}

/**
 * 把文件挂到指定 CSS 选择器匹配到的 file input 上。
 * @param {{webContentsId?:number, selector?:string, path?:string}} payload
 * @returns {Promise<{ok:boolean, path?:string, name?:string, size?:number, note?:string, error?:string}>}
 */
async function uploadFileToInput(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const selector = String(p.selector || '').trim();
  if (!selector) return { ok: false, error: '缺少文件输入框的 CSS selector' };
  if (selector.length > MAX_SELECTOR_LEN) return { ok: false, error: 'selector 过长（上限 ' + MAX_SELECTOR_LEN + ' 字）' };
  const file = checkFile(p.path);
  if (!file.ok) return file;

  const id = parseInt(p.webContentsId, 10);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: '无法定位目标标签页' };
  const wc = webContents.fromId(id);
  if (!wc || wc.isDestroyed()) return { ok: false, error: '目标标签页已关闭' };

  const dbg = wc.debugger;
  const attached = !dbg.isAttached();
  try {
    if (attached) dbg.attach(DEBUGGER_PROTOCOL);
    const doc = await dbg.sendCommand('DOM.getDocument', { depth: 1, pierce: false });
    const rootId = doc && doc.root && doc.root.nodeId;
    if (!rootId) return { ok: false, error: '无法读取页面文档' };
    const hit = await dbg.sendCommand('DOM.querySelector', { nodeId: rootId, selector });
    const nodeId = hit && hit.nodeId;
    if (!nodeId) return { ok: false, error: '页面上找不到文件输入框：' + selector };
    await dbg.sendCommand('DOM.setFileInputFiles', { files: [file.path], nodeId });
    return {
      ok: true,
      path: file.path,
      name: file.name,
      size: file.size,
      selector: selector,
      note: '已把「' + file.name + '」挂到页面文件输入框'
    };
  } catch (e) {
    return { ok: false, error: '上传失败：' + String((e && e.message) || e).slice(0, 200) };
  } finally {
    if (attached) {
      try { dbg.detach(); } catch (_) { /* ignore */ }
    }
  }
}

/**
 * 把图片放进系统剪贴板，再在 guest 里模拟一次**真实的** Ctrl+V 粘贴。
 *
 * 【为什么要有这条路】
 * 有些站点的上传组件（微博就是典型）不接受程序化给 file input 赋值：
 * 组件读走文件后立刻把 input 清空并自行上传，或者干脆只认「用户手动选择」这一条路径。
 * 剪贴板粘贴走的是浏览器编辑命令的原生通道，等价于用户自己按了 Ctrl+V，
 * 页面的 paste 处理器能拿到真正的图片数据。
 *
 * 注意：会覆盖系统剪贴板内容（先 clear 再写图片，避免把旧文字一起粘进输入框）。
 * @param {{webContentsId?:number, path?:string}} payload
 */
async function pasteImageIntoPage(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const file = checkFile(p.path);
  if (!file.ok) return file;
  let img = null;
  try {
    img = nativeImage.createFromPath(file.path);
  } catch (_) {
    img = null;
  }
  if (!img || img.isEmpty()) return { ok: false, error: '图片无法读取：' + file.path };

  const id = parseInt(p.webContentsId, 10);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, error: '无法定位目标标签页' };
  const wc = webContents.fromId(id);
  if (!wc || wc.isDestroyed()) return { ok: false, error: '目标标签页已关闭' };

  try {
    clipboard.clear();
    clipboard.writeImage(img);
  } catch (e) {
    return { ok: false, error: '写入剪贴板失败：' + String((e && e.message) || e).slice(0, 120) };
  }

  const dbg = wc.debugger;
  const attached = !dbg.isAttached();
  try {
    if (attached) dbg.attach(DEBUGGER_PROTOCOL);
    // 真实按键事件（Ctrl+V）：页面收到的是浏览器原生 paste 事件，
    // 事件里带得到剪贴板里的图片数据（合成事件带不到）。
    await dbg.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: 2, key: 'Control', code: 'ControlLeft',
      windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17
    });
    await dbg.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: 2, key: 'v', code: 'KeyV',
      windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, text: 'v', unmodifiedText: 'v'
    });
    await dbg.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 2, key: 'v', code: 'KeyV',
      windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86
    });
    await dbg.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 0, key: 'Control', code: 'ControlLeft',
      windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17
    });
    return {
      ok: true,
      path: file.path,
      name: file.name,
      size: file.size,
      note: '已把「' + file.name + '」复制到剪贴板并在页面里粘贴了一次；'
        + '页面若支持粘贴上传，会自行开始上传（等几秒再看预览图）'
    };
  } catch (e) {
    return { ok: false, error: '粘贴失败：' + String((e && e.message) || e).slice(0, 200) };
  } finally {
    if (attached) {
      try { dbg.detach(); } catch (_) { /* ignore */ }
    }
  }
}

/** 主进程注册 IPC（智能体的 upload_file / paste_image 工具用）。 */
function setupAgentUpload() {
  ipcMain.handle('mb-agent-upload-file', (_e, payload) => uploadFileToInput(payload));
  ipcMain.handle('mb-agent-paste-image', (_e, payload) => pasteImageIntoPage(payload));
}

module.exports = {
  DEBUGGER_PROTOCOL,
  MAX_SELECTOR_LEN,
  checkFile,
  uploadFileToInput,
  pasteImageIntoPage,
  setupAgentUpload
};
