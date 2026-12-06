import { address } from "@solana/kit";
import { describe, expect, test } from "bun:test";
import { idl } from "@sama/idl";
import { fakeAddress } from "@sama/testkit";
import { buildCancelOrder, buildExpireOrder, buildPlaceOrder } from "../src/index.ts";
import { findAssetPda, findAuthPda, findConfigPda } from "../src/pda.ts";

const programId = address(fakeAddress("program"));
const owner = address(fakeAddress("owner"));
const sellMint = address(fakeAddress("sell"));
const buyMint = address(fakeAddress("buy"));

// The IDL here is generated from the program (`sama-contract/scripts/build-idl.mjs`). These tests fail when an
// account is added to, removed from or reordered in an instruction the SDK builds by hand.
describe("instruction accounts follow the generated IDL", () => {
  test("place_order", async () => {
    const b = await buildPlaceOrder({ programId, owner, batchNo: 1n, sell: { mint: sellMint, amount: 10n, decimals: 6, tokenProgram: "token" }, buy: { mint: buyMint, minReceive: 1n }, expiresAtMs: 1_765_100_000_000 });
    const spec = idl.instructions.find((i) => i.name === "place_order")!;
    const accounts = b.instructions[1].accounts ?? [];
    expect(accounts).toHaveLength(spec.accounts.length);
    const at = (name: string) => accounts[spec.accounts.findIndex((a) => a.name === name)]?.address;
    expect(at("owner")).toBe(owner);
    expect(at("config")).toBe((await findConfigPda(programId))[0]);
    expect(at("sell_mint")).toBe(sellMint);
    expect(at("sell_asset")).toBe((await findAssetPda(programId, sellMint))[0]);
    expect(at("sell_token_account")).toBe(b.sellTokenAccount);
    expect(at("auth")).toBe((await findAuthPda(programId))[0]);
  });

  test("cancel_order and expire_order", async () => {
    const input = { programId, owner, batchNo: 1n, order: address(fakeAddress("order")), sellMint, sellTokenAccount: address(fakeAddress("ata")), tokenProgram: "token" as const };
    for (const [name, build] of [["cancel_order", buildCancelOrder], ["expire_order", buildExpireOrder]] as const) {
      const spec = idl.instructions.find((i) => i.name === name)!;
      expect((await build(input)).accounts).toHaveLength(spec.accounts.length);
    }
  });
});
