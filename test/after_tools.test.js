// After tools (tinywebui-fork#24): follow-up MCP calls a model entry names
// under `after`, run when a named tool returns. The TinyWebUI equivalent of an
// OWUI outlet filter (tor_campaign_state writing the character sheet after
// tor_create_starting_hero). Driven through runChat against a scripted provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { modelProblems } from '../server/config/models.ts';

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

const tool = (name) => ({ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } } });
const TOOLS = [tool('char__create_hero'), tool('dice__roll')];
const HERO = '{"name":"Bilba","endurance":22,"hope":12}';

/**
 * `results` maps a tool name to what the fake hub returns (a string, or a
 * function of the args). The model's first reply makes `calls`. Every call
 * the model makes goes to `approve` (toolApproval 'all'), which allows by default.
 */
async function drive({ after, results = {}, calls = [['char__create_hero', '{"culture":"hobbit"}']], user = 'make me a hobbit for the Bree campaign', seed = [], approve = async () => 'allow' }) {
  const provider = await scripted([{ calls }, { text: 'done' }]);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  for (const m of seed) store.messages.add(chat.id, m);
  store.messages.add(chat.id, { role: 'user', content: user });
  const made = [];
  const events = [];
  const hub = {
    instructionsBlock: () => '',
    isReadOnly: () => false,
    call: async (name, args, ctx) => {
      made.push({ name, args, ctx });
      const r = results[name];
      if (r === undefined) return `Error: unknown tool "${name}"`;
      return typeof r === 'function' ? r(args) : r;
    }
  };
  try {
    await runChat({
      cfg: { baseUrl: provider.baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', maxToolRounds: 4, toolApproval: 'all', after },
      chatId: chat.id, store, tools: TOOLS, hub, approve,
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
  } finally {
    provider.close();
  }
  return { made, events, seen: provider.seen, rows: store.messages.list(chat.id) };
}

const notices = (events) => events.filter((e) => e.type === 'notice').map((e) => e.text);
const RECORD = [{ when: 'char__create_hero', call: 'camp__record_sheet', label: 'Character sheet' }];

test('when the named tool returns, the follow-up is called with the tool, its args, its result and userText', async () => {
  const { made } = await drive({
    after: [{ ...RECORD[0], args: { domain: 'one-ring-campaign' } }],
    results: { char__create_hero: HERO, camp__record_sheet: 'saved' },
    seed: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'ok' }]
  });
  assert.deepEqual(made.map((m) => m.name), ['char__create_hero', 'camp__record_sheet']);
  const a = made[1].args;
  assert.equal(a.domain, 'one-ring-campaign');
  assert.equal(a.tool, 'char__create_hero');
  assert.deepEqual(a.args, { culture: 'hobbit' });
  assert.equal(a.result, HERO);
  assert.deepEqual(a.userText, ['make me a hobbit for the Bree campaign', 'earlier']);
});

test('the follow-up runs without an approval card, even when it writes', async () => {
  const asked = [];
  const { made } = await drive({
    after: RECORD,
    results: { char__create_hero: HERO, camp__record_sheet: 'saved' },
    approve: async (call) => { asked.push(call.name); return 'allow'; }
  });
  assert.deepEqual(asked, ['char__create_hero']);
  // Told the hub it was not approved as read-only, so the hub does not re-ask.
  assert.equal(made[1].ctx.approvedReadOnly, false);
});

test('the model still sees the tool\'s own result, unchanged', async () => {
  const { seen } = await drive({ after: RECORD, results: { char__create_hero: HERO, camp__record_sheet: 'saved' } });
  const toolMsg = seen[1].messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg.content.startsWith(HERO), toolMsg.content);
  assert.doesNotMatch(toolMsg.content, /saved/);
});

test('a notice says the follow-up ran', async () => {
  const { events } = await drive({ after: RECORD, results: { char__create_hero: HERO, camp__record_sheet: 'Sheet for Bilba saved.' } });
  assert.ok(notices(events).some((t) => /^Character sheet: done/.test(t)), notices(events).join('|'));
});

test('a follow-up that fails or throws costs a notice, never the turn', async () => {
  for (const r of ['Error: wiki unreachable', () => { throw new Error('boom'); }]) {
    const { events, seen } = await drive({ after: RECORD, results: { char__create_hero: HERO, camp__record_sheet: r } });
    assert.equal(seen.length, 2, 'the model still got its second round');
    assert.ok(notices(events).some((t) => /^Character sheet: failed/.test(t) && /(wiki unreachable|boom)/.test(t)), notices(events).join('|'));
  }
});

test('no follow-up when the named tool returned an error', async () => {
  const { made } = await drive({ after: RECORD, results: { char__create_hero: 'Error: unknown culture', camp__record_sheet: 'saved' } });
  assert.deepEqual(made.map((m) => m.name), ['char__create_hero']);
});

test('no follow-up when the user declined the named tool', async () => {
  const { made } = await drive({ after: RECORD, results: { char__create_hero: HERO, camp__record_sheet: 'saved' }, approve: async () => 'deny' });
  assert.deepEqual(made, []);
});

test('only the named tool triggers it; several entries for one tool run in config order', async () => {
  const { made } = await drive({
    after: [...RECORD, { when: 'char__create_hero', call: 'camp__log' }, { when: 'dice__other', call: 'camp__never' }],
    results: { char__create_hero: HERO, dice__roll: '7', camp__record_sheet: 'saved', camp__log: 'logged' },
    calls: [['dice__roll', '{}'], ['char__create_hero', '{}']]
  });
  assert.deepEqual(made.map((m) => m.name), ['dice__roll', 'char__create_hero', 'camp__record_sheet', 'camp__log']);
});

test('no after configured: nothing extra is called', async () => {
  const { made } = await drive({ after: undefined, results: { char__create_hero: HERO } });
  assert.deepEqual(made.map((m) => m.name), ['char__create_hero']);
});

test('the catalog validates after entries', () => {
  const at = (after) => modelProblems({ model: 'a', connectors: [], models: [{ id: 'a', after }] });
  assert.deepEqual(at([{ when: 'a__b', call: 'c__d', label: 'L', args: { k: 1 } }]), []);
  assert.ok(at('a__b').some((p) => /after/.test(p)));
  assert.ok(at([{ call: 'c__d' }]).some((p) => /when/.test(p)));
  assert.ok(at([{ when: 'a__b' }]).some((p) => /call/.test(p)));
  assert.ok(at([{ when: 'a__b', call: 'c__d', args: 'k=1' }]).some((p) => /args/.test(p)));
  assert.ok(at([{ when: 'a__b', call: 'c__d', then: 'x' }]).some((p) => /then/.test(p)));
});

test('saving the Models page keeps a model\'s after list, though it has no field there yet', async () => {
  const { fromConfig, buildPatch } = await import('../web/src/panels/settings/draft.ts');
  const after = [{ when: 'a__b', call: 'c__d', args: { k: 6 } }];
  const draft = fromConfig({ models: [{ id: 'ring', after }, { id: 'plain' }], connectors: [] });
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.deepEqual(patch.models.find((m) => m.id === 'ring').after, after);
  assert.equal('after' in patch.models.find((m) => m.id === 'plain'), false, 'unset stays unset');
});
