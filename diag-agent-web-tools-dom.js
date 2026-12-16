'use strict';
/**
 * 回归诊断：网页端登录时「网页把工具块渲染成组件」导致工具调用丢失。
 *
 * 复现真实故障：网页端聊天页把模型的 markdown 代码块渲染成
 * 「语言标签 + 复制/下载按钮 + <pre><code>」组件，DOM 里已经没有原始围栏，
 * 主进程解析不到工具块 → 工具不执行 → 用户看到「保存页面内容失败」。
 *
 * 假页面（diag-agent-web-tools-dom.html）故意不发任何 chat 类请求，
 * 回复只能从 DOM 兜底通道拿，与真实站点「网络 hook 没抓到」的情况一致。
 *
 * 两种形态都覆盖：A 带语言标签（真实网页最常见）；B 连标签都没有（最坏情况）。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-web-tools-dom.js
 */
const { app, BrowserWindow } = require("electron");
const APP = "E:\\study_lujiajing\\WorkSpace_MiniBrowser\\MiniBrowser";
const { setupAgent } = require(APP + "\\agent-core");
setupAgent();
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const UD = path.join(os.tmpdir(), "mb-diag-agentwebtoolsdom-" + process.pid);
const OUT = path.join(os.tmpdir(), "mb-diag-agent-web-tools-dom.json");
const LOG = path.join(os.tmpdir(), "mb-diag-agent-web-tools-dom.log");
const HTML = fs.readFileSync(path.join(__dirname, "diag-agent-web-tools-dom.html"), "utf8");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try { fs.appendFileSync(LOG, msg + "\\n", "utf8"); } catch (_) { /* ignore */ }
}
function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  log("finish " + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}
log("script loaded " + new Date().toISOString());
setTimeout(() => finish({ timeout: true, fails: ["watchdog"] }), 600000);

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === "POST") {
        // POST 原样回显：假网页把 SSE 文本塞在请求体里发过来，
        // 网络 hook 抓到的是响应体，回显才能让它看到 SSE。
        let raw = "";
        req.on("data", (c) => { raw += c.toString("utf8"); });
        req.on("end", () => {
          res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
          res.end(raw);
        });
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(HTML);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  app.setPath("userData", UD);
  const { server, port } = await startServer();
  const base = "http://127.0.0.1:" + port;
  log("server " + base);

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
  win.webContents.on("console-message", (_e, level, message) => {
    if (level >= 2) log("renderer console: " + message);
  });
  await win.webContents.loadFile(APP + "\\index.html");
  await wait(2500);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const check = (name, ok, detail) => {
    out.cases.push({ name: name, ok: !!ok, detail: detail === undefined ? "" : String(detail).slice(0, 300) });
    if (!ok) out.fails.push(name);
  };

  await js(`(function(){
    const list = window.MBWebProviders.listProviders();
    const p = list.find(x=>x.id==="deepseek");
    p.url = ${JSON.stringify(base + "/chat.html")};
    p.guest.inputSelectors = ["textarea"];
    p.guest.answerSelectors = [".ds-markdown"];
    p.guest.domain = "127.0.0.1";
    return true;})()`);

  await js(`(function(){const s=document.querySelector("#sidebar-body .ag-mode-select");
    s.value="web"; s.dispatchEvent(new Event("change")); return true;})()`);
  await wait(700);

  const questions = ["请读一下当前页面", "请读一下当前页面（无标签）", "请读一下当前页面（延迟工具块）", "请读一下当前页面（动作标签）"];
  const results = [];
  for (const q of questions) {
    const qJson = JSON.stringify(q);
    await js(`(function(){const t=document.querySelector("#sidebar-body textarea.ag-input[placeholder^=提问]");
      const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
      setter.call(t, ${qJson});
      t.dispatchEvent(new Event("input",{bubbles:true})); return true;})()`);
    await wait(200);
    await js(`(function(){const b=document.querySelector("#sidebar-body .ag-send-btn"); if(b) b.click(); return true;})()`);

    let answer = "";
    let notes = "";
    for (let i = 0; i < 60; i++) {
      await wait(800);
      const snap = await js(`(function(){
        const msgs=[...document.querySelectorAll("#sidebar-body .ag-msg.assistant .ag-msg-body")];
        const last=msgs.length?msgs[msgs.length-1]:null;
        const notes=[...document.querySelectorAll("#sidebar-body .ag-note")].map(n=>n.textContent).join(" | ");
        return { answer: last ? last.textContent : "", notes: notes };})()`);
      answer = snap.answer || "";
      notes = snap.notes || "";
      if (answer.indexOf("最终回答") >= 0) break;
    }
    // 等面板真正空闲：捕获收尾（DOM 通道要等够长的静默期）之后才会落盘，
    // 面板还在思考时发下一个问题会被忽略掉。
    await wait(15000);
    log("step: q=" + q + " answer=" + JSON.stringify(answer) + " notes=" + JSON.stringify(notes));
    results.push({ q: q, answer: answer, notes: notes });
  }

  const a = results[0];
  check("带语言标签的渲染代码块：工具仍被执行，最终回答回到面板",
    a.answer.indexOf("最终回答：第2次发送") >= 0 && a.notes.indexOf("read_current_page") >= 0,
    JSON.stringify(a));
  check("带语言标签的渲染代码块：正文里没有网页按钮噪音",
    a.answer.indexOf("复制") < 0 && a.answer.indexOf("下载") < 0, JSON.stringify(a.answer));

  const b = results[1];
  check("无语言标签的渲染代码块：工具仍被执行，最终回答回到面板",
    b.answer.indexOf("最终回答：第4次发送") >= 0,
    JSON.stringify(b));

  const c = results[2];
  check("模型先说一句、隔几秒才吐工具块：工具仍被执行（不能提前收尾）",
    c.answer.indexOf("最终回答：第6次发送") >= 0,
    JSON.stringify(c));

  const d = results[3];
  check("网页端先回一句自带动作标签：不能当成最终回答，要等到真正的工具块",
    d.answer.indexOf("最终回答：第8次发送") >= 0,
    JSON.stringify(d));

  // DOM 通道要等够长的静默期才收尾（8 秒多），落盘发生在收尾之后，这里轮询等它。
  let sessFiles = [];
  for (let i = 0; i < 30; i++) {
    await wait(1000);
    const d2 = path.join(UD, "AgentSessions");
    sessFiles = fs.existsSync(d2) ? fs.readdirSync(d2).filter((f) => f.endsWith(".json")) : [];
    if (sessFiles.length) break;
  }
  try {
    const rect = await js(`(function(){const s=document.querySelector("#sidebar-body").getBoundingClientRect();
      return {x:Math.max(0,Math.floor(s.left)-4), y:Math.max(0,Math.floor(s.top)-4),
      width:Math.ceil(s.width)+8, height:Math.ceil(s.height)+8};})()`);
    const shot = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(os.tmpdir(), "mb-shot-web-tools-dom.png"), shot.toPNG());
  } catch (e) { log("截图失败: " + ((e && e.message) || e)); }

  const sessDir = path.join(UD, "AgentSessions");
  let sessBody = "";
  for (const f of sessFiles) {
    try {
      const body = fs.readFileSync(path.join(sessDir, f), "utf8");
      if (body.indexOf("最终回答") >= 0) { sessBody = body; break; }
      if (!sessBody) sessBody = body;
    } catch (e) { /* 忽略 */ }
  }
  check("网页端对话落盘到历史对话", sessFiles.length > 0, JSON.stringify(sessFiles));
  check("落盘内容含最终回答", sessBody.indexOf("最终回答") >= 0, sessBody.slice(0, 200));

  try { server.close(); } catch (_) { /* 忽略 */ }
  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ["fatal"] }));
