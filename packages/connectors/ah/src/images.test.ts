import { test } from "node:test";
import assert from "node:assert/strict";
import { imageAtSize, productImage } from "./images.js";

const URL200 = "https://static.ah.nl/dam/product/AHI_abc?revLabel=1&rendition=200x200_WEBP&fileType=binary";

const answer = (body: BodyInit | null, type: string, status = 200): typeof fetch =>
  (async () => new Response(body, { status, headers: { "content-type": type } })) as typeof fetch;

test("imageAtSize swaps only the rendition", () => {
  assert.equal(imageAtSize(URL200, 400), "https://static.ah.nl/dam/product/AHI_abc?revLabel=1&rendition=400x400_WEBP&fileType=binary");
  assert.equal(imageAtSize(URL200.replace("200x200_WEBP", "80x80_JPG"), 400), URL200.replace("200x200_WEBP", "400x400_WEBP"));
});

test("productImage refuses redirects and announced oversize bodies", async () => {
  let init: RequestInit | undefined;
  const capture = (async (_u: string, i?: RequestInit) => {
    init = i;
    return new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg", "content-length": "3000000" } });
  }) as unknown as typeof fetch;
  assert.equal(await productImage(URL200, { fetchImpl: capture }), null);
  assert.equal(init?.redirect, "error");
});

test("productImage asks for the bigger size with the app user agent and returns the bytes", async () => {
  let seen: { url: string; ua: string | null } | null = null;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen = { url, ua: new Headers(init?.headers).get("user-agent") };
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  }) as unknown as typeof fetch;
  const img = await productImage(URL200, { fetchImpl });
  assert.deepEqual(img, { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" });
  assert.match(seen!.url, /rendition=400x400_WEBP/u);
  assert.match(seen!.ua ?? "", /^Appie\//u);
});

test("productImage gives null for an Akamai 403, a non-image, WEBP, another host or a network error", async () => {
  assert.equal(await productImage(URL200, { fetchImpl: answer("<HTML>Access Denied</HTML>", "text/html", 403) }), null);
  assert.equal(await productImage(URL200, { fetchImpl: answer("{}", "application/json") }), null);
  assert.equal(await productImage(URL200, { fetchImpl: answer(new Uint8Array([1]), "image/webp") }), null);
  assert.equal(await productImage("https://evil.example/x.jpg", { fetchImpl: answer(new Uint8Array([1]), "image/jpeg") }), null);
  const boom = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  assert.equal(await productImage(URL200, { fetchImpl: boom }), null);
});
