// A deployment can pin an MCP server's tools to "always ask" with `alwaysAsk`
// on its mcpServers entry (issue #47). Nothing a user does in the UI -- the
// prompt's "Always allow", the tools panel's override -- un-gates such a tool,
// because the shared autoApproveTools list would un-gate it for every user.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalFor, alwaysAskProblems } from '../server/config/approval.ts';
import { McpHub } from '../server/mcp.ts';

/* ---------- approvalFor, with a stub hub ---------- */

const pinnedHub = { alwaysAsks: (n) => n === 'srv__run', isReadOnly: (n) => n === 'srv__run' };

test('alwaysAsk wins over autoApproveTools, the mode, and a read-only hint', () => {
  for (const toolApproval of ['writes', 'all', 'off']) {
    assert.equal(approvalFor({ toolApproval, autoApproveTools: ['srv__run'] }, pinnedHub, 'srv__run'), 'ask', `mode ${toolApproval}`);
  }
});

test('alwaysAsk pins only the tools it names', () => {
  assert.equal(approvalFor({ toolApproval: 'off' }, pinnedHub, 'srv__other'), 'auto');
  assert.equal(approvalFor({ toolApproval: 'writes', autoApproveTools: ['srv__other'] }, pinnedHub, 'srv__other'), 'auto');
});

test('a malformed alwaysAsk is a problem, so the server stays off instead of connecting ungated', () => {
  assert.deepEqual(alwaysAskProblems('srv', {}), []);
  assert.deepEqual(alwaysAskProblems('srv', { alwaysAsk: ['run'] }), []);
  // A bare string would match by substring ("run".includes("r")): refused, not coerced.
  for (const alwaysAsk of ['run', [1], [''], {}]) {
    assert.match(alwaysAskProblems('srv', { alwaysAsk }).join(), /alwaysAsk must be a list of tool names/);
  }
});

/* ---------- end to end through the HTTP server ---------- */

const TOY = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'toy-mcp-server.mjs');

test('Reconnect also refuses a server with a malformed alwaysAsk, rather than connecting it ungated', async (t) => {
  const good = new McpHub({ toy: { command: process.execPath, args: [TOY], alwaysAsk: ['echo'] } });
  const bad = new McpHub({ toy: { command: process.execPath, args: [TOY], alwaysAsk: 'echo' } });
  t.after(async () => { await good.close(); await bad.close(); });
  assert.equal(await good.reload('toy'), true, 'a well-formed alwaysAsk connects');
  assert.equal(await bad.reload('toy'), false, 'a malformed one is refused');
  assert.deepEqual(bad.activeTools(), [], 'and none of its tools reach the model');
});

// Every turn calls toy__echo twice in a row (two rounds), then answers: so a
// second call in the same turn shows whether "Always" leaked into the turn.
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const { messages } = JSON.parse(body);
    const rounds = messages.filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = rounds >= 2
      ? { content: 'done' }
      : { tool_calls: [{ index: 0, id: `call_${Date.now()}_${rounds}`, type: 'function', function: { name: 'toy__echo', arguments: '{"text":"hi"}' } }] };
    res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
const port = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-always-ask-'));
process.env.TINYWEBUI_CONFIG = join(dir, 'config.json');
process.env.TINYWEBUI_MCP = join(dir, 'mcp.json');
process.env.TINYWEBUI_API_KEY = 'test-key';
process.env.TINYWEBUI_BASE_URL = `http://127.0.0.1:${port}/v1`;
process.env.TINYWEBUI_MODEL = 'fake-model';
process.env.TINYWEBUI_DB = join(dir, 'chats.db');
writeFileSync(process.env.TINYWEBUI_MCP, JSON.stringify({
  mcpServers: { toy: { command: process.execPath, args: [TOY], alwaysAsk: ['echo'] } }
}));

const { start } = await import('../server/server.ts');
const srv = await start({ port: 0, host: '127.0.0.1', config: { authMode: 'local' } });
const base = `http://127.0.0.1:${srv.address().port}`;

const post = (path, body) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});

/** Sends a message and reads its event stream, answering approvals with `decide`. */
async function converse(message, decide) {
  const res = await post('/api/chat', { message });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buf = '';
  let id;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (!line.startsWith('data:')) continue;
      const ev = JSON.parse(line.slice(5));
      events.push(ev);
      if (ev.type === 'chat') id = ev.id;
      if (ev.type === 'approval') {
        const r = await post(`/api/chats/${id}/approve`, { id: ev.id, decision: decide });
        assert.equal(r.status, 200);
      }
    }
  }
  return events;
}

const savedAuto = () => (existsSync(process.env.TINYWEBUI_CONFIG)
  ? JSON.parse(readFileSync(process.env.TINYWEBUI_CONFIG, 'utf8')).autoApproveTools || [] : []);

test.after(async () => { await srv.shutdown(); fake.close(); });

test('the MCP editor refuses an mcp.json with a malformed alwaysAsk', async () => {
  // Imported here, not at the top: config.ts reads TINYWEBUI_* as it loads.
  const { createConfigSource } = await import('../server/config/config.ts');
  const d = mkdtempSync(join(tmpdir(), 'tinywebui-always-ask-file-'));
  const source = createConfigSource({ configFile: join(d, 'tinywebui.config.json'), mcpFile: join(d, 'mcp.json') });
  assert.throws(() => source.saveMcpFile(JSON.stringify({ mcpServers: { ops: { url: 'http://h/mcp', alwaysAsk: 'run' } } })),
    /alwaysAsk must be a list of tool names/);
  assert.ok(!existsSync(join(d, 'mcp.json')), 'nothing written');
  source.saveMcpFile(JSON.stringify({ mcpServers: { ops: { url: 'http://h/mcp', alwaysAsk: ['run'] } } }));
  assert.deepEqual(source.loadMcpServers().ops.alwaysAsk, ['run']);
});

test('"Always allow" on a pinned tool allows that call only: not saved, and the next call asks', async () => {
  const events = await converse('echo twice', 'always');
  const asked = events.filter((e) => e.type === 'approval');
  assert.equal(asked.length, 2, 'the second call in the same turn asked too');
  assert.ok(asked.every((e) => e.alwaysAsk === true), 'the prompt is told the tool is pinned, so it can drop "Always"');
  assert.equal(events.filter((e) => e.type === 'tool_result' && e.result === 'hi').length, 2, 'both calls ran');
  assert.ok(!savedAuto().includes('toy__echo'), 'not added to the shared autoApproveTools');

  const again = await converse('echo twice', 'allow');
  assert.equal(again.filter((e) => e.type === 'approval').length, 2, 'a later turn still asks');
});

test('the tools panel shows a pinned tool as asking and refuses to change it', async () => {
  const tools = await (await fetch(`${base}/api/tools`)).json();
  const echo = tools.servers.find((s) => s.name === 'toy').tools.find((t) => t.name === 'toy__echo');
  assert.equal(echo.approval, 'ask');
  assert.equal(echo.alwaysAsk, true);

  const r = await post('/api/tools/approval', { name: 'toy__echo', policy: 'auto' });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /alwaysAsk/);
  assert.ok(!savedAuto().includes('toy__echo'));
});
