import type { McpServerSpec } from './config/config.ts';

/**
 * `hiddenTools` on a server's spec: tools from that server the deployment
 * never offers. It travels with the server's definition, so it is not the
 * global disabledTools: a key set in code is locked in the page, and a
 * code-set disabledTools would make every tool switch in the composer fail.
 * Names are the server's own, without the `server__` prefix.
 */
export function hiddenToolsProblems(name: string, spec: McpServerSpec): string[] {
  const hidden = spec.hiddenTools as unknown;
  if (hidden === undefined) return [];
  const ok = Array.isArray(hidden) && hidden.every((t) => typeof t === 'string' && t.trim());
  return ok ? [] : [`mcpServers.${name}.hiddenTools must be a list of tool names`];
}

/** True when `spec` hides the server's tool `tool`. */
export function isHidden(spec: McpServerSpec | undefined, tool: string): boolean {
  return Array.isArray(spec?.hiddenTools) && (spec.hiddenTools as unknown[]).includes(tool);
}

/**
 * `hiddenArgs` on a server's spec: argument names the deployment never offers
 * on any of that server's tools, and never sends. For an argument a server adds
 * to every tool that the deployment has already fixed, such as
 * mcp-for-argocd's `argocdBaseUrl`: its description's example URL was copied
 * into a real call, which the server refused for want of a token.
 */
export function hiddenArgsProblems(name: string, spec: McpServerSpec): string[] {
  const hidden = spec.hiddenArgs as unknown;
  if (hidden === undefined) return [];
  const ok = Array.isArray(hidden) && hidden.every((a) => typeof a === 'string' && a.trim());
  return ok ? [] : [`mcpServers.${name}.hiddenArgs must be a list of argument names`];
}

const hiddenArgsOf = (spec: McpServerSpec | undefined): string[] =>
  Array.isArray(spec?.hiddenArgs) ? (spec.hiddenArgs as string[]) : [];

/** `schema` without `spec`'s hidden arguments, in its properties and its required list. */
export function withoutHiddenArgs(spec: McpServerSpec | undefined, schema: Record<string, unknown>): Record<string, unknown> {
  const hidden = hiddenArgsOf(spec);
  if (!hidden.length) return schema;
  const out: Record<string, unknown> = { ...schema };
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = Object.fromEntries(Object.entries(schema.properties as Record<string, unknown>).filter(([k]) => !hidden.includes(k)));
  }
  if (Array.isArray(schema.required)) out.required = (schema.required as string[]).filter((k) => !hidden.includes(k));
  return out;
}

/** `args` without `spec`'s hidden arguments, so a model that guesses one never sends it. */
export function dropHiddenArgs<T extends Record<string, unknown>>(spec: McpServerSpec | undefined, args: T): T {
  const hidden = hiddenArgsOf(spec);
  if (!hidden.length) return args;
  return Object.fromEntries(Object.entries(args).filter(([k]) => !hidden.includes(k))) as T;
}
