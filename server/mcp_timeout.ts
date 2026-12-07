import type { McpServerSpec } from './config/config.ts';

/**
 * `timeoutSeconds` on a server's spec: how long one tool call to that server
 * may take. Unset, the MCP SDK's own default applies (60 s), which is right
 * for most tools; a server whose tools legitimately run for minutes (an n8n
 * workflow calling a local model) sets its own. It bounds tool calls only:
 * connecting and listing keep their own limits.
 */
export function timeoutProblems(name: string, spec: McpServerSpec): string[] {
  const t = spec.timeoutSeconds as unknown;
  if (t === undefined) return [];
  const ok = typeof t === 'number' && Number.isFinite(t) && t >= 1 && t <= 3600;
  return ok ? [] : [`mcpServers.${name}.timeoutSeconds must be a number of seconds from 1 to 3600`];
}

/** The per-call timeout for `spec` in milliseconds, or undefined for the SDK default. */
export function callTimeoutMs(spec: McpServerSpec | undefined): number | undefined {
  const t = spec?.timeoutSeconds;
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t * 1000 : undefined;
}
