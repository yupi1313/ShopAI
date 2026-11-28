import { Bot, GrammyError, HttpError, type Context } from "grammy";
import {
  and,
  chats,
  eq,
  inArray,
  llmCalls,
  members,
  households,
  pendingActions,
  products,
  sqlTag,
  type Db,
  type Household,
  type Member,
} from "@shopai/db";
import { KeyedQueue, addressesBot, clearTurns, escapeHtml, type Agent, type ToolContext } from "@shopai/core";
import { buildClient, type BasketChange } from "@shopai/capability-store";
import {
  LIST_MUTATING_TOOLS,
  getActiveList,
  getOpenItems,
  listAsHtml,
  listStaples,
  markAllBought,
  setStatus,
  touchStaples,
} from "@shopai/capability-grocery";
import { InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import { productImage } from "@shopai/connector-ah";
import type { InlineKeyboardButton } from "grammy/types";
import type { AppConfig } from "./../config.js";
import type { AppLogger } from "./../logger.js";
import { pickLang, t, type Lang } from "./../i18n.js";
import { listKeyboard } from "./keyboard.js";
import { NOOP, STATUS_CB, STATUS_EMPTY, albumChunks, pendingPages, photoCaption, productLabel, blockOfPending, blockOfProduct, blockRows, cbOf, infoOf, rewriteRows, statusText, wrapLabel, type KeyboardRow } from "./basket-keyboard.js";
import { reloadHousehold } from "./../bootstrap.js";
import { handleStoreCommand, maybeConsumeCode, type StoreLoginDeps } from "./store.js";

export type BotContext = Context & {
  member?: Member;
  lang: Lang;
};

export interface BotDeps {
  cfg: AppConfig;
  db: Db;
  log: AppLogger;
  agent: Agent | null;
  household: Household;
}

const REFUSAL_COOLDOWN_MS = 60 * 60 * 1000;


export function createBot(deps: BotDeps): Bot<BotContext> {
  const { cfg, db, log } = deps;
  let household = deps.household;
  const bot = new Bot<BotContext>(cfg.TELEGRAM_BOT_TOKEN);
  const refusedAt = new Map<number, number>();
  // One agent turn per chat at a time; later messages wait their turn.
  const turns = new KeyedQueue();

  const chatKeyOf = (chatId: number) => `tg:${chatId}`;
  const nicknames = () => household.settings.nicknames ?? cfg.nicknames;
  const storeLoginDeps: StoreLoginDeps = { db, sessionSecret: cfg.SESSION_SECRET, householdId: () => household.id };

  async function refreshHousehold(): Promise<Household> {
    household = await reloadHousehold(db, household.id);
    return household;
  }

  // ---- middleware: language, member resolution, chat registration ----
  bot.use(async (ctx, next) => {
    ctx.lang = pickLang(ctx.from?.language_code);
    if (!ctx.from) return; // channel posts etc.
    const rows = await db.select().from(members).where(eq(members.telegramUserId, ctx.from.id)).limit(1);
    const member = rows[0];
    if (member) {
      ctx.member = member;
      if (member.language) ctx.lang = pickLang(member.language);
      // First real contact: replace the placeholder name and remember the language.
      if (member.displayName === "Admin" || !member.language) {
        const name = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim() || member.displayName;
        const [upd] = await db
          .update(members)
          .set({ displayName: member.displayName === "Admin" ? name : member.displayName, language: member.language ?? ctx.from.language_code ?? null })
          .where(eq(members.id, member.id))
          .returning();
        if (upd) ctx.member = upd;
      }
      if (ctx.chat) {
        await db
          .insert(chats)
          .values({
            telegramChatId: ctx.chat.id,
            householdId: household.id,
            kind: ctx.chat.type === "channel" ? "group" : ctx.chat.type,
            title: ctx.chat.type === "private" ? null : (ctx.chat.title ?? null),
          })
          .onConflictDoUpdate({ target: chats.telegramChatId, set: { title: ctx.chat.type === "private" ? null : (ctx.chat.title ?? null) } });
      }
      return next();
    }

    // Unknown user.
    const isPrivate = ctx.chat?.type === "private";
    const text = ctx.message?.text ?? "";
    const addressed = isPrivate || (text ? addressesBot(text, bot.botInfo.username, nicknames()) || Boolean(ctx.message?.reply_to_message?.from?.id === bot.botInfo.id) : false);
    if (!addressed && !ctx.callbackQuery) return;
    const last = refusedAt.get(ctx.from.id) ?? 0;
    if (Date.now() - last < REFUSAL_COOLDOWN_MS) return;
    refusedAt.set(ctx.from.id, Date.now());
    log.warn({ userId: ctx.from.id, username: ctx.from.username, chatId: ctx.chat?.id }, "unknown user addressed the bot");
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "⛔", show_alert: false }).catch(() => {});
      return;
    }
    await ctx.reply(t(ctx.lang).notAuthorised(ctx.from.id)).catch(() => {});
    if (!cfg.ADMIN_TELEGRAM_ID || cfg.ADMIN_TELEGRAM_ID === ctx.from.id) return;
    const who = `${[ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ")}${ctx.from.username ? ` @${ctx.from.username}` : ""}`;
    await bot.api
      .sendMessage(cfg.ADMIN_TELEGRAM_ID, `Unknown user tried to talk to the bot: ${who} (id ${ctx.from.id}) in chat ${ctx.chat?.id}. Add with /members add ${ctx.from.id} Name`)
      .catch(() => {});
  });

  // ---- helpers ----
  async function renderList(ctx: BotContext, mode: "send" | "edit"): Promise<void> {
    const s = t(ctx.lang);
    const list = await getActiveList(db, household.id);
    const items = await getOpenItems(db, list.id);
    const html = listAsHtml(items, s.listTitle);
    const kb = listKeyboard(items, s);
    if (mode === "edit" && ctx.callbackQuery?.message) {
      try {
        await ctx.editMessageText(html, { parse_mode: "HTML", reply_markup: kb });
        return;
      } catch (err) {
        // "message is not modified" is fine; anything else falls back to a new message.
        if (err instanceof GrammyError && /not modified/u.test(err.description)) return;
      }
    }
    await ctx.reply(html, { parse_mode: "HTML", reply_markup: kb });
  }

  function isAdmin(ctx: BotContext): boolean {
    return ctx.member?.role === "admin";
  }

  function toolCtx(ctx: BotContext): ToolContext {
    if (!ctx.member || !ctx.chat) throw new Error("no member/chat in context");
    return {
      db,
      log,
      household,
      member: ctx.member,
      chatKey: chatKeyOf(ctx.chat.id),
      chatKind: ctx.chat.type === "channel" ? "group" : ctx.chat.type,
      now: new Date(),
    };
  }

  // ---- commands ----
  bot.command("start", async (ctx) => {
    await ctx.reply(t(ctx.lang).welcome);
    await renderList(ctx, "send");
  });
  bot.command("help", (ctx) => ctx.reply(t(ctx.lang).help));
  bot.command("id", (ctx) => ctx.reply(t(ctx.lang).yourId(ctx.from?.id ?? 0, ctx.chat.id)));
  bot.command("list", (ctx) => renderList(ctx, "send"));
  bot.command("done", async (ctx) => {
    const list = await getActiveList(db, household.id);
    const n = await markAllBought(db, household.id, list.id);
    await ctx.reply(t(ctx.lang).allDone(n));
  });
  bot.command("reset", (ctx) => {
    // Queued behind any turn in flight, which would otherwise write the old context back.
    const key = chatKeyOf(ctx.chat.id);
    const { result } = turns.run(key, async () => {
      await clearTurns(db, key);
      await ctx.reply(t(ctx.lang).resetDone);
    });
    void result.catch((err: unknown) => log.error({ err, chatKey: key }, "reset failed"));
  });
  bot.command("store", (ctx) => handleStoreCommand(ctx, storeLoginDeps));

  bot.command("staples", async (ctx) => {
    const s = t(ctx.lang);
    const rows = await listStaples(db, household.id);
    if (rows.length === 0) return ctx.reply(s.staplesEmpty);
    const lines = rows.map((r) => {
      const cad = r.cadenceDays ? ` — ~${r.cadenceDays} d` : "";
      const last = r.lastBoughtAt ? ` (last ${r.lastBoughtAt.toISOString().slice(0, 10)})` : "";
      return `• ${escapeHtml(r.nameDisplay)}${cad}${last}`;
    });
    return ctx.reply(`<b>${s.staplesTitle}</b>\n\n${lines.join("\n")}`, { parse_mode: "HTML" });
  });

  bot.command("members", async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply(t(ctx.lang).adminOnly);
    const [, sub, idStr, ...nameParts] = (ctx.match ?? "").trim().split(/\s+/u).length
      ? ["", ...(ctx.match ?? "").trim().split(/\s+/u)]
      : ["", ""];
    if (sub === "add" && idStr) {
      const id = Number(idStr);
      if (!Number.isInteger(id) || id <= 0) return ctx.reply("Usage: /members add <telegram_id> [name]");
      const name = nameParts.join(" ").trim() || `Member ${id}`;
      await db
        .insert(members)
        .values({ householdId: household.id, telegramUserId: id, displayName: name, role: "member" })
        .onConflictDoUpdate({ target: members.telegramUserId, set: { displayName: name } });
      return ctx.reply(`Added ${name} (${id}).`);
    }
    if (sub === "remove" && idStr) {
      const id = Number(idStr);
      if (id === cfg.ADMIN_TELEGRAM_ID) return ctx.reply("Cannot remove the primary admin.");
      const rows = await db.delete(members).where(and(eq(members.telegramUserId, id), eq(members.householdId, household.id))).returning({ id: members.id });
      return ctx.reply(rows.length ? `Removed ${id}.` : `No member with id ${id}.`);
    }
    const rows = await db.select().from(members).where(eq(members.householdId, household.id));
    const lines = rows.map((m) => `• ${escapeHtml(m.displayName)} — <code>${m.telegramUserId}</code>${m.role === "admin" ? " (admin)" : ""}`);
    return ctx.reply(`<b>Members</b>\n${lines.join("\n")}\n\n/members add &lt;id&gt; [name]\n/members remove &lt;id&gt;`, { parse_mode: "HTML" });
  });

  bot.command("nicknames", async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply(t(ctx.lang).adminOnly);
    const parts = (ctx.match ?? "").trim().split(/\s+/u).filter(Boolean);
    const [sub, ...rest] = parts;
    const current = nicknames();
    if ((sub === "add" || sub === "remove") && rest.length) {
      const word = rest.join(" ").toLowerCase();
      const next = sub === "add" ? [...new Set([...current, word])] : current.filter((n) => n.toLowerCase() !== word);
      await db.update(households).set({ settings: { ...household.settings, nicknames: next } }).where(eq(households.id, household.id));
      await refreshHousehold();
      return ctx.reply(`Nicknames: ${next.join(", ")}`);
    }
    return ctx.reply(`Nicknames: ${current.join(", ")}\n\n/nicknames add <word>\n/nicknames remove <word>`);
  });

  bot.command("stats", async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply(t(ctx.lang).adminOnly);
    const [row] = await db
      .select({
        calls: sqlTag<number>`count(*)::int`,
        errors: sqlTag<number>`count(*) filter (where error is not null)::int`,
        prompt: sqlTag<number>`coalesce(sum(prompt_tokens),0)::int`,
        completion: sqlTag<number>`coalesce(sum(completion_tokens),0)::int`,
        reasoning: sqlTag<number>`coalesce(sum(reasoning_tokens),0)::int`,
        p50: sqlTag<number>`coalesce(percentile_cont(0.5) within group (order by latency_ms),0)::int`,
      })
      .from(llmCalls)
      .where(sqlTag`created_at > now() - interval '24 hours'`);
    if (!row) return ctx.reply("no data");
    return ctx.reply(
      [
        `LLM last 24h: ${row.calls} calls, ${row.errors} errors`,
        `tokens: prompt ${row.prompt}, completion ${row.completion} (reasoning ${row.reasoning})`,
        `latency p50: ${row.p50} ms`,
        `model: ${deps.agent ? "configured" : "NOT configured"}`,
      ].join("\n"),
    );
  });

  // ---- callback buttons ----
  bot.callbackQuery(/^li:(b|r|u):(\d+)$/u, async (ctx) => {
    const action = ctx.match[1];
    const id = Number(ctx.match[2]);
    const s = t(ctx.lang);
    const list = await getActiveList(db, household.id);
    const status = action === "b" ? "bought" : action === "r" ? "removed" : "pending";
    const rows = await setStatus(db, list.id, [id], status);
    const row = rows[0];
    if (row && status === "bought") await touchStaples(db, household.id, [row.nameNorm]);
    await ctx.answerCallbackQuery({ text: row ? (status === "bought" ? s.markedBought(row.nameRaw) : s.removed(row.nameRaw)) : "—" }).catch(() => {});
    await renderList(ctx, "edit");
  });
  bot.callbackQuery("list:refresh", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await renderList(ctx, "edit");
  });
  bot.callbackQuery("list:done", async (ctx) => {
    const list = await getActiveList(db, household.id);
    const n = await markAllBought(db, household.id, list.id);
    await ctx.answerCallbackQuery({ text: t(ctx.lang).allDone(n) }).catch(() => {});
    await renderList(ctx, "edit");
  });

  // ---- basket buttons ----
  // Every tap edits the tapped message's keyboard IN PLACE and answers with a
  // toast; nothing new is sent, so the chat never scrolls while the family
  // works down a list of products. A product block is: title rows, an info
  // row ("✔ In basket ×2 — €6.65 (€13.30)") and an action row (➕ / ➖ / ✖);
  // it keeps that shape across states, so the buttons below never move.

  bot.callbackQuery(/^noop(?::.*)?$/u, async (ctx) => {
    const status = ctx.callbackQuery.data === STATUS_CB;
    await ctx.answerCallbackQuery(status ? { text: "Это итог корзины AH, не кнопка. Добавляй ✅ у товара или «Добавить всё»." } : undefined).catch(() => {});
  });

  /** Confirm all still-pending products of this message in one tap. */
  bot.callbackQuery("pa:all", async (ctx) => {
    if (!ctx.member || !deps.agent) {
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }
    let rows = currentRows(ctx);
    const ids = [...new Set(rows.flatMap((row) => row.map(cbOf)).filter((cb): cb is string => cb !== null && cb.startsWith("pa:c:")).map((cb) => cb.slice(5)))];
    let added = 0;
    let total: string | null = null;
    for (const id of ids) {
      try {
        const res = await deps.agent.confirmPending(id, toolCtx(ctx));
        const r = (res.result ?? {}) as Record<string, unknown>;
        const change = Array.isArray(r.changes) ? (r.changes as BasketChange[])[0] : undefined;
        if (res.ok && change) {
          added++;
          total = typeof r.basketTotal === "string" ? r.basketTotal : total;
          rows = rewriteRows(rows, blockOfPending(id), blockRows("in", { qty: change.delta, unit: change.price ?? null, pid: change.productId }), `noop:p:${change.productId}`, total);
        } else {
          rows = rewriteRows(rows, blockOfPending(id), blockRows("failed", { ...infoOf(rows, blockOfPending(id)), reason: res.reason ?? "failed" }), NOOP, total);
        }
      } catch (err) {
        log.error({ err, id }, "add-all: confirm failed");
      }
    }
    rows = rows.map((row) => (row.some((b) => cbOf(b) === "pa:all") ? [{ text: added ? `✔ Добавлено: ${added}` : "✔ Добавлять больше нечего", callback_data: NOOP }] : row));
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: rows } }).catch(() => {});
    await ctx.answerCallbackQuery({ text: `Добавлено товаров: ${added}${total ? `. Корзина ${total}` : ""}` }).catch(() => {});
  });

  // One queued product: c = confirm, x = skip, m = one more, l = one less.
  bot.callbackQuery(/^pa:(c|x|m|l):(.+)$/u, async (ctx) => {
    if (!ctx.member || !deps.agent) {
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }
    const kind = ctx.match[1];
    const id = ctx.match[2]!;
    const mine = blockOfPending(id);
    const rows = currentRows(ctx);
    const info = infoOf(rows, mine);

    if (kind === "m" || kind === "l") {
      const args = await pendingArgs(id);
      if (!args) {
        await ctx.answerCallbackQuery({ text: "Уже сделано" }).catch(() => {});
        return;
      }
      const qty = Math.max(1, Math.min(99, info.qty + (kind === "m" ? 1 : -1)));
      await db.update(pendingActions).set({ args: { ...args, qty } }).where(and(eq(pendingActions.id, id), eq(pendingActions.status, "pending")));
      await edit(ctx, rewriteRows(rows, mine, blockRows("pending", { qty, unit: info.unit, pendingId: id }), `pa:c:${id}`));
      await ctx.answerCallbackQuery({ text: `×${qty}` }).catch(() => {});
      return;
    }

    if (kind === "x") {
      const cancelled = await deps.agent.cancelPending(id);
      const args = await pendingArgs(id);
      const pid = Number(args?.id);
      await edit(ctx, rewriteRows(rows, mine, blockRows("skipped", { ...info, pid: Number.isInteger(pid) && pid > 0 ? pid : undefined }), NOOP));
      await ctx.answerCallbackQuery({ text: cancelled ? "Пропущено" : "Уже сделано" }).catch(() => {});
      return;
    }

    try {
      const res = await deps.agent.confirmPending(id, toolCtx(ctx));
      const r = (res.result ?? {}) as Record<string, unknown>;
      const total = typeof r.basketTotal === "string" ? r.basketTotal : null;
      const change = Array.isArray(r.changes) ? (r.changes as BasketChange[])[0] : undefined;
      if (!res.ok) {
        await edit(ctx, rewriteRows(rows, mine, blockRows("failed", { ...info, reason: res.reason ?? "failed" }), NOOP));
        await ctx.answerCallbackQuery({ text: `Не получилось: ${res.reason ?? "ошибка"}` }).catch(() => {});
        return;
      }
      if (res.tool === "basket_add" && change) {
        await edit(ctx, rewriteRows(rows, mine, blockRows("in", { qty: change.delta, unit: change.price ?? null, pid: change.productId }), `noop:p:${change.productId}`, total));
        await ctx.answerCallbackQuery({ text: `Добавлено ×${change.delta}${total ? `. Корзина ${total}` : ""}` }).catch(() => {});
        return;
      }
      // Fill / clear: one tap, one result message with per-line buttons.
      await edit(ctx, rewriteRows(rows, mine, blockRows("done", info), NOOP, total));
      await ctx.answerCallbackQuery({ text: "Готово" }).catch(() => {});
      const kb = removeKeyboard(res.result);
      await ctx.reply(`✅ ${summariseShopResult(res.tool, res.result) || "Готово."}`, kb ? { reply_markup: kb } : {});
      if (res.tool === "basket_fill_from_list") await renderList(ctx, "send");
    } catch (err) {
      log.error({ err, id }, "confirm failed");
      await ctx.answerCallbackQuery({ text: "Что-то пошло не так. Попробуй ещё раз." }).catch(() => {});
    }
  });

  // A product already handled: a = add n more units, x = take n units out.
  bot.callbackQuery(/^bk:(x|a):(\d+):(\d+)$/u, async (ctx) => {
    if (!ctx.member || !cfg.SESSION_SECRET) {
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }
    const kind = ctx.match[1];
    const pid = Number(ctx.match[2]);
    const n = Number(ctx.match[3]);
    const mine = blockOfProduct(pid);
    const rows = currentRows(ctx);
    const info = infoOf(rows, mine);
    try {
      const ah = buildClient({ db, sessionSecret: cfg.SESSION_SECRET }, household.id);
      const current = await ah.basket();
      const have = current.items.find((i) => i.productId === pid)?.quantity ?? 0;
      const target = kind === "x" ? Math.max(0, have - n) : have + n;
      const basket = target === have ? current : await ah.basketItemsUpdate([{ productId: pid, quantity: target }]);
      const total = basket.totalFormatted ?? (basket.totalPrice === null ? null : `€${basket.totalPrice.toFixed(2)}`);
      // The block tracks what this conversation put in: its own quantity, not the whole basket line.
      const qty = kind === "x" ? Math.max(0, info.qty - n) : (info.state === "in" ? info.qty : 0) + n;
      const next = qty > 0 ? blockRows("in", { qty, unit: info.unit, pid }) : blockRows("removed", { qty: info.qty, unit: info.unit, pid });
      await edit(ctx, rewriteRows(rows, mine, next, `noop:p:${pid}`, total));
      const verb = kind === "x" ? `Убрано ×${have - target}` : `Добавлено ×${n}`;
      await ctx.answerCallbackQuery({ text: `${verb}${total ? `. Корзина ${total}` : ""}` }).catch(() => {});
    } catch (err) {
      log.error({ err, pid, kind }, "basket button failed");
      await ctx.answerCallbackQuery({ text: "Не удалось изменить корзину. Попробуй ещё раз." }).catch(() => {});
    }
  });

  async function pendingArgs(id: string): Promise<Record<string, unknown> | null> {
    const rows = await db.select({ args: pendingActions.args }).from(pendingActions).where(eq(pendingActions.id, id)).limit(1);
    return rows[0]?.args ?? null;
  }

  function currentRows(ctx: BotContext): KeyboardRow[] {
    const msg = ctx.callbackQuery?.message;
    return msg && "reply_markup" in msg ? (msg.reply_markup?.inline_keyboard ?? []) : [];
  }

  async function edit(ctx: BotContext, rows: KeyboardRow[]): Promise<void> {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: rows } }).catch(() => {});
  }

  // ---- free text -> agent ----
  bot.on("message:text", async (ctx) => {
    if (!ctx.member) return;
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;
    // A pasted AH login code in a private chat is consumed before the agent.
    if (await maybeConsumeCode(ctx, storeLoginDeps)) return;
    const isPrivate = ctx.chat.type === "private";
    // In a group every member's message goes to the agent. `addressed` only
    // decides whether the bot owes an answer: an overheard message that is not
    // shopping business ends silent, and nothing about it shows in the chat.
    const addressed =
      isPrivate ||
      ctx.message.reply_to_message?.from?.id === bot.botInfo.id ||
      addressesBot(text, bot.botInfo.username, nicknames());
    if (!deps.agent) {
      if (addressed) await ctx.reply(t(ctx.lang).modelDown);
      return;
    }
    const agent = deps.agent;
    const key = chatKeyOf(ctx.chat.id);

    const { queued, result } = turns.run(key, async () => {
      let typing: ReturnType<typeof setInterval> | undefined;
      const showTyping = (): void => {
        if (typing) return;
        void ctx.replyWithChatAction("typing").catch(() => {});
        typing = setInterval(() => void ctx.replyWithChatAction("typing").catch(() => {}), 4000);
      };
      // Overheard: no "typing…" until the model reaches for a tool, i.e. decides to act.
      if (addressed) showTyping();
      try {
        const out = await agent.run({ ctx: toolCtx(ctx), userText: text, addressed, onProgress: showTyping });
        if (out.silent) {
          log.info({ chatKey: key, addressed, silent: true, rounds: out.rounds }, "agent turn done");
          return;
        }
        const replyOpts = isPrivate ? {} : { reply_parameters: { message_id: ctx.message.message_id } };
        const chunks = chunkText(out.text, 4000);
        const pages = pendingPages(out.pending);
        const keyboards = await Promise.all(pages.map((pg) => pendingKeyboard(db, pg.items, pg.first)));
        await sendPendingAlbum(ctx, db, out.pending, replyOpts, log);
        for (let i = 0; i < chunks.length; i++) {
          const kb = i === chunks.length - 1 ? keyboards[0] : undefined;
          await replyKeepingText(ctx, chunks[i]!, replyOpts, kb, log);
        }
        for (let i = 1; i < pages.length; i++) {
          const pg = pages[i]!;
          await replyKeepingText(ctx, pg.first <= pg.last ? `Товары ${pg.first}–${pg.last}:` : "Ещё:", replyOpts, keyboards[i], log);
        }
        if (out.pending.length === 0 && out.toolsUsed.some((n) => LIST_MUTATING_TOOLS.has(n))) {
          await renderList(ctx, "send");
        }
        log.info({ chatKey: key, addressed, silent: out.silent, tools: out.toolsUsed, rounds: out.rounds }, "agent turn done");
      } finally {
        clearInterval(typing);
      }
    });
    const settled = result.catch(async (err: unknown) => {
      log.error({ err, chatKey: key, addressed }, "agent turn failed");
      if (addressed) await ctx.reply(t(ctx.lang).modelDown).catch(() => {});
    });
    // grammY handles updates one at a time, so an awaited turn holds back every
    // button tap and command. Overheard turns are the common case in a group
    // and run in the background; an addressed one is awaited, as before.
    if (!addressed) return;
    if (queued) await ctx.reply(t(ctx.lang).busy).catch(() => {});
    await settled;
  });

  bot.catch((err) => {
    const e = err.error;
    if (e instanceof GrammyError) log.error({ description: e.description, method: e.method }, "telegram api error");
    else if (e instanceof HttpError) log.error({ err: e }, "telegram http error");
    else log.error({ err: e }, "bot handler error");
  });

  return bot;
}

export const BOT_COMMANDS = [
  { command: "list", description: "Show the shopping list" },
  { command: "done", description: "Everything bought" },
  { command: "staples", description: "Regular purchases" },
  { command: "store", description: "Connect a store, e.g. /store ah (admin, private chat)" },
  { command: "help", description: "How to use me" },
  { command: "reset", description: "Forget the conversation context" },
  { command: "id", description: "Show my Telegram id" },
];

/** Titles and prices from the product cache (store_search fills it before any basket_add). */
async function productTitles(db: Db, ids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ productId: products.productId, title: products.title, price: products.price })
    .from(products)
    .where(and(eq(products.store, "ah"), inArray(products.productId, ids.map(String))));
  for (const r of rows) out.set(Number(r.productId), r.title);
  return out;
}

async function productPrices(db: Db, ids: number[]): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ productId: products.productId, price: products.price })
    .from(products)
    .where(and(eq(products.store, "ah"), inArray(products.productId, ids.map(String))));
  for (const r of rows) out.set(Number(r.productId), r.price === null ? null : Number(r.price));
  return out;
}


/**
 * Confirm keyboard for queued basket actions: a block per product (title
 * rows, "✅ Add ×qty — €price", then ➕ ➖ ✖), an "Add all" row when there are
 * several, and a status row that later shows the running basket total.
 */
async function pendingKeyboard(db: Db, pending: Array<{ id: string; tool: string; args: Record<string, unknown> }>, firstNumber = 1): Promise<InlineKeyboard | undefined> {
  if (pending.length === 0) return undefined;
  const addIds = pending.filter((p) => p.tool === "basket_add").map((p) => Number(p.args.id)).filter((n) => Number.isInteger(n) && n > 0);
  const [titles, prices] = await Promise.all([productTitles(db, addIds), productPrices(db, addIds)]);
  const kb = new InlineKeyboard();
  let adds = 0;
  for (const p of pending) {
    const confirm = `pa:c:${p.id}`;
    if (p.tool === "basket_add") {
      adds++;
      const id = Number(p.args.id);
      const qty = typeof p.args.qty === "number" && p.args.qty > 0 ? p.args.qty : 1;
      const title = titles.get(id) ?? `AH #${String(p.args.id)}`;
      const price = prices.get(id) ?? null;
      // At most two title rows: the markup has a size limit (see pendingPages).
      for (const row of wrapLabel(productLabel(firstNumber + adds - 1, title)).slice(0, 2)) kb.text(row, confirm).row();
      for (const row of blockRows("pending", { qty, unit: price, pendingId: p.id })) {
        for (const b of row) kb.text(b.text, b.callback_data);
        kb.row();
      }
    } else {
      const label = p.tool === "basket_fill_from_list" ? "🧺 Заполнить корзину AH из списка" : p.tool === "basket_clear" ? "🗑 Очистить всю корзину AH" : `Подтвердить ${p.tool}`;
      for (const row of wrapLabel(label)) kb.text(row, confirm).row();
      kb.text("✅ Да, сделать", confirm).row();
      kb.text("✖ Не надо", `pa:x:${p.id}`).row();
    }
  }
  if (adds > 1) kb.text(`✅ Добавить всё (${adds})`, "pa:all").row();
  // Status row: present from the start so updating it never changes the row count.
  kb.text(STATUS_EMPTY, STATUS_CB).row();
  return kb;
}

/** Send text with a keyboard; if Telegram refuses the keyboard, the text still goes out, with a note. */
async function replyKeepingText(ctx: BotContext, text: string, replyOpts: object, kb: InlineKeyboard | undefined, log: AppLogger): Promise<void> {
  if (!kb) {
    await ctx.reply(text, replyOpts);
    return;
  }
  try {
    await ctx.reply(text, { ...replyOpts, reply_markup: kb });
  } catch (err) {
    // Only Telegram refusing the keyboard itself; anything else (429, network) is not ours to paper over.
    if (!(err instanceof GrammyError && err.error_code === 400 && /reply markup/iu.test(err.description))) throw err;
    log.error({ err }, "reply with keyboard refused; sending the text alone");
    await ctx.reply(`${text}\n\n⚠ Кнопки к этому сообщению Telegram не принял. Попроси меня предложить товары заново.`, replyOpts);
  }
}

/**
 * Photos of the products a confirm list proposes, as an album right above it,
 * numbered like the list. static.ah.nl refuses Telegram's own fetcher, so the
 * bytes are downloaded here (app user agent) and uploaded. Best effort: a
 * product without a usable image is left out, and a failure never blocks the
 * list itself.
 */
async function sendPendingAlbum(
  ctx: BotContext,
  db: Db,
  pending: Array<{ id: string; tool: string; args: Record<string, unknown> }>,
  replyOpts: object,
  log: AppLogger,
): Promise<void> {
  try {
    const adds = pending.filter((p) => p.tool === "basket_add");
    if (adds.length === 0) return;
    const ids = adds.map((p) => Number(p.args.id)).filter((n) => Number.isInteger(n) && n > 0);
    const rows = await db
      .select({ productId: products.productId, title: products.title, price: products.price, imageUrl: products.imageUrl })
      .from(products)
      .where(and(eq(products.store, "ah"), inArray(products.productId, ids.map(String))));
    const byId = new Map(rows.map((r) => [Number(r.productId), r]));
    const photos = await Promise.all(
      adds.map(async (p, i) => {
        const row = byId.get(Number(p.args.id));
        if (!row?.imageUrl) return null;
        // Measured 0.1–0.4 s for 10 in parallel; 2 s caps how long a stuck CDN delays the list.
        const image = await productImage(row.imageUrl, { timeoutMs: 2_000 });
        if (!image) return null;
        const qty = typeof p.args.qty === "number" && p.args.qty > 0 ? p.args.qty : 1;
        const caption = photoCaption(i + 1, row.title, qty, row.price === null ? null : Number(row.price));
        return { file: new InputFile(image.bytes, `ah-${String(p.args.id)}.jpg`), caption };
      }),
    );
    const usable = photos.filter((x): x is NonNullable<typeof x> => x !== null);
    for (const chunk of albumChunks(usable)) {
      if (chunk.length === 1) await ctx.replyWithPhoto(chunk[0]!.file, { ...replyOpts, caption: chunk[0]!.caption });
      else await ctx.replyWithMediaGroup(chunk.map((c) => InputMediaBuilder.photo(c.file, { caption: c.caption })), replyOpts);
    }
    log.info({ products: adds.length, photos: usable.length }, "basket album sent");
  } catch (err) {
    log.warn({ err }, "basket album failed");
  }
}

/** After a confirmed fill: a block per added line in the "in basket" state. */
function removeKeyboard(result: unknown): InlineKeyboard | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { changes?: BasketChange[]; basketTotal?: unknown };
  if (!Array.isArray(r.changes)) return undefined;
  const added = r.changes.filter((c) => c.delta > 0).slice(0, 20);
  if (added.length === 0) return undefined;
  const kb = new InlineKeyboard();
  for (const c of added) {
    for (const row of wrapLabel(`🧺 ${c.title}`)) kb.text(row, `noop:p:${c.productId}`).row();
    for (const row of blockRows("in", { qty: c.delta, unit: typeof c.price === "number" ? c.price : null, pid: c.productId })) {
      for (const b of row) kb.text(b.text, b.callback_data);
      kb.row();
    }
  }
  kb.text(statusText(typeof r.basketTotal === "string" ? r.basketTotal : null), STATUS_CB).row();
  return kb;
}

function summariseShopResult(tool: string | undefined, result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, unknown>;
  const total = typeof r.basketTotal === "string" ? ` Корзина сейчас: ${r.basketTotal}.` : "";
  if (tool === "basket_add" && typeof r.added === "string") {
    const price = typeof r.price === "string" ? ` (${r.price})` : "";
    const now = typeof r.inBasketNow === "number" && r.inBasketNow !== r.qty ? `, в корзине теперь ${r.inBasketNow}` : "";
    return `Добавлено в корзину AH: ${r.added}${r.qty ? ` ×${String(r.qty)}` : ""}${price}${now}.${total}`;
  }
  if (tool === "basket_remove") {
    if (r.removed === null) return `${String(r.name ?? "Этого товара")} не было в корзине AH.`;
    if (typeof r.removed === "string") return `Убрано из корзины AH: ${r.removed}${r.qtyRemoved ? ` ×${String(r.qtyRemoved)}` : ""}.${total}`;
  }
  if (tool === "basket_clear") {
    const cleared = typeof r.cleared === "number" ? r.cleared : 0;
    const remaining = typeof r.remaining === "number" ? r.remaining : 0;
    if (cleared === 0) return `Корзина AH: очищать нечего.${typeof r.note === "string" ? ` ${r.note}.` : ""}`;
    return `Убрано строк из корзины AH: ${cleared}.${remaining ? ` Осталось ${remaining} (уже в открытом заказе).` : ""}${total}`;
  }
  if (tool === "basket_fill_from_list") {
    const added = Array.isArray(r.added) ? (r.added as string[]) : [];
    const failed = Array.isArray(r.failed) ? (r.failed as string[]) : [];
    const need = Array.isArray(r.needChoice) ? (r.needChoice as string[]) : [];
    const notFound = Array.isArray(r.notFound) ? (r.notFound as string[]) : [];
    const parts: string[] = [];
    if (added.length) parts.push(`Добавлено в корзину AH:\n${added.map((a) => `• ${a}`).join("\n")}`);
    if (failed.length) parts.push(`Не получилось: ${failed.join("; ")}`);
    if (need.length) parts.push(`Нужно выбрать: ${need.join(", ")}`);
    if (notFound.length) parts.push(`Не нашлось: ${notFound.join(", ")}`);
    if (typeof r.basketTotal === "string") parts.push(`Корзина сейчас: ${r.basketTotal}.`);
    parts.push("Проверь и оформи заказ в приложении AH. Сам я никогда не оплачиваю.");
    return parts.join("\n\n");
  }
  return "";
}

function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
