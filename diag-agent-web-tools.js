'use strict';
/**
 * 回归诊断：网页端登录模式下的「工具调用循环」——
 * 让网页端登录也能做 API Key 模式那套操作（读当前页 / 搜索 / 开标签 / 存收藏）。
 *
 * 用本地 HTTP 服务伪造一个网页版聊天页：
 *   第一轮收到问题 → 回复一个 minibrowser_tool 工具调用块（走 SSE 网络流，顺带验证 hook）
 *   第二轮收到工具结果回填 → 回复最终答案
 *
 * 第二题换成 DeepSeek 网页端现在的 SSE 格式（data: {"v":"片段"} 增量 + 状态事件收尾），
 * 并且故意让 DOM 渲染成另一段文字：最终答案必须来自网络 hook，一旦退回 DOM 兜底就会失败。
 *
 * 第三题走副作用工具（save_text_clip）：必须弹确认卡片，点「允许」后才执行 ——
 * 网页端这条链路上的审批等待和 API 模式不是同一套控制器，容易在这里炸。
 *
 * 第四 / 第五题复现「模型说已完成、其实一个写入工具都没跑」（用户遇到的假完成）：
 *   第四题始终谎报 → 面板必须先纠正，纠正无效必须明说文件没保存；
 *   第五题被纠正后改用 write_file → 必须弹确认卡片，文件真的落到工作区。
 * 第六题复现真实的「只追问、不保存」：模型只回「需要我把总结保存到工作区吗？」，
 *   既没声称完成也没调用工具 —— 面板同样必须主动纠正并落到真实 .md 文件。
 *   这三题会把工作区指到诊断自己的临时目录，不碰用户真实工作区。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-web-tools.js
 */
const { app, BrowserWindow } = require('electron');
const APP = "E:\\study_lujiajing\\WorkSpace_MiniBrowser\\MiniBrowser";
const { setupAgent } = require(APP + "\\agent-core");
setupAgent();
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const UD = path.join(os.tmpdir(), 'mb-diag-agentwebtools-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-web-tools.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-web-tools.log');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try { fs.appendFileSync(LOG, msg + '\n', 'utf8'); } catch (_) { /* ignore */ }
}
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  log('finish ' + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}
log('script loaded ' + new Date().toISOString());
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 600000);

// 伪造的聊天页：工具块用 String.fromCharCode 拼反引号，避免脚本里出现反引号字面量
const CHAT_PAGE = [
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>Mock Tool Chat</title></head>",
  "<body>",
  "  <div id=\"log\"></div>",
  "  <div class=\"composer\">",
  "    <textarea placeholder=\"给 DeepSeek 发消息\" style=\"width:600px;height:60px\"></textarea>",
  "    <button aria-label=\"发送\" onclick=\"send()\">发送</button>",
  "  </div>",
  "  <script>",
  "    var BT = String.fromCharCode(96, 96, 96);",
  "    var NL = String.fromCharCode(10);",
  "    var useNew = false;",
  "    var askedSave = false;",
  "    function send() {",
  "      var ta = document.querySelector(\"textarea\");",
  "      var q = ta.value;",
  "      ta.value = \"\";",
  "      if (q.indexOf(\"新格式\") >= 0) useNew = true;",
  "      var answer;",
  "      // 要保存文件的多种形态：始终谎报完成 / 被纠正后改用 write_file / 只追问不保存。",
  "      if (q.indexOf(\"工具：write_file\") >= 0) {",
  "        answer = askedSave ? \"最终回答（追问纠正）：已经用 write_file 存好了。\" : \"最终回答（已纠正）：已经用 write_file 存好了。\";",
  "      } else if (q.indexOf(\"先追问\") >= 0) {",
  "        if (q.indexOf(\"文件并没有保存到工作区\") >= 0) {",
  "          answer = BT + \"minibrowser_tool\" + NL +",
  "            JSON.stringify({ name: \"write_file\", arguments: { path: \"page_summary.md\", content: \"# 示例页面总结\\n\\n当前页面正文。\" } }) + NL + BT;",
  "        } else {",
  "          askedSave = true;",
  "          answer = \"需要我把这份总结保存到你的工作区里吗？\";",
  "        }",
  "      } else if (q.indexOf(\"保存为json文件\") >= 0) {",
  "        var stubborn = q.indexOf(\"始终谎报\") >= 0;",
  "        if (!stubborn && q.indexOf(\"文件并没有保存到工作区\") >= 0) {",
  "          answer = BT + \"minibrowser_tool\" + NL +",
  "            JSON.stringify({ name: \"write_file\", arguments: { path: \"page_summary.json\", content: \"{\\\"title\\\":\\\"示例页面\\\"}\" } }) + NL + BT;",
  "        } else {",
  "          answer = \"已完成总结页面存JSON\";",
  "        }",
  "      } else if (q.indexOf(\"工具：read_current_page\") >= 0 || q.indexOf(\"工具：save_text_clip\") >= 0) {",
  "        if (q.indexOf(\"save_text_clip\") >= 0) answer = \"最终回答（确认）：已经存好了。\";",
  "        else if (useNew) answer = \"最终回答（新格式）：我已经读到当前页了。\";",
  "        else answer = \"最终回答：我已经读到当前页了。\";",
  "      } else if (q.indexOf(\"存成收藏\") >= 0) {",
  "        answer = BT + \"minibrowser_tool\" + NL +",
  "          JSON.stringify({ name: \"save_text_clip\", arguments: { text: \"测试收藏内容\", title: \"示例\", url: \"https://example.com/\" } }) + NL + BT;",
  "      } else {",
  "        answer = BT + \"minibrowser_tool\" + NL +",
  "          JSON.stringify({ name: \"read_current_page\", arguments: {} }) + NL + BT;",
  "      }",
  "      var sse;",
  "      if (useNew) {",
  "        // 真实 DeepSeek 的形状：先一个回复快照（开头正文在 fragments 里），",
  "        // 再一个带 p/o 路径的 APPEND 片段，之后才是裸 {\"v\":...}，最后状态事件收尾。",
  "        var head = answer.charAt(0);",
  "        var rest = answer.slice(1);",
  "        sse = \"data: \" + JSON.stringify({ v: { response: { fragments: [{ id: 2, type: \"RESPONSE\", content: head }] } } }) + NL;",
  "        sse += \"data: \" + JSON.stringify({ p: \"response/fragments/-1/content\", o: \"APPEND\", v: rest.charAt(0) }) + NL;",
  "        for (var i = 1; i < rest.length; i++) {",
  "          sse += \"data: \" + JSON.stringify({ v: rest.charAt(i) }) + NL;",
  "        }",
  "        sse += \"data: \" + JSON.stringify({ p: \"response/status\", o: \"SET\", v: \"FINISHED\" }) + NL + NL;",
  "      } else {",
  "        sse = \"data: \" + JSON.stringify({ choices: [{ delta: { content: answer } }] }) + NL + NL",
  "          + \"data: [DONE]\" + NL + NL;",
  "      }",
  "      fetch(\"/api/v0/chat/completion\", { method: \"POST\", body: sse }).catch(function () {});",
  "      var box = document.createElement(\"div\");",
  "      box.className = \"ds-markdown\";",
  "      // 新格式场景下 DOM 故意写别的文字：最终答案必须来自网络 hook，退回 DOM 兜底就会失败。",
  "      box.textContent = useNew ? \"（DOM 兜底文本，不该被当成答案）\" : answer;",
  "      document.getElementById(\"log\").appendChild(box);",
  "    }",
  "  </script>",
  "</body></html>"
].join('\n');

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c.toString('utf8'); });
        req.on('end', () => {
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.end(raw);
        });
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(CHAT_PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  app.setPath('userData', UD);
  const { server, port } = await startServer();
  const base = 'http://127.0.0.1:' + port;
  log('server ' + base);

  const win = new BrowserWindow({
    width: 1280, height: 860, show: true,
    webPreferences: {
      webviewTag: true,
      preload: APP + "\\preload.js",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) log('renderer console: ' + message);
  });
  await win.webContents.loadFile(APP + "\\index.html");
  await wait(2500);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 300) });
    if (!ok) out.fails.push(name);
  };

  const pointJs = [
    "(function(){const list = window.MBWebProviders.listProviders();",
    "const p = list.find(x=>x.id==='deepseek');",
    "p.url = " + JSON.stringify(base + '/chat.html') + ";",
    "p.guest.inputSelectors = ['textarea'];",
    "p.guest.answerSelectors = ['.ds-markdown'];",
    "p.guest.domain = '127.0.0.1';",
    "return true;})()"
  ].join('');
  await js(pointJs);
  await js("(function(){const s=document.querySelector('#sidebar-body .ag-mode-select');s.value='web'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(700);

  const snapJs = "(function(){const msgs=[...document.querySelectorAll('#sidebar-body .ag-msg.assistant .ag-msg-body')];const last=msgs.length?msgs[msgs.length-1]:null;const notes=[...document.querySelectorAll('#sidebar-body .ag-note')].map(n=>n.textContent).join(' | ');return { answer: last ? last.textContent : '', notes: notes };})()";
  const clickJs = "(function(){const b=document.querySelector('#sidebar-body .ag-send-btn'); if(b) b.click(); return true;})()";
  const approveJs = "(function(){const b=document.querySelector('#sidebar-body .ag-approval .ag-btn.primary'); if(b && !b.disabled){ b.click(); return true; } return false;})()";

  // 上一题的回答一出现就返回了：面板可能还在收尾（streamingId 未清空），
  // 这时点发送会被 send() 直接丢弃 —— 必须先等它回到空闲（停止按钮重新隐藏）。
  const waitIdle = async (rounds) => {
    for (let i = 0; i < (rounds || 60); i++) {
      const idle = await js("(function(){const s=document.querySelector('#sidebar-body .ag-stop-btn');return !!s && s.classList.contains('hidden');})()");
      if (idle) return true;
      await wait(500);
    }
    return false;
  };

  const ask = async (question) => {
    await waitIdle();
    const fillJs = [
      "(function(){const t=document.querySelector('#sidebar-body textarea.ag-input[placeholder^=提问]');",
      "const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;",
      "setter.call(t," + JSON.stringify(question) + ");",
      "t.dispatchEvent(new Event('input',{bubbles:true})); return true;})()"
    ].join('');
    await js(fillJs);
    await wait(200);
    await js(clickJs);
  };

  const waitAnswer = async (marker, rounds) => {
    let a = '';
    let n = '';
    for (let i = 0; i < (rounds || 50); i++) {
      await wait(800);
      const snap = await js(snapJs);
      a = snap.answer || '';
      n = snap.notes || '';
      if (a.indexOf(marker) >= 0) break;
    }
    return { answer: a, notes: n };
  };

  // 回答渲染完才落盘；DOM 通道要等够长的静默期才收尾，落盘发生在收尾之后，
  // 这里轮询等会话文件出现（而不是固定等几秒）。
  const waitSession = async (marker) => {
    const sessDir = path.join(UD, 'AgentSessions');
    let files = [];
    let body = '';
    for (let i = 0; i < 60; i++) {
      files = fs.existsSync(sessDir) ? fs.readdirSync(sessDir).filter((f) => f.endsWith('.json')) : [];
      body = '';
      for (const f of files) {
        try {
          const b = fs.readFileSync(path.join(sessDir, f), 'utf8');
          if (b.indexOf(marker) >= 0) { body = b; break; }
          if (!body) body = b;
        } catch (e) { /* 忽略 */ }
      }
      if (files.length && body.indexOf(marker) >= 0) break;
      await wait(1000);
    }
    return { files: files, body: body };
  };

  const countTool = (s) => (String(s || '').split('read_current_page').length - 1);

  // 第一题：OpenAI 风格 SSE
  await ask('请读一下当前页面');
  const r1 = await waitAnswer('最终回答');
  log('step1: answer=' + JSON.stringify(r1.answer) + ' notes=' + JSON.stringify(r1.notes));
  check('网页端模型发起工具调用后，最终答案回到面板', r1.answer.indexOf('最终回答') >= 0, JSON.stringify(r1.answer));
  check('面板出现工具执行记录', r1.notes.indexOf('read_current_page') >= 0, JSON.stringify(r1.notes));

  const s1 = await waitSession('最终回答');
  check('网页端对话落盘到历史对话', s1.files.length > 0, JSON.stringify(s1.files));
  check('落盘内容含最终回答', s1.body.indexOf('最终回答') >= 0, s1.body.slice(0, 200));

  // 第二题：DeepSeek 新格式；DOM 故意渲染成别的文字，答案必须来自网络 hook
  await ask('请读一下当前页面（新格式）');
  const r2 = await waitAnswer('最终回答（新格式）', 80);
  log('step2: answer=' + JSON.stringify(r2.answer) + ' notes=' + JSON.stringify(r2.notes));
  check('DeepSeek 新格式：最终答案回到面板', r2.answer.indexOf('最终回答（新格式）') >= 0, JSON.stringify(r2.answer));
  check('DeepSeek 新格式：答案来自网络 hook，不是 DOM 兜底', r2.answer.indexOf('DOM 兜底文本') < 0, JSON.stringify(r2.answer));
  check('DeepSeek 新格式：工具确实被执行', countTool(r2.notes) > countTool(r1.notes),
    'before=' + countTool(r1.notes) + ' after=' + countTool(r2.notes));

  const s2 = await waitSession('最终回答（新格式）');
  check('新格式对话同样落盘', s2.body.indexOf('最终回答（新格式）') >= 0, s2.body.slice(0, 200));

  // 第三题：副作用工具必须弹确认卡片，点「允许」后才执行
  await ask('请把这段文字存成收藏');
  let approved = false;
  for (let i = 0; i < 40; i++) {
    await wait(500);
    approved = await js(approveJs);
    if (approved) break;
  }
  check('网页端副作用工具弹出确认卡片', !!approved, 'approved=' + approved);
  const r3 = await waitAnswer('最终回答（确认）', 80);
  log('step3: answer=' + JSON.stringify(r3.answer) + ' notes=' + JSON.stringify(r3.notes));
  check('确认后工具被执行', r3.notes.indexOf('save_text_clip') >= 0, JSON.stringify(r3.notes));
  check('确认后最终答案回到面板', r3.answer.indexOf('最终回答（确认）') >= 0, JSON.stringify(r3.answer));

  // 第四 / 第五题：模型说「已完成」却一个写入工具都没跑（用户遇到的「假完成」）。
  // 先把工作区指到诊断自己的临时目录，绝不能往用户真实工作区里写东西。
  const wsRoot = path.join(UD, 'AgentWorkspace');
  const setWs = await js("(async function(){const r = await window.electronAPI.agentConfigSet({ workspaceRoot: " + JSON.stringify(wsRoot) + " }); return r && r.ok ? 'ok' : JSON.stringify(r);})()");
  log('workspace set: ' + setWs + ' -> ' + wsRoot);
  const waitNote = async (marker, rounds) => {
    let a = '';
    let n = '';
    for (let i = 0; i < (rounds || 50); i++) {
      await wait(800);
      const snap = await js(snapJs);
      a = snap.answer || '';
      n = snap.notes || '';
      if (n.indexOf(marker) >= 0) break;
    }
    return { answer: a, notes: n };
  };

  // 第四题：始终谎报完成 —— 面板必须先纠正，纠正无效必须明说文件没保存
  await ask('总结当前页面内容，保存为json文件（始终谎报）');
  const r4 = await waitNote('文件并未保存到工作区', 150);
  log('step4: answer=' + JSON.stringify(r4.answer) + ' notes=' + JSON.stringify(r4.notes));
  check('谎报完成：面板先让它改用 write_file', r4.notes.indexOf('模型没有调用写入工具') >= 0, JSON.stringify(r4.notes));
  check('谎报完成：纠正无效时明说文件没保存', r4.notes.indexOf('本轮没有执行任何写入工具') >= 0, JSON.stringify(r4.notes));
  check('谎报完成：工作区里确实没有文件', !fs.existsSync(path.join(wsRoot, 'page_summary.json')), wsRoot);

  // 第五题：同样的谎报，但被纠正后老实输出 write_file —— 必须弹确认卡片，写完才允许说「已存好」
  await ask('总结当前页面内容，保存为json文件（可纠正）');
  let approved2 = false;
  for (let i = 0; i < 60; i++) {
    await wait(500);
    approved2 = await js(approveJs);
    if (approved2) break;
  }
  check('纠正后改用 write_file：弹出确认卡片', !!approved2, 'approved=' + approved2);
  const r5 = await waitAnswer('最终回答（已纠正）', 120);
  log('step5: answer=' + JSON.stringify(r5.answer) + ' notes=' + JSON.stringify(r5.notes));
  check('纠正后改用 write_file：最终答案回到面板', r5.answer.indexOf('最终回答（已纠正）') >= 0, JSON.stringify(r5.answer));
  check('纠正后改用 write_file：文件真的写进工作区', fs.existsSync(path.join(wsRoot, 'page_summary.json')), wsRoot);

  // 第六题：只追问「需要我把总结保存到你的工作区里吗？」、一个工具都没调用。
  // 不能因为模型没有声称「已完成」就跳过纠正；必须让它改用 write_file 并真正落盘。
  await ask('总结当前页面内容，保存为markdown文档（先追问）');
  let approved3 = false;
  for (let i = 0; i < 60; i++) {
    await wait(500);
    approved3 = await js(approveJs);
    if (approved3) break;
  }
  check('只追问不保存：面板主动纠正并弹出确认卡片', !!approved3, 'approved=' + approved3);
  const r6 = await waitAnswer('最终回答（追问纠正）', 120);
  log('step6: answer=' + JSON.stringify(r6.answer) + ' notes=' + JSON.stringify(r6.notes));
  check('只追问不保存：最终答案回到面板', r6.answer.indexOf('最终回答（追问纠正）') >= 0, JSON.stringify(r6.answer));
  check('只追问不保存：面板记录「只追问、未执行保存」已纠正',
    r6.notes.indexOf('只追问、未执行保存') >= 0, JSON.stringify(r6.notes));
  const mdPath = path.join(wsRoot, 'page_summary.md');
  check('只追问不保存：markdown 文件真的写进工作区', fs.existsSync(mdPath), wsRoot);
  check('只追问不保存：写入的是正确内容', fs.existsSync(mdPath) && fs.readFileSync(mdPath, 'utf8').indexOf('示例页面总结') >= 0,
    fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8').slice(0, 120) : 'missing');

  // 留一张侧边栏截图：工具记录 + 最终回答
  try {
    const rect = await js("(function(){const s=document.querySelector('#sidebar-body').getBoundingClientRect();return {x:Math.max(0,Math.floor(s.left)-4), y:Math.max(0,Math.floor(s.top)-4),width:Math.ceil(s.width)+8, height:Math.ceil(s.height)+8};})()");
    const shot = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(os.tmpdir(), 'mb-shot-web-tools.png'), shot.toPNG());
  } catch (e) { log('截图失败: ' + ((e && e.message) || e)); }

  try { server.close(); } catch (_) { /* 忽略 */ }
  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
