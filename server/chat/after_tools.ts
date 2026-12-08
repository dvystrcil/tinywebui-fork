/**
 * After tools (tinywebui-fork#24): follow-up MCP calls a model entry names
 * under `after`, each run when a named tool returns. This is the TinyWebUI
 * equivalent of an OWUI outlet filter: tor_campaign_state writing the
 * character sheet to the campaign wiki after tor_create_starting_hero, without
 * depending on the model choosing to save it.
 *
 * What it promises:
 * - It runs only after a call that ran and did not return an error. A call
 *   the user declined, or one a policy blocked, never ran, so it triggers
 *   nothing.
 * - No approval card. The operator wrote the pairing into config; the user
 *   already approved the call that triggers it. The follow-up may write.
 * - The model's result is untouched: the follow-up only reads it.
 * - A failure costs a notice, never the turn.
 * - A follow-up does not trigger further follow-ups: it is called on the hub
 *   directly, not through the tool executor.
 */
import { EVENT } from '../../shared/events.ts';
import type { Emit } from '../harness/types.ts';
import type { MessageRow } from '../store/messages.ts';
import type { ToolContext } from '../tools/types.ts';
import type { Hooks } from './tool_executor.ts';
import { recentUserText } from './context_tools.ts';

export interface AfterTool {
  /** The flat tool name, `<server>__<tool>`, whose return triggers the call. */
  when: string;
  /** The flat tool name to call. */
  call: string;
  /** What the notice calls it. Defaults to the `call` tool's name. */
  label?: string;
  /** Sent with every call, under `tool`, `args`, `result` and `userText`. */
  args?: Record<string, unknown>;
}

const KEYS = ['when', 'call', 'label', 'args'];

/** The part of the tool hub a follow-up call needs. */
export interface AfterHub {
  call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** Problems with one entry's `after` list, for the catalog check. */
export function afterProblems(list: unknown, at: string): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return [`${at} must be a list of { when, call, label?, args? }`];
  const out: string[] = [];
  list.forEach((a, i) => {
    const here = `${at}[${i}]`;
    if (!a || typeof a !== 'object' || Array.isArray(a)) { out.push(`${here} must be an object`); return; }
    for (const k of ['when', 'call']) {
      if (typeof a[k] !== 'string' || !a[k].trim()) out.push(`${here}.${k} must be a tool name (<server>__<tool>)`);
    }
    if (a.label !== undefined && typeof a.label !== 'string') out.push(`${here}.label must be a string`);
    if (a.args !== undefined && !(a.args && typeof a.args === 'object' && !Array.isArray(a.args))) out.push(`${here}.args must be an object`);
    for (const k of Object.keys(a)) {
      if (!KEYS.includes(k)) out.push(`${here}.${k} is not a known setting (known: ${KEYS.join(', ')})`);
    }
  });
  return out;
}

/**
 * The afterToolCall hook for an entry's `after` list, or null when it has
 * none. `rows` is read when a follow-up runs, for `userText`.
 */
export function afterHook({ list, hub, rows, ctx, emit, signal }: {
  list: AfterTool[] | undefined; hub: AfterHub | null | undefined; rows: Pick<MessageRow, 'role' | 'content'>[];
  ctx: ToolContext; emit: Emit; signal?: AbortSignal;
}): NonNullable<Hooks['afterToolCall']>[number] | null {
  if (!list?.length || !hub) return null;
  return async ({ name, args, result }) => {
    const text = String(result);
    if (/^Error\b/.test(text)) return undefined;
    for (const a of list) {
      if (a.when !== name) continue;
      if (signal?.aborted) throw new Error('Stopped.');
      const label = a.label || a.call;
      const callArgs = { ...(a.args || {}), tool: name, args, result: text, userText: recentUserText(rows) };
      let out: string;
      try {
        // Not approved as read-only: the hub must not put it to the gate again.
        out = String(await hub.call(a.call, callArgs, { ...ctx, approvedReadOnly: false }));
      } catch (err) {
        if (signal?.aborted) throw err;
        emit({ type: EVENT.NOTICE, text: `${label}: failed (${err.message}).` });
        continue;
      }
      if (/^Error\b/.test(out)) {
        emit({ type: EVENT.NOTICE, text: `${label}: failed (${out.slice(0, 300)}).` });
        continue;
      }
      const said = out.trim().split('\n')[0].slice(0, 200);
      emit({ type: EVENT.NOTICE, text: `${label}: done${said ? ` (${said})` : ''}.` });
    }
    return undefined;
  };
}
