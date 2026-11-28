type FetchImpl = typeof fetch;

const IMAGE_HOST = "https://static.ah.nl/";
const UA = "Appie/8.22.3 Model/phone Android/13";
const MAX_BYTES = 2_000_000;

export interface ProductImage {
  bytes: Uint8Array;
  contentType: "image/jpeg" | "image/png";
}

/**
 * The image URL at another size. AH names renditions "<w>x<h>_<FORMAT>"; the
 * search API lists 200/400/800 as _WEBP, and with the app user agent those
 * come back as JPEG (checked 2026-11-28). Telegram's own fetcher would get 403
 * from static.ah.nl, which only serves the app UA, so the bot downloads the
 * bytes itself and uploads them.
 */
export function imageAtSize(url: string, size: 200 | 400 | 800): string {
  return url.replace(/rendition=\d+x\d+_[A-Z]+/u, `rendition=${size}x${size}_WEBP`);
}

/** Download a product image from static.ah.nl; null when it is not a usable JPEG/PNG. Never throws. */
export async function productImage(url: string, opts: { size?: 200 | 400 | 800; fetchImpl?: FetchImpl; timeoutMs?: number } = {}): Promise<ProductImage | null> {
  if (!url.startsWith(IMAGE_HOST)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5_000);
  try {
    const res = await (opts.fetchImpl ?? fetch)(imageAtSize(url, opts.size ?? 400), {
      signal: controller.signal,
      // A redirect could lead off static.ah.nl: refuse it rather than follow.
      redirect: "error",
      headers: { "user-agent": UA, "x-application": "AHWEBSHOP" },
    });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (!res.ok || (type !== "image/jpeg" && type !== "image/png")) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_BYTES) return null;
    return { bytes, contentType: type };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
