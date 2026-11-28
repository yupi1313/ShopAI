import { Agent, buildConnector, fetch as undiciFetch } from "undici";

type FetchImpl = typeof fetch;

/**
 * How the connector reaches api.ah.nl. Akamai refuses a large share of
 * requests from the server's datacenter IP (2026-11-28: ~40 % 403 at one
 * request per 3 s, 100 % during a burst), while a home IP gets 10/10. So the
 * server can send AH traffic through a TCP tunnel that exits at home:
 * AH_TUNNEL=host:port is a plain forward to api.ah.nl:443 (an `ssh -R` from
 * the home host, see docs/STORE-AH.md). TLS still runs end to end with AH;
 * the tunnel only carries bytes.
 */
let current: FetchImpl = (input, init) => fetch(input, init);

/**
 * At most this many AH requests in flight. The agent fires a store_search per
 * item in parallel (28 in one second on 2026-11-27), and through the tunnel
 * that burst would come from the family's home IP, which their own AH app uses.
 */
export const AH_MAX_IN_FLIGHT = 4;
/** Request option: abort after this many ms, counted from when the request leaves the queue. */
export const AH_TIMEOUT: unique symbol = Symbol("ahTimeoutMs");
declare global {
  interface RequestInit {
    [AH_TIMEOUT]?: number;
  }
}

const NULL_BODY = new Set([204, 205, 304]);
let inFlight = 0;
const waiting: Array<() => void> = [];

async function limited<T>(run: () => Promise<T>): Promise<T> {
  if (inFlight >= AH_MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  else inFlight++;
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next(); // hand the slot over
    else inFlight--;
  }
}

/**
 * Every AhClient and token call that is not handed its own fetch uses this.
 * The body is read inside the slot (AH answers are small JSON), so the limit
 * bounds whole exchanges, not just the wait for response headers.
 */
export const ahFetch: FetchImpl = (input, init) =>
  limited(async () => {
    // The timeout starts once a slot is ours, so waiting in the queue never
    // eats a request's time.
    const ms = init?.[AH_TIMEOUT];
    const ctl = ms ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
    try {
      const signal = ctl && init?.signal ? AbortSignal.any([ctl.signal, init.signal]) : (ctl?.signal ?? init?.signal);
      const res = await current(input, ctl ? { ...init, signal } : init);
      const body = await res.arrayBuffer();
      // 204/205/304 must be built without a body, or Response throws.
      return new Response(NULL_BODY.has(res.status) ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

/** Errors that mean the tunnel was not reached at all, so nothing was sent to AH. */
const UNREACHED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function errorCode(err: unknown): string | undefined {
  const cause = (err as { cause?: { code?: string } } | null)?.cause;
  return cause?.code ?? (err as { code?: string } | null)?.code;
}

export interface TunnelOptions {
  /** "host:port" of the forward to api.ah.nl:443. */
  tunnel: string;
  /** Called when the tunnel cannot be reached and the request goes direct. */
  onFallback?: (code: string) => void;
}

export function tunnelFetch(opts: TunnelOptions): FetchImpl {
  const m = /^(.+):(\d+)$/u.exec(opts.tunnel.trim());
  if (!m) throw new Error(`AH_TUNNEL must be host:port, got "${opts.tunnel}"`);
  const host = m[1]!;
  const port = Number(m[2]);
  const base = buildConnector({ timeout: 5_000 });
  const dispatcher = new Agent({
    connect: (o, cb) => base({ ...o, hostname: host, host, port: String(port), servername: o.servername || o.hostname }, cb),
  });
  return (async (input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) => {
    try {
      return (await undiciFetch(input as never, { ...(init as object), dispatcher } as never)) as unknown as Response;
    } catch (err) {
      const code = errorCode(err);
      if (!code || !UNREACHED.has(code)) throw err;
      opts.onFallback?.(code);
      return fetch(input, init);
    }
  }) as FetchImpl;
}

/** Route api.ah.nl through the tunnel (or back to direct with null). */
export function setAhTunnel(opts: TunnelOptions | null): void {
  current = opts ? tunnelFetch(opts) : (input, init) => fetch(input, init);
}
