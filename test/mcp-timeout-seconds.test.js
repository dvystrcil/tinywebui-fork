// A server's own `timeoutSeconds`: how long one tool call may take before it
// fails. Without it the MCP SDK's 60 s default applies to every call, and a
// tool that legitimately runs longer (an n8n workflow drafting a scene with a
// local model: 66-75 s, dvystrcil/n8n-workflow#451) always fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { McpHub } from '../server/mcp.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';
import { timeoutProblems, callTimeoutMs } from '../server/mcp_timeout.ts';

const ctx = { store: null, chatId: 'c', budget: 8000, unattended: false, askUser: null, userId: null };
const slow = (ms) => startMcpHttpServer({
  setup: (server) => server.registerTool('draft', { description: 'Slow.', inputSchema: { s: z.string().optional() } },
    async () => { await new Promise((r) => setTimeout(r, ms)); return { content: [{ type: 'text', text: 'drafted' }] }; })
});
async function hubOn(t, spec) {
  const fixture = await slow(1500);
  const hub = new McpHub({ fx: { url: fixture.url, ...spec } });
  await hub.connect();
  t.after(async () => { await hub.close(); await fixture.close(); });
  return hub;
}

test('a call longer than the server\'s timeoutSeconds fails with a timeout, not a hang', async (t) => {
  const hub = await hubOn(t, { timeoutSeconds: 1 });
  const out = await hub.call('fx__draft', {}, ctx);
  assert.match(out, /^Error calling fx__draft: .*timed out/i);
});

test('a call within timeoutSeconds returns its result', async (t) => {
  const hub = await hubOn(t, { timeoutSeconds: 5 });
  assert.equal(await hub.call('fx__draft', {}, ctx), 'drafted');
});

test('no timeoutSeconds keeps the SDK default', () => {
  assert.equal(callTimeoutMs({ url: 'u' }), undefined);
  assert.equal(callTimeoutMs({ url: 'u', timeoutSeconds: 900 }), 900000);
});

test('timeoutSeconds must be a positive number of seconds, at most an hour', () => {
  assert.deepEqual(timeoutProblems('fx', { url: 'u' }), []);
  assert.deepEqual(timeoutProblems('fx', { url: 'u', timeoutSeconds: 900 }), []);
  for (const bad of [0, -5, '900', 3601, Number.NaN]) {
    assert.deepEqual(timeoutProblems('fx', { url: 'u', timeoutSeconds: bad }),
      ['mcpServers.fx.timeoutSeconds must be a number of seconds from 1 to 3600'], String(bad));
  }
});
