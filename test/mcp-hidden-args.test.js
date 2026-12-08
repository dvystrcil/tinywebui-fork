// A server's own `hiddenArgs`: tool arguments the deployment never offers and
// never sends. argoproj-labs/mcp-for-argocd adds an optional `argocdBaseUrl`
// to every tool, described with the example "https://argocd.example.com".
// qwen3-coder-next copied the example into a call, the server had no token for
// that URL, and the model reported a token problem that didn't exist. Hiding
// the argument from the schema AND dropping it from calls means a model that
// guesses it anyway still reaches the server's configured default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { McpHub } from '../server/mcp.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';
import { hiddenArgsProblems } from '../server/mcp_hidden.ts';

const ctx = { store: null, chatId: 'c', budget: 8000, unattended: false, askUser: null, userId: null };
const echo = () => startMcpHttpServer({
  setup: (server) => {
    server.registerTool('list', {
      description: 'Lists. argocdBaseUrl e.g. "https://argocd.example.com".',
      inputSchema: { name: z.string().optional(), argocdBaseUrl: z.string().optional() }
    }, async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }));
    server.registerTool('pick', {
      description: 'Needs both.',
      inputSchema: { id: z.string(), argocdBaseUrl: z.string() }
    }, async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }));
  }
});
async function hubOn(t, spec) {
  const fixture = await echo();
  const hub = new McpHub({ fx: { url: fixture.url, ...spec } });
  await hub.connect();
  t.after(async () => { await hub.close(); await fixture.close(); });
  return hub;
}
const schemaOf = (hub, name) => hub.tools.find((d) => d.function.name === name).function.parameters;

test('without hiddenArgs the argument is offered and sent', async (t) => {
  const hub = await hubOn(t, {});
  assert.ok('argocdBaseUrl' in schemaOf(hub, 'fx__list').properties);
  const out = JSON.parse(await hub.call('fx__list', { name: 'a', argocdBaseUrl: 'https://argocd.example.com' }, ctx));
  assert.equal(out.argocdBaseUrl, 'https://argocd.example.com');
});

test('a hidden argument is not in the schema the model sees', async (t) => {
  const hub = await hubOn(t, { hiddenArgs: ['argocdBaseUrl'] });
  const s = schemaOf(hub, 'fx__list');
  assert.deepEqual(Object.keys(s.properties), ['name']);
});

test('a hidden argument leaves the required list too', async (t) => {
  const hub = await hubOn(t, { hiddenArgs: ['argocdBaseUrl'] });
  const s = schemaOf(hub, 'fx__pick');
  assert.deepEqual(Object.keys(s.properties), ['id']);
  assert.deepEqual(s.required, ['id']);
});

test('a hidden argument the model sends anyway never reaches the server', async (t) => {
  const hub = await hubOn(t, { hiddenArgs: ['argocdBaseUrl'] });
  const out = JSON.parse(await hub.call('fx__list', { name: 'a', argocdBaseUrl: 'https://argocd.example.com' }, ctx));
  assert.deepEqual(out, { name: 'a' });
});

test('hiddenArgs must be a list of argument names', () => {
  assert.deepEqual(hiddenArgsProblems('fx', { url: 'u' }), []);
  assert.deepEqual(hiddenArgsProblems('fx', { url: 'u', hiddenArgs: ['argocdBaseUrl'] }), []);
  for (const bad of ['argocdBaseUrl', [''], [3]]) {
    assert.deepEqual(hiddenArgsProblems('fx', { url: 'u', hiddenArgs: bad }),
      ['mcpServers.fx.hiddenArgs must be a list of argument names'], JSON.stringify(bad));
  }
});
