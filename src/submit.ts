import type { OrderAck, OrderOptions, SealedDetails } from "@sama/api-types";
import type { SamaClient } from "./client.ts";
import { SamaApiError } from "./errors.ts";

export type SubmitSealedInput = {
  built: { order: string; sealedDetails: SealedDetails };
  /** Signature of the `place_order` transaction the wallet just sent. */
  placeSignature: string;
  batchNo: number;
  options: OrderOptions;
  quoteId?: string;
  /** How long to keep retrying while the API cannot yet see the order account on-chain. Default 20 s. */
  waitForChainMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Step after the wallet signed: tell the API the sealed details so the engine can match the order. The server checks
 * them against the on-chain commitment, so a wrong `buy_mint`/`min_receive`/`salt` is refused rather than trusted.
 *
 * Right after sending, RPC nodes can lag; the API answers ORDER_NOT_ON_CHAIN with `retryAfterMs` and this retries
 * (the key is derived from the order account, so retries never register it twice).
 */
export async function submitSealed(client: SamaClient, input: SubmitSealedInput): Promise<OrderAck> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (input.waitForChainMs ?? 20_000);
  for (;;) {
    try {
      const { data } = await client.registerOrder({
        order: input.built.order,
        place_signature: input.placeSignature,
        batch_no: input.batchNo,
        sealed: input.built.sealedDetails,
        options: input.options,
        ...(input.quoteId ? { quote_id: input.quoteId } : {}),
      });
      return data;
    } catch (e) {
      if (e instanceof SamaApiError && e.is("ORDER_NOT_ON_CHAIN") && Date.now() < deadline) {
        await sleep(e.retryAfterMs ?? 1500);
        continue;
      }
      throw e;
    }
  }
}
