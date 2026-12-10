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
  assert.ok(ev.length < 2000, `evidence is small, got ${ev.length}`);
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

// Chat d8432b24 turn 2 (2026-12-09): the agent's only expand_context read of
// a 695,061-char list_applications page was a grep "no match" for OutOfSync.
// With the bare pointer the judge got 503 chars, never saw a sync status
// field or totalItems, and flagged "All 246 ... Synced" and "No applications
// are OutOfSync". The pointer keeps the result's head and tail, as the
// compaction digest does: the tail of a list carries totalItems.
const TAILED = `{"items":[${Array.from({ length: 300 }, (_, i) => `{"metadata":{"name":"app-${i}"},"status":{"sync":{"status":"Synced"}}}`).join(',')}],"metadata":{"totalItems":300,"hasMore":false}}`;
const NO_MATCH = '[artifact a1 · argocd__list_applications · 21,000 chars · no match for /OutOfSync/i] Every field of this JSON was searched: no value or key matches.';

test('the pointer keeps the head and tail of the raw result', () => {
  const turn = [
    call('c1', 'argocd__list_applications', { limit: 300 }), result('c1', TAILED, 'a1'),
    call('c2', 'expand_context', { artifact_id: 'a1', grep: 'OutOfSync' }), result('c2', NO_MATCH, 'a2')
  ];
  const ev = extractEvidence(turn);
  assert.match(ev, /"name":"app-0"\},"status":\{"sync":\{"status":"Synced"\}/, 'head: the first row and its sync field');
  assert.match(ev, /"totalItems":300,"hasMore":false/, 'tail: the list totals');
  assert.match(ev, /[\d,]+ chars elided/, 'says what is left out');
  assert.doesNotMatch(ev, /app-150/, 'the middle stays out');
  assert.match(ev, /no match for \/OutOfSync\/i/);
  assert.ok(ev.length < 2000, `evidence stays small, got ${ev.length}`);
});

test('managedFields in the raw result cannot eat evidence after the cut head', () => {
  const raw = `{"metadata":{"name":"p","managedFields":[${('{"manager":"kubectl","x":"' + 'y'.repeat(50) + '"},').repeat(20)}{"m":1}]},"spec":{"pad":"${'z'.repeat(2000)}"},"status":{"phase":"Running"}}`;
  const turn = [
    call('c1', 'k8s__get_pod', { name: 'p' }), result('c1', raw, 'a1'),
    call('c2', 'expand_context', { artifact_id: 'a1', grep: 'phase' }), result('c2', 'GREP-OUT [phase]: Running', 'a2')
  ];
  const ev = extractEvidence(turn);
  assert.match(ev, /GREP-OUT \[phase\]: Running/, 'the expand_context result survives');
  assert.doesNotMatch(ev, /"manager":"kubectl"/, 'managedFields are dropped before the head is cut');
});

test('a short raw result the agent also expanded goes in whole, with nothing elided', () => {
  const turn = [
    call('c1', 'k8s__get_pod', { name: 'p' }), result('c1', 'SHORT-RAW pod p image nginx:1.27', 'a1'),
    call('c2', 'expand_context', { artifact_id: 'a1', grep: 'image' }), result('c2', 'image nginx:1.27', 'a2')
  ];
  const ev = extractEvidence(turn);
  assert.equal(ev.match(/SHORT-RAW/g)?.length, 1, 'once, not head and tail overlapping');
  assert.doesNotMatch(ev, /elided/);
});
