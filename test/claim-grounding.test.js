// Claim grounding verifier (tinywebui-fork#38): the TinyWebUI port of OWUI's
// claim_grounding_verifier outlet filter. After an answer that used tools, a
// judge model lists the claims the gathered tool data does not support, and an
// "Unverified claims" note is appended to the answer. Driven through runChat
// against a scripted chat model and a scripted judge; nothing leaves localhost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { claimGroundingHook, claimGroundingProblems, parseUngrounded, formatNote } from '../server/chat/claim_grounding.ts';
import { judgeConfig, modelProblems } from '../server/config/models.ts';
import { configSchema } from '../server/cli.ts';

/** A chat-completions endpoint that answers each request with the next reply. */
async function scripted(replies) {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
      if (reply.hang) return; // never answers: the timeout has to end it
      if (reply.status) { res.writeHead(reply.status); res.end('nope'); return; }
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
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

const tool = (name) => ({ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {} } } });
const TOOLS = [tool('k8s__get_pod')];
const POD = '{"name":"harbor-core-0","image":"goharbor/harbor-core:v2.11.0","lang":"go","memory":"2Gi"}';
const ANSWER = 'harbor-core-0 runs goharbor/harbor-core:v2.11.0 with a 2Gi limit. It is a Java/JVM service, so set -Xmx3g.';
const JAVA = 'It is a Java/JVM service';

/**
 * One turn. `calls` is what the chat model does first (none: it answers at
 * once); `judge` is the judge's scripted reply; `settings` the entry's
 * claimGroundingVerifier block (without judgeModel, which points at the fake).
 */
async function drive({ calls = [['k8s__get_pod', '{"name":"harbor-core-0"}']], judge = { text: '[]' }, settings = {} } = {}) {
  const chat = await scripted(calls ? [{ calls }, { text: ANSWER }] : [{ text: ANSWER }]);
  const judgeSrv = await scripted([judge]);
  const store = new Store(':memory:');
  const c = store.chats.create({ title: 't' });
  store.messages.add(c.id, { role: 'user', content: 'why is harbor-core using so much memory?' });
  const events = [];
  const logs = [];
  const hub = { instructionsBlock: () => '', isReadOnly: () => true, call: async () => POD };
  const hook = claimGroundingHook({
    settings: { judgeModel: 'judge', ...settings },
    judge: () => ({ baseUrl: judgeSrv.baseUrl, apiKey: 'k', model: 'gemma4:26b', systemPrompt: '', extraBody: {} }),
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }
  });
  const started = Date.now();
  let appended;
  try {
    appended = await runChat({
      cfg: { baseUrl: chat.baseUrl, apiKey: 'k', model: 'agent', systemPrompt: 'sys', maxToolRounds: 4, toolApproval: 'none' },
      chatId: c.id, store, tools: TOOLS, hub, hooks: { afterAnswer: [hook] },
      emit: (e) => events.push(e), signal: new AbortController().signal
    });
  } finally {
    chat.close();
    judgeSrv.close();
  }
  const rows = store.messages.list(c.id);
  return {
    appended, events, logs, judged: judgeSrv.seen, ms: Date.now() - started,
    stored: rows.filter((r) => r.role === 'assistant').at(-1).content,
    streamed: events.filter((e) => e.type === 'text').map((e) => e.delta).join('')
  };
}

test('an answer with no tool calls in the turn is not judged', async () => {
  const r = await drive({ calls: null, judge: { text: JSON.stringify([{ claim: JAVA, why: 'x' }]) } });
  assert.equal(r.judged.length, 0, 'the judge was never asked');
  assert.equal(r.stored, ANSWER);
  assert.ok(r.logs.some((l) => /no tool calls/.test(l)), r.logs.join('|'));
});

test('an unsupported claim is listed and a supported one is not', async () => {
  const r = await drive({ judge: { text: `Here you go:\n${JSON.stringify([{ claim: JAVA, why: 'the image is goharbor (Go); nothing says JVM' }])}` } });
  assert.equal(r.judged.length, 1);
  // The judge is shown the evidence the agent gathered and the answer it gave.
  const prompt = r.judged[0].messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.match(prompt, /goharbor\/harbor-core:v2\.11\.0/);
  assert.match(prompt, /k8s__get_pod/);
  assert.match(prompt, /set -Xmx3g/);
  // The note lists the unsupported claim, and not the supported one.
  const note = r.stored.slice(ANSWER.length);
  assert.ok(r.stored.startsWith(ANSWER), 'the answer itself is untouched');
  assert.match(note, /Unverified claims/);
  assert.match(note, /Java\/JVM service/);
  assert.doesNotMatch(note, /2Gi limit/);
  // Live stream, stored row and the turn handed back all carry the same note.
  assert.equal(r.streamed, r.stored);
  assert.equal(r.appended.at(-1).content, r.stored);
  assert.ok(r.logs.some((l) => /ungrounded=1/.test(l)), r.logs.join('|'));
});

test('a judge that finds nothing leaves the answer as it was', async () => {
  const r = await drive({ judge: { text: '[]' } });
  assert.equal(r.judged.length, 1);
  assert.equal(r.stored, ANSWER);
});

test('a verifier failure never blocks, delays past its timeout, or deletes the answer', async () => {
  for (const judge of [{ text: 'not json at all' }, { text: '[{"claim": ' }, { hang: true }, { status: 400 }]) {
    const r = await drive({ judge, settings: { timeoutSeconds: 1 } });
    assert.equal(r.stored, ANSWER, `answer kept for ${JSON.stringify(judge)}`);
    assert.equal(r.appended.at(-1).content, ANSWER);
    assert.ok(r.events.some((e) => e.type === 'done'), 'the turn finished');
    assert.ok(!r.events.some((e) => e.type === 'error'), 'no error event');
    assert.ok(r.ms < 5000, `bounded: ${r.ms} ms for ${JSON.stringify(judge)}`);
    assert.ok(r.logs.length > 0, 'a log line says what happened');
  }
});

test('off unless the entry turns it on', () => {
  assert.equal(claimGroundingHook({ settings: undefined, judge: () => null }), null);
  assert.equal(claimGroundingHook({ settings: { enabled: false, judgeModel: 'j' }, judge: () => null }), null);
  assert.equal(typeof claimGroundingHook({ settings: { judgeModel: 'j' }, judge: () => null }), 'function');
});

test('parseUngrounded reads the array out of surrounding prose and fails open', () => {
  assert.deepEqual(parseUngrounded('ok:\n[{"claim":"a","why":"b"},{"x":1}] done'), [{ claim: 'a', why: 'b' }]);
  assert.deepEqual(parseUngrounded('nope'), []);
  assert.deepEqual(parseUngrounded('[broken'), []);
  assert.deepEqual(parseUngrounded(''), []);
});

test('the note is markdown only, one line per claim', () => {
  assert.equal(formatNote([]), '');
  const note = formatNote([{ claim: 'a\nb', why: '<b>x</b>' }]);
  assert.doesNotMatch(note, /<!--/);
  assert.equal(note.split('\n').filter((l) => l.startsWith('> - ')).length, 1);
});

test('the config is checked: judgeModel required, numbers positive, unknown keys refused', () => {
  assert.deepEqual(claimGroundingProblems(undefined, 'x'), []);
  assert.deepEqual(claimGroundingProblems({ enabled: true, judgeModel: 'j', timeoutSeconds: 60, maxEvidenceChars: 1000, maxAnswerChars: 100 }, 'x'), []);
  assert.ok(claimGroundingProblems(true, 'x').length);
  assert.ok(claimGroundingProblems({}, 'x').some((p) => /judgeModel/.test(p)));
  assert.ok(claimGroundingProblems({ judgeModel: 'j', timeoutSeconds: 0 }, 'x').some((p) => /timeoutSeconds/.test(p)));
  assert.ok(claimGroundingProblems({ judgeModel: 'j', bogus: 1 }, 'x').some((p) => /bogus/.test(p)));
});

test('a model entry may carry claimGroundingVerifier, and its judge must be in the catalog', () => {
  const base = (v) => ({ model: 'agent', models: [
    { id: 'agent', claimGroundingVerifier: v },
    { id: 'judge', model: 'gemma4:26b', enabled: false }
  ] });
  assert.deepEqual(modelProblems(base({ judgeModel: 'judge' })), []);
  assert.ok(modelProblems(base({ judgeModel: 'nope' })).some((p) => /judgeModel/.test(p)));
  assert.ok(configSchema().properties.models.items.properties.claimGroundingVerifier);
});

test('judgeConfig resolves the judge entry, enabled or not, on its own connector', () => {
  const cfg = {
    model: 'agent', baseUrl: 'http://global/v1', apiKey: 'g', extraBody: { top: 1 }, systemPrompt: 'chat prompt',
    connectors: [{ id: 'big', baseUrl: 'http://ollama-big/v1/', apiKey: 'b' }],
    models: [
      { id: 'agent', extraBody: { agentOnly: true } },
      { id: 'judge', model: 'gemma4:26b', connector: 'big', enabled: false, extraBody: { think: false } }
    ]
  };
  const j = judgeConfig(cfg, 'judge');
  assert.equal(j.model, 'gemma4:26b');
  assert.equal(j.baseUrl, 'http://ollama-big/v1');
  assert.equal(j.apiKey, 'b');
  assert.equal(j.extraBody.think, false);
  assert.equal(j.extraBody.agentOnly, undefined, 'nothing of the chat entry leaks into the judge');
});
