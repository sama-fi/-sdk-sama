import { getAddressEncoder, type Address } from "@solana/kit";
import { sha256, u64le, toBase64, fromBase64, assertU64 } from "@sama/shared";
import type { SealedDetails } from "@sama/api-types";

/** What the order hides on-chain: which token the owner buys and the least they accept. */
export type Sealed = {
  owner: Address;
  nonce: bigint;
  buyMint: Address;
  minReceive: bigint;
  /** 32 random bytes. Without it, anyone could test guesses against the commitment. */
  salt: Uint8Array;
};

/**
 * sha256(owner ‖ nonce_le ‖ buy_mint ‖ min_receive_le ‖ salt), exactly the preimage the program checks (PRD section 8).
 * The Rust side takes this from `sama-core`; `vectors.json` keeps the two in step.
 */
export async function commitment(s: Sealed): Promise<Uint8Array> {
  if (s.salt.length !== 32) throw new RangeError("salt must be 32 bytes");
  const enc = getAddressEncoder();
  return sha256(enc.encode(s.owner) as Uint8Array, u64le(s.nonce), enc.encode(s.buyMint) as Uint8Array, u64le(s.minReceive), s.salt);
}

export function randomSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** A random u64. Orders are keyed by (owner, nonce), so a 64-bit random keeps them apart without a counter read. */
export function randomNonce(): bigint {
  return new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigUint64(0, true);
}

/** The body `POST /v1/orders` wants under `sealed`. */
export function toSealedDetails(s: Sealed, sell: { mint: Address; amount: bigint }): SealedDetails {
  return {
    owner: s.owner,
    sell_mint: sell.mint,
    sell_amount: assertU64(sell.amount, "sell amount").toString(),
    buy_mint: s.buyMint,
    min_receive: assertU64(s.minReceive, "min receive").toString(),
    nonce: assertU64(s.nonce, "nonce").toString(),
    salt: toBase64(s.salt),
  };
}

/** Reverse of `toSealedDetails`, for tests and for a client that stored the payload before signing. */
export function fromSealedDetails(d: SealedDetails): Sealed {
  return { owner: d.owner as Address, nonce: BigInt(d.nonce), buyMint: d.buy_mint as Address, minReceive: BigInt(d.min_receive), salt: fromBase64(d.salt) };
}
