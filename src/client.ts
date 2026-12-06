import type * as T from "@sama/api-types";
import { SamaApiError, SamaSdkError } from "./errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ClientOptions = {
  /** API base without "/v1", e.g. "https://api.sama.fi". */
  apiUrl: string;
  fetch?: FetchLike;
  /** Per-request timeout. Default 10 s, the same ceiling the server applies. */
  timeoutMs?: number;
  /** Retries for idempotent reads on 429/502/503/network errors. Default 2. */
  retries?: number;
  /** Where tokens live. Default: in memory, lost on reload (the FE can plug in a cookie-backed store). */
  session?: SessionStore;
  /** Called once when the access token is rejected as expired and there is no usable refresh token. */
  onSignedOut?: () => void;
  newKey?: () => string;
  sleep?: (ms: number) => Promise<void>;
};

export type Tokens = { access: string; accessExpiresAt: number; refresh: string; refreshExpiresAt: number; address: string };
export interface SessionStore {
  get(): Tokens | null;
  set(tokens: Tokens | null): void;
}
export const memorySession = (): SessionStore => {
  let t: Tokens | null = null;
  return { get: () => t, set: (v) => void (t = v) };
};

type Query = Record<string, string | number | boolean | undefined>;
type Req = { query?: Query; body?: unknown; auth?: boolean; key?: string | true; retry?: boolean; headers?: Record<string, string> };

const uuid = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Typed client for `/v1`. Every method returns the full `{ data, meta }` envelope so screens can show `meta.as_of`
 * and the CoinGecko attribution, and throws `SamaApiError` (branch on `.code`) for any non-2xx.
 *
 * It signs nothing and builds no transactions: see `buildPlaceOrder`.
 */
export class SamaClient {
  readonly session: SessionStore;
  private readonly base: string;
  private readonly doFetch: FetchLike;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newKey: () => string;
  private refreshing: Promise<boolean> | null = null;

  constructor(private readonly opts: ClientOptions) {
    this.base = `${opts.apiUrl.replace(/\/+$/, "")}/v1`;
    this.doFetch = opts.fetch ?? ((i, init) => fetch(i, init));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.retries = opts.retries ?? 2;
    this.session = opts.session ?? memorySession();
    this.sleep = opts.sleep ?? wait;
    this.newKey = opts.newKey ?? uuid;
  }

  // -- plumbing ----------------------------------------------------------------------------------------------

  /** One request, with auth, timeout, the error envelope, a single token refresh, and safe retries. */
  async request<D>(method: "GET" | "POST" | "PUT", path: string, req: Req = {}): Promise<T.Envelope<D>> {
    const idempotent = method === "GET" || req.retry === true;
    const key = req.key === true ? this.newKey() : req.key;
    let attempt = 0;
    let refreshed = false;
    for (;;) {
      try {
        return await this.once<D>(method, path, req, key);
      } catch (e) {
        if (!(e instanceof SamaApiError)) throw e;
        if (e.code === "TOKEN_EXPIRED" && !refreshed && req.auth !== false && (await this.tryRefresh())) {
          refreshed = true;
          continue;
        }
        if (e.code === "TOKEN_EXPIRED" || e.code === "UNAUTHENTICATED") this.opts.onSignedOut?.();
        if (idempotent && e.transient && attempt < this.retries) {
          attempt += 1;
          await this.sleep(e.retryAfterMs ?? 250 * 2 ** attempt);
          continue;
        }
        throw e;
      }
    }
  }

  private async once<D>(method: string, path: string, req: Req, key: string | undefined): Promise<T.Envelope<D>> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { accept: "application/json", ...req.headers };
    if (req.body !== undefined) headers["content-type"] = "application/json";
    if (key) headers["idempotency-key"] = key;
    const token = req.auth === false ? null : this.session.get()?.access;
    if (token) headers.authorization = `Bearer ${token}`;

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.doFetch(url.toString(), { method, headers, signal: ctl.signal, ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}) });
    } catch (e) {
      throw new SamaApiError(0, ctl.signal.aborted ? "TIMEOUT" : "NETWORK", ctl.signal.aborted ? "The request timed out." : "Could not reach the SAMA API.", { cause: String(e) });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 204) return { data: undefined as D, meta: { request_id: res.headers.get("x-request-id") ?? "", as_of: Date.now(), source: "none", attribution: null, cursor: null } };
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new SamaApiError(res.status, "BAD_RESPONSE", "The SAMA API sent something that is not JSON.");
    }
    if (!res.ok) throw SamaApiError.fromBody(res.status, json as T.ErrorBody | undefined, `HTTP ${res.status}`);
    const env = json as T.Envelope<D> | undefined;
    if (!env || typeof env !== "object" || !("data" in env) || !("meta" in env)) throw new SamaApiError(res.status, "BAD_RESPONSE", "Response is missing the data/meta envelope.");
    return env;
  }

  private tryRefresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      const t = this.session.get();
      if (!t || t.refreshExpiresAt <= Date.now()) return false;
      try {
        const { data } = await this.once<T.AuthSession>("POST", "/auth/refresh", { body: { refresh_token: t.refresh }, auth: false }, undefined);
        this.session.set(toTokens(data));
        return true;
      } catch {
        this.session.set(null);
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private get = <D>(path: string, query?: Query, extra: Partial<Req> = {}) => this.request<D>("GET", path, { ...(query ? { query } : {}), ...extra });
  private post = <D>(path: string, body?: unknown, extra: Partial<Req> = {}) => this.request<D>("POST", path, { body: body ?? {}, ...extra });
  private put = <D>(path: string, body: unknown, extra: Partial<Req> = {}) => this.request<D>("PUT", path, { body, key: true, retry: true, ...extra });

  // -- auth --------------------------------------------------------------------------------------------------

  /**
   * Sign-in with a wallet message signature. `sign` receives the exact message bytes and returns the ed25519
   * signature (the wallet's `signMessage`).
   */
  async signIn(address: string, sign: (message: Uint8Array) => Promise<Uint8Array>, domain?: string): Promise<T.AuthSession> {
    const dom = domain ?? (typeof location !== "undefined" ? location.host : undefined);
    if (!dom) throw new SamaSdkError("NOT_SIGNED_IN", "pass `domain` when signing in outside a browser");
    const { data: ch } = await this.post<T.AuthChallenge>("/auth/challenge", { address, domain: dom }, { auth: false });
    const signature = await sign(new TextEncoder().encode(ch.message));
    const { data } = await this.post<T.AuthSession>("/auth/session", { address, message: ch.message, signature: btoa(String.fromCharCode(...signature)) }, { auth: false });
    this.session.set(toTokens(data));
    return data;
  }

  async signOut(): Promise<void> {
    try {
      if (this.session.get()) await this.post<void>("/auth/logout");
    } finally {
      this.session.set(null);
    }
  }

  get signedInAs(): string | null {
    return this.session.get()?.address ?? null;
  }

  me = () => this.get<T.Me>("/me");

  // -- system, assets, prices, markets -----------------------------------------------------------------------

  meta = () => this.get<T.PublicConfig>("/meta", undefined, { auth: false });
  assets = (opts: { includeExcluded?: boolean } = {}) => this.get<T.Asset[]>("/assets", { include: opts.includeExcluded ? "excluded" : undefined });
  asset = (symbol: string) => this.get<T.AssetDetail>(`/assets/${enc(symbol)}`);
  prices = (symbols?: string[]) => this.get<T.PriceSnapshot>("/prices", { symbols: symbols?.join(",") });
  markets = (q: { tab?: T.MarketTab; q?: string; limit?: number } = {}) => this.get<T.MarketRow[]>("/markets", q);
  trending = () => this.get<string[]>("/markets/trending");
  market = (symbol: string, range: T.StockRange = "1D") => this.get<T.MarketDetail>(`/markets/${enc(symbol)}`, { range });
  marketTrades = (symbol: string, limit = 20) => this.get<T.ExplorerTx[]>(`/markets/${enc(symbol)}/trades`, { limit });

  // -- pairs, circles ----------------------------------------------------------------------------------------

  pairStats = (a: string, b: string) => this.get<T.PairStats>(`/pairs/${enc(a)}/${enc(b)}/stats`);
  recentMatches = (a: string, b: string, limit = 4) => this.get<T.RecentMatch[]>(`/pairs/${enc(a)}/${enc(b)}/recent-matches`, { limit });
  circles = (q: { sort?: "matched" | "people" | "saved" | "latest"; tab?: "all" | "yours"; q?: string } = {}) => this.get<T.Circle[]>("/circles", q);
  circle = (id: string) => this.get<T.CircleDetail>(`/circles/${enc(id)}`);
  openingSoon = () => this.get<T.OpeningCircle[]>("/circles/opening-soon");

  // -- quote, orders -----------------------------------------------------------------------------------------

  quote = (req: T.QuoteRequest) => this.post<T.Quote>("/quote", req, { retry: true });

  /** Registers a signed order. The key is derived from the order account, so a retry after a flaky network is harmless. */
  registerOrder = (body: T.PlaceOrderRequest) => this.post<T.OrderAck>("/orders", body, { key: `order:${body.order}`, retry: true });
  registerBulk = (body: T.BulkOrderRequest) => this.post<{ group_id: string; orders: T.OrderAck[] }>("/orders/bulk", body, { key: `group:${body.group_id}`, retry: true });
  order = (id: string) => this.get<T.OrderView>(`/orders/${enc(id)}`);
  myOrders = (q: { status?: "open" | "closed" | "all"; limit?: number; cursor?: string } = {}) => this.get<T.OrderView[]>("/me/orders", q);
  approvals = () => this.get<T.Approval[]>("/me/approvals");

  // -- batches, proof ----------------------------------------------------------------------------------------

  currentBatch = () => this.get<T.BatchCurrent>("/batches/current");
  batches = (q: { state?: T.BatchState; limit?: number; cursor?: string } = {}) => this.get<T.BatchSummary[]>("/batches", q);
  batch = (n: number) => this.get<T.BatchSummary>(`/batches/${n}`);
  proof = (n: number) => this.get<T.Proof>(`/batches/${n}/proof`);
  verification = (n: number) => this.get<T.Verification>(`/batches/${n}/verification`);

  // -- rebalance, target, portfolio --------------------------------------------------------------------------

  targetPresets = () => this.get<T.TargetPreset[]>("/target/presets");
  target = () => this.get<T.TargetState>("/me/target");
  setTarget = (target: T.Target) => this.put<T.TargetState>("/me/target", { target });
  planRebalance = (body: { target?: T.Target; slippage?: T.SlippageChoice } = {}) => this.post<T.RebalancePlan>("/rebalance/plan", body, { retry: true });
  portfolio = () => this.get<T.Portfolio>("/me/portfolio");
  portfolioHistory = (range: T.PortfolioRange = "1D") => this.get<T.PortfolioHistory>("/me/portfolio/history", { range });
  saved = (days = 30) => this.get<T.Saved>("/me/saved", { days });

  // -- activity, notifications, settings, transfers ----------------------------------------------------------

  activity = (q: { kind?: T.ActivityKind; limit?: number; cursor?: string } = {}) => this.get<T.Activity[]>("/me/activity", q);
  activityDetail = (id: string) => this.get<T.ActivityDetail>(`/me/activity/${enc(id)}`);
  notifications = (q: { limit?: number; cursor?: string; unread?: boolean } = {}) => this.get<T.Notification[]>("/me/notifications", q);
  clearNotifications = () => this.post<void>("/me/notifications/clear", {}, { key: true, retry: true });
  markNotificationsRead = (ids: string[] = []) => this.post<void>("/me/notifications/read", { ids }, { key: true, retry: true });
  settings = () => this.get<T.Settings>("/me/settings");
  saveSettings = (patch: Partial<T.Settings>) => this.put<T.Settings>("/me/settings", patch);
  recipients = (limit = 3) => this.get<T.Recipient[]>("/me/recipients", { limit });
  estimateTransfer = (body: T.TransferEstimateRequest) => this.post<T.TransferEstimate>("/transfers/estimate", body, { retry: true });

  // -- explorer, search, gap monitor -------------------------------------------------------------------------

  explorerStats = () => this.get<T.ExplorerStats>("/explorer/stats");
  explorerDaily = (days = 7) => this.get<T.DailyStat[]>("/explorer/daily", { days });
  txs = (q: { filter?: T.TxFilter; circle?: string; symbol?: string; wallet?: string; limit?: number; cursor?: string } = {}) => this.get<T.ExplorerTx[]>("/explorer/txs", q);
  tx = (signature: string) => this.get<T.ExplorerTxDetail>(`/explorer/txs/${enc(signature)}`);
  rounds = (q: { limit?: number; cursor?: string } = {}) => this.get<T.ExplorerRound[]>("/explorer/rounds", q);
  round = (n: number) => this.get<T.ExplorerRound & { txs: T.ExplorerTx[] }>(`/explorer/rounds/${n}`);
  address = (address: string) => this.get<T.AddressSummary>(`/explorer/addresses/${enc(address)}`);
  search = (q: string, opts: { scope?: "app" | "explorer" | "all"; limit?: number } = {}) => this.get<T.SearchHit[]>("/search", { q, ...opts });
  gapSummary = () => this.get<T.GapSummary>("/gapmon/summary");
  gapPairs = () => this.get<T.GapPair[]>("/gapmon/pairs");
}

const enc = encodeURIComponent;
const toTokens = (s: T.AuthSession): Tokens => ({ access: s.access_token, accessExpiresAt: s.access_expires_at, refresh: s.refresh_token, refreshExpiresAt: s.refresh_expires_at, address: s.address });

export const createClient = (opts: ClientOptions): SamaClient => new SamaClient(opts);
