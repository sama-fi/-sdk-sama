import type { Asset, BatchCurrent, Envelope, ErrorBody, OrderAck, OrderStatus, OrderView, Phase, PlaceOrderRequest, PriceSnapshot, PublicConfig, Quote, QuoteRequest } from "@sama/api-types";

/**
 * Fixture server for the frontend (FR-S6): a `fetch` that answers the core P0 endpoints so screens can be built
 * before the Rust API exists. Everything it returns is labelled `meta.source: "mock"`, and nothing here is real market
 * data. Use it only behind the app's "Mock data" banner.
 *
 *   const client = createClient({ apiUrl: "http://mock", fetch: createMockFetch() });
 */
export type MockOptions = { now?: () => number; batchMs?: number };

type Row = { symbol: string; name: string; price: number; decimals: number; kind: "stock" | "cash" };
const ROWS: Row[] = [
  { symbol: "NVDA", name: "NVIDIA", price: 186.42, decimals: 8, kind: "stock" },
  { symbol: "TSLA", name: "Tesla", price: 383.4, decimals: 8, kind: "stock" },
  { symbol: "AAPL", name: "Apple", price: 278.1, decimals: 8, kind: "stock" },
  { symbol: "NFLX", name: "Netflix", price: 94.7, decimals: 8, kind: "stock" },
  { symbol: "USDC", name: "USD Coin", price: 1, decimals: 6, kind: "cash" },
];

/** Looks like an address, is not one. Stable per symbol so fixtures do not shuffle between renders. */
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const mockMint = (s: string) => Array.from({ length: 44 }, (_, i) => A[(s.charCodeAt(i % s.length) * 7 + i * 13) % A.length]).join("");

const meta = (as_of: number): Envelope<never>["meta"] => ({ request_id: "mock", as_of, source: "mock", attribution: null, cursor: null });
const ok = <T>(data: T, now: number) => Response.json({ data, meta: meta(now) } satisfies Envelope<T>);
const fail = (status: number, code: ErrorBody["error"]["code"], message: string, extra: Partial<ErrorBody["error"]> = {}) => Response.json({ error: { code, message, request_id: "mock", ...extra } } satisfies ErrorBody, { status });

export function createMockFetch(options: MockOptions = {}): (input: string, init?: RequestInit) => Promise<Response> {
  const clock = options.now ?? Date.now;
  const batchMs = options.batchMs ?? 300_000;
  const orders = new Map<string, { req: PlaceOrderRequest; at: number }>();

  const assets = (): Asset[] =>
    ROWS.map((r) => ({
      symbol: r.symbol,
      label: r.symbol === "USDC" ? "USDC" : `${r.symbol}x`,
      name: r.name,
      kind: r.kind,
      issuer: r.kind === "cash" ? "circle" : "mock",
      mint: mockMint(r.symbol),
      decimals: r.decimals,
      token_program: r.kind === "cash" ? "token" : "token-2022",
      logo_url: null,
      price: String(r.price),
      change_24h_pct: 0,
      volume_24h_usd: "0",
      matched_24h_usd: "0",
      tradable: true,
      exclusion: null,
    }));

  const batch = (now: number): BatchCurrent => {
    const n = Math.floor(now / batchMs);
    const closes = (n + 1) * batchMs;
    return { batch_no: n, state: "open", opens_at: n * batchMs, closes_at: closes, seconds_left: Math.max(0, Math.ceil((closes - now) / 1000)), order_count: 0, wallets: 0, pairs_open: 0, next_batch_at: closes, pda: mockMint(`batch${n}`) };
  };

  const price = (s: string) => ROWS.find((r) => r.symbol === s)?.price;

  function quote(q: QuoteRequest, now: number): Response {
    const pa = price(q.from);
    const pb = price(q.to);
    if (!pa || !pb) return fail(404, "ASSET_NOT_FOUND", "Unknown asset");
    const slip = q.slippage === "auto" ? 0.5 : Number(q.slippage);
    const typed = Number(q.amount) || 0;
    const sell = q.mode === "in" ? typed : (typed * pb) / 0.999 / pa;
    const receive = q.mode === "in" ? (typed * pa * 0.999) / pb : typed;
    const b = batch(now);
    const error = q.from === q.to ? ({ code: "SAME_ASSET", message: "Choose two different tokens" } as const) : !(sell > 0) ? ({ code: "AMOUNT_REQUIRED", message: "Enter an amount" } as const) : null;
    const out: Quote = {
      quote_id: `mock-${now}`,
      expires_at: now + 30_000,
      from: q.from,
      to: q.to,
      sell: sell.toFixed(8),
      receive: receive.toFixed(8),
      min_receive: (receive * (1 - slip / 100)).toFixed(8),
      slippage_pct: slip,
      usd: (sell * pa).toFixed(2),
      rate: (pa / pb).toFixed(8),
      fee_usd: (sell * pa * 0.001).toFixed(4),
      reference: { source: "mock", snapshot_id: "mock", price_from: String(pa), price_to: String(pb), fetched_at: now, age_ms: 0 },
      match: { low_pct: 0, high_pct: 0, mid: 0, basis: "mock", label: "estimate" },
      jupiter: { available: false },
      saved_usd: null,
      saved_label: null,
      pair: { pair: [q.from, q.to].sort().join("-").toLowerCase(), status: "none", people: 0, agents: 0, matched_24h_usd: "0", swaps_matched: 0, avg_saved_pct: null, wait_seconds: null, samples: 0, window_hours: 24 },
      batch: { batch_no: b.batch_no, closes_at: b.closes_at, state: "open" },
      guard: { band_bps: 100, market_open: true },
      warnings: [],
      error,
    };
    return ok(out, now);
  }

  /** Walks an order through the stepper by elapsed time, the way the real stream would, minus any real matching. */
  function orderView(id: string, now: number): Response {
    const o = orders.get(id);
    if (!o) return fail(404, "ORDER_NOT_FOUND", "No such order", { details: { id } });
    const t = now - o.at;
    const step: Array<[number, OrderStatus, Phase]> = [
      [0, "signed", "find"],
      [1000, "finding", "find"],
      [2500, "matching", "match"],
      [5000, "settling", "settle"],
      [7000, "settled", "done"],
    ];
    const [, status, phase] = [...step].reverse().find(([at]) => t >= at) ?? step[0]!;
    const sellAsset = ROWS.find((r) => mockMint(r.symbol) === o.req.sealed.sell_mint);
    const symbol = sellAsset?.symbol ?? "NVDA";
    const view: OrderView = {
      order_id: id,
      kind: "swap",
      group_id: null,
      owner: o.req.sealed.owner,
      status,
      phase,
      outcome: status === "settled" ? "none" : null,
      batch: { batch_no: o.req.batch_no, state: status === "settled" ? "settled" : "sealed", opens_at: o.req.batch_no * batchMs, closes_at: (o.req.batch_no + 1) * batchMs, seconds_left: 0 },
      sell: { symbol, amount: "0", usd: "0" },
      circle: null,
      timeline: step.filter(([at]) => t >= at).map(([at, s]) => ({ step: s as OrderView["timeline"][number]["step"], at: o.at + at, tx: null })),
      legs: [],
      landings: [],
      result: null,
    };
    return ok(view, now);
  }

  return async (input, init) => {
    const now = clock();
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/v1/, "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (method === "GET" && path === "/meta") {
      const cfg: PublicConfig = {
        cluster: "mock",
        program_id: mockMint("program"),
        auth_pda: mockMint("auth"),
        api_version: "mock",
        server_time: now,
        batch: { duration_ms: batchMs, wait_options_minutes: [1, 3, 5], default_wait_minutes: 5 },
        price: { max_age_ms: 30_000, guard_bps: 100, guard_bps_closed_market: 150, source: "mock" },
        fee: { protocol_bps: 0, network_fee_usd_estimate: "0.002" },
        limits: { max_order_usd: "250.00", min_order_usd: "1.00", max_ring_len: 4 },
        slippage_options: ["0.1", "0.5", "1.0", "auto"],
        paused: { global: false, assets: [] },
        maintenance: null,
        legal: { region_notice: "Mock data." },
        attribution: { name: "CoinGecko", url: "https://www.coingecko.com" },
      };
      return ok(cfg, now);
    }
    if (method === "GET" && path === "/assets") return ok(assets(), now);
    if (method === "GET" && path === "/prices") {
      const snap: PriceSnapshot = { snapshot_id: "mock", fetched_at: now, age_ms: 0, stale: false, prices: ROWS.map((r) => ({ symbol: r.symbol, price: String(r.price), change_24h_pct: 0, market_open: true })), onchain: { batch_no: null, posted_at: null, tx: null } };
      return ok(snap, now);
    }
    if (method === "GET" && path === "/batches/current") return ok(batch(now), now);
    if (method === "POST" && path === "/quote") return quote(body as QuoteRequest, now);
    if (method === "POST" && path === "/orders") {
      const req = body as PlaceOrderRequest;
      orders.set(req.order, { req, at: now });
      const ack: OrderAck = { order_id: req.order, batch_no: req.batch_no, status: "signed", created_at: now, closes_at: (req.batch_no + 1) * batchMs, expires_at: (req.batch_no + 4) * batchMs, track_url: `/match?order=${req.order}` };
      return Response.json({ data: ack, meta: meta(now) } satisfies Envelope<OrderAck>, { status: 201 });
    }
    const m = /^\/orders\/([^/]+)$/.exec(path);
    if (method === "GET" && m) return orderView(decodeURIComponent(m[1]!), now);
    return fail(404, "NOT_FOUND", `The mock does not serve ${method} ${path}`);
  };
}
