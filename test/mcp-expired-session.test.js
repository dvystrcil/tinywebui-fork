// The MCP spec has a server answer 404 for a session it no longer knows.
// Some answer 400 with a JSON-RPC error that says so instead. Such a call
// never ran, so it is sent again on a new session, whatever the tool does.
// Any other 400 must not be: the server may have looked at the call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { McpHub } from '../server/mcp.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

const rpc400 = (message, code = -32000) => (request) => ({
  status: 400, body: { jsonrpc: '2.0', error: { code, message }, id: request?.id ?? null }
});
const forgotten = (id, request) => rpc400(`Invalid or expired session ID: ${id}`)(request);
const ctx = { store: null, chatId: 'c', budget: 8000, unattended: false, askUser: null, userId: 'ada' };

/** A server with one tool that is not idempotent (`write`), answering a forgotten session with 400. */
async function hubOn(t, { spec = {}, annotations = {}, rejects } = {}) {
  const start = (port, hints) => startMcpHttpServer({
    port, rejects, forgotten,
    setup: (server, { calls }) => server.registerTool('write', { description: 'Writes.', annotations: hints }, async () => {
      calls.push({ tool: 'write' });
      return { content: [{ type: 'text', text: 'written' }] };
    })
  });
  const s = { fixture: await start(0, annotations) };
  s.hub = new McpHub({ fx: { url: s.fixture.url, ...spec } }, { principal: (id) => `user:${id}` });
  await s.hub.connect();
  t.after(async () => { await s.hub.close(); await s.fixture.close(); });
  s.sent = (method) => s.fixture.requests.filter((r) => r.method === method).length;
  s.ran = () => s.fixture.calls.filter((c) => c.tool === 'write').length;
  /** A redeploy the hub has not noticed: the next request goes out on the old session. */
  s.restart = async (hints = annotations) => {
    const { port } = new URL(s.fixture.url);
    await s.fixture.close();
    s.fixture = await start(Number(port), hints);
    await new Promise((r) => setTimeout(r, 50));
    s.hub.dead.clear();
  };
  return s;
}

test('400 "Invalid or expired session ID" after a restart: the call reconnects and runs once', async (t) => {
  const s = await hubOn(t);
  await s.restart();
  assert.equal(await s.hub.call('fx__write', {}, ctx), 'written');
  assert.equal(s.sent('tools/call'), 2, 'refused once, sent once more');
  assert.equal(s.ran(), 1);
});

test('the same on a user\'s own connection to an identity server', async (t) => {
  const s = await hubOn(t, { spec: { identity: { header: 'X-User' } } });
  assert.equal(await s.hub.call('fx__write', {}, ctx), 'written');
  for (const id of [...s.fixture.sessions.keys()]) await s.fixture.dropSession(id);
  assert.equal(await s.hub.call('fx__write', {}, ctx), 'written');
  assert.equal(s.ran(), 2);
});

test('a hint refresh refused with that 400 reconnects and reads the new hints', async (t) => {
  const s = await hubOn(t);
  s.hub.hintTtlMs = 0;
  await s.restart({ readOnlyHint: true });
  await s.hub.freshenHints('fx__write');
  assert.equal(s.hub.isReadOnly('fx__write'), true);
  assert.equal(s.sent('initialize'), 1, 'one reconnect');
});

test('a call and a hint refresh refused together share one reconnect', async (t) => {
  const s = await hubOn(t);
  s.hub.hintTtlMs = 0;
  await s.restart();
  // whoami is idempotent: the reconnect may close the old connection before
  // its own refusal arrives, and only an idempotent call is repeated then.
  const [, result] = await Promise.all([s.hub.freshenHints('fx__write'), s.hub.call('fx__whoami', {}, ctx)]);
  assert.equal(result, 'identity=null');
  assert.equal(s.sent('initialize'), 1);
});

test('a server that refuses every session is retried once, not forever', async (t) => {
  let on = false;
  const always = (m) => (on && ['tools/call', 'tools/list'].includes(m?.method) ? rpc400('Invalid or expired session ID: 5f0c-1')(m) : null);
  const s = await hubOn(t, { rejects: always });
  on = true;
  assert.match(await s.hub.call('fx__write', {}, ctx), /^Error calling fx__write: .*Invalid or expired session ID/);
  assert.equal(s.sent('tools/call'), 2);
  assert.equal(s.sent('initialize'), 2, 'the first connection and one reconnect');

  s.hub.hintTtlMs = 0;
  await s.hub.freshenHints('fx__write');
  assert.equal(s.sent('initialize'), 3, 'a hint refresh reconnects once too');
});

// Each is one 400 to a tool that is not idempotent: sent exactly once.
for (const [message, code] of [
  ['Bad request'],
  ['Session limit reached'],
  ['Invalid session limit'],
  ['Too many sessions: no new session until one has expired'],
  ['Unknown field "session" in arguments'],
  ['Invalid argument: session not found in workspace'],
  ['Could not write: the session token was invalid'],
  ['Unknown session ID: abc123', -32602]
]) {
  for (const [kind, spec] of [['shared', {}], ['per-user', { identity: { header: 'X-User' } }]]) {
    test(`400 "${message}" (${code ?? -32000}) is not sent again, on a ${kind} connection`, async (t) => {
      const s = await hubOn(t, { spec, rejects: (m) => (m?.method === 'tools/call' ? rpc400(message, code)(m) : null) });
      assert.match(await s.hub.call('fx__write', {}, ctx), /^Error calling fx__write: /);
      assert.equal(s.sent('tools/call'), 1);
    });
  }
}

for (const message of ['Session not found', 'Session expired', 'Session has expired.', 'Unknown session ID: 5f0c-1',
  'Session 5f0c-1 not found', 'Bad Request: No valid session ID provided', 'Invalid Mcp-Session-Id']) {
  test(`400 "${message}" is an expired session`, async (t) => {
    let refusals = 1;
    const s = await hubOn(t, { rejects: (m) => (m?.method === 'tools/call' && refusals-- > 0 ? rpc400(message)(m) : null) });
    assert.equal(await s.hub.call('fx__write', {}, ctx), 'written');
    assert.equal(s.ran(), 1);
  });
}
