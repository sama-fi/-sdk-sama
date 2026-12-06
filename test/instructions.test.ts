import { describe, expect, test } from "bun:test";
import { AccountRole, address, type Address } from "@solana/kit";
import { INSTRUCTION_DISCRIMINATORS } from "@sama/idl";
import { fakeAddress } from "@sama/testkit";
import { buildCancelOrder, buildPlaceOrder, buildRevoke, expiryFor, findAuthPda, findBatchPda, findOrderPda, SamaSdkError } from "../src/index.ts";

const programId = address(fakeAddress("program"));
const owner = address(fakeAddress("owner"));
const sellMint = address(fakeAddress("sell"));
const buyMint = address(fakeAddress("buy"));
const base = { programId, owner, batchNo: 482113n, sell: { mint: sellMint, amount: 50_000_000n, decimals: 8, tokenProgram: "token-2022" as const }, buy: { mint: buyMint, minReceive: 24_190_000n }, expiresAtMs: 1_765_100_000_000 };

describe("pda", () => {
  test("is deterministic and depends on every seed", async () => {
    const [a] = await findOrderPda(programId, owner, 1n);
    expect((await findOrderPda(programId, owner, 1n))[0]).toBe(a);
    expect((await findOrderPda(programId, owner, 2n))[0]).not.toBe(a);
    expect((await findOrderPda(programId, address(fakeAddress("other")), 1n))[0]).not.toBe(a);
    expect((await findBatchPda(programId, 1n))[0]).not.toBe((await findBatchPda(programId, 2n))[0]);
  });
});

describe("buildPlaceOrder", () => {
  test("returns approve then place_order, in one transaction's worth of instructions", async () => {
    const b = await buildPlaceOrder({ ...base, nonce: 7n, salt: new Uint8Array(32).fill(1) });
    const [approve, place] = b.instructions;
    expect(approve.programAddress).toBe(address("TokenzQdBNbLqP5VEhdkAS6VXoAbCLUAghx98RXQxiK"));
    expect(place.programAddress).toBe(programId);
    // approve_checked(delegate = auth PDA, amount, decimals): SPL tag 13, u64 amount, u8 decimals
    const [auth] = await findAuthPda(programId);
    expect(b.auth).toBe(auth);
    expect(approve.accounts?.[2]?.address).toBe(auth);
    expect(Array.from(approve.data ?? [])[0]).toBe(13);
  });

  test("the approval is exactly the amount sold and the owner signs it", async () => {
    const b = await buildPlaceOrder(base);
    const data = new DataView(new Uint8Array(b.instructions[0].data ?? []).buffer);
    expect(data.getBigUint64(1, true)).toBe(50_000_000n);
    expect(data.getUint8(9)).toBe(8);
    const ownerMeta = b.instructions[0].accounts?.find((a) => a.address === owner);
    expect(ownerMeta && "role" in ownerMeta && (ownerMeta.role === AccountRole.READONLY_SIGNER || ownerMeta.role === AccountRole.WRITABLE_SIGNER)).toBe(true);
  });

  test("place_order data layout: discriminator, batch, nonce, amount, commitment, expiry", async () => {
    const b = await buildPlaceOrder({ ...base, nonce: 7n, salt: new Uint8Array(32).fill(1) });
    const data = new Uint8Array(b.instructions[1].data ?? []);
    expect(data).toHaveLength(72);
    expect(Array.from(data.slice(0, 8))).toEqual(Array.from(INSTRUCTION_DISCRIMINATORS.place_order));
    const dv = new DataView(data.buffer);
    expect(dv.getBigUint64(8, true)).toBe(482113n);
    expect(dv.getBigUint64(16, true)).toBe(7n);
    expect(dv.getBigUint64(24, true)).toBe(50_000_000n);
    expect(Array.from(data.slice(32, 64))).toEqual(Array.from(b.commitment));
    expect(dv.getBigInt64(64, true)).toBe(1_765_100_000n);
  });

  test("the order account is the PDA of owner and nonce, and place_order lists it writable", async () => {
    const b = await buildPlaceOrder({ ...base, nonce: 9n });
    expect(b.order).toBe((await findOrderPda(programId, owner, 9n))[0]);
    const meta = b.instructions[1].accounts?.find((a) => a.address === b.order);
    expect(meta && "role" in meta && meta.role).toBe(AccountRole.WRITABLE);
  });

  test("sealed details carry the strings the API checks against the on-chain commitment", async () => {
    const b = await buildPlaceOrder({ ...base, nonce: 3n });
    expect(b.sealedDetails).toMatchObject({ owner, sell_mint: sellMint, sell_amount: "50000000", buy_mint: buyMint, min_receive: "24190000", nonce: "3" });
  });

  test("refuses nonsense before building anything", async () => {
    await expect(buildPlaceOrder({ ...base, sell: { ...base.sell, amount: 0n } })).rejects.toBeInstanceOf(SamaSdkError);
    await expect(buildPlaceOrder({ ...base, buy: { ...base.buy, minReceive: 0n } })).rejects.toBeInstanceOf(SamaSdkError);
    await expect(buildPlaceOrder({ ...base, buy: { ...base.buy, mint: sellMint } })).rejects.toBeInstanceOf(SamaSdkError);
    await expect(buildPlaceOrder({ ...base, expiresAtMs: 0 })).rejects.toBeInstanceOf(SamaSdkError);
  });
});

describe("cancel, revoke, expiry", () => {
  test("cancel_order uses its own discriminator and the owner signs", async () => {
    const ix = await buildCancelOrder({ programId, owner, batchNo: 1n, order: address(fakeAddress("order")), sellMint, sellTokenAccount: address(fakeAddress("ata")), tokenProgram: "token" });
    expect(Array.from(ix.data ?? [])).toEqual(Array.from(INSTRUCTION_DISCRIMINATORS.cancel_order));
    expect(ix.accounts?.[0]).toMatchObject({ address: owner, role: AccountRole.WRITABLE_SIGNER });
  });

  test("revoke is the plain SPL instruction with the owner as signer", () => {
    const ata = address(fakeAddress("ata")) as Address;
    const ix = buildRevoke({ owner, tokenAccount: ata, tokenProgram: "token" });
    expect(ix.programAddress).toBe(address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"));
    expect(Array.from(ix.data ?? [])).toEqual([5]);
    const o = ix.accounts?.find((a) => a.address === owner);
    expect(o && "role" in o && o.role).toBe(AccountRole.READONLY_SIGNER);
  });

  test("expiry is bounded to a few batches after close", () => {
    expect(expiryFor(1_000_000, 300_000)).toBe(1_900_000);
    expect(expiryFor(1_000_000, 300_000, 1)).toBe(1_300_000);
  });
});
