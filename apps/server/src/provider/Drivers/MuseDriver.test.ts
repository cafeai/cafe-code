import { ProviderInstanceId, ServerProvider, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vitest";
import { ServerConfig } from "../../config.ts";
import { resolveProviderProfileAdmission } from "../debugProviderProfile.ts";
import { musePrivateHomeEnvironment } from "../muse/profile.ts";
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
    TBH_CREDENTIAL_BACKEND: "keychain",
    tbh_auth_path: "foreign",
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
      let label = "work@example.test";
      let catalogSource = "bundledCatalog";
      let subscribed = true;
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
                return { state: login, credentialRequired: true, label };
              if (method === "usage/refresh")
                return { subscriptionActive: subscribed, tierName: "Pro" };
              if (method === "model/list") {
                if (changeDuringList) options.onNotification?.("account/changed", {});
                return {
                  ...meta,
                  source: catalogSource,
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
      assert.equal(ready.auth.email, "work@example.test");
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

      label = "Personal account";
      catalogSource = "providerCatalog";
      const named = yield* instance.snapshot.refresh;
      assert.equal(named.status, "ready");
      assert.isUndefined(named.message);
      assert.isUndefined(named.auth.email);
      assert.equal(named.auth.label, label);
      assert.equal(named.accountRateLimits?.rateLimits.planType, "Pro");

      subscribed = false;
      const inactive = yield* instance.snapshot.refresh;
      assert.equal(inactive.status, "error");
      assert.equal(inactive.auth.status, "authenticated");
      assert.equal(inactive.auth.label, label);
      assert.isUndefined(inactive.accountRateLimits);
      assert.deepEqual(inactive.models, []);
      assert.deepEqual(calls.slice(-3), ["account/read", "usage/refresh", "account/read"]);

      subscribed = true;
      changeDuringList = true;
      const stale = yield* instance.snapshot.refresh;
      assert.equal(stale.auth.status, "unknown");
      assert.notInclude(encodeProvider(stale), label);
      assert.isUndefined(stale.accountRateLimits);
      assert.deepEqual(stale.models, []);

      login = "loggedOut";
      const signedOut = yield* instance.snapshot.refresh;
      assert.equal(signedOut.auth.status, "unauthenticated");
      assert.notInclude(encodeProvider(signedOut), label);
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

it.effect("binds discovery and account actions to the same private, file-only Muse profile", () =>
  Effect.gen(function* () {
    const nativeHome = "/test-owned/muse-private";
    const accountGeneration = "c16f2794-d868-4093-8583-a39d4db1c62c";
    const selectors = musePrivateHomeEnvironment(nativeHome);
    const opened = vi.spyOn(transport, "openMuseHost").mockImplementation(() =>
      Effect.succeed({
        home: selectors.XDG_DATA_HOME + "/muse",
        version: "1.5.1",
        closed: false,
        request: (method) => {
          assert.equal(method, "account/read");
          return Effect.succeed({ credentialRequired: true, state: "loggedOut" });
        },
      }),
    );
    const instance = yield* MuseDriver.create({
      ...input,
      nativeHome,
      savedEntry: { driver: MuseDriver.driverKind, accountGeneration, nativeHomeMode: "private" },
      processEnvironment: { ...input.processEnvironment, ...selectors },
    });
    assert.isEmpty(opened.mock.calls);
    const signedOut = yield* instance.snapshot.refresh;
    assert.deepEqual(signedOut.authActions, { login: true, deviceCodeLogin: true });
    assert.equal(signedOut.auth.status, "unauthenticated");
    const change = instance.adapter.loginDeviceCode;
    if (!change) throw new Error("Missing device login.");
    const terminal = yield* Stream.runCollect(
      change(Effect.succeed(false), {
        museAction: "sign-out",
        accountGeneration,
      }),
    );
    assert.deepEqual(Array.from(terminal), [{ type: "signed-out" }]);
    // Initial discovery, sign-out check and post-change discovery.
    assert.lengthOf(opened.mock.calls, 3);
    for (const [launch] of opened.mock.calls) {
      assert.equal(launch.nativeHome, nativeHome);
      assert.isTrue(launch.discovery);
      assert.deepEqual(launch.env, {
        ...selectors,
        PATH: "/test-owned/bin",
        MUSE_NO_AUTO_UPDATE: "1",
      });
      assert.equal(launch.env.TBH_CREDENTIAL_BACKEND, "file");
    }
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
      for (const name of [
        "META_API_KEY",
        "meta_api_key",
        "MUSE_HOME",
        "HOME",
        "MUSE_ENDPOINT",
        "TBH_CREDENTIAL_BACKEND",
        "tbh_auth_path",
      ]) {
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
