# @sama/sdk

TypeScript SDK for SAMA on Solana. It builds the user's transactions, talks to the API, follows the live stream, and lets anyone re-check a settled ring against their own RPC. **It never holds a key and never signs**: the wallet does.

Built on `@solana/kit` 8 (the same Kit the frontend already uses) and `@solana-program/token`. Source-only TypeScript, Bun for tests, like `sama-packages`.

Status: the contract is not written yet. The instruction layout in `sama-packages/idl` is a **draft from PRD sections 6.1 and 8**. When `anchor build` produces the real IDL, replace it (`idl:sync`), run `bun run idl:discriminators` in `sama-packages`, and let the tests below tell you what moved.

## Layout

| File | What it does |
| --- | --- |
| `src/pda.ts` | `findConfigPda`, `findAuthPda`, `findBatchPda`, `findOrderPda`, `findUserStatePda`, `findAssetPda` |
| `src/commitment.ts` | `commitment()` (the sealed hash), `randomSalt`, `randomNonce`, API shape conversion |
| `src/instructions.ts` | `buildPlaceOrder` (approve + place_order), `buildCancelOrder`, `buildExpireOrder`, `buildRevoke`, `expiryFor` |
| `src/delegate.ts` | `inspectDelegate`, `delegateWarning`: a token account has one delegate, SAMA's approval replaces another protocol's (FR-S3) |
| `src/scaled-ui.ts` | Scaled UI Amount conversion and the "multiplier changed" guard. Does not decide USD value (PRD 14.8, still [CEK]) |
| `src/client.ts` | `SamaClient`: every `/v1` endpoint in `API-CONTRACT-SAMA.md`, returning `{ data, meta }`, throwing `SamaApiError` |
| `src/submit.ts` | `submitSealed`: registers a signed order, waits out `ORDER_NOT_ON_CHAIN` |
| `src/stream.ts` | `SamaStream`: WebSocket with first-message auth, reconnect backoff, re-subscribe, `seq` gap detection |
| `src/verify-ring.ts` | `verifyRing`: re-check one ring from the chain (`verifyRing` in PRD US-7) |
| `src/mock/` | `createMockFetch()`: fixture server for building screens before the API exists (FR-S6), always labelled `source: "mock"` |

## Placing a swap

```ts
import { address } from "@solana/kit";
import { buildPlaceOrder, createClient, createStream, expiryFor, inspectDelegate, streamUrl, submitSealed } from "@sama/sdk";

const api = createClient({ apiUrl: env.apiUrl });
await api.signIn(walletAddress, (msg) => wallet.signMessage(msg));

const quote = (await api.quote({ from: "NVDA", to: "TSLA", amount: "0.5", mode: "in", slippage: "0.5" })).data;
if (quote.error) return show(quote.error.message);

// 1. Warn before replacing another protocol's delegate on the token account.
const built = await buildPlaceOrder({
  programId: address(cfg.program_id),
  owner: address(walletAddress),
  batchNo: BigInt(quote.batch.batch_no),
  sell: { mint: address(sellAsset.mint), amount: sellAtoms, decimals: sellAsset.decimals, tokenProgram: sellAsset.token_program },
  buy: { mint: address(buyAsset.mint), minReceive: minReceiveAtoms },
  expiresAtMs: expiryFor(quote.batch.closes_at, cfg.batch.duration_ms),
});
const { warning } = await inspectDelegate(rpc, built.sellTokenAccount, built.auth);
if (warning && !(await confirm(warning.message))) return;

// 2. One signature for approve + place_order, sent by the wallet to the RPC.
const placeSignature = await wallet.signAndSend(built.instructions);

// 3. Tell the API the sealed details; it checks them against the on-chain commitment.
const ack = await submitSealed(api, { built, placeSignature, batchNo: quote.batch.batch_no, options: { route_remainder: true, wait_minutes: 5 }, quoteId: quote.quote_id });

// 4. Status comes from chain events over the stream, not from a timer in the browser.
const stream = createStream({ url: streamUrl(env.apiUrl), token: () => api.session.get()?.access });
stream.connect();
stream.subscribe(`order:${ack.order_id}`);
stream.on("order.status", (d) => setPhase(d.phase));
stream.on("order.settled", async () => setReceipt((await api.order(ack.order_id)).data));
```

Cancelling and revoking are also the user's own transactions (`buildCancelOrder`, `buildRevoke`); `buildRevoke` works even when SAMA's program or API is down.

## Tests

```powershell
bun install
bun test
bun run typecheck
```

`vectors/vectors.json` holds commitment vectors computed by `scripts/gen-vectors.mjs` with plain `node:crypto`, so the SDK is checked against an independent implementation. When the contract repo has `tests/vectors.json` (written by `sama-core`), run `bun run sync:vectors` to copy it in; the Rust and TypeScript hashes must then match (AC-4).

## Dependencies on `sama-packages`

`tsconfig.json` maps `@sama/shared`, `@sama/idl`, `@sama/api-types`, `@sama/config` and `@sama/testkit` to `../sama-packages/*/src`, so the two repos sit side by side. Before publishing, pin them to released tags (`IDL_VERSION`, `API_TYPES_VERSION`).

## Known gaps

- The IDL is a draft: account layouts, seeds and `UserState` are not fixed, so `place_order` data and account order may change.
- `verifyRing` needs full owner addresses in the Proof (added to `ProofRing.legs[].owner` in `api-types` and the contract). It checks balances, minimums and conservation; the batch price check stays with the server verifier.
- Nonce is random 64-bit rather than read from `UserState`, to avoid an extra round trip. Revisit if the contract adds a counter.
- Not run against a real validator yet: instruction bytes are tested for layout, not executed.
