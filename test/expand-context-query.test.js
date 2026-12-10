// expand_context `query`: a path, a filter and a field list over a JSON
// artifact (tinywebui-fork#42). A chat on 2026-12-09 spent all 12 tool rounds
// paging a 635,459-char argocd__list_applications artifact with grep and
// offset/limit; one structured query answers the same question in one round.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store/index.ts';
import { callExpand } from '../server/tools/context_tool.ts';

const apps = (rows) => JSON.stringify({
  items: rows.map(([sync, health], i) => ({
    metadata: { name: `app-${i}`, namespace: 'argocd' },
    spec: { project: 'default', source: { repoURL: 'https://example.test/repo.git', path: 'x'.repeat(400) } },
    status: { sync: { status: sync }, health: { status: health } }
  })),
  metadata: { resourceVersion: '1' }
});

function stored(content, budget = 4000) {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const id = store.messages.addArtifact(chat.id, { toolName: 'argocd__list_applications', args: {}, content });
  return (args) => callExpand({ artifact_id: id, ...args }, { store, chatId: chat.id, budget });
}

const fleet = [
  ...Array(30).fill(['Synced', 'Healthy']),
  ['Synced', 'Degraded'],
  ...Array(30).fill(['Synced', 'Healthy']),
  ['OutOfSync', 'Healthy'],
  ['Synced', 'Degraded']
];

test('the Degraded example returns exactly the Degraded names', () => {
  const out = stored(apps(fleet))({
    query: { path: 'items', where: { field: 'status.health.status', op: '==', value: 'Degraded' }, fields: ['metadata.name'] }
  });
  assert.match(out, /2 of 63 row\(s\) match/);
  const rows = out.split('\n').slice(1).map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ 'metadata.name': 'app-30' }, { 'metadata.name': 'app-62' }]);
});

test('!= selects every row whose value differs, and several fields come back', () => {
  const out = stored(apps(fleet))({
    query: { path: 'items', where: { field: 'status.sync.status', op: '!=', value: 'Synced' }, fields: ['metadata.name', 'status.sync.status'] }
  });
  const rows = out.split('\n').slice(1).map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ 'metadata.name': 'app-61', 'status.sync.status': 'OutOfSync' }]);
});

test('no match is a conclusive answer, not an error', () => {
  const out = stored(apps(fleet.filter(([s]) => s === 'Synced')))({
    query: { path: 'items', where: { field: 'status.sync.status', op: '==', value: 'OutOfSync' }, fields: ['metadata.name'] }
  });
  assert.match(out, /0 of 62 row\(s\) match/);
  assert.match(out, /every row was checked/i);
});

test('a query sent as a JSON string works the same (models often stringify objects)', () => {
  const out = stored(apps(fleet))({
    query: JSON.stringify({ path: 'items', where: { field: 'status.health.status', op: '==', value: 'Degraded' }, fields: ['metadata.name'] })
  });
  assert.match(out, /2 of 63 row\(s\) match/);
});

test('a non-JSON artifact returns a clear error that names the other modes', () => {
  const out = stored('plain text\nnot json at all')({ query: { path: 'items', fields: ['name'] } });
  assert.match(out, /^Error: artifact \S+ is not JSON/);
  assert.match(out, /grep|offset/);
});

test('a path that is not an array says what is there instead', () => {
  const out = stored(apps(fleet))({ query: { path: 'metadata', fields: ['name'] } });
  assert.match(out, /^Error: path "metadata" is an object, not an array/);
  assert.match(out, /resourceVersion/);
  const missing = stored(apps(fleet))({ query: { path: 'nope', fields: ['name'] } });
  assert.match(missing, /^Error: path "nope" does not exist; top-level keys: items, metadata/);
});

test('an unknown operator is rejected', () => {
  const out = stored(apps(fleet))({ query: { path: 'items', where: { field: 'status.sync.status', op: '~', value: 'x' } } });
  assert.match(out, /^Error: .*op must be "==" or "!="/);
});

test('a result over the size cap is truncated with a note, like grep output', () => {
  const out = stored(apps(fleet), 600)({ query: { path: 'items', fields: ['metadata.name', 'status.sync.status'] } });
  assert.ok(out.length <= 700, `kept near the budget, got ${out.length}`);
  assert.match(out, /63 of 63 row\(s\) match/);
  assert.match(out, /… \d+ more row\(s\) omitted; narrow where or ask for fewer fields\./);
});

test('without where every row matches; without fields whole rows come back', () => {
  const out = stored(JSON.stringify([{ a: 1, b: { c: 'x' } }, { a: 2 }]))({ query: {} });
  assert.match(out, /2 of 2 row\(s\) match/);
  const rows = out.split('\n').slice(1).map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ a: 1, b: { c: 'x' } }, { a: 2 }]);
});

test('non-string values compare by their JSON text', () => {
  const out = stored(JSON.stringify([{ n: 1, ok: true }, { n: 2, ok: false }]))({
    query: { where: { field: 'ok', op: '==', value: true }, fields: ['n'] }
  });
  const rows = out.split('\n').slice(1).map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ n: 1 }]);
  const numAsText = stored(JSON.stringify([{ n: 1 }, { n: 2 }]))({ query: { where: { field: 'n', op: '==', value: '2' } } });
  assert.match(numAsText, /1 of 2 row\(s\) match/);
});

test('a missing field equals null, so == null finds rows that lack it', () => {
  const out = stored(JSON.stringify([{ n: 1, h: 'ok' }, { n: 2 }, { n: 3, h: null }]))({
    query: { where: { field: 'h', op: '==', value: null }, fields: ['n'] }
  });
  const rows = out.split('\n').slice(1).map((l) => JSON.parse(l));
  assert.deepEqual(rows, [{ n: 2 }, { n: 3 }]);
});
