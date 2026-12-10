/**
 * expand_context -- the restore half of compaction.
 *
 * Dropping content from the window is only safe if something in what remains
 * can bring it back. Every compacted tool result keeps its artifact id, and
 * this tool reads the stored text by that id.
 *
 * It is deliberately built on grep-and-window semantics rather than on semantic
 * search: the artifact is an opaque blob from an arbitrary MCP server, so there
 * is no schema to rank against and no safe assumption about what "relevant"
 * means. Line matching and byte offsets work on anything, are deterministic,
 * and cost nothing to run. Expansions are appended like any other tool result,
 * so they never disturb the cached prefix.
 */

import type { ArtifactRow } from '../store/messages.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

export const EXPAND_CONTEXT = 'expand_context';

/**
 * Where the substantial prose actually sits.
 *
 * A scraped page is mostly navigation, bylines and short boilerplate; the
 * article itself is the handful of long lines among them. A stub that keeps
 * only the ends leaves the model guessing at `offset=` values, which is the
 * expensive failure -- each blind guess costs a whole round and comes back with
 * sidebar links. Listing where the long lines start turns that into one aimed
 * read.
 *
 * Character offsets, not line numbers, because that is what expand_context's
 * `offset` takes. Generic and deterministic: it measures line lengths and
 * nothing else, and never looks at what a tool is.
 */
export const MAP_MIN_LINE = 200;
export const MAP_MAX_ENTRIES = 12;

export function textMap(text: unknown): string {
  const rows: { pos: number; len: number }[] = [];
  let pos = 0;
  for (const line of String(text ?? '').split('\n')) {
    const len = line.trim().length;
    if (len >= MAP_MIN_LINE) rows.push({ pos, len });
    pos += line.length + 1;
  }
  if (!rows.length) return '';

  // Longest first so the densest prose survives the cut, then back into reading
  // order -- the model pages forward, so the list has to read forward too.
  const top = rows.slice().sort((a, b) => b.len - a.len || a.pos - b.pos).slice(0, MAP_MAX_ENTRIES);
  top.sort((a, b) => a.pos - b.pos);
  const omitted = rows.length - top.length;

  return `Long text at offset= ${top.map((r) => `${r.pos} (${r.len} chars)`).join(', ')}`
    + (omitted > 0 ? `, +${omitted} more` : '');
}

export function expandToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: EXPAND_CONTEXT,
      description: [
        'Read the full text of an earlier tool result that was compacted out of the',
        'conversation. Compacted results appear as "[compacted: artifact <id> ...]" and',
        'show only their first and last few hundred characters.',
        '',
        'Use grep to find the part you need (case-insensitive regular expression, matched',
        'per line), or offset/limit to page through the text. With neither, returns the',
        'beginning. Output is capped, so prefer a specific grep over paging.',
        '',
        'For a JSON result, query picks rows out of an array in one call: path to the array,',
        'an optional where filter, and the fields to return. Example, names of Degraded apps:',
        '{"path": "items", "where": {"field": "status.health.status", "op": "==", "value": "Degraded"},',
        '"fields": ["metadata.name"]}. Prefer query over grep and paging for JSON.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          artifact_id: {
            type: 'string',
            description: 'The id shown in the compacted marker, e.g. "a1b2c3d4".'
          },
          grep: {
            type: 'string',
            description:
              'Case-insensitive regular expression. Returns matching lines with surrounding context.'
          },
          context_lines: {
            type: 'integer',
            description: 'Lines of context to show around each grep match. Default 2.'
          },
          offset: {
            type: 'integer',
            description: 'Character offset to start reading from. Ignored when grep is given.'
          },
          limit: {
            type: 'integer',
            description: 'Maximum characters to return. Capped by the server budget.'
          },
          query: {
            type: 'object',
            description:
              'Structured query over a JSON artifact. Field paths are dot-separated (status.sync.status). Takes precedence over grep and offset.',
            properties: {
              path: { type: 'string', description: 'Dot path to the array of rows, e.g. "items". Empty: the top level must be the array.' },
              where: {
                type: 'object',
                description: 'Keep rows whose field equals (==) or differs from (!=) value. Exact, case-sensitive. Omit to keep every row.',
                properties: {
                  field: { type: 'string' },
                  op: { type: 'string', enum: ['==', '!='] },
                  value: {}
                },
                required: ['field', 'op', 'value']
              },
              fields: {
                type: 'array',
                items: { type: 'string' },
                description: 'Dot paths to return from each row. Omit for whole rows (large).'
              }
            }
          }
        },
        required: ['artifact_id']
      }
    }
  };
}

function header(artifact: ArtifactRow, note: string) {
  return `[artifact ${artifact.id} · ${artifact.tool_name} · ${artifact.char_len.toLocaleString('en-US')} chars · ${note}]`;
}

/** Longest line, past which a JSON artifact is greped indented (see greppable). */
const LONG_LINE = 2000;

/**
 * The text grep reads. grep is per line, and many servers send JSON on one
 * line (mcp-for-argocd's list_applications: 515 KB for 100 apps), so every
 * pattern matched that one line, which no budget can show, or missed. JSON
 * with a line past LONG_LINE is greped indented, one field per line; the
 * stored text, and offset/limit paging over it, stay as the server sent them.
 */
function greppable(text: string): { text: string; json: boolean } {
  const t = text.trimStart();
  if (t[0] !== '{' && t[0] !== '[') return { text, json: false };
  if (!text.split('\n').some((l) => l.length > LONG_LINE)) return { text, json: false };
  try { return { text: JSON.stringify(JSON.parse(text), null, 2), json: true }; }
  catch { return { text, json: false }; }
}

function grepView(raw: string, pattern: string, contextLines: number, budget: number, artifact: ArtifactRow) {
  const { text, json } = greppable(raw);
  const asJson = json ? ' (JSON, indented to one field per line)' : '';
  let re;
  try {
    re = new RegExp(pattern, 'i');
  } catch (err) {
    return `Error: invalid regular expression ${JSON.stringify(pattern)}: ${err.message}`;
  }

  const lines = text.split('\n');
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hits.push(i);
  if (!hits.length) {
    // A bare "no match" costs a full round and returns nothing to act on, so the
    // miss carries the same offset map the stub does: the next call can aim at
    // real text instead of guessing another pattern.
    // For JSON the miss is conclusive (every field was a line), and a map of
    // the indented copy's offsets would not match offset/limit over the raw text.
    if (json) {
      return [
        header(artifact, `no match for /${pattern}/i${asJson}`),
        'Every field of this JSON was searched: no value or key matches.'
      ].join('\n');
    }
    const map = textMap(text);
    return [
      header(artifact, `no match for /${pattern}/i`),
      map || 'No long text blocks -- this artifact is short lines throughout.',
      'Try a broader pattern, or read a window with offset/limit.'
    ].join('\n');
  }

  // Merge overlapping context windows so a dense run of matches prints once.
  const ranges: { from: number; to: number }[] = [];
  for (const i of hits) {
    const from = Math.max(0, i - contextLines);
    const to = Math.min(lines.length - 1, i + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }

  const out = [header(artifact, `${hits.length} line(s) match /${pattern}/i${asJson}`)];
  let used = out[0].length;
  let shown = 0;
  for (const r of ranges) {
    const block = lines
      .slice(r.from, r.to + 1)
      .map((l, k) => `${String(r.from + k + 1).padStart(6)}│${l}`)
      .join('\n');
    if (used + block.length > budget) {
      out.push(`… ${ranges.length - shown} more match group(s) omitted; narrow the pattern.`);
      break;
    }
    out.push(block);
    used += block.length + 2;
    shown++;
  }
  return out.join('\n\n');
}

function windowView(text: string, offset: number, limit: number, budget: number, artifact: ArtifactRow) {
  const start = Math.max(0, Math.min(offset, text.length));
  const size = Math.min(limit > 0 ? limit : budget, budget);
  const slice = text.slice(start, start + size);
  const end = start + slice.length;
  const note = `chars ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}`;
  const more = end < text.length
    ? `\n[… ${(text.length - end).toLocaleString('en-US')} chars remain; continue with offset=${end}.]`
    : '';
  return `${header(artifact, note)}\n${slice}${more}`;
}

/**
 * query: path, where, fields over a JSON artifact (tinywebui-fork#42).
 *
 * grep answers "which lines mention X"; a question about a list of objects
 * ("which apps are OutOfSync") needs the row a value belongs to, which grep
 * over a 600 KB JSON blob reaches only by paging. This parses once and walks
 * the rows. Deterministic like the other views, and deliberately tiny: one
 * equality filter and a field list, not jq. Each row prints as one JSON line,
 * so the output stays parseable when the budget cuts it.
 */
type Where = { field: string; op: string; value: unknown };

function at(value: unknown, path: string): unknown {
  let cur = value;
  for (const key of path.split('.').filter(Boolean)) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

const exists = (value: unknown, path: string) => {
  const keys = path.split('.').filter(Boolean);
  const parent = keys.length > 1 ? at(value, keys.slice(0, -1).join('.')) : value;
  return parent != null && typeof parent === 'object' && keys.at(-1)! in (parent as object);
};

/** Strings compare as themselves, anything else as its JSON text: "2" matches 2, true matches true. */
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function queryView(raw: string, rawQuery: unknown, budget: number, artifact: ArtifactRow) {
  let q = rawQuery;
  if (typeof q === 'string') {
    try { q = JSON.parse(q); } catch { return 'Error: query must be an object like {"path": "items", "where": {...}, "fields": [...]}.'; }
  }
  if (!q || typeof q !== 'object' || Array.isArray(q)) return 'Error: query must be an object like {"path": "items", "where": {...}, "fields": [...]}.';
  const { path = '', where, fields } = q as { path?: unknown; where?: unknown; fields?: unknown };

  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { return `Error: artifact ${artifact.id} is not JSON, so query cannot read it. Use grep, or offset/limit.`; }

  const pathText = String(path ?? '');
  const rows = pathText ? at(data, pathText) : data;
  if (!Array.isArray(rows)) {
    if (rows === undefined && pathText && !exists(data, pathText)) {
      const top = data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data).join(', ') : kind(data);
      return `Error: path "${pathText}" does not exist; top-level keys: ${top}.`;
    }
    const keys = rows && typeof rows === 'object' ? `; its keys: ${Object.keys(rows).slice(0, 30).join(', ')}` : '';
    return `Error: path "${pathText || '(top level)'}" is ${kind(rows) === 'object' || kind(rows) === 'array' ? 'an' : 'a'} ${kind(rows)}, not an array${keys}.`;
  }

  const conds: Where[] = [];
  for (const w of where == null ? [] : Array.isArray(where) ? where : [where]) {
    const c = w as Partial<Where>;
    if (!c || typeof c !== 'object' || typeof c.field !== 'string' || !c.field) return 'Error: where needs a field (dot path), an op and a value.';
    if (c.op !== '==' && c.op !== '!=') return `Error: where.op must be "==" or "!=", got ${JSON.stringify(c.op)}.`;
    conds.push({ field: c.field, op: c.op, value: c.value });
  }
  if (fields != null && (!Array.isArray(fields) || fields.some((f) => typeof f !== 'string'))) {
    return 'Error: fields must be an array of dot paths, e.g. ["metadata.name"].';
  }
  const pick = fields as string[] | undefined;

  const hits = rows.filter((row) => conds.every((c) => (asText(at(row, c.field)) === asText(c.value)) === (c.op === '==')));
  const filter = conds.map((c) => `${c.field} ${c.op} ${asText(c.value)}`).join(' and ');
  const note = `query ${pathText || '(top level)'}${filter ? ` where ${filter}` : ''} · ${hits.length} of ${rows.length} row(s) match`;
  if (!hits.length) return `${header(artifact, note)}\nEvery row was checked: none matches.`;

  const out = [header(artifact, note)];
  let used = out[0].length;
  for (let i = 0; i < hits.length; i++) {
    const row = hits[i];
    const line = JSON.stringify(pick?.length ? Object.fromEntries(pick.map((f) => [f, at(row, f) ?? null])) : row);
    if (used + line.length + 1 > budget) {
      out.push(`… ${hits.length - i} more row(s) omitted; narrow where or ask for fewer fields.`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
}

/** Runs one expansion. Returns a string, like every other tool result. */
export function callExpand(args: ToolArgs, { store, chatId, budget = 8000 }: Pick<ToolContext, 'store' | 'chatId'> & { budget?: number }): string {
  const id = String(args?.artifact_id || '').trim();
  if (!id) return 'Error: artifact_id is required.';

  // Scoped to the conversation that produced it at the query level: artifact ids
  // are short, and one chat must not be able to read another's tool output by guessing.
  const artifact = store.messages.getArtifact(id, chatId);
  if (!artifact) return `Error: no artifact "${id}". Ids appear in the "[compacted: artifact <id> ...]" marker.`;

  if (args.query != null && args.query !== '') return queryView(artifact.content, args.query, budget, artifact);
  if (args.grep) {
    const ctx = Number.isInteger(args.context_lines) ? Math.max(0, Math.min(args.context_lines, 20)) : 2;
    return grepView(artifact.content, String(args.grep), ctx, budget, artifact);
  }
  return windowView(artifact.content, Number(args.offset) || 0, Number(args.limit) || 0, budget, artifact);
}
