import { AccountRole, address, getAddressEncoder, type AccountMeta, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { findAssociatedTokenPda, getApproveCheckedInstruction, getRevokeInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { INSTRUCTION_DISCRIMINATORS, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM } from "@sama/idl";
import { assertU64, concat, i64le, u64le } from "@sama/shared";
import type { TokenProgramName } from "@sama/api-types";
import { commitment, randomNonce, randomSalt, toSealedDetails, type Sealed } from "./commitment.ts";
import { SamaSdkError } from "./errors.ts";
import { findAuthPda, findBatchPda, findConfigPda, findOrderPda, findUserStatePda, findAssetPda } from "./pda.ts";

export const tokenProgramAddress = (p: TokenProgramName): Address => (p === "token-2022" ? address(TOKEN_2022_PROGRAM) : TOKEN_PROGRAM_ADDRESS);

/** The signing wallet: a bare address (a wallet app signs the compiled transaction) or a kit signer. */
export type Owner = Address | TransactionSigner;
const ownerAddress = (o: Owner): Address => (typeof o === "string" ? o : o.address);

type Meta = AccountMeta & { signer?: TransactionSigner };
const meta = (a: Address, role: AccountRole, signer?: TransactionSigner): Meta => (signer ? { address: a, role, signer } : { address: a, role });

/** `owner` must sign. Codama's token instructions leave a bare-address owner as non-signer, so promote it here. */
function promoteSigner<T extends Instruction>(ix: T, owner: Owner): T {
  const who = ownerAddress(owner);
  const accounts = (ix.accounts ?? []).map((a) => (a.address === who && "role" in a && a.role === AccountRole.READONLY ? meta(a.address, AccountRole.READONLY_SIGNER, typeof owner === "string" ? undefined : owner) : a));
  return { ...ix, accounts } as T;
}

export type SellSide = {
  mint: Address;
  amount: bigint;
  decimals: number;
  tokenProgram: TokenProgramName;
  /** Defaults to the owner's associated token account for the mint. */
  tokenAccount?: Address;
};

export type BuildPlaceOrderInput = {
  programId: Address;
  owner: Owner;
  batchNo: bigint;
  sell: SellSide;
  buy: { mint: Address; minReceive: bigint };
  /** When the approval and order stop being valid, epoch ms. See `expiryFor`. */
  expiresAtMs: number;
  nonce?: bigint;
  salt?: Uint8Array;
};

export type BuiltPlaceOrder = {
  /** `approve_checked` to the PDA `auth`, then `place_order`. Sign and send these together, once. */
  instructions: [Instruction, Instruction];
  order: Address;
  auth: Address;
  sellTokenAccount: Address;
  sealed: Sealed;
  commitment: Uint8Array;
  /** The `sealed` block for `POST /v1/orders`. */
  sealedDetails: ReturnType<typeof toSealedDetails>;
};

/**
 * Builds the single transaction a swap needs: approve the program's PDA for exactly the amount sold, then seal the
 * order. Nothing is sent. The SDK never holds a key; the caller's wallet signs.
 *
 * `approve_checked` overwrites any delegate the token account already has, so call `inspectDelegate` first and make
 * the person confirm (FR-S3).
 */
export async function buildPlaceOrder(input: BuildPlaceOrderInput): Promise<BuiltPlaceOrder> {
  const { programId, sell, buy } = input;
  if (sell.amount <= 0n) throw new SamaSdkError("BAD_AMOUNT", "sell amount must be positive");
  if (buy.minReceive <= 0n) throw new SamaSdkError("BAD_AMOUNT", "minimum receive must be positive");
  if (sell.mint === buy.mint) throw new SamaSdkError("BAD_ADDRESS", "cannot sell and buy the same token");
  const expiresAt = BigInt(Math.floor(input.expiresAtMs / 1000));
  if (expiresAt <= 0n) throw new SamaSdkError("BAD_EXPIRY", "expiry must be a future time");

  const owner = ownerAddress(input.owner);
  const nonce = input.nonce ?? randomNonce();
  const salt = input.salt ?? randomSalt();
  const tokenProgram = tokenProgramAddress(sell.tokenProgram);

  const [auth] = await findAuthPda(programId);
  const [config] = await findConfigPda(programId);
  const [batch] = await findBatchPda(programId, input.batchNo);
  const [order] = await findOrderPda(programId, owner, nonce);
  const [userState] = await findUserStatePda(programId, owner);
  const [sellAsset] = await findAssetPda(programId, sell.mint);
  const sellTokenAccount = sell.tokenAccount ?? (await findAssociatedTokenPda({ owner, mint: sell.mint, tokenProgram }))[0];

  const sealed: Sealed = { owner, nonce, buyMint: buy.mint, minReceive: buy.minReceive, salt };
  const hash = await commitment(sealed);

  const approve = promoteSigner(
    getApproveCheckedInstruction({ source: sellTokenAccount, mint: sell.mint, delegate: auth, owner: input.owner, amount: assertU64(sell.amount, "sell amount"), decimals: sell.decimals }, { programAddress: tokenProgram }) as Instruction,
    input.owner,
  );

  const signer = typeof input.owner === "string" ? undefined : input.owner;
  const place: Instruction = {
    programAddress: programId,
    accounts: [
      meta(owner, AccountRole.WRITABLE_SIGNER, signer),
      meta(config, AccountRole.READONLY),
      meta(batch, AccountRole.WRITABLE),
      meta(order, AccountRole.WRITABLE),
      meta(userState, AccountRole.WRITABLE),
      meta(sell.mint, AccountRole.READONLY),
      meta(sellAsset, AccountRole.READONLY),
      meta(sellTokenAccount, AccountRole.READONLY),
      meta(auth, AccountRole.READONLY),
      meta(address(SYSTEM_PROGRAM), AccountRole.READONLY),
    ],
    // place_order(batch_no u64, nonce u64, sell_amount u64, commitment [u8;32], expires_at i64)
    data: concat(INSTRUCTION_DISCRIMINATORS.place_order, u64le(input.batchNo), u64le(nonce), u64le(sell.amount), hash, i64le(expiresAt)),
  };

  return { instructions: [approve, place], order, auth, sellTokenAccount, sealed, commitment: hash, sealedDetails: toSealedDetails(sealed, { mint: sell.mint, amount: sell.amount }) };
}

export type BuildCancelInput = {
  programId: Address;
  owner: Owner;
  batchNo: bigint;
  order: Address;
  sellMint: Address;
  sellTokenAccount: Address;
  tokenProgram: TokenProgramName;
};

/** `cancel_order`: free while the batch is Open, and it lowers the approval again. */
export async function buildCancelOrder(input: BuildCancelInput): Promise<Instruction> {
  return orderClosing("cancel_order", input);
}

/** `expire_order`: closes an order past its expiry, or one whose batch was Rejected (FR-C9). */
export async function buildExpireOrder(input: BuildCancelInput): Promise<Instruction> {
  return orderClosing("expire_order", input);
}

async function orderClosing(name: "cancel_order" | "expire_order", input: BuildCancelInput): Promise<Instruction> {
  const [batch] = await findBatchPda(input.programId, input.batchNo);
  const signer = typeof input.owner === "string" ? undefined : input.owner;
  return {
    programAddress: input.programId,
    accounts: [
      meta(ownerAddress(input.owner), AccountRole.WRITABLE_SIGNER, signer),
      meta(batch, AccountRole.READONLY),
      meta(input.order, AccountRole.WRITABLE),
      meta(input.sellMint, AccountRole.READONLY),
      meta(input.sellTokenAccount, AccountRole.WRITABLE),
      meta(tokenProgramAddress(input.tokenProgram), AccountRole.READONLY),
    ],
    data: INSTRUCTION_DISCRIMINATORS[name],
  };
}

/**
 * Plain SPL `revoke`: removes whatever delegate the account has, no program call needed. This is the "Revoke approval"
 * button, and it works even if the SAMA program or API is down, which is the point of being non-custodial.
 */
export function buildRevoke(input: { owner: Owner; tokenAccount: Address; tokenProgram: TokenProgramName }): Instruction {
  return promoteSigner(getRevokeInstruction({ source: input.tokenAccount, owner: input.owner }, { programAddress: tokenProgramAddress(input.tokenProgram) }) as Instruction, input.owner);
}

/** Addresses as 32 raw bytes, for callers that hash or compare them. */
export const addressToBytes = (a: Address): Uint8Array => getAddressEncoder().encode(a) as Uint8Array;

/**
 * An expiry bounded by a few batch lengths (PRD 14.5): long enough to be settled or routed, short enough that an
 * approval does not hang around for days. `factor` batches after the batch closes.
 */
export function expiryFor(batchClosesAtMs: number, batchDurationMs: number, factor = 3): number {
  return batchClosesAtMs + batchDurationMs * factor;
}
