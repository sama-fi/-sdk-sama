import { fromAtoms } from "@sama/shared";
import { SamaSdkError } from "./errors.ts";

/**
 * Scaled UI Amount (Token-2022): a mint can carry a multiplier so wallets show `raw * multiplier`. Whether the price
 * source already counts that multiplier is still unverified (PRD 14.8, [CEK]), so nothing here decides USD value.
 * It only converts and guards:
 *  - `uiAmount` shows what a wallet would show.
 *  - `assertMultiplierStable` makes the SDK refuse to build an order if the multiplier moved between the quote
 *    and the signature, since a changing multiplier changes what the order is worth.
 */
const SCALE = 1_000_000_000n;

/** Parses a multiplier such as 1.0482 into 1e9 fixed point. Throws on anything that is not a positive plain decimal. */
export function parseMultiplier(value: string | number): bigint {
  const text = typeof value === "number" ? value.toFixed(9) : value;
  if (!/^\d+(\.\d{1,9})?$/.test(text)) throw new SamaSdkError("SCALED_UI_CHANGED", `bad multiplier "${text}"`);
  const [w = "0", f = ""] = text.split(".");
  const n = BigInt(w) * SCALE + BigInt(f.padEnd(9, "0"));
  if (n <= 0n) throw new SamaSdkError("SCALED_UI_CHANGED", "multiplier must be positive");
  return n;
}

/** Raw atoms to the decimal text a wallet shows, rounding down so the screen never promises more than exists. */
export function uiAmount(rawAtoms: bigint, decimals: number, multiplier: string | number = 1): string {
  const m = parseMultiplier(multiplier);
  return fromAtoms((rawAtoms * m) / SCALE, decimals);
}

export function assertMultiplierStable(before: string | number, after: string | number): void {
  if (parseMultiplier(before) !== parseMultiplier(after)) {
    throw new SamaSdkError("SCALED_UI_CHANGED", `the token's display multiplier changed from ${before} to ${after}; request a new quote`);
  }
}
