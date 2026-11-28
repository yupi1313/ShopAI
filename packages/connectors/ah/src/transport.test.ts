import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { tunnelFetch } from "./transport.js";

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

test("a dead tunnel falls back to a direct request and says so", async () => {
  const port = await freePort();
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("direct")) as typeof fetch;
  try {
    const f = tunnelFetch({ tunnel: `127.0.0.1:${port}`, onFallback: (c) => seen.push(c) });
    const res = await f("https://api.ah.nl/x");
    assert.equal(await res.text(), "direct");
    assert.deepEqual(seen, ["ECONNREFUSED"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a live tunnel gets the connection, with no fallback", async () => {
  let connections = 0;
  const server = net.createServer((sock) => {
    connections++;
    sock.destroy(); // not a TLS peer: the request must fail, not go direct
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const fallbacks: string[] = [];
  try {
    const f = tunnelFetch({ tunnel: `127.0.0.1:${port}`, onFallback: (c) => fallbacks.push(c) });
    await assert.rejects(f("https://api.ah.nl/x"));
    assert.equal(connections, 1);
    assert.deepEqual(fallbacks, []);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a malformed AH_TUNNEL is refused at startup", () => {
  assert.throws(() => tunnelFetch({ tunnel: "nohost" }), /host:port/u);
});

test("ahFetch keeps at most AH_MAX_IN_FLIGHT requests open", async () => {
  const { ahFetch, AH_MAX_IN_FLIGHT } = await import("./transport.js");
  const realFetch = globalThis.fetch;
  let open = 0;
  let peak = 0;
  // An exchange is open from the call until its body has been read to the end;
  // headers arrive at once, the body only after 10 ms.
  globalThis.fetch = (async () => {
    open++;
    peak = Math.max(peak, open);
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        await new Promise((r) => setTimeout(r, 10));
        c.enqueue(new TextEncoder().encode("ok"));
        c.close();
        open--;
      },
    });
    return new Response(body);
  }) as typeof fetch;
  try {
    const all = await Promise.all(Array.from({ length: 20 }, () => ahFetch("https://api.ah.nl/x").then((r) => r.text())));
    assert.deepEqual(new Set(all), new Set(["ok"]));
    assert.equal(peak, AH_MAX_IN_FLIGHT);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ahFetch passes a 204 through", async () => {
  const { ahFetch } = await import("./transport.js");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  try {
    const res = await ahFetch("https://api.ah.nl/x");
    assert.equal(res.status, 204);
  } finally {
    globalThis.fetch = realFetch;
  }
});
