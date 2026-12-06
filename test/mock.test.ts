import { describe, expect, test } from "bun:test";
import { createClient } from "../src/index.ts";
import { createMockFetch } from "../src/mock/index.ts";

describe("mock server", () => {
  const t0 = 1_765_000_000_000;
  let now = t0;
  const client = createClient({ apiUrl: "http://mock", fetch: createMockFetch({ now: () => now }), retries: 0 });

  test("every response is labelled mock and carries no CoinGecko attribution", async () => {
    const a = await client.assets();
    expect(a.meta.source).toBe("mock");
    expect(a.meta.attribution).toBeNull();
    expect(a.data.map((x) => x.symbol)).toContain("USDC");
  });

  test("quote follows the contract shape: min receive under receive, estimate labelled", async () => {
    const q = (await client.quote({ from: "NVDA", to: "TSLA", amount: "1", mode: "in", slippage: "0.5" })).data;
    expect(Number(q.min_receive)).toBeLessThan(Number(q.receive));
    expect(q.match.label).toBe("estimate");
    expect(q.saved_usd).toBeNull();
    expect(q.error).toBeNull();
  });

  test("same-asset and empty-amount are business errors in the body, not HTTP errors", async () => {
    expect((await client.quote({ from: "NVDA", to: "NVDA", amount: "1", mode: "in", slippage: "0.5" })).data.error?.code).toBe("SAME_ASSET");
    expect((await client.quote({ from: "NVDA", to: "TSLA", amount: "", mode: "in", slippage: "0.5" })).data.error?.code).toBe("AMOUNT_REQUIRED");
  });

  test("a registered order walks the stepper by elapsed time and settles", async () => {
    const batch = (await client.currentBatch()).data;
    await client.registerOrder({ order: "ORD1", place_signature: "s", batch_no: batch.batch_no, sealed: { owner: "o", sell_mint: "m", sell_amount: "1", buy_mint: "b", min_receive: "1", nonce: "1", salt: "" }, options: { route_remainder: true, wait_minutes: 5 } });
    expect((await client.order("ORD1")).data.phase).toBe("find");
    now = t0 + 3000;
    expect((await client.order("ORD1")).data.status).toBe("matching");
    now = t0 + 8000;
    const done = (await client.order("ORD1")).data;
    expect(done.status).toBe("settled");
    expect(done.phase).toBe("done");
  });

  test("unknown order and unserved route fail like the real API", async () => {
    expect(await client.order("nope").catch((e) => e.code)).toBe("ORDER_NOT_FOUND");
    expect(await client.gapSummary().catch((e) => e.code)).toBe("NOT_FOUND");
  });
});
