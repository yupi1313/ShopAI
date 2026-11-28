import { test } from "node:test";
import assert from "node:assert/strict";
import { STATUS_CB, STATUS_EMPTY, albumChunks, pendingPages, blockOfPending, blockOfProduct, blockRows, infoOf, photoCaption, rewriteRows, type KeyboardRow } from "./basket-keyboard.js";

const title = (text: string, cb: string): KeyboardRow => [{ text, callback_data: cb }];

test("every state round-trips through its own info row", () => {
  // "done" is left out: its rows carry plain noop callbacks and are never read back.
  for (const state of ["in", "removed", "skipped", "failed", "pending"] as const) {
    const rows: KeyboardRow[] = [title("1. Kipfilet", "noop:p:7"), ...blockRows(state, { qty: 3, unit: 2.5, pid: 7, pendingId: "abc" })];
    const info = infoOf(rows, state === "pending" ? blockOfPending("abc") : blockOfProduct(7));
    assert.equal(info.state, state, state);
    assert.deepEqual([info.qty, info.unit], [3, 2.5], state);
  }
});

test("messages sent before the translation still parse", () => {
  const old = (info: string): KeyboardRow[] => [title("🧺 Kipfilet", "noop:p:7"), title(info, "noop:p:7"), title("➕ One more", "bk:a:7:1")];
  assert.deepEqual(infoOf(old("✔ In basket ×2 — €6.65 (€13.30)"), blockOfProduct(7)), { qty: 2, unit: 6.65, state: "in" });
  assert.equal(infoOf(old("✔ Done"), blockOfProduct(7)).state, "done");
  assert.equal(infoOf(old("⏭ Skipped ×1 — €1.00"), blockOfProduct(7)).state, "skipped");
});

test("the labels are Russian and the status row reads as a status", () => {
  const [info, actions] = blockRows("pending", { qty: 2, unit: 1, pendingId: "x" });
  assert.equal(info![0]!.text, "✅ Добавить ×2 — €1.00 (€2.00)");
  assert.deepEqual(actions!.map((b) => b.text), ["➕ Ещё", "➖ Меньше", "✖ Не надо"]);
  assert.equal(blockRows("in", { qty: 1, unit: null, pid: 1 })[0]![0]!.text, "✔ В корзине ×1");
  const rows: KeyboardRow[] = [...blockRows("pending", { qty: 1, unit: 1, pendingId: "x" }), [{ text: STATUS_EMPTY, callback_data: STATUS_CB }]];
  const next = rewriteRows(rows, blockOfPending("x"), blockRows("in", { qty: 1, unit: 1, pid: 5 }), "noop:p:5", "€9.99");
  assert.equal(next[next.length - 1]![0]!.text, "🧺 Корзина AH сейчас: €9.99");
});

test("photo captions carry the list number, title and price", () => {
  assert.equal(photoCaption(3, "AH Kipfilet", 2, 7.49), "3. AH Kipfilet\n×2 — €7.49 (€14.98)");
});

test("albums hold at most 10 photos and never end with a lone one", () => {
  const sizes = (n: number) => albumChunks(Array.from({ length: n }, (_, i) => i)).map((c) => c.length);
  assert.deepEqual(sizes(0), []);
  assert.deepEqual(sizes(1), [1]);
  assert.deepEqual(sizes(10), [10]);
  assert.deepEqual(sizes(11), [9, 2]);
  assert.deepEqual(sizes(23), [10, 10, 3]);
  assert.deepEqual(albumChunks([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).flat(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a long confirm list is cut into pages of at most 8, numbered on", () => {
  const add = (n: number) => Array.from({ length: n }, () => ({ tool: "basket_add" }));
  const pages = pendingPages(add(23));
  assert.deepEqual(pages.map((p) => [p.items.length, p.first, p.last]), [[8, 1, 8], [8, 9, 16], [7, 17, 23]]);
  assert.deepEqual(pendingPages(add(8)).map((p) => p.items.length), [8]);
  assert.deepEqual(pendingPages([]), []);
  // A non-add action takes a place on the page but no list number.
  const mixed = pendingPages([{ tool: "basket_clear" }, ...add(8)]);
  assert.deepEqual(mixed.map((p) => [p.items.length, p.first, p.last]), [[8, 1, 7], [1, 8, 8]]);
});
