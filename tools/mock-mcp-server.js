'use strict';

/**
 * 假 MCP server（stdio，newline-JSON），仅供 diag-agent-phase3.js 使用。
 * 提供两个工具：echo（回显）与 add（相加）。
 */

let buffer = '';
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += String(chunk);
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let msg;
    try { msg = JSON.parse(s); } catch (_) { continue; }
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0' }
      } });
    } else if (msg.method === 'notifications/initialized') {
      // 通知，无响应
    } else if (msg.method === 'tools/list') {
      // 分页返回：第一页给 echo + nextCursor，第二页给 add，供需游标拉取的客户端测试。
      const cursor = msg.params && msg.params.cursor;
      if (!cursor) {
        send({ jsonrpc: '2.0', id: msg.id, result: {
          tools: [
            { name: 'echo', description: '回显输入文本',
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: 'object', properties: { text: { type: 'string' } }, required: ['text']
              } }
          ],
          nextCursor: 'page-2'
        } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
          { name: 'add', description: '两数相加', inputSchema: {
            type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b']
          } }
        ] } });
      }
    } else if (msg.method === 'tools/call') {
      const args = (msg.params && msg.params.arguments) || {};
      const name = String((msg.params && msg.params.name) || '');
      let text = '';
      if (name === 'echo') text = String(args.text || '');
      else if (name === 'add') text = String((Number(args.a) || 0) + (Number(args.b) || 0));
      else text = '未知工具：' + name;
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } });
    } else if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } });
    }
  }
});
