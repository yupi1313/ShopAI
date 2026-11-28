import type { z } from "zod";
import type { Db, Household, Member } from "@shopai/db";

/** Minimal logger surface; pino satisfies it. */
export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

export type ChatKind = "private" | "group" | "supergroup" | "web";

/** Everything a tool handler may need. Built once per incoming message. */
export interface ToolContext {
  db: Db;
  log: Logger;
  household: Household;
  member: Member;
  /** Stable key of the conversation, e.g. `tg:-100123` or `web:42`. */
  chatKey: string;
  chatKind: ChatKind;
  now: Date;
}

export type SideEffect = "none" | "list" | "shop";

export interface ToolDef<TArgs = unknown> {
  /** OpenAI function name: `^[a-zA-Z0-9_-]{1,64}$`. */
  name: string;
  description: string;
  schema: z.ZodType<TArgs>;
  /**
   * What the model sees and may send, when narrower than `schema`: keys only
   * the code sets (e.g. an expansion's bookkeeping) are left out, and the
   * agent strips them from model calls before anything is queued.
   */
  modelSchema?: z.ZodType;
  /**
   * "shop" tools never run straight from the model: the call is stored as a
   * pending action and executed only after a human confirms.
   */
  sideEffect: SideEffect;
  handler(args: TArgs, ctx: ToolContext): Promise<unknown>;
  /**
   * Optional, for "shop" tools: when the model calls the tool, queue these
   * finer-grained actions instead of the call itself (read-only work only),
   * so the user confirms what will actually happen, one item at a time.
   * `note` goes back to the model. null = queue the call as it is.
   */
  expandPending?(args: TArgs, ctx: ToolContext): Promise<PendingExpansion | null>;
  /**
   * Optional, for "shop" tools: what a queued call is "about" (e.g. one AH
   * product). A call whose key already waits for a tap in the same chat is not
   * queued again, so two messages never offer the same thing twice.
   */
  pendingKey?(args: Record<string, unknown>): string | null;
}

export interface PendingExpansion {
  actions: Array<{ tool: string; args: Record<string, unknown> }>;
  note?: unknown;
}

export interface Capability {
  name: string;
  tools: ToolDef<never>[];
  /** Dynamic prompt snippet (e.g. the current list). Keep it compact. */
  promptFragment?(ctx: ToolContext): Promise<string>;
}

/** Helper to define a tool with its argument type inferred from the schema. */
export function defineTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  schema: S;
  modelSchema?: z.ZodType;
  sideEffect: SideEffect;
  handler(args: z.infer<S>, ctx: ToolContext): Promise<unknown>;
  expandPending?(args: z.infer<S>, ctx: ToolContext): Promise<PendingExpansion | null>;
  pendingKey?(args: Record<string, unknown>): string | null;
}): ToolDef<z.infer<S>> {
  return def as ToolDef<z.infer<S>>;
}
