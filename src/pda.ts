import { getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";
import { SEEDS } from "@sama/idl";
import { u64le } from "@sama/shared";

const addressBytes = (a: Address) => getAddressEncoder().encode(a);

export type Pda = readonly [address: Address, bump: number];

/** Global config. */
export const findConfigPda = (programId: Address): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.config] });

/** The PDA that holds the delegate approval over users' token accounts. It owns no data. */
export const findAuthPda = (programId: Address): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.auth] });

export const findAssetPda = (programId: Address, mint: Address): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.asset, addressBytes(mint)] });

/** A batch by its number (the API's `batch_no`, shown as "Round" in the app). */
export const findBatchPda = (programId: Address, batchNo: bigint): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.batch, u64le(batchNo)] });

export const findUserStatePda = (programId: Address, owner: Address): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.user, addressBytes(owner)] });

/** An order is unique per owner and nonce, so two orders of one wallet never collide. */
export const findOrderPda = (programId: Address, owner: Address, nonce: bigint): Promise<Pda> =>
  getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.order, addressBytes(owner), u64le(nonce)] });

export const findPriceSnapshotPda = (programId: Address, batchNo: bigint): Promise<Pda> => getProgramDerivedAddress({ programAddress: programId, seeds: [SEEDS.price, u64le(batchNo)] });
