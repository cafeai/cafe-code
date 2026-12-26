import { randomBytes, randomUUID } from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  type BehaviorRequest,
  MAX_BEHAVIOR_PLUGINS,
  type ProviderInstanceConfigMap,
} from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeBehaviorPlugins } from "../behaviorPlugins/BehaviorPlugins.ts";
import { behaviorDigest, readBehaviorPackage } from "../behaviorPlugins/package.ts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { ProviderDaemonLocalRuntimeLive } from "../providerDaemon/ProviderDaemonRuntime.ts";
import { runProviderDaemonServer } from "../providerDaemon/ProviderDaemonServer.ts";
import { requestProviderDaemonCapabilities } from "../providerDaemon/RemoteProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeApprovedDriverCatalog } from "./ApprovedDriverCatalog.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./Layers/ProviderEventLoggers.ts";
import { makeProviderInstanceRegistry } from "./Layers/ProviderInstanceRegistryLive.ts";
import { ProviderInstanceRegistry } from "./Services/ProviderInstanceRegistry.ts";
import { ProviderService } from "./Services/ProviderService.ts";
import {
  driver,
  entry,
  instanceId,
  opening,
  pluginPeerFixture,
  threadId,
} from "./testUtils/pluginAcp.test.fixture.ts";

function pack(drivers: unknown[] = [driver], owner = driver.id) {
  const bytes = pluginZip({
    "manifest.json": {
      format: 3,
      hostApi: 1,
      id: owner,
      name: "Test driver",
      version: "1.0.0",
      capabilities: ["providers.register"],
      contributes: { drivers: { api: 1, file: "drivers.json" } },
    },
    "drivers.json": drivers,
  });
  return {
    bytes,
    digest: behaviorDigest(bytes),
    archiveBase64: Buffer.from(bytes).toString("base64"),
  };
}

it.effect("imports the Lantern example as a reviewable template without running it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const path = yield* paths.fromFileUrl(
      new URL("../../../../docs/examples/lantern.cafe-plugin.zip", import.meta.url),
    );
    const bytes = yield* fs.readFile(path);
    const item = yield* Effect.promise(() => readBehaviorPackage(bytes));
    expect(item.revision.plugin.drivers).toEqual([
      {
        id: "lantern",
        name: "Lantern",
        protocol: "acp",
        executable: "/replace-with-your-installation/lantern-example-agent",
        args: ["--acp"],
        models: [{ id: "example/text", name: "Example text" }],
      },
    ]);
  }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
);

it("rejects reserved and ambiguous IDs, malformed launches, ungranted namespaces and duplicate models", async () => {
  expect((await readBehaviorPackage(pack().bytes)).revision.plugin.drivers).toEqual([driver]);
  for (const id of [
    "codex",
    "gemini",
    "muse",
    "claude",
    "claudeagent",
    "opencode",
    "axiom",
    "grok",
    "cursor",
    "glide",
    "constructor",
    "claudeAgent",
  ]) {
    await expect(readBehaviorPackage(pack([{ ...driver, id }], id).bytes)).rejects.toThrow(
      "Invalid behavior",
    );
  }
  for (const drivers of [
    [driver, driver],
    [{ ...driver, id: "other" }],
    [{ ...driver, models: [...driver.models, ...driver.models] }],
    [{ ...driver, executable: "agent" }],
    [{ ...driver, executable: "/agent/../script" }],
    [{ ...driver, executable: "C:/tools/agent.cmd" }],
    [{ ...driver, executable: "C:/tools/script:agent.exe" }],
    [{ ...driver, protocol: "custom" }],
    [{ ...driver, args: ["\n"] }],
    [{ ...driver, environment: {} }],
    [{ ...driver, name: "x\u202eyer" }],
  ]) {
    await expect(readBehaviorPackage(pack(drivers).bytes)).rejects.toThrow("Invalid behavior");
  }
});

const owner = Effect.succeed(true);
const fixture = Effect.gen(function* () {
  const plugins = yield* makeBehaviorPlugins;
  const catalog = yield* makeApprovedDriverCatalog;
  const primary = pack();
  const { digest, archiveBase64 } = primary;
  const manage = (request: BehaviorRequest) => plugins.manage(request, owner);
  const save = (request: BehaviorRequest) =>
    manage(request).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(result.kind).toBe("saved");
        }),
      ),
    );
  const enable = {
    kind: "enable",
    id: driver.id,
    digest,
    generation: 1,
    runtime: 1,
  } satisfies BehaviorRequest;
  yield* save({ kind: "install", digest, archiveBase64, generation: 0, runtime: 1 });
  yield* catalog.refresh;
  expect(catalog.drivers()).toEqual([]);
  expect(yield* manage(enable)).toEqual({ kind: "error", reason: "forbidden" });
  expect(yield* manage({ ...enable, nativeApproval: "1".repeat(64) })).toEqual({
    kind: "error",
    reason: "forbidden",
  });
  yield* save({ ...enable, nativeApproval: digest });
  yield* catalog.refresh;
  const first = catalog.drivers()[0];
  expect(first).toBeDefined();
  const peer = pluginPeerFixture();
  const configMap: ProviderInstanceConfigMap = { [instanceId]: entry };
  const { registry, mutator } = yield* makeProviderInstanceRegistry({
    drivers: [],
    approvedDrivers: catalog.drivers,
    configMap,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
  const sync = catalog.refresh.pipe(Effect.andThen(mutator.reconcile(configMap)));
  return { save, manage, catalog, first, registry, peer, sync, digest, mutator };
});

const db = Layer.mergeAll(
  SqlitePersistenceTest,
  NodePath.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);
describe("native grant lifetime", () => {
  it.effect(
    "rejects stale starts before polling, pins a busy revision through replacement and fences identical bytes after revoke + reenable",
    () =>
      Effect.gen(function* () {
        const { catalog, save, manage, first, sync, digest, registry, peer } = yield* fixture;
        const before = (yield* registry.getInstance(instanceId))!;
        expect(peer.commands).toHaveLength(0);
        const original = yield* before.adapter.startSession(opening);
        const turn = yield* before.adapter.sendTurn({ threadId, input: "assigned text" });
        yield* peer.prompted;
        const next = pack([{ ...driver, name: "Updated" }]);
        const replace = {
          kind: "replaceActive",
          previousDigest: digest,
          generation: 2,
          digest: next.digest,
          archiveBase64: next.archiveBase64,
          runtime: 1,
        } satisfies BehaviorRequest;
        expect(yield* manage(replace)).toEqual({ kind: "error", reason: "forbidden" });
        yield* save({ ...replace, nativeApproval: next.digest });
        yield* sync;
        expect(catalog.drivers()[0]).toBe(first);
        expect(yield* registry.getInstance(instanceId)).toBe(before);
        expect((yield* before.adapter.listSessions())[0]?.activeTurnId).toBe(turn.turnId);
        expect(original.resumeCursor).toMatchObject({ digest });
        const restarted = yield* makeApprovedDriverCatalog;
        yield* restarted.refresh;
        expect(restarted.drivers()[0]?.metadata.displayName).toBe("Updated");
        yield* save({
          kind: "disable",
          id: driver.id,
          digest: next.digest,
          generation: 3,
          runtime: 1,
        });
        yield* save({
          kind: "enable",
          id: driver.id,
          digest: next.digest,
          nativeApproval: next.digest,
          generation: 4,
          runtime: 1,
        });
        yield* sync;
        expect(catalog.drivers()[0]).not.toBe(first);
        const renewed = (yield* registry.getInstance(instanceId))!;
        expect(renewed).not.toBe(before);
        expect(yield* before.adapter.listSessions()).toEqual([]);
        expect(
          yield* Effect.isFailure(
            renewed.adapter.startSession({ ...opening, resumeCursor: original.resumeCursor }),
          ),
        ).toBe(true);
        yield* renewed.adapter.startSession(opening);
        yield* save({
          kind: "remove",
          id: driver.id,
          digest: next.digest,
          generation: 5,
          runtime: 1,
        });
        expect(
          yield* Effect.isFailure(
            renewed.adapter.sendTurn({ threadId, input: "blocked before poll" }),
          ),
        ).toBe(true);
        yield* sync;
        expect(catalog.drivers()).toEqual([]);
        expect(yield* registry.getInstance(instanceId)).toBeUndefined();
        expect((yield* registry.listUnavailable)[0]?.instanceId).toBe(instanceId);
        expect(yield* renewed.adapter.listSessions()).toEqual([]);
      }).pipe(Effect.provide(db)),
  );

  it.effect(
    "rejects tampered archive bytes even before a generation update and never reloads a corrupted native grant",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* fixture;
        const sql = yield* SqlClient.SqlClient;
        const changed = pack([{ ...driver, name: "different" }]);
        yield* sql`UPDATE behavior_plugin_revisions SET archive=${changed.bytes} WHERE plugin_id=${driver.id}`;
        const instance = (yield* registry.getInstance(instanceId))!;
        expect(yield* Effect.isFailure(instance.adapter.startSession(opening))).toBe(true);
        const next = yield* makeApprovedDriverCatalog;
        yield* next.refresh;
        expect(next.drivers()).toEqual([]);
      }).pipe(Effect.provide(db)),
  );

  for (const damage of ["metadata", "count"] as const) {
    it.effect("refuses the whole catalog on invalid disabled-neighbor " + damage, () =>
      Effect.gen(function* () {
        const { registry } = yield* fixture;
        const sql = yield* SqlClient.SqlClient;
        const count = damage === "metadata" ? 1 : MAX_BEHAVIOR_PLUGINS;
        for (let index = 0; index < count; index++) {
          const id = damage === "metadata" ? "BAD-ID" : "extra-" + index;
          const extra = pack([{ ...driver, id }], id);
          yield* sql`INSERT INTO behavior_plugin_revisions(plugin_id,digest,archive)
            VALUES(${id}, ${extra.digest}, ${extra.bytes})`;
        }
        const instance = (yield* registry.getInstance(instanceId))!;
        expect(yield* Effect.isFailure(instance.adapter.startSession(opening))).toBe(true);
        const restarted = yield* makeApprovedDriverCatalog;
        yield* restarted.refresh;
        expect(restarted.drivers()).toHaveLength(0);
      }).pipe(Effect.provide(db)),
    );
  }

  for (const mode of ["provider-daemon", "provider-supervisor"] as const) {
    it.effect("runs an assigned provider behind authenticated " + mode + " routing", () =>
      Effect.gen(function* () {
        const { registry, peer, mutator } = yield* fixture;
        const layer = ProviderDaemonLocalRuntimeLive.pipe(
          Layer.provideMerge(Layer.succeed(ProviderInstanceRegistry, registry)),
          Layer.provideMerge(
            ServerSettingsService.layerTest({ providerInstances: { [instanceId]: entry } }),
          ),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-acp-driver-" })),
          Layer.provideMerge(NodeServices.layer),
        );
        const context = yield* Layer.build(layer);
        const service = Context.get(context, ProviderService);
        const token = randomBytes(32).toString("hex");
        const endpoint = yield* runProviderDaemonServer(
          {
            mode,
            transport: "tcp",
            host: "127.0.0.1",
            port: 0,
            token,
            version: "0.0.0-test",
          },
          { platform: "linux" },
        ).pipe(Effect.provideContext(context));
        const config = {
          transport: "tcp",
          httpBaseUrl: `http://127.0.0.1:${endpoint.port}`,
          token,
        } as const;
        expect(
          yield* Effect.isFailure(
            requestProviderDaemonCapabilities(
              { ...config, token: randomBytes(32).toString("hex") },
              instanceId,
            ),
          ),
        ).toBe(true);
        expect((yield* requestProviderDaemonCapabilities(config, instanceId)).liveSteer).toBe(
          "unsupported",
        );
        const session = yield* service.startSession(threadId, opening);
        expect(session.providerInstanceId).toBe(instanceId);
        expect(session.resumeCursor).toMatchObject({ protocol: "acp" });
        yield* service.sendTurn({
          threadId,
          input: "assigned",
          modelSelection: opening.modelSelection,
        });
        yield* peer.prompted;
        expect(peer.messages.filter((msg) => msg.method === "session/prompt")).toHaveLength(1);
        yield* service.stopSession({ threadId });
        yield* mutator.reconcile({ [instanceId]: { ...entry, accountGeneration: randomUUID() } });
        const transfer = yield* service
          .startSession(threadId, { ...opening, resumeCursor: null })
          .pipe(Effect.result);
        expect(transfer).toMatchObject({
          _tag: "Failure",
          failure: { issue: expect.stringContaining("different external provider account") },
        });
        // Registry refresh may initialize a probe for the new account. No
        // second session can be opened or resumed under the old chat's ID.
        expect(
          peer.messages.filter(
            (message) => message.method === "session/new" || message.method === "session/load",
          ),
        ).toHaveLength(1);
      }).pipe(Effect.provide(db)),
    );
  }
});
