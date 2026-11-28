import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ToolRegistry, argsFromModel, expandShopCall, pendingKeyOf, splitAlreadyWaiting } from "./tools.js";
import { defineTool, type PendingExpansion, type ToolContext, type ToolDef } from "./types.js";

const warnings: string[] = [];
const ctx = { log: { warn: (_o: unknown, m: string) => warnings.push(m), info() {}, error() {}, debug() {} } } as unknown as ToolContext;

const add = defineTool({ name: "basket_add", description: "d", schema: z.object({ id: z.number() }), sideEffect: "shop", handler: async () => ({}) });
const view = defineTool({ name: "basket_view", description: "d", schema: z.object({}), sideEffect: "none", handler: async () => ({}) });
const fillWith = (expand: () => Promise<PendingExpansion | null>) =>
  defineTool({ name: "basket_fill_from_list", description: "d", schema: z.object({}), sideEffect: "shop", handler: async () => ({}), expandPending: expand });

const registryWith = (fill: ToolDef<never>) => new ToolRegistry([{ name: "store", tools: [add, view, fill] as ToolDef<never>[] }]);

test("a fill call becomes one queued basket_add per product, with the note for the model", async () => {
  const fill = fillWith(async () => ({ actions: [{ tool: "basket_add", args: { id: 1 } }, { tool: "basket_add", args: { id: 2 } }], note: { notFound: ["x"] } }));
  const out = await expandShopCall(registryWith(fill as ToolDef<never>), fill as ToolDef<unknown>, {}, ctx);
  assert.deepEqual(out, { actions: [{ tool: "basket_add", args: { id: 1 } }, { tool: "basket_add", args: { id: 2 } }], note: { notFound: ["x"] } });
});

test("only shop tools of the registry may be queued", async () => {
  const fill = fillWith(async () => ({ actions: [{ tool: "basket_view", args: {} }, { tool: "rm_rf", args: {} }, { tool: "basket_add", args: { id: 3 } }] }));
  const out = await expandShopCall(registryWith(fill as ToolDef<never>), fill as ToolDef<unknown>, {}, ctx);
  assert.deepEqual(out?.actions, [{ tool: "basket_add", args: { id: 3 } }]);
});

test("no expander, a null answer or a failing expander queue the call whole", async () => {
  assert.equal(await expandShopCall(registryWith(fillWith(async () => null) as ToolDef<never>), add as ToolDef<unknown>, { id: 1 }, ctx), null);
  const nul = fillWith(async () => null);
  assert.equal(await expandShopCall(registryWith(nul as ToolDef<never>), nul as ToolDef<unknown>, {}, ctx), null);
  const boom = fillWith(async () => {
    throw new Error("AH 403");
  });
  assert.equal(await expandShopCall(registryWith(boom as ToolDef<never>), boom as ToolDef<unknown>, {}, ctx), null);
  assert.ok(warnings.some((w) => /queueing it whole/u.test(w)));
});

const addFull = defineTool({
  name: "basket_add",
  description: "d",
  schema: z.object({ id: z.number(), listItemId: z.number().optional() }),
  modelSchema: z.object({ id: z.number() }),
  sideEffect: "shop",
  handler: async () => ({}),
});

test("the model never sees or sets keys outside modelSchema", () => {
  const reg = new ToolRegistry([{ name: "store", tools: [addFull] as ToolDef<never>[] }]);
  const params = reg.specs()[0]!.function.parameters as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(params.properties), ["id"]);
  assert.deepEqual(argsFromModel(addFull as ToolDef<unknown>, { id: 5, listItemId: 99 }), { id: 5 });
  // Invalid args keep only the model's own keys.
  assert.deepEqual(argsFromModel(addFull as ToolDef<unknown>, { id: "x", listItemId: 99 }), { id: "x" });
  // Tools without a modelSchema are untouched.
  assert.deepEqual(argsFromModel(add as ToolDef<unknown>, { id: 1, other: 2 }), { id: 1, other: 2 });
});

test("a product already waiting for a tap is not queued again, also within one batch", () => {
  const keyed = defineTool({ name: "basket_add", description: "d", schema: z.object({ id: z.number() }), sideEffect: "shop", handler: async () => ({}), pendingKey: (a) => `ah:${String(a.id)}` });
  const reg = new ToolRegistry([{ name: "store", tools: [keyed, view] as ToolDef<never>[] }]);
  assert.equal(pendingKeyOf(reg, "basket_add", { id: 186633 }), "basket_add:ah:186633");
  const waiting = new Map([["basket_add:ah:186633", { id: "row-1", args: { id: 186633 } }]]);
  const actions = [
    { tool: "basket_add", args: { id: 186633 } }, // waits from an earlier message
    { tool: "basket_add", args: { id: 5 } },
    { tool: "basket_add", args: { id: 5 } }, // repeat within the batch
    { tool: "basket_view", args: {} }, // no key: never skipped
  ];
  const { fresh, skipped } = splitAlreadyWaiting(reg, actions, waiting);
  assert.deepEqual(fresh.map((a) => a.args), [{ id: 5 }, {}]);
  assert.deepEqual(skipped.map((a) => a.args), [{ id: 186633 }, { id: 5 }]);
});
