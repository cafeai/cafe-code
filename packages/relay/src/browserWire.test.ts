import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type * as Clock from "effect/Clock";
import { describe, expect, it, type TestContext } from "vitest";
import { connectBrowser } from "./browserWire.ts";
import { relayResources, type PacketConnection } from "./wire.ts";

class FakeWebSocket {
  static last: FakeWebSocket | undefined;
  readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
  readonly sent: Uint8Array[] = [];
  binaryType = "blob";
  bufferedAmount = 0;
  readonly url: string;
  readonly protocol: string | string[] | undefined;

  constructor(url: string, protocol?: string | string[]) {
    this.url = url;
    this.protocol = protocol;
    FakeWebSocket.last = this;
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  send(data: ArrayBuffer | ArrayBufferView): void {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sent.push(bytes.slice());
  }

  close(): void {
    this.emit("close");
  }
}

async function browserFixture(test: TestContext) {
  const originalWebSocket = globalThis.WebSocket;
  FakeWebSocket.last = undefined;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

  const clockScope = Effect.runSync(Scope.make());
  const clock = await Effect.runPromise(Scope.provide(TestClock.make(), clockScope));
  const scopedClock: Clock.Clock = {
    ...clock,
    sleep: (duration) => Scope.provide(clock.sleep(duration), clockScope),
  };
  const resources = relayResources(scopedClock);
  const connections = new Set<PacketConnection>();

  const retire = () => {
    for (const connection of connections) connection.retire();
  };
  test.signal.addEventListener("abort", retire, { once: true });
  test.onTestFinished(async () => {
    retire();
    await Promise.all([...connections].map((connection) => connection.close()));
    await Effect.runPromise(Scope.close(clockScope, Exit.void));
    globalThis.WebSocket = originalWebSocket;
    expect(resources.owners.current).toBe(0);
    expect(resources.pending.current).toBe(0);
  });

  return {
    resources,
    advance: (ms: number) =>
      Effect.runPromise(Scope.provide(clock.adjust(`${ms} millis`), clockScope)),
    connect(url: string) {
      const connection = connectBrowser(url, resources);
      connections.add(connection);
      const socket = FakeWebSocket.last;
      if (!socket) throw new Error("missing-fake-socket");
      return { connection, socket };
    },
  };
}

describe("connectBrowser bufferedAmount polling", () => {
  it("snapshots and clears writes before drain callbacks so a re-entrant send stays tracked while bufferedAmount > 0", async (test) => {
    const f = await browserFixture(test);
    const { connection, socket } = f.connect("wss://relay.example/v1/relay");
    socket.emit("open");
    await connection.opened;

    const firstA = new Uint8Array([1, 2, 3]);
    const firstB = new Uint8Array([8, 9, 10, 11, 12]);
    const second = new Uint8Array([4, 5, 6, 7]);
    let drains = 0;
    let reentrantSent = false;

    connection.onDrain(() => {
      drains++;
      if (drains === 1) {
        // Re-entrant write inside onDrain enters a socket whose send buffer is not drained yet.
        socket.bufferedAmount = second.byteLength;
        reentrantSent = connection.send(second);
      }
    });

    expect(connection.send(firstA)).toBe(true);
    expect(connection.send(firstB)).toBe(true);
    expect(connection.pendingBytes).toBe(firstA.byteLength + firstB.byteLength);
    expect(f.resources.pending.current).toBe(firstA.byteLength + firstB.byteLength);

    // First poll snapshots [firstA, firstB] and clears `writes` before invoking drain callbacks.
    // `second` must NOT complete inside this poll even though `firstB` also finishes here.
    await f.advance(10);
    expect(reentrantSent).toBe(true);
    expect(drains).toBe(2);
    expect(socket.sent).toEqual([firstA, firstB, second]);
    expect(connection.pendingBytes).toBe(second.byteLength);
    expect(f.resources.pending.current).toBe(second.byteLength);

    // Subsequent poll while bufferedAmount > 0 must keep `second` pending and tracked.
    await f.advance(10);
    expect(drains).toBe(2);
    expect(connection.pendingBytes).toBe(second.byteLength);
    expect(f.resources.pending.current).toBe(second.byteLength);

    // Only once bufferedAmount returns to 0 does the re-entrant write complete.
    socket.bufferedAmount = 0;
    await f.advance(10);
    expect(drains).toBe(3);
    expect(connection.pendingBytes).toBe(0);
    expect(f.resources.pending.current).toBe(0);
  });
});
