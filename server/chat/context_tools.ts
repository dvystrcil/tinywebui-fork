/**
 * Context tools (tinywebui-fork#24): read-only MCP tools a model entry names
 * under `context`, called before the model's first round of every turn. Their
 * text goes to the model with the user's message, so it does not depend on
 * the model choosing to search. This is the "retrieve first, don't ask"
 * pattern of OWUI's inlet filters (tor_rulebook_grounder, tor_campaign_state),
 * which measured a model consulting optional retrieval tools on 4 of 36 rules
 * questions.
 *
 * What it promises:
 * - Only read-only tools run. A context call skips the approval card, so a
 *   tool that may write is refused at the call, with a notice.
 * - A failure costs the block, never the turn: the turn goes on without it
 *   and a notice says why. An empty result adds nothing.
 * - No relevance gate: whatever the tool returns is sent. Gating, if any,
 *   is the tool's job; tor_rulebook_grounder found no gate that was safe.
 * - The block rides on the latest user message, on the wire only. The system
 *   prompt and every earlier message keep their bytes, so the provider's
 *   prompt cache still covers the history, and the transcript keeps what the
 *   user wrote.
 */
import { EVENT } from '../../shared/events.ts';
import type { ChatMessage, Emit } from '../harness/types.ts';
import type { MessageRow } from '../store/messages.ts';
import { NO_OUTPUT, type ToolContext } from '../tools/types.ts';

export interface ContextTool {
  /** The flat tool name, `<server>__<tool>`. */
  tool: string;
  /** What the notice calls it. Defaults to the tool name. */
  label?: string;
  /** Text put above the result, e.g. how the model should use it. */
  header?: string;
  /** Sent with every call, under `query` and `userText`. */
  args?: Record<string, unknown>;
  /** The most characters of the result sent on. Default DEFAULT_MAX_CHARS. */
  maxChars?: number;
}

export const DEFAULT_MAX_CHARS = 16000;
/** How much of the chat's user text a context call is given. */
export const USER_TEXT_CHARS = 8000;

/** The part of the tool hub a context call needs. */
export interface ContextHub {
  isReadOnly?(name: string, args?: Record<string, unknown>): boolean;
  call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** The text of one stored message, images and other parts left out. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
  return '';
}

/** The chat's user messages, newest first, up to `cap` characters in all. */
export function recentUserText(rows: Pick<MessageRow, 'role' | 'content'>[], cap = USER_TEXT_CHARS): string[] {
  const out: string[] = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0 && used < cap; i--) {
    if (rows[i].role !== 'user') continue;
    const t = textOf(rows[i].content).slice(0, cap - used);
    if (!t) continue;
    out.push(t);
    used += t.length;
  }
  return out;
}

/** Problems with one entry's `context` list, for the catalog check. */
export function contextProblems(list: unknown, at: string): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return [`${at} must be a list of { tool, label?, header?, args?, maxChars? }`];
  const out: string[] = [];
  list.forEach((c, i) => {
    const here = `${at}[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) { out.push(`${here} must be an object`); return; }
    if (typeof c.tool !== 'string' || !c.tool.trim()) out.push(`${here}.tool must be a tool name (<server>__<tool>) in context`);
    for (const k of ['label', 'header']) if (c[k] !== undefined && typeof c[k] !== 'string') out.push(`${here}.${k} must be a string`);
    if (c.args !== undefined && !(c.args && typeof c.args === 'object' && !Array.isArray(c.args))) out.push(`${here}.args must be an object`);
    if (c.maxChars !== undefined && !(Number.isInteger(c.maxChars) && c.maxChars > 0)) out.push(`${here}.maxChars must be a whole number > 0`);
    for (const k of Object.keys(c)) {
      if (!['tool', 'label', 'header', 'args', 'maxChars'].includes(k)) out.push(`${here}.${k} is not a known setting (known: tool, label, header, args, maxChars)`);
    }
  });
  return out;
}

/**
 * Calls each context tool in order and returns the blocks to send, in config
 * order. Never throws for a tool's failure; a stopped run still throws.
 */
export async function gatherContext({ list, hub, rows, ctx, emit, signal }: {
  list: ContextTool[] | undefined; hub: ContextHub | null | undefined; rows: Pick<MessageRow, 'role' | 'content'>[];
  ctx: ToolContext; emit: Emit; signal?: AbortSignal;
}): Promise<string[]> {
  if (!list?.length || !hub) return [];
  const userText = recentUserText(rows);
  const query = userText[0] ?? '';
  const blocks: string[] = [];
  for (const c of list) {
    if (signal?.aborted) throw new Error('Stopped.');
    const label = c.label || c.tool;
    const args = { ...(c.args || {}), query, userText };
    if (!hub.isReadOnly?.(c.tool, args)) {
      emit({ type: EVENT.NOTICE, text: `${label}: not added. ${c.tool} is not declared read-only, and a context tool runs without approval.` });
      continue;
    }
    let result: string;
    try {
      result = String(await hub.call(c.tool, args, { ...ctx, approvedReadOnly: true }));
    } catch (err) {
      if (signal?.aborted) throw err;
      emit({ type: EVENT.NOTICE, text: `${label}: not added (${err.message}).` });
      continue;
    }
    if (/^Error\b/.test(result)) {
      emit({ type: EVENT.NOTICE, text: `${label}: not added (${result.slice(0, 300)}).` });
      continue;
    }
    let body = result.trim();
    if (!body || body === NO_OUTPUT) continue;
    const max = c.maxChars || DEFAULT_MAX_CHARS;
    if (body.length > max) body = `${body.slice(0, max)}\n[cut: ${(body.length - max).toLocaleString('en-US')} more characters not sent]`;
    blocks.push([c.header?.trim(), body].filter(Boolean).join('\n\n'));
    emit({ type: EVENT.NOTICE, text: `${label}: added (${body.length.toLocaleString('en-US')} characters).` });
  }
  return blocks;
}

/**
 * Puts the blocks in front of the latest user message's text, on a copy.
 * The user's words stay last, so they still read as the question.
 */
export function injectContext(messages: ChatMessage[], blocks: string[]): ChatMessage[] {
  if (!blocks.length) return messages;
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0) return messages;
  const lead = `${blocks.join('\n\n')}\n\n---\n\n`;
  const m = messages[i] as ChatMessage & { content: unknown };
  const content = Array.isArray(m.content)
    ? [{ type: 'text', text: lead }, ...m.content]
    : `${lead}${typeof m.content === 'string' ? m.content : ''}`;
  const out = messages.slice();
  out[i] = { ...m, content } as ChatMessage;
  return out;
}
