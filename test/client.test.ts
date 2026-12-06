import { describe, expect, test } from "bun:test";
import { envelope, errorBody, fakeFetch } from "@sama/testkit";
import { createClient, SamaApiError, submitSealed, type PlaceOrderRequest } from "../src/index.ts";

const noSleep = async () => {};
const client = (routes: Parameters<typeof fakeFetch>[0], extra: Partial<Parameters<typeof createClient>[0]> = {}) => {
  const f = fakeFetch(routes);
  return { c: createClient({ apiUrl: "https://api.test/", fetch: f as never, sleep: noSleep, ...extra }), f };
};

describe("client", () => {
  test("hits /v1, unwraps nothing (returns the envelope) and sends no auth by default", async () => {
    const { c, f } = client({ "GET /v1/assets": () => ({ body: envelope([{ symbol: "NVDA" }]) }) });
    const r = await c.assets();
    expect(r.data).toEqual([{ symbol: "NVDA" }] as never);
    expect(r.meta.request_id).toBe("test");
    expect(f.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("turns an error envelope into SamaApiError with a branchable code", async () => {
    const { c } = client({ "GET /v1/orders/x": () => ({ status: 404, body: errorBody("ORDER_NOT_FOUND", "nope", { details: { id: "x" } }) }) });
    const err = await c.order("x").catch((e) => e);
    expect(err).toBeInstanceOf(SamaApiError);
    expect(err.is("ORDER_NOT_FOUND")).toBe(true);
    expect(err.status).toBe(404);
    expect(err.details).toEqual({ id: "x" });
  });

  test("retries a transient GET, honouring retry_after_ms, but not a 404", async () => {
    let n = 0;
    const { c, f } = client({ "GET /v1/prices": () => (++n < 3 ? { status: 503, body: errorBody("UPSTREAM_UNAVAILABLE", "x", { retry_after_ms: 10 }) } : { body: envelope({ ok: 1 }) }) });
    expect((await c.prices()).data).toEqual({ ok: 1 } as never);
    expect(f.calls).toHaveLength(3);
  });

  test("does not retry a POST that has no idempotency key", async () => {
    let n = 0;
    const { c } = client({ "POST /v1/anything": () => (++n, { status: 503, body: errorBody("UPSTREAM_UNAVAILABLE") }) });
    // A raw un-keyed POST might double-apply, so it is tried exactly once.
    await expect(c.request("POST", "/anything", { body: {} })).rejects.toBeInstanceOf(SamaApiError);
    expect(n).toBe(1);
  });

  test("sends the access token and sends a fresh idempotency key on keyed writes", async () => {
    const { c, f } = client({ "PUT /v1/me/target": () => ({ body: envelope({ target: {}, updated_at: 1, is_default: false }) }) });
    c.session.set({ access: "tok", accessExpiresAt: Date.now() + 1e6, refresh: "r", refreshExpiresAt: Date.now() + 1e6, address: "a" });
    await c.setTarget({ NVDA: 100 });
    expect(f.calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(f.calls[0]!.headers["idempotency-key"]).toBeTruthy();
    expect(f.calls[0]!.body).toEqual({ target: { NVDA: 100 } });
  });

  test("refreshes an expired token once, then replays the request", async () => {
    let first = true;
    const { c, f } = client({
      "GET /v1/me/portfolio": ({ headers }) => (headers.get("authorization") === "Bearer new" ? { body: envelope({ total_usd: "1" }) } : first ? ((first = false), { status: 401, body: errorBody("TOKEN_EXPIRED") }) : { status: 401, body: errorBody("UNAUTHENTICATED") }),
      "POST /v1/auth/refresh": () => ({ body: envelope({ access_token: "new", access_expires_at: Date.now() + 1e6, refresh_token: "r2", refresh_expires_at: Date.now() + 1e7, address: "a" }) }),
    });
    c.session.set({ access: "old", accessExpiresAt: 0, refresh: "r1", refreshExpiresAt: Date.now() + 1e7, address: "a" });
    expect((await c.portfolio()).data).toEqual({ total_usd: "1" } as never);
    expect(c.session.get()?.refresh).toBe("r2");
    expect(f.calls.map((x) => x.url.split("/v1")[1])).toEqual(["/me/portfolio", "/auth/refresh", "/me/portfolio"]);
  });

  test("signs out when refresh is impossible", async () => {
    let out = 0;
    const { c } = client({ "GET /v1/me": () => ({ status: 401, body: errorBody("TOKEN_EXPIRED") }) }, { onSignedOut: () => void out++ });
    await expect(c.me()).rejects.toBeInstanceOf(SamaApiError);
    expect(out).toBe(1);
  });

  test("a non-JSON body is BAD_RESPONSE, and network failure is NETWORK", async () => {
    const bad = createClient({ apiUrl: "https://x", fetch: (async () => new Response("<html>", { status: 200 })) as never, retries: 0 });
    expect(await bad.meta().catch((e) => e.code)).toBe("BAD_RESPONSE");
    const down = createClient({ apiUrl: "https://x", fetch: (async () => { throw new TypeError("offline"); }) as never, retries: 0 });
    expect(await down.meta().catch((e) => e.code)).toBe("NETWORK");
  });

  test("sign-in: challenge, wallet signature, session stored", async () => {
    const { c, f } = client({
      "POST /v1/auth/challenge": () => ({ body: envelope({ nonce: "n", message: "hello", issued_at: 1, expires_at: 2 }) }),
      "POST /v1/auth/session": () => ({ body: envelope({ access_token: "a", access_expires_at: 9, refresh_token: "r", refresh_expires_at: 9, address: "W" }) }),
    });
    await c.signIn("W", async (m) => new Uint8Array([...m].slice(0, 3)), "app.test");
    expect(c.signedInAs).toBe("W");
    expect(f.calls[1]!.body).toMatchObject({ address: "W", message: "hello", signature: btoa("hel") });
  });
});

describe("submitSealed", () => {
  const body = { order: "ORDER", sealedDetails: {} as never };
  const ack = { order_id: "ORDER", batch_no: 1, status: "signed", created_at: 1, closes_at: 2, expires_at: 3, track_url: "/match?order=ORDER" };

  test("keys the registration to the order account and passes the sealed block through", async () => {
    const { c, f } = client({ "POST /v1/orders": () => ({ status: 201, body: envelope(ack) }) });
    const out = await submitSealed(c, { built: body, placeSignature: "sig", batchNo: 1, options: { route_remainder: true, wait_minutes: 5 } });
    expect(out.order_id).toBe("ORDER");
    expect(f.calls[0]!.headers["idempotency-key"]).toBe("order:ORDER");
    expect((f.calls[0]!.body as PlaceOrderRequest).place_signature).toBe("sig");
  });

  test("waits out ORDER_NOT_ON_CHAIN and then succeeds", async () => {
    let n = 0;
    const { c, f } = client({ "POST /v1/orders": () => (++n < 3 ? { status: 422, body: errorBody("ORDER_NOT_ON_CHAIN", "x", { retry_after_ms: 1 }) } : { status: 201, body: envelope(ack) }) });
    await submitSealed(c, { built: body, placeSignature: "s", batchNo: 1, options: { route_remainder: true, wait_minutes: 5 }, sleep: noSleep });
    expect(f.calls.length).toBeGreaterThanOrEqual(3);
  });

  test("gives up on a commitment mismatch immediately", async () => {
    const { c, f } = client({ "POST /v1/orders": () => ({ status: 422, body: errorBody("COMMITMENT_MISMATCH") }) });
    const err = await submitSealed(c, { built: body, placeSignature: "s", batchNo: 1, options: { route_remainder: true, wait_minutes: 5 } }).catch((e) => e);
    expect(err.code).toBe("COMMITMENT_MISMATCH");
    expect(f.calls).toHaveLength(1);
  });
});
