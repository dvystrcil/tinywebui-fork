// expand_context grep over compact JSON. Many MCP servers return one line of
// JSON (mcp-for-argocd's list_applications: 515 KB on one line for 100 apps).
// grep is per line, so every pattern matched "1 line" that blew the budget
// ("… 1 more match group(s) omitted") or missed, and on 2026-12-08 a Cluster
// chat spent all 12 tool rounds grepping one line. When the artifact is JSON
// with a long line, grep reads it indented, one field per line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store/index.ts';
import { callExpand } from '../server/tools/context_tool.ts';

const apps = (statuses) => JSON.stringify({
  items: statuses.map((s, i) => ({
    metadata: { name: `app-${i}`, namespace: 'argocd' },
    spec: { project: 'default', source: { repoURL: 'https://example.test/repo.git', path: 'x'.repeat(400) } },
    status: { sync: { status: s }, health: { status: 'Healthy' } }
  }))
});
function stored(content) {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const id = store.messages.addArtifact(chat.id, { toolName: 'argocd__list_applications', args: {}, content });
  return (args) => callExpand({ artifact_id: id, ...args }, { store, chatId: chat.id, budget: 4000 });
}

test('a value inside one-line JSON is found as its own line', () => {
  const text = apps([...Array(40).fill('Synced'), 'OutOfSync', ...Array(40).fill('Synced')]);
  assert.equal(text.includes('\n'), false, 'fixture is one line, like the server sends');
  const out = stored(text)({ grep: 'OutOfSync' });
  assert.match(out, /1 line\(s\) match/);
  assert.match(out, /"status": "OutOfSync"/);
  assert.doesNotMatch(out, /omitted/);
});

test('enough context reaches the object the match belongs to', () => {
  const text = apps([...Array(40).fill('Synced'), 'OutOfSync', ...Array(40).fill('Synced')]);
  const out = stored(text)({ grep: 'OutOfSync', context_lines: 12 });
  assert.match(out, /"name": "app-40"/);
});

test('no match in one-line JSON says so plainly, with no long-text map', () => {
  // The map's offsets would point into the indented copy, not the stored text.
  const out = stored(apps(Array(80).fill('Synced')))({ grep: 'OutOfSync' });
  assert.match(out, /no match/);
  assert.match(out, /Every field of this JSON was searched/);
  assert.doesNotMatch(out, /Long text at offset/);
});

test('offset/limit still page the stored text as it came', () => {
  const text = apps(['Synced', 'Synced']);
  const out = stored(text)({ offset: 0, limit: 30 });
  assert.ok(out.includes(text.slice(0, 30)));
});

test('text that is not JSON greps as before', () => {
  const text = 'alpha\nNEEDLE ' + 'x'.repeat(3000) + '\nomega';
  const out = stored(text)({ grep: 'needle' });
  assert.match(out, /NEEDLE/);
  assert.match(out, /alpha/);
});
