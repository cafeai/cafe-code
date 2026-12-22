import { ProviderInstanceId, ServerProvider, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vitest";
import { ServerConfig } from "../../config.ts";
import { resolveProviderProfileAdmission } from "../debugProviderProfile.ts";
import * as transport from "../muse/transport.ts";
import { MuseDriver } from "./MuseDriver.ts";

const encodeProvider = Schema.encodeSync(Schema.fromJsonString(ServerProvider));
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-muse-driver-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const input = {
  instanceId: ProviderInstanceId.make("muse"),
  config: MuseDriver.defaultConfig(),
  enabled: true,
  environment: [],
  displayName: undefined,
  processEnvironment: {
    HOME: "/test-owned",
    PATH: "/test-owned/bin",
    META_API_KEY: "ambient",
    meta_api_key: "ambiguous",
    MUSE_HOME: "profile",
    MUSE_NO_AUTO_UPDATE: "0",
    MUSE_ENDPOINT: "foreign",
    META_BASE_URL: "foreign",
  },
};
const meta = { providerId: "meta", profileId: "fixture" };
afterEach(() => {
  vi.restoreAllMocks();
});

it.effect(
  "discovers a subscription and models with no chat, prompt or surviving scratch directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const calls: string[] = [];
      let login = "accountLogin";
      let changeDuringList = false;
      const opened = vi.spyOn(transport, "openMuseHost").mockImplementation((options) =>
        Effect.succeed({
          home: "/test-owned/.muse",
          version: "1.5.1",
          closed: false,
          request: (method: string) =>
            Effect.sync(() => {
              calls.push(method);
              if (method === "account/read")
                return { state: login, credentialRequired: true, label: "private display label" };
              if (method === "usage/refresh") return { subscriptionActive: true, tierName: "Pro" };
              if (method === "model/list") {
                if (changeDuringList) options.onNotification?.("account/changed", {});
                return {
                  ...meta,
                  source: "bundledCatalog",
                  models: [
                    {
                      ...meta,
                      modelId: "muse-ember-1.1",
                      displayLabel: "Ember",
                      isDefault: false,
                      variants: ["low", "high"],
                      defaultReasoningEffort: "high",
                    },
                  ],
                };
              }
              throw new Error("Unexpected operation");
            }),
        }),
      );
      const instance = yield* MuseDriver.create(input);
      const initial = yield* instance.snapshot.getSnapshot;
      assert.equal(initial.auth.status, "unknown");
      assert.equal(opened.mock.calls.length, 0);

      const ready = yield* instance.snapshot.refresh;
      assert.equal(ready.status, "ready");
      assert.equal(ready.runtimeCapabilities?.liveSteer, "supported");
      assert.equal(instance.adapter.capabilities.liveSteer, "supported");
      assert.equal(ready.auth.label, "Pro");
      assert.equal(ready.version, "1.5.1");
      assert.include(ready.message ?? "", "bundled");
      assert.equal(ready.models[0]?.slug, "muse-ember-1.1");
      assert.deepEqual(ready.accountRateLimits?.rateLimits, {
        limitId: "muse",
        limitName: "Muse Code",
        planType: "Pro",
      });
      assert.notInclude(encodeProvider(ready), "private display label");
      const options = opened.mock.calls[0]?.[0];
      if (!options) throw new Error("Expected a discovery launch.");
      assert.isTrue(options.discovery);
      assert.equal(options.binaryPath, "muse");
      assert.deepEqual(options.env, {
        HOME: "/test-owned",
        PATH: "/test-owned/bin",
        MUSE_NO_AUTO_UPDATE: "1",
      });
      assert.equal(input.processEnvironment.META_API_KEY, "ambient");
      assert.isFalse(yield* fs.exists(options.cwd));
      assert.deepEqual(calls, [
        "account/read",
        "usage/refresh",
        "account/read",
        "model/list",
        "account/read",
      ]);
      yield* Effect.flip(
        instance.textGeneration.generateThreadTitle({
          cwd: options.cwd,
          message: "local title",
          modelSelection: { instanceId: input.instanceId, model: "muse-ember-1.1" },
        }),
      );
      assert.equal(opened.mock.calls.length, 1);

      changeDuringList = true;
      const stale = yield* instance.snapshot.refresh;
      assert.equal(stale.auth.status, "unknown");
      assert.isUndefined(stale.accountRateLimits);
      assert.deepEqual(stale.models, []);

      login = "loggedOut";
      const signedOut = yield* instance.snapshot.refresh;
      assert.equal(signedOut.auth.status, "unauthenticated");
      assert.equal(signedOut.runtimeCapabilities?.liveSteer, "unsupported");
      assert.isUndefined(signedOut.accountRateLimits);
      assert.deepEqual(signedOut.models, []);
      login = "apiKey";
      const key = yield* instance.snapshot.refresh;
      assert.equal(key.status, "error");
      assert.include(key.message ?? "", "API key");
      assert.deepEqual(calls.slice(-2), ["account/read", "account/read"]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects credential and profile overrides before launch and never probes disabled accounts",
  () =>
    Effect.gen(function* () {
      const opened = vi
        .spyOn(transport, "openMuseHost")
        .mockImplementation(() =>
          Effect.fail(new transport.MuseTransportError({ reason: "missing" })),
        );
      for (const name of ["META_API_KEY", "meta_api_key", "MUSE_HOME", "HOME", "MUSE_ENDPOINT"]) {
        const problem = yield* Effect.flip(
          MuseDriver.create({
            ...input,
            environment: [{ name, value: "private value", sensitive: true }],
          }),
        );
        assert.notInclude(problem.message, "private value");
      }
      yield* Effect.flip(
        MuseDriver.create({
          ...input,
          savedEntry: {
            driver: MuseDriver.driverKind,
            debugStateSharing: true,
            nativeHomeMode: "private",
          },
        }),
      );
      const key = yield* Effect.flip(
        MuseDriver.create({
          ...input,
          savedEntry: {
            driver: MuseDriver.driverKind,
            config: { binaryPath: "muse", apiKey: "private value" },
          },
        }),
      );
      assert.notInclude(key.message, "private value");
      const disabled = yield* MuseDriver.create({ ...input, enabled: false });
      assert.equal((yield* disabled.snapshot.refresh).status, "disabled");
      yield* Effect.flip(
        disabled.adapter.startSession({
          threadId: ThreadId.make("inactive-account"),
          runtimeMode: "full-access",
        }),
      );
      assert.equal(opened.mock.calls.length, 0);
      const enabled = yield* MuseDriver.create(input);
      const missing = yield* enabled.snapshot.refresh;
      assert.equal(missing.status, "error");
      assert.isFalse(missing.installed);
      assert.equal(missing.auth.status, "unknown");
      assert.include(missing.message ?? "", "Install Muse Code");
    }).pipe(Effect.provide(layer)),
);

it("requires shared-login consent in Debug", () => {
  const base = {
    instanceId: input.instanceId,
    enabled: true,
    profile: { baseDir: "/fixture", dataProfile: "debug" as const },
    config: input.config,
    baseEnvironment: input.processEnvironment,
  };
  const entry = { driver: MuseDriver.driverKind };
  assert.equal(resolveProviderProfileAdmission({ ...base, entry }).kind, "refused");
  assert.equal(
    resolveProviderProfileAdmission({ ...base, entry: { ...entry, debugStateSharing: true } }).kind,
    "admitted",
  );
});
