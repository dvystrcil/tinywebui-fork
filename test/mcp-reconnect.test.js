// A server that gains a tool after TinyWebUI connected must be able to hand
// it to the model without a restart, even where mcp.json is set in code (or
// mounted read-only) and so cannot be saved. Reconnecting a server is its own
// action: it re-opens the connection with the configuration already in
// memory and re-reads the tool list, and writes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpHub } from '../server/mcp.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

/**
 * A fixture whose `grep` tool exists only for sessions opened after
 * `addGrep()`, as a server redeployed with a new tool would offer it. `wait`
 * is a slow tool, so a call can be in flight across a reconnect.
 */
async function startWorkbench() {
  let hasGrep = false;
  let release = null;
  const fixture = await startMcpHttpServer({
    setup: (server, { calls }) => {
      server.registerTool('wait', { description: 'Waits until released.' }, async (extra) => {
        calls.push({ tool: 'wait', sessionId: extra.sessionId });
        await new Promise((r) => { release = r; });
        return { content: [{ type: 'text', text: 'waited' }] };
      });
      if (hasGrep) server.registerTool('grep', { description: 'Searches files.' }, async () => ({ content: [{ type: 'text', text: 'found' }] }));
    }
  });
  return Object.assign(fixture, {
    addGrep() { hasGrep = true; },
    started: () => fixture.calls.some((c) => c.tool === 'wait'),
    release: () => release?.()
  });
}

const ctx = { store: null, chatId: 'c', budget: 8000, unattended: false, askUser: null, userId: null };
const names = (tools) => tools.map((t) => t.function.name);

test('reconnecting a server picks up a tool it added since it connected', async (t) => {
  const fixture = await startWorkbench();
  const hub = new McpHub({ wb: { url: fixture.url } });
  await hub.connect();
  t.after(async () => { await hub.close(); await fixture.close(); });
  assert.ok(!names(hub.activeTools()).includes('wb__grep'));

  fixture.addGrep();
  assert.equal(await hub.reload('wb'), true);

  assert.deepEqual(names(hub.activeTools()), ['wb__grep', 'wb__wait', 'wb__whoami'], 'the model is offered the new tool, in sorted order');
  assert.equal(await hub.call('wb__grep', {}, ctx), 'found', 'and calling it is routed to the server');
  assert.equal(hub.inventory().servers[0].tools.length, 3);
});

test('a call in flight when the server is reconnected finishes on the old connection', async (t) => {
  const fixture = await startWorkbench();
  const hub = new McpHub({ wb: { url: fixture.url } });
  await hub.connect();
  t.after(async () => { await hub.close(); await fixture.close(); });

  const inFlight = hub.call('wb__wait', {}, ctx);
  while (!fixture.started()) await new Promise((r) => setTimeout(r, 5));
  fixture.addGrep();
  assert.equal(await hub.reload('wb'), true);
  assert.ok(names(hub.activeTools()).includes('wb__grep'));

  fixture.release();
  assert.equal(await inFlight, 'waited', 'the old connection stayed open until its call answered');
  assert.equal(hub.draining.size, 0, 'and was closed once it had');
});

test('a reconnect that cannot connect leaves the server and its tools as they were', async (t) => {
  const fixture = await startWorkbench();
  const hub = new McpHub({ wb: { url: fixture.url } });
  await hub.connect();
  t.after(async () => { await hub.close(); });
  const before = JSON.stringify(hub.tools);
  await fixture.close();

  await assert.rejects(hub.reload('wb'));
  assert.equal(JSON.stringify(hub.tools), before, 'nothing is torn down for a server that is unreachable');
});

test('the reconnect route works where mcp.json is set in code, and the next turn is offered the new tool', async (t) => {
  let lastBody = null;
  const fake = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      lastBody = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  const fakePort = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));
  const fixture = await startWorkbench();

  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-reconnect-'));
  process.env.TINYWEBUI_CONFIG = join(dir, 'config.json');
  process.env.TINYWEBUI_MCP = join(dir, 'mcp.json');
  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath: ':memory:',
    config: { authMode: 'local', apiKey: 'k', model: 'm', baseUrl: `http://127.0.0.1:${fakePort}/v1` },
    mcpServers: { wb: { url: fixture.url } }
  });
  t.after(async () => { await srv.shutdown(); await fixture.close(); fake.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const offered = async (message) => {
    await (await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })).text();
    return names(lastBody.tools || []);
  };

  assert.equal((await (await fetch(`${base}/api/mcp`)).json()).locked, true, 'mcp.json cannot be saved here');
  assert.ok(!(await offered('before')).includes('wb__grep'));

  fixture.addGrep();
  const res = await post('/api/mcp/servers/wb/reconnect', {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.servers.find((s) => s.name === 'wb').tools.map((x) => x.name), ['wb__grep', 'wb__wait', 'wb__whoami']);
  assert.ok((await offered('after')).includes('wb__grep'), 'the new tool is in the tool list handed to the model');
  assert.equal(existsSync(process.env.TINYWEBUI_MCP), false, 'nothing was written');

  assert.equal((await post('/api/mcp/servers/nope/reconnect', {})).status, 404);
});

test('a reconnect keeps the server\'s hiddenTools hidden, for tools it had and tools it added', async (t) => {
  const fixture = await startWorkbench();
  const hub = new McpHub({ wb: { url: fixture.url, hiddenTools: ['whoami', 'grep'] } });
  await hub.connect();
  t.after(async () => { await hub.close(); await fixture.close(); });
  assert.deepEqual(names(hub.activeTools()), ['wb__wait']);

  fixture.addGrep();
  assert.equal(await hub.reload('wb'), true);
  assert.deepEqual(names(hub.activeTools()), ['wb__wait'], 'hidden before the reconnect, hidden after it');
});
