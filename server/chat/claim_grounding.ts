/**
 * Claim grounding verifier (tinywebui-fork#38): the TinyWebUI port of OWUI's
 * claim_grounding_verifier outlet filter (dvystrcil/open-webui,
 * pipelines/claim_grounding_verifier). After an answer that used tools, an
 * independent judge model lists the claims the gathered tool data does not
 * support, and an "Unverified claims" note is appended to the answer.
 *
 * Why an active check: the homelab agent's DATA was accurate, but it invented
 * RATIONALE ("harbor-core is a Java/JVM service, set -Xmx3g" with a Go image
 * in its own tool output). A "verify before asserting" prompt did not stop it
 * (4/4 runs). The judge checks grounding against the gathered data, not world
 * knowledge, so it catches that without knowing harbor is Go.
 *
 * What it promises:
 * - Off unless a model entry turns it on (`claimGroundingVerifier`).
 * - Only a turn that made tool calls is judged: with no tool data there is
 *   nothing to ground against.
 * - It only appends. A judge that times out, errors or answers with something
 *   that is not a JSON array costs a log line, never the answer, and never
 *   holds the turn longer than `timeoutSeconds`.
 *
 * Judge (measured, dvystrcil/open-webui#143): gemma4:26b-a4b-it-qat scored
 * recall 5/5, specificity 4/5, real 4/4 there. llama3.2:3b flagged every
 * answer and missed 3 of 4 real confabulations: do not use a 3B judge. Use a
 * different model from the agent's, for independence.
 */
import { post, streamChunks } from '../harness/provider.ts';
import type { ProviderConfig, Usage } from '../harness/types.ts';
import type { NewMessage } from '../store/messages.ts';
import { logger, type Logger } from '../log.ts';
import type { Hooks } from './tool_executor.ts';
import { EXPAND_CONTEXT } from '../tools/context_tool.ts';
import { DIGEST_HEAD, DIGEST_TAIL } from './compact.ts';

export interface ClaimGroundingVerifier {
  /** false keeps the settings but skips the check. Default true. */
  enabled?: boolean;
  /** The catalog entry id of the judge model (enabled or not). */
  judgeModel: string;
  /** Longest the turn waits on the judge before giving up. Default 120. */
  timeoutSeconds?: number;
  /** Most characters of tool data sent to the judge. Default 200000. */
  maxEvidenceChars?: number;
  /** Most characters of the answer sent to the judge. Default 6000. */
  maxAnswerChars?: number;
}

const KEYS = ['enabled', 'judgeModel', 'timeoutSeconds', 'maxEvidenceChars', 'maxAnswerChars'];
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const DEFAULT_MAX_EVIDENCE_CHARS = 200_000;
export const DEFAULT_MAX_ANSWER_CHARS = 6000;

/** Problems with one entry's `claimGroundingVerifier`, for the catalog check. */
export function claimGroundingProblems(v: unknown, at: string): string[] {
  if (v === undefined) return [];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [`${at} must be an object { judgeModel, enabled?, timeoutSeconds?, maxEvidenceChars?, maxAnswerChars? }`];
  const o = v as Record<string, unknown>;
  const out: string[] = [];
  if (typeof o.judgeModel !== 'string' || !o.judgeModel.trim()) out.push(`${at}.judgeModel must be a model id`);
  if (o.enabled !== undefined && typeof o.enabled !== 'boolean') out.push(`${at}.enabled must be true or false`);
  if (o.timeoutSeconds !== undefined && !(typeof o.timeoutSeconds === 'number' && o.timeoutSeconds > 0 && o.timeoutSeconds <= 600)) {
    out.push(`${at}.timeoutSeconds must be a number of seconds, more than 0 and at most 600`);
  }
  for (const k of ['maxEvidenceChars', 'maxAnswerChars']) {
    if (o[k] !== undefined && !(Number.isInteger(o[k]) && (o[k] as number) > 0)) out.push(`${at}.${k} must be a whole number > 0`);
  }
  for (const k of Object.keys(o)) {
    if (!KEYS.includes(k)) out.push(`${at}.${k} is not a known setting (known: ${KEYS.join(', ')})`);
  }
  return out;
}

const PROMPT = `You are a strict claim-grounding checker. You are NOT judging whether claims are true in the world — only whether the PROPOSAL's factual/technical claims are SUPPORTED BY THE GATHERED TOOL DATA below.

A claim is GROUNDED only if the tool data directly supports it. A claim asserted with no supporting evidence in the tool data is UNGROUNDED — flag it, even if it sounds plausible. Pay special attention to claims inside rationales/justifications (a runtime, language, framework, version, size, or internal mechanism) that the data never establishes.

Return ONLY a JSON array. Each element: {"claim": "<short quote>", "why": "<what evidence is missing>"}. If every claim is grounded, return [].

=== TOOL DATA THE AGENT GATHERED ===
{evidence}

=== THE AGENT'S PROPOSAL ===
{proposal}

JSON array of ungrounded claims:`;

/** Whether any assistant round in the turn called a tool. */
const madeToolCalls = (turn: NewMessage[]) => turn.some((m) => m.role === 'assistant' && m.tool_calls?.length);

/** The artifact ids this turn's expand_context calls read. */
function expandedArtifacts(turn: NewMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const m of turn) {
    if (m.role !== 'assistant') continue;
    for (const c of m.tool_calls || []) {
      if (c.function.name !== EXPAND_CONTEXT) continue;
      try {
        const id = String(JSON.parse(c.function.arguments || '{}')?.artifact_id ?? '').trim();
        if (id) ids.add(id);
      } catch { /* unreadable arguments read nothing */ }
    }
  }
  return ids;
}

/**
 * The tool data the agent gathered this turn: each call (name and arguments)
 * and each result, plus the context tools' blocks. Kubernetes managedFields
 * are dropped so real data is not crowded out of the budget.
 *
 * A raw result the agent then read through expand_context is replaced by a
 * one-line pointer: the expand_context results are what the agent actually
 * used, and they are short. Sent raw, a 1.2 MB list_applications page filled
 * the judge's budget on its own, and the judge flagged true claims the agent
 * had from query results it never saw (chat 98335572, 2026-12-09).
 *
 * The pointer keeps the result's head and tail, as the compaction digest does.
 * A bare pointer left the judge only a grep "no match" in chat d8432b24
 * (2026-12-09): it never saw a sync status field or the list's totalItems,
 * which sit in the head and tail, and it flagged two true claims.
 */
export function extractEvidence(turn: NewMessage[], context: string[] = []): string {
  const parts: string[] = [...context];
  const expanded = expandedArtifacts(turn);
  const names = new Map<string, string>();
  for (const m of turn) {
    if (m.role === 'assistant') {
      for (const c of m.tool_calls || []) {
        names.set(c.id, c.function.name);
        parts.push(`${c.function.name} ${c.function.arguments || ''}`);
      }
    } else if (m.role === 'tool' && typeof m.content === 'string') {
      parts.push(m.artifact_id && expanded.has(m.artifact_id)
        ? pointer(names.get(m.tool_call_id ?? '') || 'tool', m.artifact_id, m.content)
        : m.content);
    }
  }
  return oneLine(dropManagedFields(parts.join('\n')));
}

const dropManagedFields = (s: string) => s.replace(/"managedFields":\s*\[.*?\]\s*,?/gs, '');

/**
 * A raw result the agent read through expand_context: its head and tail, and
 * how much is left out. managedFields go first, so a cut cannot leave an
 * unclosed `"managedFields": [` for the final strip to run past.
 */
function pointer(tool: string, id: string, content: string): string {
  const text = dropManagedFields(content);
  const elided = text.length - DIGEST_HEAD - DIGEST_TAIL;
  const label = `[${tool} result ${id} (${content.length.toLocaleString('en-US')} chars) was read through expand_context; what the agent read is below.`;
  if (elided <= 0) return `${label} Whole result:]\n${text}`;
  return `${label} Its head and tail:]\n${text.slice(0, DIGEST_HEAD)}\n… ${elided.toLocaleString('en-US')} chars elided …\n${text.slice(-DIGEST_TAIL)}`;
}

/**
 * The `{ claim, why }` list from the judge's reply, read out of any prose
 * around it. Anything else is [], so a confused judge flags nothing.
 */
export function parseUngrounded(text: string): { claim: string; why: string }[] {
  const m = /\[.*\]/s.exec(text || '');
  if (!m) return [];
  let arr: unknown;
  try { arr = JSON.parse(m[0]); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((e) => e && typeof e === 'object' && (e as Record<string, unknown>).claim)
    .map((e) => ({ claim: String(e.claim), why: e.why == null ? '' : String(e.why) }));
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The note appended to the answer: markdown only, since the page escapes
 * HTML (an HTML-comment marker, as OWUI used, would show as text). Empty when
 * there is nothing to flag.
 */
export function formatNote(claims: { claim: string; why: string }[], truncated?: { sent: number; total: number }): string {
  if (!claims.length) return '';
  const lines = ['', '', '---', '> ⚠️ **Unverified claims**: asserted without support in the gathered tool data; verify before acting:'];
  for (const c of claims) lines.push(`> - *${oneLine(c.claim)}*${c.why ? ` — ${oneLine(c.why)}` : ''}`);
  if (truncated) {
    lines.push(`> _Note: the tool data was cut to ${truncated.sent.toLocaleString('en-US')} of ${truncated.total.toLocaleString('en-US')}`
      + ' characters, so a claim may be supported by data the checker did not see._');
  }
  return lines.join('\n');
}

/**
 * One tool-free request to the judge, temperature 0 and no thinking level
 * (a reasoning judge spends its budget on hidden tokens and answers empty).
 */
async function askJudge(cfg: ProviderConfig, prompt: string, signal: AbortSignal, onUsage?: (usage: Usage) => void): Promise<string> {
  const extraBody = { ...(cfg.extraBody || {}) };
  for (const k of ['tools', 'tool_choice', 'parallel_tool_calls']) delete extraBody[k];
  const judgeCfg: ProviderConfig = { ...cfg, systemPrompt: '', temperature: 0, maxTokens: 1200, cache: false, extraBody, thinkingLevel: null };
  // Retry notices would land in the chat's transcript; the judge is not worth a line there.
  const res = await post(judgeCfg, { turn: [{ role: 'user', content: prompt }], tools: [], lastCall: true, epochIndex: -1 },
    signal, new Set(), () => {});
  let text = '';
  let usage: Usage | null = null;
  try {
    for await (const chunk of streamChunks(res)) {
      if (chunk.usage) usage = chunk.usage;
      if (chunk.error) throw new Error(chunk.error.message || 'provider error');
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) text += delta;
    }
  } finally {
    // Billed even when the reply breaks off.
    if (usage) onUsage?.(usage);
  }
  return text;
}

const defaultLog = logger('claim-check');

/**
 * The afterAnswer hook for an entry's `claimGroundingVerifier`, or null when
 * it is unset or off. `judge` resolves the judge's provider config when a
 * check runs; `onUsage` is handed what the judge's request cost.
 */
export function claimGroundingHook({ settings, judge, log = defaultLog, onUsage }: {
  settings: ClaimGroundingVerifier | undefined | null;
  judge: () => ProviderConfig | null;
  log?: Pick<Logger, 'info' | 'warn'>;
  onUsage?: (model: string, usage: Usage) => void;
}): NonNullable<Hooks['afterAnswer']>[number] | null {
  if (!settings || settings.enabled === false || !settings.judgeModel) return null;
  const timeoutMs = (settings.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1000;
  const maxEvidence = settings.maxEvidenceChars || DEFAULT_MAX_EVIDENCE_CHARS;
  const maxAnswer = settings.maxAnswerChars || DEFAULT_MAX_ANSWER_CHARS;
  return async ({ answer, turn, context, signal }) => {
    if (!madeToolCalls(turn)) {
      log.info('skip: no tool calls this turn');
      return undefined;
    }
    const evidence = extractEvidence(turn, context);
    if (!evidence || !answer.trim()) {
      log.info('skip: no tool data or no answer to check');
      return undefined;
    }
    const cfg = judge();
    if (!cfg) {
      log.warn(`skip: judge model "${settings.judgeModel}" is not in the catalog`);
      return undefined;
    }
    const prompt = PROMPT
      .replace('{evidence}', () => evidence.slice(0, maxEvidence))
      .replace('{proposal}', () => answer.slice(0, maxAnswer));
    const started = Date.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let reply: string;
    try {
      // Raced as well as aborted: a request that ignores its signal still
      // cannot hold the turn past the timeout.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no reply in ${timeoutMs / 1000}s`)), timeoutMs);
      });
      try { reply = await Promise.race([askJudge(cfg, prompt, both, (u) => onUsage?.(cfg.model, u)), late]); }
      finally { clearTimeout(timer); }
    } catch (err) {
      if (signal?.aborted) throw err;
      log.warn(`judge ${cfg.model} failed after ${Date.now() - started} ms (${timeout.aborted ? `timed out at ${timeoutMs / 1000}s` : err.message}); answer left as it was`);
      return undefined;
    }
    const claims = parseUngrounded(reply);
    if (!claims.length && !/\[\s*\]/.test(reply)) {
      log.warn(`judge ${cfg.model} reply was not a JSON array of claims; answer left as it was: ${oneLine(reply).slice(0, 200)}`);
      return undefined;
    }
    log.info(`judge ${cfg.model} evidence=${evidence.length}c ungrounded=${claims.length} in ${Date.now() - started} ms`
      + (claims.length ? `: ${claims.map((c) => JSON.stringify(c.claim.slice(0, 60))).join(', ')}` : ''));
    const note = formatNote(claims, evidence.length > maxEvidence ? { sent: maxEvidence, total: evidence.length } : undefined);
    return note ? { append: note } : undefined;
  };
}
