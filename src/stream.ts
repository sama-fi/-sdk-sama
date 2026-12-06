import type { StreamChannel, StreamClientMessage, StreamEvent, StreamServerMessage } from "@sama/api-types";

/** The slice of the browser WebSocket the stream needs, so tests (and non-browser hosts) can supply their own. */
export interface SocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}
export type SocketFactory = (url: string) => SocketLike;

export type StreamOptions = {
  /** Full ws(s) URL, e.g. "wss://api.sama.fi/v1/stream". */
  url: string;
  /** Latest access token, or null for the public channels only. Read on every (re)connect. */
  token?: () => string | null | undefined;
  createSocket?: SocketFactory;
  /** Delay before reconnect attempt n (1-based), in ms. Default 1, 2, 4, 8 s up to 30 s, plus jitter. */
  backoff?: (attempt: number) => number;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  /** The server skipped a `seq`: refetch current state over REST, there is no replay. */
  onGap?: (expected: number, got: number) => void;
  /** The connection was (re)established and the channels were re-subscribed: refetch anything you rely on. */
  onResync?: () => void;
  onStatus?: (status: StreamStatus) => void;
  /** The token was rejected (close 4401 or `TOKEN_EXPIRED`): refresh it, then call `connect()` again. */
  onAuthError?: () => void;
};

export type StreamStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";
type Handler<K extends StreamEvent["type"]> = (data: Extract<StreamEvent, { type: K }>["data"], envelope: { channel: string; seq: number; ts: number }) => void;

const defaultBackoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 400);

/**
 * One WebSocket for order status, batch cycle, the Explorer ticker and notifications. It authenticates with a first
 * message (never in the URL), re-subscribes after every reconnect, answers heartbeats, and reports `seq` gaps. There is
 * no replay on the server, so after a reconnect or a gap the app refetches over REST (`onResync`, `onGap`).
 */
export class SamaStream {
  private socket: SocketLike | null = null;
  private status: StreamStatus = "idle";
  private attempt = 0;
  private lastSeq = 0;
  private wanted = new Map<string, number>();
  private handlers = new Map<string, Set<(data: never, env: { channel: string; seq: number; ts: number }) => void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly opts: StreamOptions) {}

  get state(): StreamStatus {
    return this.status;
  }

  /** Opens the connection (idempotent). */
  connect(): void {
    if (this.socket && this.status !== "closed") return;
    this.stopped = false;
    this.open();
  }

  /** Closes for good; no reconnect until `connect()` is called again. */
  close(): void {
    this.stopped = true;
    if (this.timer) (this.opts.clearTimeout ?? clearTimeout)(this.timer);
    this.timer = null;
    this.socket?.close(1000);
    this.socket = null;
    this.set("closed");
  }

  /** Receive one event type. Returns an unsubscribe function. */
  on<K extends StreamEvent["type"]>(type: K, handler: Handler<K>): () => void {
    const set = this.handlers.get(type) ?? new Set();
    set.add(handler as never);
    this.handlers.set(type, set);
    return () => void set.delete(handler as never);
  }

  /** Subscribe to a channel; reference-counted, so two screens can share `batches`. */
  subscribe(channel: StreamChannel): () => void {
    const n = this.wanted.get(channel) ?? 0;
    this.wanted.set(channel, n + 1);
    if (n === 0) this.send({ op: "subscribe", channels: [channel] });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.wanted.get(channel) ?? 1) - 1;
      if (left <= 0) {
        this.wanted.delete(channel);
        this.send({ op: "unsubscribe", channels: [channel] });
      } else this.wanted.set(channel, left);
    };
  }

  // ---------------------------------------------------------------------------------------------------------

  private set(s: StreamStatus) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private send(msg: StreamClientMessage) {
    if (this.socket && this.socket.readyState === 1) this.socket.send(JSON.stringify(msg));
  }

  private open() {
    this.set(this.attempt === 0 ? "connecting" : "reconnecting");
    const make: SocketFactory = this.opts.createSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike);
    const sock = make(this.opts.url);
    this.socket = sock;
    this.lastSeq = 0;

    sock.onopen = () => {
      const resync = this.attempt > 0;
      this.attempt = 0;
      this.set("open");
      const token = this.opts.token?.();
      if (token) this.send({ op: "auth", token });
      const channels = [...this.wanted.keys()] as StreamChannel[];
      if (channels.length) this.send({ op: "subscribe", channels });
      if (resync) this.opts.onResync?.();
    };
    sock.onmessage = (ev) => this.receive(ev.data);
    sock.onerror = () => {};
    sock.onclose = (ev) => {
      if (this.socket !== sock) return;
      this.socket = null;
      if (this.stopped) return;
      if (ev.code === 4401) {
        this.set("closed");
        this.opts.onAuthError?.();
        return;
      }
      this.reconnect(ev.code === 4429 ? 5 : 1);
    };
  }

  private reconnect(minAttempt: number) {
    this.attempt = Math.max(this.attempt + 1, minAttempt);
    this.set("reconnecting");
    const delay = (this.opts.backoff ?? defaultBackoff)(this.attempt);
    this.timer = (this.opts.setTimeout ?? setTimeout)(() => {
      this.timer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private receive(raw: string) {
    let msg: StreamServerMessage;
    try {
      msg = JSON.parse(raw) as StreamServerMessage;
    } catch {
      return;
    }
    switch (msg.op) {
      case "ping":
        this.send({ op: "pong" });
        return;
      case "error":
        if (msg.code === "TOKEN_EXPIRED") this.opts.onAuthError?.();
        return;
      case "event": {
        const expected = this.lastSeq + 1;
        if (this.lastSeq !== 0 && msg.seq !== expected) this.opts.onGap?.(expected, msg.seq);
        this.lastSeq = msg.seq;
        for (const h of this.handlers.get(msg.type) ?? []) h(msg.data as never, { channel: msg.channel, seq: msg.seq, ts: msg.ts });
        return;
      }
      default:
        return;
    }
  }
}

export const createStream = (opts: StreamOptions): SamaStream => new SamaStream(opts);

/** "https://api.sama.fi" -> "wss://api.sama.fi/v1/stream". */
export const streamUrl = (apiUrl: string): string => `${apiUrl.replace(/\/+$/, "").replace(/^http/, "ws")}/v1/stream`;
