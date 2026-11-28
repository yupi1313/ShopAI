import type { InlineKeyboardButton } from "grammy/types";

/**
 * The AH basket keyboard: one block per product (title rows, an info row such
 * as "✔ В корзине ×2 — €6.65 (€13.30)", an action row ➕ ➖ ✖) and a status
 * row at the bottom. Taps edit it in place, and the handlers read quantity,
 * price and state back from the info row, so these labels are also parsed.
 * Messages sent before 2026-11-28 carry the English labels; infoOf reads both.
 */

/** Callback data of buttons that only carry text. */
export const NOOP = "noop";
/** The bottom row of a basket keyboard: shows the running basket total. */
export const STATUS_CB = "noop:status";
export const STATUS_EMPTY = "🧺 Корзина AH: пока ничего не добавлено";

export function statusText(basketTotal: string | null): string {
  return basketTotal ? `🧺 Корзина AH сейчас: ${basketTotal}` : "🧺 Корзина AH";
}

/**
 * Telegram never wraps button text: a full-width button on a phone shows
 * about 36 characters, then truncates. So a long title is spread over as many
 * full-width rows as it needs, every row carrying the same callback (tapping
 * any of them is the same action).
 */
const ROW_CHARS = 34;

export function wrapLabel(text: string, max = ROW_CHARS): string[] {
  const words = text.replace(/\s+/gu, " ").trim().split(" ");
  const rows: string[] = [];
  let cur = "";
  for (const w of words) {
    const word = w.length > max ? `${w.slice(0, max - 1)}…` : w;
    if (!cur) cur = word;
    else if (cur.length + 1 + word.length <= max) cur = `${cur} ${word}`;
    else {
      rows.push(cur);
      cur = word;
    }
  }
  if (cur) rows.push(cur);
  return rows.length ? rows : [text];
}

export type Btn = { text: string; callback_data: string };
export type KeyboardRow = InlineKeyboardButton[];
export type BlockState = "pending" | "in" | "removed" | "skipped" | "failed" | "done";

function money(n: number): string {
  return `€${n.toFixed(2)}`;
}

/** "×2 — €6.65 (€13.30)": the part of the info row that survives every state change. */
export function formatTail(qty: number, unit: number | null): string {
  if (unit === null) return `×${qty}`;
  return `×${qty} — ${money(unit)}${qty > 1 ? ` (${money(unit * qty)})` : ""}`;
}

export function cbOf(b: InlineKeyboardButton): string | null {
  return "callback_data" in b ? b.callback_data : null;
}

/** Rows of one queued product: pa:<c|x|m|l>:<pendingId>. */
export function blockOfPending(id: string): (cb: string) => boolean {
  return (cb) => /^pa:[cxml]:/u.test(cb) && cb.slice(5) === id;
}

/** Rows of one handled product: noop:p:<pid> on the inert rows, bk:<a|x>:<pid>:<n> on the buttons. */
export function blockOfProduct(pid: number): (cb: string) => boolean {
  return (cb) => cb === `noop:p:${pid}` || (cb.startsWith("bk:") && cb.split(":")[2] === String(pid));
}

/** Quantity, unit price and state of a block, read back from its info row (Russian or the older English labels). */
export function infoOf(rows: KeyboardRow[], matches: (cb: string) => boolean): { qty: number; unit: number | null; state: BlockState } {
  const hit = rows.filter((row) => row.some((b) => matches(cbOf(b) ?? "")));
  const infoRow = hit[hit.length - 2] ?? hit[hit.length - 1];
  const text = infoRow?.[0]?.text ?? "";
  const q = text.match(/×(\d+)/u);
  const e = text.match(/€\s?(\d+(?:[.,]\d+)?)/u);
  const state: BlockState = /^✔ (In basket|В корзине)/u.test(text)
    ? "in"
    : /^🚫/u.test(text)
      ? "removed"
      : /^⏭/u.test(text)
        ? "skipped"
        : /^⚠/u.test(text)
          ? "failed"
          : /^✔ (Done|Готово)/u.test(text)
            ? "done"
            : "pending";
  return { qty: q ? Math.max(1, Number(q[1])) : 1, unit: e ? Number(e[1]!.replace(",", ".")) : null, state };
}

/** The two bottom rows of a product block (info row + action row) for a state. */
export function blockRows(state: BlockState, o: { qty: number; unit: number | null; pid?: number; pendingId?: string; reason?: string }): Btn[][] {
  const tail = formatTail(o.qty, o.unit);
  const pid = o.pid;
  switch (state) {
    case "pending": {
      const id = o.pendingId ?? "";
      const actions: Btn[] = [{ text: "➕ Ещё", callback_data: `pa:m:${id}` }];
      if (o.qty > 1) actions.push({ text: "➖ Меньше", callback_data: `pa:l:${id}` });
      actions.push({ text: "✖ Не надо", callback_data: `pa:x:${id}` });
      return [[{ text: `✅ Добавить ${tail}`, callback_data: `pa:c:${id}` }], actions];
    }
    case "in": {
      const actions: Btn[] = [{ text: "➕ Ещё", callback_data: `bk:a:${pid}:1` }];
      if (o.qty > 1) actions.push({ text: "➖ Меньше", callback_data: `bk:x:${pid}:1` });
      actions.push({ text: o.qty > 1 ? "✖ Убрать всё" : "✖ Убрать", callback_data: `bk:x:${pid}:${o.qty}` });
      return [[{ text: `✔ В корзине ${tail}`, callback_data: pid === undefined ? NOOP : `noop:p:${pid}` }], actions];
    }
    case "removed":
      return [
        [{ text: `🚫 Убрано ${tail}`, callback_data: `noop:p:${pid}` }],
        [{ text: "↩ Вернуть", callback_data: `bk:a:${pid}:${o.qty}` }],
      ];
    case "skipped":
      return [
        [{ text: `⏭ Пропущено ${tail}`, callback_data: pid === undefined ? NOOP : `noop:p:${pid}` }],
        [pid === undefined ? { text: "·", callback_data: NOOP } : { text: "↩ Добавить", callback_data: `bk:a:${pid}:${o.qty}` }],
      ];
    case "failed":
      return [
        [{ text: `⚠ ${(o.reason ?? "ошибка").slice(0, 20)} ${tail}`, callback_data: pid === undefined ? NOOP : `noop:p:${pid}` }],
        [pid === undefined ? { text: "·", callback_data: NOOP } : { text: "↩ Ещё раз", callback_data: `bk:a:${pid}:${o.qty}` }],
      ];
    case "done":
      return [[{ text: "✔ Готово", callback_data: NOOP }], [{ text: "·", callback_data: NOOP }]];
  }
}

/**
 * Replace one block in a keyboard: the last two matching rows (info + action)
 * become `block`, earlier matching rows (the title) get `titleCb`, and the
 * status row at the bottom shows `basketTotal` when given. Row count is
 * unchanged, so nothing below the block moves.
 */
export function rewriteRows(rows: KeyboardRow[], matches: (cb: string) => boolean, block: Btn[][], titleCb: string, basketTotal: string | null = null): KeyboardRow[] {
  const hit = rows.map((row, i) => (row.some((b) => matches(cbOf(b) ?? "")) ? i : -1)).filter((i) => i >= 0);
  if (hit.length === 0) return rows;
  const actionIdx = hit[hit.length - 1]!;
  const infoIdx = hit.length >= 2 ? hit[hit.length - 2]! : -1;
  return rows.map((row, i) => {
    if (i === infoIdx) return block[0]!;
    if (i === actionIdx) return block[1]!;
    if (hit.includes(i)) return row.map((b) => ({ text: b.text, callback_data: titleCb }));
    if (basketTotal && row.some((b) => cbOf(b) === STATUS_CB)) return [{ text: statusText(basketTotal), callback_data: STATUS_CB }];
    return row;
  });
}

/** Title row label of the n-th product; the album above the list uses the same number. */
export function productLabel(n: number, title: string): string {
  return `${n}. ${title}`;
}

/** Caption of the n-th product's photo in the album above the confirm list. */
export function photoCaption(n: number, title: string, qty: number, unit: number | null): string {
  return `${productLabel(n, title)}\n${formatTail(qty, unit)}`;
}

/** Telegram takes 2–10 photos per album; a single photo goes on its own. */
export function albumChunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 10) out.push(items.slice(i, i + 10));
  // Never leave a lone photo after a full album when it can borrow one.
  const last = out[out.length - 1];
  const prev = out[out.length - 2];
  if (last && prev && last.length === 1) last.unshift(prev.pop()!);
  return out;
}

/**
 * Telegram refuses a reply markup of 100+ buttons ("reply markup is too long":
 * 23 products = exactly 100 buttons on 2026-11-28; 9 = 41 went through). So a
 * confirm list is cut into pages of at most `perPage` products, each its own
 * message with its own "Добавить всё". With titles capped at two rows a page
 * holds at most 8 × (2 + 1 + 3) + 2 = 50 buttons. `first` is the list number
 * of the page's first product.
 */
export const PRODUCTS_PER_MESSAGE = 8;

export function pendingPages<T extends { tool: string }>(pending: T[], perPage = PRODUCTS_PER_MESSAGE): Array<{ items: T[]; first: number; last: number }> {
  const pages: Array<{ items: T[]; first: number; last: number }> = [];
  let cur: T[] = [];
  let adds = 0;
  let first = 1;
  for (const p of pending) {
    if (cur.length >= perPage) {
      pages.push({ items: cur, first, last: adds });
      cur = [];
      first = adds + 1;
    }
    cur.push(p);
    if (p.tool === "basket_add") adds++;
  }
  if (cur.length) pages.push({ items: cur, first, last: adds });
  return pages;
}
