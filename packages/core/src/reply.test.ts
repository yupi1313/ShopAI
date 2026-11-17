import { test } from "node:test";
import assert from "node:assert/strict";
import { SILENT_REPLY, isSilentReply, settleReply, type TurnEnd } from "./reply.js";

const end = (o: Partial<TurnEnd>): TurnEnd => ({ addressed: false, text: "", failed: false, acted: false, pending: 0, roundsExhausted: false, ...o });

test("isSilentReply: the marker, however the model dresses it", () => {
  assert.equal(isSilentReply(SILENT_REPLY), true);
  assert.equal(isSilentReply("[SILENT]"), true);
  assert.equal(isSilentReply("`silent`."), true);
  assert.equal(isSilentReply("[silent] nothing to do here"), true);
});

test("isSilentReply: a translated marker is still the marker (seen live: [беззвучно])", () => {
  assert.equal(isSilentReply("[беззвучно]"), true);
  assert.equal(isSilentReply(" [Тишина]. "), true);
  assert.equal(isSilentReply("[stil]"), true);
});

test("isSilentReply: real replies are not the marker", () => {
  assert.equal(isSilentReply("Добавил молоко."), false);
  assert.equal(isSilentReply("The silent dishwasher is €499 at bol."), false);
  assert.equal(isSilentReply("[x] молоко\n[ ] хлеб"), false);
  assert.equal(isSilentReply("Готово [молоко] добавил"), false);
  assert.equal(isSilentReply(""), false);
});

test("settleReply: an overheard message ends silent on the marker, on a failed call and on no text", () => {
  assert.deepEqual(settleReply(end({ text: SILENT_REPLY })), { text: "", silent: true });
  assert.deepEqual(settleReply(end({ text: "I could not reach the model.", failed: true })), { text: "", silent: true });
  assert.deepEqual(settleReply(end({ text: "", roundsExhausted: true })), { text: "", silent: true });
});

test("settleReply: an overheard message the model acted on is answered", () => {
  assert.deepEqual(settleReply(end({ text: "Добавил молоко." })), { text: "Добавил молоко.", silent: false });
});

test("settleReply: never silent while buttons wait for a tap", () => {
  assert.deepEqual(settleReply(end({ text: SILENT_REPLY, pending: 1 })), { text: "…", silent: false });
});

test("settleReply: never silent once a tool ran, so nothing happens without a trace (MiMo review)", () => {
  assert.deepEqual(settleReply(end({ text: SILENT_REPLY, acted: true })), { text: "…", silent: false });
  assert.deepEqual(settleReply(end({ text: "[Готово]", acted: true })), { text: "…", silent: false });
  assert.deepEqual(settleReply(end({ text: "I could not reach the model.", failed: true, acted: true })), { text: "I could not reach the model.", silent: false });
  assert.equal(settleReply(end({ text: "", acted: true, roundsExhausted: true })).silent, false);
});

test("settleReply: an addressed message is always answered", () => {
  assert.deepEqual(settleReply(end({ addressed: true, text: SILENT_REPLY })), { text: "…", silent: false });
  assert.deepEqual(settleReply(end({ addressed: true, text: "Try again in a minute.", failed: true })), { text: "Try again in a minute.", silent: false });
  assert.equal(settleReply(end({ addressed: true, text: "", roundsExhausted: true })).text.startsWith("I did several steps"), true);
  assert.deepEqual(settleReply(end({ addressed: true, text: "" })), { text: "…", silent: false });
});
