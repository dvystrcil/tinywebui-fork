// Context tools (tinywebui-fork#24): read-only MCP tools a model entry names,
// called before the model's first round so their text reaches it without the
// model choosing to search. Driven through runChat against a scripted provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { modelProblems } from '../server/config/models.ts';
import { McpHub } from '../server/mcp.ts';
import { NO_OUTPUT } from '../server/tools/types.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

async function scripted(replies) {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = reply.calls
        ? { tool_calls: reply.calls.map(([name, args], index) => ({
            index, id: `c${seen.length}_${index}`, type: 'function', function: { name, arguments: args }
          })) }
        : { content: reply.text };
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => srv.close() };
}

const TOOLS = [{ type: 'function', function: { name: 'roll', description: '', parameters: { type: 'object', properties: {} } } }];

/**
 * `results` maps a tool name to what the fake hub returns for it (a string, or
 * a function of the args). `readOnly` lists the tools the hub says change nothing.
 */
async function drive({ context, results = {}, readOnly = Object.keys(results), replies = [{ text: 'ok' }], seed = [], user = 'how does the Eye work?' }) {
  const provider = await scripted(replies);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  for (const m of seed) store.messages.add(chat.id, m);
  store.messages.add(chat.id, { role: 'user', content: user });
  const calls = [];
  const events = [];
  const hub = {
    instructionsBlock: () => '',
    isReadOnly: (name) => readOnly.includes(name),
    call: async (name, args) => {
      calls.push({ name, args });
      const r = results[name];
      if (r === undefined) return `Error: unknown tool "${name}"`;
      return typeof r === 'function' ? r(args) : r;
    }
  };
  try {
    await runChat({
      cfg: { baseUrl: provider.baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', maxToolRounds: 4, context },
      chatId: chat.id, store, tools: TOOLS, hub,
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
  } finally {
    provider.close();
  }
  return { calls, events, seen: provider.seen, rows: store.messages.list(chat.id) };
}

const lastUser = (body) => body.messages.filter((m) => m.role === 'user').at(-1);
const text = (m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text || '').join(''));
const notices = (events) => events.filter((e) => e.type === 'notice').map((e) => e.text);

test('a context tool is called with the latest user message and its static args', async () => {
  const { calls } = await drive({
    context: [{ tool: 'rules__search', args: { k: 6 } }],
    results: { rules__search: 'passage' },
    seed: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }]
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'rules__search');
  assert.equal(calls[0].args.k, 6);
  assert.equal(calls[0].args.query, 'how does the Eye work?');
});

test('userText carries the chat\'s user messages, newest first', async () => {
  const { calls } = await drive({
    context: [{ tool: 'camp__state' }],
    results: { camp__state: 'state' },
    seed: [{ role: 'user', content: 'we play the Bree campaign' }, { role: 'assistant', content: 'yes' }],
    user: 'I enter the inn'
  });
  assert.deepEqual(calls[0].args.userText, ['I enter the inn', 'we play the Bree campaign']);
});

test('the result reaches the model in the latest user message, under its header', async () => {
  const { seen } = await drive({
    context: [{ tool: 'rules__search', header: 'REFERENCE PASSAGES' }],
    results: { rules__search: 'Roll one Feat Die' }
  });
  const sent = text(lastUser(seen[0]));
  assert.match(sent, /REFERENCE PASSAGES\n+Roll one Feat Die/);
  // The user's own words still come last, so they read as the question.
  assert.ok(sent.endsWith('how does the Eye work?'), sent);
  // The system prompt is untouched: its bytes stay the same turn to turn.
  assert.equal(seen[0].messages[0].role, 'system');
  assert.doesNotMatch(seen[0].messages[0].content, /Feat Die/);
});

test('every round of the turn sends the same injected block', async () => {
  const { seen } = await drive({
    context: [{ tool: 'rules__search' }],
    results: { rules__search: 'Roll one Feat Die' },
    replies: [{ calls: [['roll', '{}']] }, { text: 'done' }]
  });
  assert.equal(seen.length, 2);
  assert.match(text(lastUser(seen[1])), /Roll one Feat Die/);
});

test('the block is not persisted: the stored user message is what the user wrote', async () => {
  const { rows } = await drive({ context: [{ tool: 'rules__search' }], results: { rules__search: 'Roll one Feat Die' } });
  const stored = rows.filter((r) => r.role === 'user').at(-1);
  assert.equal(stored.content, 'how does the Eye work?');
});

test('several context tools inject in config order, and each says so in a notice', async () => {
  const { seen, events } = await drive({
    context: [{ tool: 'rules__search', label: 'Rulebook passages' }, { tool: 'camp__state', label: 'Campaign state' }],
    results: { rules__search: 'RULES', camp__state: 'CAMPAIGN' }
  });
  const sent = text(lastUser(seen[0]));
  assert.ok(sent.indexOf('RULES') < sent.indexOf('CAMPAIGN'), sent);
  const n = notices(events);
  assert.ok(n.some((t) => t.startsWith('Rulebook passages')), n.join('|'));
  assert.ok(n.some((t) => t.startsWith('Campaign state')), n.join('|'));
});

test('a tool that is not read-only is never called; the turn goes on with a notice', async () => {
  const { calls, seen, events } = await drive({
    context: [{ tool: 'wiki__write' }],
    results: { wiki__write: 'written' },
    readOnly: []
  });
  assert.equal(calls.length, 0);
  assert.equal(seen.length, 1);
  assert.equal(text(lastUser(seen[0])), 'how does the Eye work?');
  assert.ok(notices(events).some((t) => /wiki__write/.test(t) && /read-only/.test(t)), notices(events).join('|'));
});

test('a failing tool injects nothing; the turn goes on with a notice', async () => {
  const { seen, events } = await drive({
    context: [{ tool: 'rules__search', label: 'Rulebook passages' }],
    results: { rules__search: 'Error calling rules__search: connection refused' }
  });
  assert.equal(seen.length, 1);
  assert.equal(text(lastUser(seen[0])), 'how does the Eye work?');
  assert.ok(notices(events).some((t) => /Rulebook passages/.test(t) && /connection refused/.test(t)), notices(events).join('|'));
});

test('a tool that throws injects nothing; the turn goes on with a notice', async () => {
  const { seen, events } = await drive({
    context: [{ tool: 'rules__search' }],
    results: { rules__search: () => { throw new Error('boom'); } }
  });
  assert.equal(seen.length, 1);
  assert.ok(notices(events).some((t) => /boom/.test(t)), notices(events).join('|'));
});

test('an empty result injects nothing', async () => {
  const { seen } = await drive({
    context: [{ tool: 'rules__search', header: 'REFERENCE PASSAGES' }],
    results: { rules__search: '   ' }
  });
  assert.equal(text(lastUser(seen[0])), 'how does the Eye work?');
});

// The hub never returns '' for an empty result: it says NO_OUTPUT, so that a
// model that called the tool sees an answer. That text went out as context,
// with an "added (11 characters)" notice, in every One Ring chat with no
// campaign (2026-12-27). The next test holds the hub to the same constant.
test('what the hub returns for an empty result injects nothing, and says nothing', async () => {
  const { seen, events } = await drive({
    context: [{ tool: 'rules__search', label: 'Campaign state' }],
    results: { rules__search: NO_OUTPUT }
  });
  assert.equal(text(lastUser(seen[0])), 'how does the Eye work?');
  assert.deepEqual(notices(events).filter((t) => /Campaign state/.test(t)), []);
});

test('the hub answers an empty result with NO_OUTPUT', async (t) => {
  const srv = await startMcpHttpServer({ setup: (s) => s.registerTool('nothing', { description: 'n', annotations: { readOnlyHint: true } },
    async () => ({ content: [{ type: 'text', text: '' }] })) });
  const hub = new McpHub({ rules: { url: srv.url } });
  t.after(async () => { await hub.close(); await srv.close(); });
  await hub.connect();
  assert.equal(await hub.call('rules__nothing', {}, {}), NO_OUTPUT);
});

test('a result over maxChars is cut, and says so', async () => {
  const { seen } = await drive({
    context: [{ tool: 'rules__search', maxChars: 10 }],
    results: { rules__search: 'x'.repeat(50) }
  });
  const sent = text(lastUser(seen[0]));
  assert.ok(!sent.includes('x'.repeat(11)), sent);
  assert.match(sent, /cut/);
});

test('no context configured: no calls, nothing changes', async () => {
  const { calls, seen } = await drive({ context: undefined, results: {} });
  assert.equal(calls.length, 0);
  assert.equal(text(lastUser(seen[0])), 'how does the Eye work?');
});

test('the catalog validates context entries', () => {
  const at = (context) => modelProblems({ model: 'a', connectors: [], models: [{ id: 'a', context }] });
  assert.deepEqual(at([{ tool: 'rules__search', label: 'R', header: 'H', args: { k: 1 }, maxChars: 100 }]), []);
  assert.ok(at('rules__search').some((p) => /context/.test(p)));
  assert.ok(at([{ label: 'no tool' }]).some((p) => /context/.test(p)));
  assert.ok(at([{ tool: 'x', args: 'k=1' }]).some((p) => /args/.test(p)));
  assert.ok(at([{ tool: 'x', maxChars: -1 }]).some((p) => /maxChars/.test(p)));
});

test('saving the Models page keeps a model\'s context list, though it has no field there yet', async () => {
  const { fromConfig, buildPatch } = await import('../web/src/panels/settings/draft.ts');
  const context = [{ tool: 'rules__search', header: 'H', args: { k: 6 } }];
  const draft = fromConfig({ models: [{ id: 'ring', context }, { id: 'plain' }], connectors: [] });
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.deepEqual(patch.models.find((m) => m.id === 'ring').context, context);
  assert.equal('context' in patch.models.find((m) => m.id === 'plain'), false, 'unset stays unset');
});
