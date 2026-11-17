import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyedQueue } from "./queue.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

test("KeyedQueue: tasks under one key run in arrival order, the second one queued", async () => {
  const q = new KeyedQueue();
  const gate = deferred();
  const order: string[] = [];
  const a = q.run("chat", async () => {
    await gate.promise;
    order.push("a");
  });
  const b = q.run("chat", async () => {
    order.push("b");
  });
  assert.equal(a.queued, false);
  assert.equal(b.queued, true);
  gate.resolve();
  await Promise.all([a.result, b.result]);
  assert.deepEqual(order, ["a", "b"]);
});

test("KeyedQueue: a task arriving after the previous one finished is not queued", async () => {
  const q = new KeyedQueue();
  await q.run("chat", async () => {}).result;
  await new Promise((r) => setImmediate(r));
  assert.equal(q.run("chat", async () => {}).queued, false);
});

test("KeyedQueue: a failed task rejects for its caller and does not block the next", async () => {
  const q = new KeyedQueue();
  const a = q.run("chat", async () => {
    throw new Error("boom");
  });
  const b = q.run("chat", async () => "ok");
  await assert.rejects(a.result, /boom/u);
  assert.equal(await b.result, "ok");
});

test("KeyedQueue: different keys do not wait on each other", async () => {
  const q = new KeyedQueue();
  const gate = deferred();
  const a = q.run("one", () => gate.promise);
  const b = q.run("two", async () => "done");
  assert.equal(b.queued, false);
  assert.equal(await b.result, "done");
  gate.resolve();
  await a.result;
});

test("KeyedQueue: a task that throws before its first await rejects its result, not the caller (MiMo review)", async () => {
  const q = new KeyedQueue();
  const boom = (): Promise<void> => {
    throw new Error("sync boom");
  };
  const a = q.run("chat", boom);
  await assert.rejects(a.result, /sync boom/u);
  assert.equal(await q.run("chat", async () => "next").result, "next");
});
