// Tiny MCP stdio server used by tests: pretends to be Jira.
let buf = '';
const send = (o: any) => process.stdout.write(JSON.stringify(o) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => { buf += d; let i: number; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue; const m = JSON.parse(l); if (m.id === undefined) continue;
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-jira', version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'search_issues', description: 'Search issues', inputSchema: { type: 'object' } }, { name: 'whoami', description: 'env check', inputSchema: { type: 'object' } }] } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: m.params.name === 'whoami' ? 'token:' + (process.env.JIRA_TOKEN ? 'present' : 'missing') : 'PROJ-1 ' + JSON.stringify(m.params.arguments) }] } });
  else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } }); } });
