import type { Address, GetTransactionApi, Rpc } from "@solana/kit";
import { signature as toSignature } from "@solana/kit";
import type { Asset, ProofRing } from "@sama/api-types";
import { toAtoms } from "@sama/shared";

export type VerifyRpc = Rpc<GetTransactionApi>;
export type RingCheck = { name: "tx_succeeded" | "program_invoked" | "balances_match_plan" | "min_receive_respected" | "conservation"; ok: boolean; detail?: string };
export type RingVerdict = { ok: boolean; checks: RingCheck[] };

type TokenBalance = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } };

/**
 * Re-checks one settled ring against the chain with the caller's own RPC (US-7, AC-2): the same questions the server
 * verifier asks, answered from a transaction the person fetched themselves.
 *
 *  - the transaction succeeded and invoked the SAMA program,
 *  - each owner's balance of the sold and received mint moved by exactly the planned amounts,
 *  - every owner received at least the minimum they set,
 *  - nothing was created or lost: per mint, all balance changes sum to zero.
 *
 * Planned amounts come from the Proof (decimal strings), so `assets` supplies each symbol's mint and decimals. It
 * does not re-derive the batch price; that check needs the program's price account and stays with the server verifier.
 */
export async function verifyRing(rpc: VerifyRpc, ring: ProofRing, assets: Asset[], programId: Address): Promise<RingVerdict> {
  const checks: RingCheck[] = [];
  const bySymbol = new Map(assets.map((a) => [a.symbol, a]));
  const tx = await rpc.getTransaction(toSignature(ring.signature), { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();

  if (!tx) return { ok: false, checks: [{ name: "tx_succeeded", ok: false, detail: "transaction not found on this RPC" }] };
  const meta = tx.meta;
  checks.push({ name: "tx_succeeded", ok: !!meta && meta.err === null, ...(meta?.err ? { detail: JSON.stringify(meta.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });

  const message = tx.transaction.message as unknown as { instructions?: ReadonlyArray<{ programId?: string }> };
  const invoked = (message.instructions ?? []).some((i) => i.programId === programId);
  checks.push({ name: "program_invoked", ok: invoked, ...(invoked ? {} : { detail: "no instruction from the SAMA program" }) });

  const delta = new Map<string, bigint>(); // `${owner}:${mint}` -> change
  const add = (rows: readonly TokenBalance[] | null | undefined, sign: 1n | -1n) => {
    for (const r of rows ?? []) {
      if (!r.owner) continue;
      const k = `${r.owner}:${r.mint}`;
      delta.set(k, (delta.get(k) ?? 0n) + sign * BigInt(r.uiTokenAmount.amount));
    }
  };
  add(meta?.postTokenBalances as TokenBalance[] | undefined, 1n);
  add(meta?.preTokenBalances as TokenBalance[] | undefined, -1n);

  const problems: string[] = [];
  const shortfalls: string[] = [];
  for (const leg of ring.legs) {
    const sell = bySymbol.get(leg.sell.symbol);
    const recv = bySymbol.get(leg.receive.symbol);
    if (!sell || !recv) {
      problems.push(`unknown asset ${!sell ? leg.sell.symbol : leg.receive.symbol}`);
      continue;
    }
    const sold = toAtoms(leg.sell.amount, sell.decimals);
    const got = toAtoms(leg.receive.amount, recv.decimals);
    const min = toAtoms(leg.min_receive, recv.decimals);
    const dSell = delta.get(`${leg.owner}:${sell.mint}`) ?? 0n;
    const dRecv = delta.get(`${leg.owner}:${recv.mint}`) ?? 0n;
    if (dSell !== -sold) problems.push(`${leg.owner.slice(0, 4)}…: sold ${-dSell} atoms, plan says ${sold}`);
    if (dRecv !== got) problems.push(`${leg.owner.slice(0, 4)}…: received ${dRecv} atoms, plan says ${got}`);
    if (dRecv < min) shortfalls.push(`${leg.owner.slice(0, 4)}…: received ${dRecv} atoms, minimum ${min}`);
  }
  checks.push({ name: "balances_match_plan", ok: problems.length === 0, ...(problems.length ? { detail: problems.join("; ") } : {}) });
  checks.push({ name: "min_receive_respected", ok: shortfalls.length === 0, ...(shortfalls.length ? { detail: shortfalls.join("; ") } : {}) });

  // Conservation counts only the ring's own owners, so fees or rent paid by other accounts do not disturb it.
  const owners = new Set(ring.legs.map((l) => l.owner));
  const perMint = new Map<string, bigint>();
  for (const [k, v] of delta) {
    const [owner, mint] = k.split(":") as [string, string];
    if (owners.has(owner)) perMint.set(mint, (perMint.get(mint) ?? 0n) + v);
  }
  const leaked = [...perMint].filter(([, v]) => v !== 0n).map(([m, v]) => `${m.slice(0, 4)}…: ${v}`);
  checks.push({ name: "conservation", ok: leaked.length === 0, ...(leaked.length ? { detail: leaked.join("; ") } : {}) });

  return { ok: checks.every((c) => c.ok), checks };
}
