import { expect, it } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import type { BehaviorCatalog } from "@cafecode/contracts";
import * as Stream from "effect/Stream";
import { createBehaviorTerminals } from "../src/behaviorPlugins/terminal.ts";
import { connect, entry, openTerminal } from "../src/behaviorPlugins/terminal.test.fixture.ts";

function exists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

// The normal test path uses synthetic processes only. This opt-in test
// owns a scratch directory, non-login shell and finite sleeps. No real
// credentials, user startup scripts, daemon, network or persistent history.
it
  .skipIf(process.platform !== "darwin" && process.platform !== "linux")
  .each(["stop", "unsubscribe", "disconnect", "revoke"] as const)(
  "reaps the real PTY and both jobs on %s",
  (action) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-terminal-e2e-" });
        const changes = yield* PubSub.sliding<BehaviorCatalog>({ capacity: 1, replay: 1 });
        let catalog: BehaviorCatalog = { generation: 1, entries: [entry] };
        const broker = createBehaviorTerminals({
          plugins: { current: () => catalog, stream: Stream.fromPubSub(changes) },
          checkOwner: Effect.succeed(true),
          environmentId: Effect.succeed(openTerminal.environmentId),
          workspace: () => Effect.succeed(cwd),
        });
        const client = yield* connect(broker);
        expect(yield* client.send({ kind: "resize", cols: 92, rows: 30 })).toBe(true);
        expect(
          yield* client.send({
            kind: "input",
            data: `stty size; printf 'SHELL=%s\\n' "$$"; /bin/sleep 20 & printf 'BG=%s\\n' "$!"; /bin/sh -c 'echo FG=$$; exec /bin/sleep 20'\r`,
          }),
        ).toBe(true);
        let text = "";
        while (!/FG=\d+\r?\n/u.test(text)) {
          const event = yield* client.next;
          if (event.kind !== "output" || text.length > 8192) throw new Error("Expected output.");
          text += event.data;
          expect(yield* client.send({ kind: "ack", output: event.sequence })).toBe(true);
        }
        expect(text.includes("30 92")).toBe(true);
        const ids = [...text.matchAll(/(?:SHELL|BG|FG)=(\d+)/gu)].map((match) => Number(match[1]));
        expect(new Set(ids).size).toBe(3);
        expect(ids.every(exists)).toBe(true);
        switch (action) {
          case "stop":
            expect(yield* client.send({ kind: "stop" })).toBe(true);
            break;
          case "unsubscribe":
            yield* Fiber.interrupt(client.consume);
            break;
          case "disconnect":
            yield* broker.disconnect;
            break;
          case "revoke":
            catalog = { generation: 2, entries: [] };
            yield* PubSub.publish(changes, catalog);
            expect(yield* client.next).toEqual({ kind: "closed", reason: "revoked" });
            break;
        }
        for (let attempt = 0; ids.some(exists) && attempt < 100; ++attempt)
          yield* Effect.sleep("20 millis");
        expect(ids.some(exists)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    ),
);
