// The judge reads what the agent saw (tinywebui-fork#38). Chat 98335572
// (2026-12-09): the agent answered "no app is OutOfSync" from expand_context
// query results, but the judge got the first 60,000 of 1,230,956 chars of the
// raw list_applications pages and flagged both true claims. A raw result the
// agent read through expand_context is replaced by a one-line pointer, so the
// expand_context results it actually used carry the evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEvidence } from '../server/chat/claim_grounding.ts';

const call = (id, name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const result = (id, content, artifact_id) => ({ role: 'tool', tool_call_id: id, content, artifact_id });

const RAW = `{"items":[${Array.from({ length: 300 }, (_, i) => `{"metadata":{"name":"app-${i}"},"status":{"sync":{"status":"Synced"}}}`).join(',')}]}`;
const QUERY_OUT = '[artifact a1 · argocd__list_applications · 18,000 chars · query items where status.sync.status == OutOfSync · 0 of 300 row(s) match]\nEvery row was checked: none matches.';

test('a raw result the agent read through expand_context is replaced by a pointer', () => {
  const turn = [
    call('c1', 'argocd__list_applications', { limit: 300 }),
    result('c1', RAW, 'a1'),
    call('c2', 'expand_context', { artifact_id: 'a1', query: { path: 'items', where: { field: 'status.sync.status', op: '==', value: 'OutOfSync' } } }),
    result('c2', QUERY_OUT, 'a2')
  ];
  const ev = extractEvidence(turn);
  assert.doesNotMatch(ev, /app-17/, 'raw rows are gone');
  assert.match(ev, /argocd__list_applications result a1 \([\d,]+ chars\) was read through expand_context/);
  assert.match(ev, /0 of 300 row\(s\) match/);
  assert.match(ev, /Every row was checked: none matches/);
  assert.ok(ev.length < 1000, `evidence is small, got ${ev.length}`);
});

test('a result the agent read whole stays whole', () => {
  const turn = [call('c1', 'k8s__get_pod', { name: 'harbor-core-0' }), result('c1', '{"image":"goharbor/harbor-core:v2.11"}', 'a1')];
  assert.match(extractEvidence(turn), /goharbor\/harbor-core:v2\.11/);
});

test('an expand_context call to an artifact from an earlier turn changes nothing in this turn', () => {
  const turn = [
    call('c1', 'k8s__get_pod', { name: 'x' }), result('c1', 'pod x image nginx', 'a9'),
    call('c2', 'expand_context', { artifact_id: 'old1', grep: 'x' }), result('c2', 'old line x', 'a10')
  ];
  const ev = extractEvidence(turn);
  assert.match(ev, /pod x image nginx/);
  assert.match(ev, /old line x/);
});

test('an artifact id inside a stringified query or with spaces still matches', () => {
  const turn = [
    call('c1', 'argocd__list_applications', {}), result('c1', RAW, 'a1'),
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'expand_context', arguments: '{"artifact_id":" a1 ","query":"{\\"path\\":\\"items\\"}"}' } }] },
    result('c2', QUERY_OUT, 'a2')
  ];
  assert.doesNotMatch(extractEvidence(turn), /app-17/);
});

test('arguments that are not JSON do not throw', () => {
  const turn = [
    call('c1', 'argocd__list_applications', {}), result('c1', 'small raw', 'a1'),
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'expand_context', arguments: '{not json' } }] },
    result('c2', 'Error: bad args', 'a2')
  ];
  assert.match(extractEvidence(turn), /small raw/);
});

test('only expand_context counts: another tool with an artifact_id argument hides nothing', () => {
  const turn = [
    call('c1', 'k8s__get_pod', { name: 'x' }), result('c1', 'pod x image nginx', 'a1'),
    call('c2', 'docs__fetch', { artifact_id: 'a1' }), result('c2', 'doc text', 'a2')
  ];
  assert.match(extractEvidence(turn), /pod x image nginx/);
});
