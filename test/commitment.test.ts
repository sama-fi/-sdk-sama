import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { fromHex, toHex } from "@sama/shared";
import vectors from "../vectors/vectors.json" with { type: "json" };
import { commitment, fromSealedDetails, randomNonce, randomSalt, toSealedDetails } from "../src/index.ts";

describe("commitment", () => {
  for (const v of vectors.commitment) {
    test(`matches the independent vector: ${v.name}`, async () => {
      const hash = await commitment({ owner: v.owner as Address, buyMint: v.buy_mint as Address, nonce: BigInt(v.nonce), minReceive: BigInt(v.min_receive), salt: fromHex(v.salt_hex) });
      expect(toHex(hash)).toBe(v.commitment_hex);
    });
  }

  test("any change to the sealed fields changes the hash", async () => {
    const v = vectors.commitment[0]!;
    const base = { owner: v.owner as Address, buyMint: v.buy_mint as Address, nonce: BigInt(v.nonce), minReceive: BigInt(v.min_receive), salt: fromHex(v.salt_hex) };
    const h0 = toHex(await commitment(base));
    expect(toHex(await commitment({ ...base, minReceive: base.minReceive + 1n }))).not.toBe(h0);
    expect(toHex(await commitment({ ...base, nonce: base.nonce + 1n }))).not.toBe(h0);
    expect(toHex(await commitment({ ...base, salt: randomSalt() }))).not.toBe(h0);
  });

  test("rejects a salt that is not 32 bytes", async () => {
    const v = vectors.commitment[0]!;
    await expect(commitment({ owner: v.owner as Address, buyMint: v.buy_mint as Address, nonce: 1n, minReceive: 1n, salt: new Uint8Array(31) })).rejects.toThrow(RangeError);
  });

  test("sealed details round-trip through the API shape", () => {
    const v = vectors.commitment[2]!;
    const s = { owner: v.owner as Address, buyMint: v.buy_mint as Address, nonce: BigInt(v.nonce), minReceive: BigInt(v.min_receive), salt: fromHex(v.salt_hex) };
    const d = toSealedDetails(s, { mint: v.buy_mint as Address, amount: 5n });
    expect(d.nonce).toBe("18446744073709551615");
    expect(fromSealedDetails(d)).toEqual(s);
  });

  test("random nonce and salt are well-formed", () => {
    expect(randomSalt()).toHaveLength(32);
    const n = randomNonce();
    expect(n >= 0n && n < 1n << 64n).toBe(true);
  });
});
