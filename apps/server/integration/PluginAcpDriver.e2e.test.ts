import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type ProviderRuntimeEvent } from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/unstable/http";
import { expect, it } from "vitest";

import { makeBehaviorPlugins } from "../src/behaviorPlugins/BehaviorPlugins.ts";
import { behaviorDigest } from "../src/behaviorPlugins/package.ts";
import { ServerConfig } from "../src/config.ts";
import { SqlitePersistenceTest } from "../src/persistence/Sqlite.test.fixture.ts";
import { BUILT_IN_DRIVERS } from "../src/provider/builtInDrivers.ts";
import {
  NoOpProviderEventLoggers,
  ProviderEventLoggers,
} from "../src/provider/Layers/ProviderEventLoggers.ts";
import { ProviderInstanceRegistryHydrationLive } from "../src/provider/Layers/ProviderInstanceRegistryHydration.ts";
import { OpenCodeRuntimeLive } from "../src/provider/opencodeRuntime.ts";
import { ProviderInstanceRegistry } from "../src/provider/Services/ProviderInstanceRegistry.ts";
import {
  driver,
  entry,
  instanceId,
  opening,
  threadId,
} from "../src/provider/testUtils/pluginAcp.test.fixture.ts";
import { ServerSettingsService } from "../src/serverSettings.ts";

const peerSource = fileURLToPath(new URL("./fixtures/plugin-acp.fixture.mjs", import.meta.url));
const cursor = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }));
function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

it("hydrates approved ACP drivers, streams real stdio, cancels and retires the peer on SQL grant revocation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-acp-e2e-" });
      const plugins = yield* makeBehaviorPlugins;
      const owner = Effect.succeed(true);
      const bytes = pluginZip({
        "manifest.json": {
          format: 3,
          hostApi: 1,
          id: driver.id,
          name: driver.name,
          version: "1.0.0",
          capabilities: ["providers.register"],
          contributes: { drivers: { api: 1, file: "drivers.json" } },
        },
        "drivers.json": [{ ...driver, executable: process.execPath, args: [peerSource] }],
      });
      const digest = behaviorDigest(bytes);
      const archiveBase64 = Buffer.from(bytes).toString("base64");
      expect(
        (yield* plugins.manage(
          { kind: "install", runtime: 1, generation: 0, digest, archiveBase64 },
          owner,
        )).kind,
      ).toBe("saved");
      const context = yield* Layer.build(
        ProviderInstanceRegistryHydrationLive.pipe(
          Layer.provide(
            ServerSettingsService.layerTest({
              providerInstances: {
                ...Object.fromEntries(
                  BUILT_IN_DRIVERS.map(({ driverKind }) => [
                    driverKind,
                    { driver: driverKind, enabled: false },
                  ]),
                ),
                [instanceId]: entry,
              },
            }),
          ),
          Layer.provide(ServerConfig.layerTest(cwd, { prefix: "cafe-acp-profile-" })),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          Layer.provide(OpenCodeRuntimeLive),
          Layer.provide(FetchHttpClient.layer),
        ),
      );
      const registry = Context.get(context, ProviderInstanceRegistry);
      const changes = yield* registry.subscribeChanges;
      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(
        (yield* plugins.manage(
          {
            kind: "enable",
            id: driver.id,
            runtime: 1,
            generation: 1,
            digest,
            nativeApproval: digest,
          },
          owner,
        )).kind,
      ).toBe("saved");
      yield* PubSub.take(changes);
      const instance = yield* registry.getInstance(instanceId);
      if (!instance) throw new Error("Approved account did not hydrate");
      expect((yield* instance.snapshot.refresh).status).toBe("ready");
      const { adapter } = instance;
      const events = yield* Queue.bounded<ProviderRuntimeEvent>(32);
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const expectNext = (type: ProviderRuntimeEvent["type"]) =>
        Queue.take(events).pipe(
          Effect.tap((event) => Effect.sync(() => expect(event.type).toBe(type))),
        );
      const session = yield* adapter.startSession({ ...opening, cwd });
      const pid = Number(cursor(session.resumeCursor).sessionId);
      expect(Number.isSafeInteger(pid) && pid > 1 && running(pid)).toBe(true);
      yield* expectNext("session.started");
      yield* expectNext("thread.started");
      for (const input of ["finish", "cancel", "disable"]) {
        const { turnId } = yield* adapter.sendTurn({ threadId, input });
        yield* expectNext("turn.started");
        yield* expectNext("item.started");
        expect(yield* expectNext("content.delta")).toMatchObject({
          turnId,
          payload: { delta: "confirmed" },
        });
        if (input === "cancel") yield* adapter.interruptTurn(threadId, turnId);
        if (input === "disable") {
          expect(
            (yield* plugins.manage(
              { kind: "disable", id: driver.id, runtime: 1, generation: 2, digest },
              owner,
            )).kind,
          ).toBe("saved");
          yield* PubSub.take(changes);
          expect(yield* registry.getInstance(instanceId)).toBeUndefined();
        }
        yield* expectNext("item.completed");
        expect(yield* expectNext("turn.completed")).toMatchObject({
          turnId,
          payload: { state: input === "finish" ? "completed" : "cancelled" },
        });
      }
      yield* expectNext("session.exited");
      expect(running(pid)).toBe(false);
    }).pipe(
      Effect.timeout("20 seconds"),
      Effect.scoped,
      Effect.provide(SqlitePersistenceTest),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      Effect.provide(NodeServices.layer),
    ),
  ));
