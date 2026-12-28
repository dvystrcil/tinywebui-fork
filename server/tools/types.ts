/*
 * The built-in tool contract. Each file in this folder exports `xToolDef()`,
 * the definition the model is offered, and `callX(args, deps)`, which returns
 * the result text. server.js registers the pair on the hub (registerLocal in
 * mcp.js), handing each handler the call's context plus what it depends on.
 */
import type { ToolDef } from '../harness/types.ts';
import type { Store } from '../store/index.ts';

export type { ToolDef };

/** What the hub returns for an MCP call with no text, so the model that made it sees an answer. */
export const NO_OUTPUT = '(no output)';

/** A call's arguments as the model wrote them: parsed JSON, nothing checked yet. */
export type ToolArgs = Record<string, any>;

/** A question ask_user puts to the user, and how it ended. */
export interface AskRequest { question: string; choices: string[]; allowFreeText: boolean }
export type AskOutcome =
  | { answered: true; answer: string }
  | { answered: false; reason: string };

/** What every call is handed beside its arguments (toolCtx in chat/tool_executor.js). */
export interface ToolContext {
  store: Store;
  chatId: string;
  /** Characters one result may return. */
  budget: number;
  /** No one is there to ask: an automation run. */
  unattended: boolean;
  askUser: ((request: AskRequest) => Promise<AskOutcome>) | null;
  /**
   * The owner of the chat this call runs in, from the store -- never from
   * the model or the browser. null in a no-login install. Per-user MCP
   * servers act for this user (McpHub.clientFor).
   */
  userId?: string | null;
  /**
   * Whether this call's tool was read-only when its approval was decided.
   * Approval runs before the call, and a server redeployed in between can
   * have dropped readOnlyHint since (McpHub.call re-reads hints on reconnect).
   * Absent: taken from the hub when the call starts.
   */
  approvedReadOnly?: boolean;
  /**
   * Puts this call to the approval gate again, because its tool stopped
   * being read-only after it was approved. Resolves true to send it. Absent:
   * such a call is not sent.
   */
  reapprove?: () => Promise<boolean>;
  /**
   * An assistant with memory of its own (shared/assistant.ts, memory 'own'):
   * its id, so per-person servers keep what it learns apart from the person's
   * other assistants. Absent or null: the person's own identity.
   */
  persona?: string | null;
  /**
   * A picture a tool made for the person (an MCP image whose audience names
   * the user, such as a browser screenshot): shown on the page, never put in
   * the result text. Absent where nobody is watching.
   */
  onImage?: ((image: UserImage) => void) | null;
  /**
   * A picture a tool made for the model (its audience names the assistant, or
   * it has none): sent after the next request's messages, never stored (see
   * pictureTail in harness/provider.ts). Absent where nothing collects them.
   */
  onModelImage?: ((image: UserImage) => void) | null;
}

/** An image for the person's eyes: base64 data and its type. */
export interface UserImage { mime: string; data: string }

/** A registered handler. Whatever it returns becomes the result text. */
export type ToolHandler = (args: ToolArgs, ctx: ToolContext) => unknown;
