import type { Address, GetAccountInfoApi, Rpc } from "@solana/kit";
import type { Warning } from "@sama/api-types";

/** The part of an RPC the SDK reads. Any `createSolanaRpc(...)` satisfies it. */
export type ReadRpc = Rpc<GetAccountInfoApi>;

export type DelegateState = {
  exists: boolean;
  delegate: Address | null;
  /** Atoms still delegated, as a string. */
  delegatedAmount: string;
  owner: Address | null;
  mint: Address | null;
};

type ParsedTokenAccount = { parsed?: { info?: { delegate?: string; delegatedAmount?: { amount?: string }; owner?: string; mint?: string } } };

/** Reads who may currently move tokens out of an account. */
export async function readDelegate(rpc: ReadRpc, tokenAccount: Address): Promise<DelegateState> {
  const res = await rpc.getAccountInfo(tokenAccount, { encoding: "jsonParsed" }).send();
  const info = (res.value?.data as ParsedTokenAccount | undefined)?.parsed?.info;
  if (!res.value || !info) return { exists: false, delegate: null, delegatedAmount: "0", owner: null, mint: null };
  return {
    exists: true,
    delegate: (info.delegate as Address | undefined) ?? null,
    delegatedAmount: info.delegatedAmount?.amount ?? "0",
    owner: (info.owner as Address | undefined) ?? null,
    mint: (info.mint as Address | undefined) ?? null,
  };
}

/**
 * A token account has ONE delegate. `approve_checked` for SAMA silently replaces another protocol's (a DEX order, a
 * lending position), so the app must say so before signing (PRD 14.1, FR-S3). Returns the warning to show, or null.
 * The code matches the API's quote warning so both can share one confirmation dialog.
 */
export function delegateWarning(state: DelegateState, authPda: Address): Warning | null {
  if (!state.delegate || state.delegate === authPda) return null;
  return {
    code: "DELEGATE_WILL_BE_REPLACED",
    message: "This token account already has a delegate. Approving SAMA replaces it.",
    details: { current_delegate: state.delegate, delegated_amount: state.delegatedAmount },
  };
}

export async function inspectDelegate(rpc: ReadRpc, tokenAccount: Address, authPda: Address): Promise<{ state: DelegateState; warning: Warning | null }> {
  const state = await readDelegate(rpc, tokenAccount);
  return { state, warning: delegateWarning(state, authPda) };
}
