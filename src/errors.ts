import { errorName } from "@sama/idl";
import type { ErrorBody, ErrorCode } from "@sama/api-types";

/** An error response from the SAMA API. Branch on `code`, never on `message`. */
export class SamaApiError extends Error {
  override readonly name = "SamaApiError";
  constructor(
    readonly status: number,
    readonly code: ErrorCode | "NETWORK" | "TIMEOUT" | "BAD_RESPONSE",
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }

  is(...codes: Array<ErrorCode | "NETWORK" | "TIMEOUT" | "BAD_RESPONSE">): boolean {
    return codes.includes(this.code);
  }

  /** True for failures that can succeed on a later identical request. */
  get transient(): boolean {
    return this.status === 429 || this.status === 502 || this.status === 503 || this.code === "NETWORK" || this.code === "TIMEOUT" || this.code === "ORDER_NOT_ON_CHAIN";
  }

  static fromBody(status: number, body: ErrorBody | undefined, fallback: string): SamaApiError {
    const e = body?.error;
    return new SamaApiError(status, e?.code ?? "BAD_RESPONSE", e?.message ?? fallback, e?.details, e?.request_id, e?.retry_after_ms);
  }
}

/** A mistake on the caller's side before anything is sent (bad amount, missing program id, expiry out of range). */
export class SamaSdkError extends Error {
  override readonly name = "SamaSdkError";
  constructor(
    readonly code: "NO_PROGRAM_ID" | "BAD_AMOUNT" | "BAD_EXPIRY" | "BAD_ADDRESS" | "SCALED_UI_CHANGED" | "NOT_SIGNED_IN" | "STREAM_CLOSED",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Finds a SAMA program error in whatever a wallet or RPC threw. Solana reports it as `custom program error: 0x1773`
 * or `{ InstructionError: [i, { Custom: 6003 }] }`; the IDL turns the number into a name.
 */
export function programErrorOf(error: unknown): { code: number; name: string | undefined } | null {
  const text = (() => {
    try {
      return typeof error === "string" ? error : JSON.stringify(error, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + String((error as Error)?.message ?? "");
    } catch {
      return String(error);
    }
  })();
  const custom = /"Custom":\s*(\d+)/.exec(text)?.[1];
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text)?.[1];
  const code = custom ? Number(custom) : hex ? parseInt(hex, 16) : null;
  return code === null || Number.isNaN(code) ? null : { code, name: errorName(code) };
}
