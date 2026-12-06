import { beforeEach, describe, expect, test } from "bun:test";
import { FakeWebSocket, fakeTimers } from "@sama/testkit";
import { createStream, streamUrl } from "../src/index.ts";

const sock = () => FakeWebSocket.instances.at(-1)!;
const event = (seq: number, type: string, data: unknown, channel = "batches") => ({ op: "event", channel, seq, ts: 1, type, data });

function setup(extra: Partial<Parameters<typeof createStream>[0]> = {}) {
  const timers = fakeTimers();
  const log = { gaps: [] as Array<[number, number]>, resync: 0, authErr: 0, status: [] as string[] };
  const stream = createStream({
    url: "wss://x/v1/stream",
    token: () => "tok",
    createSocket: (u) => new FakeWebSocket(u),
    backoff: (n) => 1000 * n,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onGap: (e, g) => log.gaps.push([e, g]),
    onResync: () => void log.resync++,
    onAuthError: () => void log.authErr++,
    onStatus: (s) => log.status.push(s),
    ...extra,
  });
  return { stream, timers, log };
}

beforeEach(() => FakeWebSocket.reset());

describe("stream", () => {
  test("derives the websocket URL", () => {
    expect(streamUrl("https://api.sama.fi/")).toBe("wss://api.sama.fi/v1/stream");
    expect(streamUrl("http://localhost:8080")).toBe("ws://localhost:8080/v1/stream");
  });

  test("authenticates with a first message, never in the URL, then subscribes", () => {
    const { stream } = setup();
    stream.subscribe("batches");
    stream.connect();
    sock().serverOpen();
    expect(sock().url).not.toContain("tok");
    expect(sock().sent.map((s) => JSON.parse(s))).toEqual([{ op: "auth", token: "tok" }, { op: "subscribe", channels: ["batches"] }]);
  });

  test("routes events to typed handlers and answers pings", () => {
    const { stream } = setup();
    const seen: number[] = [];
    stream.on("batch.sealed", (d) => seen.push(d.orders));
    stream.connect();
    sock().serverOpen();
    sock().serverSend(event(1, "batch.sealed", { batch_no: 1, orders: 14, signature: "s" }));
    sock().serverSend({ op: "ping" });
    expect(seen).toEqual([14]);
    expect(sock().sent.map((s) => JSON.parse(s).op)).toContain("pong");
  });

  test("reports a seq gap instead of hiding it", () => {
    const { stream, log } = setup();
    stream.connect();
    sock().serverOpen();
    sock().serverSend(event(1, "batch.opened", {}));
    sock().serverSend(event(2, "batch.opened", {}));
    sock().serverSend(event(5, "batch.opened", {}));
    expect(log.gaps).toEqual([[3, 5]]);
  });

  test("reconnects with backoff, re-subscribes, and asks the app to resync", () => {
    const { stream, timers, log } = setup();
    stream.subscribe("order:ABC");
    stream.connect();
    sock().serverOpen();
    sock().serverClose(1006);
    expect(stream.state).toBe("reconnecting");
    timers.advance(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    timers.advance(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    sock().serverOpen();
    expect(JSON.parse(sock().sent.at(-1)!)).toEqual({ op: "subscribe", channels: ["order:ABC"] });
    expect(log.resync).toBe(1);
  });

  test("backoff grows across repeated failures and resets after success", () => {
    const { stream, timers } = setup();
    stream.connect();
    sock().serverClose(1006); // attempt 1 -> 1000 ms
    timers.advance(1000);
    sock().serverClose(1006); // attempt 2 -> 2000 ms
    timers.advance(1999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    timers.advance(1);
    expect(FakeWebSocket.instances).toHaveLength(3);
    sock().serverOpen();
    sock().serverClose(1006); // reset: attempt 1 again
    timers.advance(1000);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  test("a rejected token (4401) stops reconnecting and tells the app", () => {
    const { stream, timers, log } = setup();
    stream.connect();
    sock().serverOpen();
    sock().serverClose(4401);
    timers.advance(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(log.authErr).toBe(1);
    expect(stream.state).toBe("closed");
  });

  test("close() is final and cancels a pending reconnect", () => {
    const { stream, timers } = setup();
    stream.connect();
    sock().serverClose(1006);
    stream.close();
    timers.advance(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("channel subscriptions are reference counted", () => {
    const { stream } = setup();
    stream.connect();
    sock().serverOpen();
    const a = stream.subscribe("batches");
    const b = stream.subscribe("batches");
    a();
    a(); // double release is harmless
    expect(sock().sent.filter((s) => s.includes("unsubscribe"))).toHaveLength(0);
    b();
    expect(sock().sent.filter((s) => s.includes("unsubscribe"))).toHaveLength(1);
  });
});
