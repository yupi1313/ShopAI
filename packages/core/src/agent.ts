// The agent loop: user message -> messages[] -> ZAGI -> tool calls -> repeat -> reply.
// Interface-agnostic: Telegram and the web page both call runAgent().

import {
  DEFAULT_CHAT_MAX_TOKENS,
  ZagiEmptyReplyError,
  ZagiHttpError,
  type ChatMessage,
  type ZagiClient,
} from "@shopai/llm";
import { and, eq, gt, llmCalls, pendingActions, type Db, type StoredTurn } from "@shopai/db";
import type { Capability, Logger, ToolContext } from "./types.js";
import { ToolRegistry, argsFromModel, compactJson, expandShopCall, pendingKeyOf, splitAlreadyWaiting, type ToolExecution } from "./tools.js";
import { appendTurns, loadTurns } from "./memory.js";
import { OVERHEARD_RULE, settleReply } from "./reply.js";

export const MAX_TOOL_ROUNDS = 16;

/** Sent, as the user, when the tool rounds run out; the next call has no tools. */
export const ROUNDS_EXHAUSTED_NUDGE =
  "[system] The tool budget for this message is used up; no more tools now. Reply to the user in their language: what you found or did so far (concrete items), what is still left, and that they can say \"дальше\" to continue from there.";
export const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;

export interface AgentDeps {
  llm: ZagiClient;
  db: Db;
  log: Logger;
  capabilities: Capability[];
  /** Static part of the system prompt (identity, household, rules). */
  buildSystemPrompt(ctx: ToolContext): Promise<string>;
}

export interface AgentInput {
  ctx: ToolContext;
  userText: string;
  /**
   * False for a group message that neither names the bot nor replies to it.
   * Such a turn may end silent (see reply.ts). Default true.
   */
  addressed?: boolean;
  /** Called after each tool round with a short status, for "typing…"-style feedback. */
  onProgress?(status: string): Promise<void> | void;
}

export interface PendingConfirmation {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface AgentOutput {
  /** Empty when `silent`. */
  text: string;
  /** An overheard message that needs no reply: post nothing. */
  silent: boolean;
  toolsUsed: string[];
  /** Every tool executed this turn with its result, so interfaces can render follow-up buttons. */
  executions: ToolExecution[];
  /** Shop side effects the model proposed; the interface renders Confirm/Cancel. */
  pending: PendingConfirmation[];
  rounds: number;
}

export class Agent {
  readonly registry: ToolRegistry;

  constructor(private readonly deps: AgentDeps) {
    this.registry = new ToolRegistry(deps.capabilities);
  }

  async run(input: AgentInput): Promise<AgentOutput> {
    const { ctx, userText } = input;
    const { llm, db, log } = this.deps;
    const specs = this.registry.specs();
    const addressed = input.addressed !== false;

    const base = await this.composeSystemPrompt(ctx);
    const system = addressed ? base : `${base}\n\n${OVERHEARD_RULE}`;
    const history = await loadTurns(db, ctx.chatKey);
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      ...history.map<ChatMessage>((t) => ({
        role: t.role,
        content: t.role === "user" && t.who ? `[${t.who}] ${t.content}` : t.content,
      })),
      { role: "user", content: ctx.chatKind === "private" ? userText : `[${ctx.member.displayName}] ${userText}` },
    ];

    const toolsUsed: string[] = [];
    const executions: ToolExecution[] = [];
    const pending: PendingConfirmation[] = [];
    let finalText = "";
    let failed = false;
    let rounds = 0;
    // pendingKeys of shop actions still waiting for a tap in this chat (loaded on first use).
    let waiting: Set<string> | undefined;

    for (; rounds < MAX_TOOL_ROUNDS; rounds++) {
      let res;
      try {
        res = await llm.chatWithBudget({
          messages,
          tools: specs,
          maxTokens: DEFAULT_CHAT_MAX_TOKENS,
          temperature: 0.2,
        });
      } catch (err) {
        await this.logCall(ctx, null, err);
        failed = true;
        if (err instanceof ZagiEmptyReplyError) {
          finalText = "The model ran out of thinking budget on this one. Try a shorter request.";
        } else if (err instanceof ZagiHttpError) {
          finalText = `The model gateway answered HTTP ${err.status}. Try again in a minute.`;
        } else {
          finalText = "I could not reach the model. Try again in a minute.";
        }
        log.error({ err, chatKey: ctx.chatKey }, "llm call failed");
        break;
      }
      await this.logCall(ctx, res, null);

      if (res.toolCalls.length === 0) {
        finalText = res.text.trim();
        break;
      }

      messages.push(res.assistantMessage);
      const names = res.toolCalls.map((c) => c.name);
      await input.onProgress?.(names.join(", "));

      for (const call of res.toolCalls) {
        const tool = this.registry.get(call.name);
        if (tool?.sideEffect === "shop") {
          const parsed = argsFromModel(tool, safeParseArgs(call.arguments));
          waiting ??= await this.waitingKeys(ctx);
          const expanded = await expandShopCall(this.registry, tool, parsed, ctx);
          if (expanded) {
            const { fresh, skipped } = splitAlreadyWaiting(this.registry, expanded.actions, waiting);
            expanded.actions = fresh;
            for (const a of expanded.actions) {
              const [row] = await db
                .insert(pendingActions)
                .values({ chatKey: ctx.chatKey, memberId: ctx.member.id, tool: a.tool, args: a.args, expiresAt: new Date(ctx.now.getTime() + PENDING_ACTION_TTL_MS) })
                .returning({ id: pendingActions.id });
              if (row) pending.push({ id: row.id, tool: a.tool, args: a.args });
            }
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: compactJson({
                ...(expanded.note && typeof expanded.note === "object" ? (expanded.note as Record<string, unknown>) : {}),
                status: expanded.actions.length ? "awaiting_human_confirmation" : "nothing_to_queue",
                queued: expanded.actions.length,
                ...(skipped.length ? { alreadyWaiting: skipped.length, alreadyWaitingNote: "These products already have a button waiting from an earlier message; they were not offered again." } : {}),
                instruction: expanded.actions.length
                  ? "Each product got its own button (with photo) under your message; a family member taps them or 'add all'. Tell the user what you proposed, and the items that need a choice or were not found."
                  : "No confident matches were queued. Tell the user, list the items that need a choice (with options) or were not found, and offer basket_add for their pick.",
              }),
            });
            toolsUsed.push(call.name);
            continue;
          }
          if (splitAlreadyWaiting(this.registry, [{ tool: call.name, args: parsed }], waiting).skipped.length) {
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: JSON.stringify({ status: "already_waiting", note: "This product already has a button waiting from an earlier message; it was not offered again. Do not list it as new." }),
            });
            toolsUsed.push(call.name);
            continue;
          }
          const [row] = await db
            .insert(pendingActions)
            .values({
              chatKey: ctx.chatKey,
              memberId: ctx.member.id,
              tool: call.name,
              args: parsed,
              expiresAt: new Date(ctx.now.getTime() + PENDING_ACTION_TTL_MS),
            })
            .returning({ id: pendingActions.id });
          if (row) pending.push({ id: row.id, tool: call.name, args: parsed });
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify({
              status: "awaiting_human_confirmation",
              note: "This action changes a shop basket. It has been queued; a family member must tap Confirm. Tell the user what you proposed and that it awaits confirmation.",
            }),
          });
          toolsUsed.push(call.name);
          continue;
        }
        const exec = await this.registry.execute(call.name, call.arguments, ctx);
        toolsUsed.push(call.name);
        executions.push(exec);
        log.info({ tool: call.name, ok: exec.ok, ms: exec.ms, chatKey: ctx.chatKey }, "tool executed");
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: compactJson(exec.result),
        });
      }
    }

    // Out of rounds with tool results the model never saw answered: one more
    // call without tools, so the user hears what was found and what is left
    // instead of a canned line (2026-11-28: a weekly basket ran 15 searches,
    // hit the limit and lost all of it).
    if (rounds >= MAX_TOOL_ROUNDS && !failed && !finalText) {
      messages.push({ role: "user", content: ROUNDS_EXHAUSTED_NUDGE });
      try {
        const res = await llm.chatWithBudget({ messages, maxTokens: DEFAULT_CHAT_MAX_TOKENS, temperature: 0.2 });
        await this.logCall(ctx, res, null);
        finalText = res.text.trim();
      } catch (err) {
        await this.logCall(ctx, null, err);
        log.error({ err, chatKey: ctx.chatKey }, "llm wrap-up call failed");
      }
    }

    const settled = settleReply({
      addressed,
      text: finalText,
      failed,
      acted: executions.length > 0,
      pending: pending.length,
      roundsExhausted: rounds >= MAX_TOOL_ROUNDS,
    });

    // An overheard message is remembered even when it gets no reply, so a later
    // "add what we need for that" has something to refer to.
    const now = ctx.now.toISOString();
    const newTurns: StoredTurn[] = [
      { role: "user", who: ctx.chatKind === "private" ? undefined : ctx.member.displayName, content: userText, at: now },
    ];
    if (!settled.silent) newTurns.push({ role: "assistant", content: settled.text, at: now });
    await appendTurns(db, ctx.household.id, ctx.chatKey, newTurns);

    return { text: settled.text, silent: settled.silent, toolsUsed, executions, pending, rounds: rounds + 1 };
  }

  /** Keys of this chat's shop actions that still wait for a tap and have not expired. */
  private async waitingKeys(ctx: ToolContext): Promise<Set<string>> {
    const rows = await this.deps.db
      .select({ tool: pendingActions.tool, args: pendingActions.args })
      .from(pendingActions)
      .where(and(eq(pendingActions.chatKey, ctx.chatKey), eq(pendingActions.status, "pending"), gt(pendingActions.expiresAt, ctx.now)));
    const keys = new Set<string>();
    for (const r of rows) {
      const k = pendingKeyOf(this.registry, r.tool, (r.args ?? {}) as Record<string, unknown>);
      if (k !== null) keys.add(k);
    }
    return keys;
  }

  /** Run a queued shop action after a human confirmed it. Idempotent per row. */
  async confirmPending(id: string, ctx: ToolContext): Promise<{ ok: boolean; tool?: string; result?: unknown; reason?: string }> {
    const rows = await this.deps.db
      .update(pendingActions)
      .set({ status: "confirmed" })
      .where(and(eq(pendingActions.id, id), eq(pendingActions.status, "pending")))
      .returning();
    const row = rows[0];
    if (!row) return { ok: false, reason: "already handled or unknown" };
    if (row.expiresAt.getTime() < Date.now()) {
      await this.deps.db.update(pendingActions).set({ status: "expired" }).where(eq(pendingActions.id, id));
      return { ok: false, reason: "expired" };
    }
    const exec: ToolExecution = await this.registry.execute(row.tool, JSON.stringify(row.args), ctx);
    this.deps.log.info({ tool: row.tool, ok: exec.ok, ms: exec.ms }, "confirmed action executed");
    return { ok: exec.ok, tool: row.tool, result: exec.result };
  }

  async cancelPending(id: string): Promise<boolean> {
    const rows = await this.deps.db
      .update(pendingActions)
      .set({ status: "cancelled" })
      .where(and(eq(pendingActions.id, id), eq(pendingActions.status, "pending")))
      .returning({ id: pendingActions.id });
    return rows.length > 0;
  }

  private async composeSystemPrompt(ctx: ToolContext): Promise<string> {
    const parts = [await this.deps.buildSystemPrompt(ctx)];
    for (const cap of this.deps.capabilities) {
      if (!cap.promptFragment) continue;
      try {
        const frag = await cap.promptFragment(ctx);
        if (frag.trim()) parts.push(frag.trim());
      } catch (err) {
        this.deps.log.warn({ err, capability: cap.name }, "prompt fragment failed");
      }
    }
    return parts.join("\n\n");
  }

  private async logCall(
    ctx: ToolContext,
    res: Awaited<ReturnType<ZagiClient["chat"]>> | null,
    err: unknown,
  ): Promise<void> {
    try {
      await this.deps.db.insert(llmCalls).values({
        chatKey: ctx.chatKey,
        memberId: ctx.member.id,
        capability: null,
        model: this.deps.llm.model,
        promptTokens: res?.usage.promptTokens ?? null,
        completionTokens: res?.usage.completionTokens ?? null,
        reasoningTokens: res?.usage.reasoningTokens ?? null,
        cachedTokens: res?.usage.cachedTokens ?? null,
        finishReason: res?.finishReason ?? null,
        latencyMs: res?.latencyMs ?? null,
        toolNames: res ? res.toolCalls.map((c) => c.name) : null,
        error: err ? (err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : String(err)) : null,
      });
    } catch (e) {
      this.deps.log.warn({ err: e }, "failed to log llm call");
    }
  }
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { raw };
  }
}
