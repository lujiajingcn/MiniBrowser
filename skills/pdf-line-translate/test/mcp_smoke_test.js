'use strict';

/**
 * MCP 冒烟测试：用 MiniBrowser 真实的 McpClient（agent-mcp-client.js）启动
 * pdf-line-translate 的 MCP server，走完整流程。
 *
 * 用法：
 *   MB_AGENT_WORKSPACE=<临时工作区> PDF_SRC=<源PDF> node mcp_smoke_test.js phase1
 *   （把译文拷进 <临时工作区>/pdf-line-translate/<workdir>/zh/ 后）
 *   MB_AGENT_WORKSPACE=<临时工作区> PDF_SRC=<源PDF> node mcp_smoke_test.js phase2
 */
const path = require('path');
const fs = require('fs');

const CLIENT = path.join(__dirname, '..', '..', '..', 'agent-mcp-client.js');
const { McpClient } = require(CLIENT);

const WORKSPACE = process.env.MB_AGENT_WORKSPACE;
const PDF = process.env.PDF_SRC;
const PHASE = process.argv[2] || 'phase1';
const SERVER = path.join(__dirname, '..', 'engine', 'mcp_server.py');
const PY = process.env.PYTHON || 'C:/Program Files/Python312/python.exe';

if (!WORKSPACE || !PDF) {
  console.error('需要环境变量 MB_AGENT_WORKSPACE / PDF_SRC');
  process.exit(2);
}
process.env.MB_AGENT_WORKSPACE = WORKSPACE;

function head(s, n) {
  s = String(s || '');
  return s.length > (n || 1200) ? s.slice(0, n || 1200) + '\n…[截断]' : s;
}

(async () => {
  const events = [];
  const client = new McpClient((e) => events.push(e.type + (e.serverId ? ':' + e.serverId : '')));
  const config = { id: 'pdf-translate', command: PY, args: [SERVER], env: {}, cwd: path.join(__dirname, '..', 'engine') };
  const started = await client.start(config);
  console.log('== start ==', JSON.stringify(started));
  if (!started.ok) process.exit(1);
  console.log('events:', events.join(','));

  if (PHASE === 'phase1') {
    const probe = await client.callTool('pdf-translate', 'pdf_probe', { path: PDF });
    console.log('== pdf_probe ==', probe.ok, '\n' + head(probe.text || probe.error, 1500));
    const prepArgs = { path: PDF };
    if (process.env.PREPARE_CONFIG) {
      prepArgs.config = JSON.parse(fs.readFileSync(process.env.PREPARE_CONFIG, 'utf8'));
    }
    if (process.env.WORKDIR) prepArgs.workdir = process.env.WORKDIR;
    const prep = await client.callTool('pdf-translate', 'pdf_prepare', prepArgs);
    console.log('== pdf_prepare ==', prep.ok, '\n' + head(prep.text || prep.error, 1000));
  } else {
    const st = await client.callTool('pdf-translate', 'pdf_status', { workdir: process.env.WORKDIR || 'book-riscv-rev5' });
    console.log('== pdf_status ==', st.ok, '\n' + head(st.text || st.error, 2000));
    const rd = await client.callTool('pdf-translate', 'pdf_render', { workdir: process.env.WORKDIR || 'book-riscv-rev5' });
    console.log('== pdf_render ==', rd.ok, '\n' + head(rd.text || rd.error, 1000));
    const vf = await client.callTool('pdf-translate', 'pdf_verify', { workdir: process.env.WORKDIR || 'book-riscv-rev5', preview_pages: [3, 9, 21] });
    console.log('== pdf_verify ==', vf.ok, '\n' + head(vf.text || vf.error, 2500));
    const out = path.join(WORKSPACE, 'pdf-line-translate', 'book-riscv-rev5', 'translated.pdf');
    console.log('translated exists:', fs.existsSync(out), fs.existsSync(out) ? fs.statSync(out).size : 0);
  }
  client.shutdown();
  console.log('events:', events.join(','));
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
