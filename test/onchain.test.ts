import { describe, expect, test } from "bun:test";
import { address, type Address } from "@solana/kit";
import { fakeAddress } from "@sama/testkit";
import type { Asset, ProofRing } from "@sama/api-types";
import { assertMultiplierStable, delegateWarning, programErrorOf, readDelegate, SamaSdkError, uiAmount, verifyRing, type ReadRpc, type VerifyRpc } from "../src/index.ts";

const auth = address(fakeAddress("auth")) as Address;

const rpcWith = (value: unknown) => ({ getAccountInfo: () => ({ send: async () => ({ value }) }) }) as unknown as ReadRpc;
const tokenAccount = (info: Record<string, unknown>) => ({ data: { parsed: { info } } });

describe("delegate warning", () => {
  test("warns when another protocol already holds the delegate", async () => {
    const other = fakeAddress("dex");
    const state = await readDelegate(rpcWith(tokenAccount({ delegate: other, delegatedAmount: { amount: "5" }, owner: "o", mint: "m" })), address(fakeAddress("ata")));
    const w = delegateWarning(state, auth);
    expect(w?.code).toBe("DELEGATE_WILL_BE_REPLACED");
    expect(w?.details).toMatchObject({ current_delegate: other });
  });

  test("no warning for no delegate, for SAMA's own, or for a missing account", async () => {
    expect(delegateWarning(await readDelegate(rpcWith(tokenAccount({ owner: "o" })), auth), auth)).toBeNull();
    expect(delegateWarning(await readDelegate(rpcWith(tokenAccount({ delegate: auth, delegatedAmount: { amount: "1" } })), auth), auth)).toBeNull();
    const missing = await readDelegate(rpcWith(null), auth);
    expect(missing.exists).toBe(false);
    expect(delegateWarning(missing, auth)).toBeNull();
  });
});

describe("scaled UI amount", () => {
  test("applies the multiplier and rounds down", () => {
    expect(uiAmount(100_000_000n, 8, 1)).toBe("1");
    expect(uiAmount(100_000_000n, 8, "1.5")).toBe("1.5");
    expect(uiAmount(1n, 8, "1.9")).toBe("0.00000001");
  });

  test("refuses to proceed when the multiplier changed between quote and signature", () => {
    expect(() => assertMultiplierStable("1.0", "1.000000000")).not.toThrow();
    expect(() => assertMultiplierStable("1.0", "1.02")).toThrow(SamaSdkError);
    expect(() => uiAmount(1n, 8, "-1")).toThrow(SamaSdkError);
  });
});

describe("program errors", () => {
  test("names a SAMA error from the shapes wallets and RPCs throw", () => {
    expect(programErrorOf({ InstructionError: [1, { Custom: 6003 }] })).toEqual({ code: 6003, name: "CommitmentMismatch" });
    expect(programErrorOf(new Error("Transaction failed: custom program error: 0x1771"))).toEqual({ code: 6001, name: "PriceStale" });
    expect(programErrorOf("nothing here")).toBeNull();
  });
});

describe("verifyRing", () => {
  const programId = address(fakeAddress("program")) as Address;
  const mint = (s: string) => fakeAddress(`mint-${s}`);
  const assets = (["NVDA", "TSLA"] as const).map((symbol) => ({ symbol, mint: mint(symbol), decimals: 6 }) as unknown as Asset);
  const alice = fakeAddress("alice");
  const bob = fakeAddress("bob");

  const ring = (over: Partial<ProofRing["legs"][number]> = {}): ProofRing => ({
    ring_id: "r",
    signature: "5".repeat(88),
    slot: 1,
    path: ["NVDA", "TSLA"],
    legs: [
      { order: "o1", owner: alice, wallet: "a", sell: { symbol: "NVDA", amount: "1" }, receive: { symbol: "TSLA", amount: "2" }, min_receive: "1.9", min_ok: true, commitment_ok: true, ...over },
      { order: "o2", owner: bob, wallet: "b", sell: { symbol: "TSLA", amount: "2" }, receive: { symbol: "NVDA", amount: "1" }, min_receive: "0.9", min_ok: true, commitment_ok: true },
    ],
    compute_units: null,
    tx_size_bytes: null,
  });

  const tb = (owner: string, m: string, amount: string) => ({ accountIndex: 0, mint: mint(m), owner, uiTokenAmount: { amount } });
  const tx = (over: { err?: unknown; pre?: unknown[]; post?: unknown[]; program?: string } = {}) =>
    ({
      meta: {
        err: over.err ?? null,
        preTokenBalances: over.pre ?? [tb(alice, "NVDA", "5000000"), tb(alice, "TSLA", "0"), tb(bob, "TSLA", "9000000"), tb(bob, "NVDA", "0")],
        postTokenBalances: over.post ?? [tb(alice, "NVDA", "4000000"), tb(alice, "TSLA", "2000000"), tb(bob, "TSLA", "7000000"), tb(bob, "NVDA", "1000000")],
      },
      transaction: { message: { instructions: [{ programId: over.program ?? programId }] } },
    }) as unknown;
  const rpc = (t: unknown) => ({ getTransaction: () => ({ send: async () => t }) }) as unknown as VerifyRpc;

  test("passes when balances moved exactly as planned", async () => {
    const v = await verifyRing(rpc(tx()), ring(), assets, programId);
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.ok).toBe(true);
  });

  test("fails balances when someone received a different amount", async () => {
    const post = [tb(alice, "NVDA", "4000000"), tb(alice, "TSLA", "1000000"), tb(bob, "TSLA", "7000000"), tb(bob, "NVDA", "1000000")];
    const v = await verifyRing(rpc(tx({ post })), ring(), assets, programId);
    expect(v.ok).toBe(false);
    expect(v.checks.find((c) => c.name === "balances_match_plan")?.ok).toBe(false);
    expect(v.checks.find((c) => c.name === "conservation")?.ok).toBe(false);
  });

  test("fails the minimum check when the plan itself undershoots what the order set", async () => {
    const v = await verifyRing(rpc(tx()), ring({ min_receive: "2.5" }), assets, programId);
    expect(v.checks.find((c) => c.name === "min_receive_respected")?.ok).toBe(false);
  });

  test("fails when the transaction errored or did not call the program", async () => {
    expect((await verifyRing(rpc(tx({ err: { InstructionError: [0, "x"] } })), ring(), assets, programId)).checks.find((c) => c.name === "tx_succeeded")?.ok).toBe(false);
    expect((await verifyRing(rpc(tx({ program: fakeAddress("else") })), ring(), assets, programId)).checks.find((c) => c.name === "program_invoked")?.ok).toBe(false);
  });

  test("a transaction this RPC cannot see is a failure, not a pass", async () => {
    const v = await verifyRing(rpc(null), ring(), assets, programId);
    expect(v.ok).toBe(false);
  });
});
