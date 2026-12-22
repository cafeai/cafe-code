import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  GrokSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@cafecode/contracts";
import { createModelCapabilities } from "@cafecode/shared/model";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { buildInitialGrokProviderSnapshot } from "./Layers/GrokProvider.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER = ProviderDriverKind.make("grok");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it("rejects deleted accounts' status for all drivers, including legacy cache files", () => {
    for (const name of ["codex", "claudeAgent", "grok", "gemini", "opencode", "axiom"]) {
      const driver = ProviderDriverKind.make(name);
      const legacy = makeProvider(driver);
      const cached = { ...legacy, accountGeneration: "51052b82-7509-4589-94a0-e416fa234602" };
      const pending = makeProvider(driver, {
        accountGeneration: "a0b36718-c903-45d1-8ac2-efe9bb6cc9e7",
        auth: { status: "unknown" },
        status: "warning",
      });
      for (const cachedProvider of [legacy, cached]) {
        assert.strictEqual(
          hydrateCachedProvider({ cachedProvider, fallbackProvider: pending }),
          pending,
        );
      }
      assert.isTrue(
        isCachedProviderCorrelated({
          cachedProvider: cached,
          fallbackProvider: { ...pending, accountGeneration: cached.accountGeneration },
        }),
      );
    }
  });

  it.effect("does not restore Antigravity auth across a private home change", () =>
    Effect.sync(() => {
      const driver = ProviderDriverKind.make("gemini");
      const cached = makeProvider(driver, {
        continuation: { groupKey: `gemini:instance:gemini:home:${"a".repeat(64)}` },
      });
      const pending = makeProvider(driver, {
        auth: { status: "unknown" },
        status: "warning",
        continuation: { groupKey: "gemini:instance:gemini" },
      });
      assert.deepEqual(
        hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: pending }),
        pending,
      );
      const otherPrivateHome = {
        ...pending,
        continuation: { groupKey: `gemini:instance:gemini:home:${"b".repeat(64)}` },
      };
      assert.deepEqual(
        hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: otherPrivateHome }),
        otherPrivateHome,
      );
    }),
  );
  it.effect("writes and reads provider status snapshots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cache-" });
      const codexProvider = makeProvider(CODEX_DRIVER);
      const claudeProvider = makeProvider(CLAUDE_AGENT_DRIVER, {
        status: "warning",
        auth: { status: "unknown" },
      });
      const codexPath = yield* resolveProviderStatusCachePath({
        cacheDir: tempDir,
        instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
      });
      const claudePath = yield* resolveProviderStatusCachePath({
        cacheDir: tempDir,
        instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
      });

      yield* writeProviderStatusCache({
        filePath: codexPath,
        provider: codexProvider,
      });
      yield* writeProviderStatusCache({
        filePath: claudePath,
        provider: claudeProvider,
      });

      assert.deepStrictEqual(yield* readProviderStatusCache(codexPath), codexProvider);
      assert.deepStrictEqual(yield* readProviderStatusCache(claudePath), claudeProvider);
    }),
  );

  it.effect("neither persists nor hydrates a Muse external login, plan or models", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-muse-cache-" });
      const live = makeProvider(ProviderDriverKind.make("muse"), {
        auth: { status: "authenticated", type: "accountLogin", label: "Pro" },
        models: [{ slug: "ember", name: "Ember", isCustom: false, capabilities: null }],
        accountRateLimits: {
          rateLimits: { limitId: "muse", primary: { usedPercent: 12 } },
          checkedAt: "2026-12-21T00:00:00.000Z",
        },
      });
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir,
        instanceId: live.instanceId,
      });
      yield* writeProviderStatusCache({ filePath, provider: live });
      assert.isFalse(yield* fs.exists(filePath));
      yield* fs.writeFileString(filePath, encodeJson(live));
      assert.isUndefined(yield* readProviderStatusCache(filePath));
      const fresh = makeProvider(live.driver, { auth: { status: "unknown" }, status: "warning" });
      assert.strictEqual(
        hydrateCachedProvider({ cachedProvider: live, fallbackProvider: fresh }),
        fresh,
      );
    }),
  );

  it.effect("keeps live Antigravity account quota out of the durable status cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-gemini-quota-cache-" });
      const fallback = makeProvider(ProviderDriverKind.make("gemini"));
      const live: ServerProvider = {
        ...fallback,
        accountRateLimits: {
          rateLimits: { limitId: "gemini-weekly", secondary: { usedPercent: 90 } },
          checkedAt: fallback.checkedAt,
        },
      };
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: tempDir,
        instanceId: live.instanceId,
      });

      yield* writeProviderStatusCache({ filePath, provider: live });
      assert.notInclude(yield* fs.readFileString(filePath), '"accountRateLimits"');

      // Old or manually supplied cache data cannot mint a live observation
      // when its reusable provider instance id matches the current login.
      yield* fs.writeFileString(filePath, encodeJson(live));
      assert.deepStrictEqual(yield* readProviderStatusCache(filePath), fallback);
    }),
  );

  it("never hydrates runtimeCapabilities.cafeSecrets from a cached Gemini snapshot", () => {
    const driver = ProviderDriverKind.make("gemini");
    const cached = makeProvider(driver, {
      runtimeCapabilities: {
        liveSteer: "supported",
        threadGoals: "unsupported",
        cafeSecrets: true,
      },
    });
    const pending = makeProvider(driver, {
      auth: { status: "unknown" },
      status: "warning",
      runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
    });
    const hydrated = hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: pending });
    assert.isUndefined(hydrated.runtimeCapabilities?.cafeSecrets);
    assert.deepEqual(hydrated.runtimeCapabilities, pending.runtimeCapabilities);
  });

  it.effect("never persists or hydrates a current-runtime Claude credential expiry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-expiry-cache-" });
      const auth = {
        status: "authenticated" as const,
        type: "claude.ai",
        email: "owned@example.invalid",
        credentialExpiry: {
          source: "native-result" as const,
          expiresAt: "2026-11-10T00:00:00.000Z",
          observedAt: "2026-11-04T00:00:00.000Z",
        },
      };
      const live = makeProvider(CLAUDE_AGENT_DRIVER, { auth });
      // Preserve an independent raw record before exercising the writer. It
      // represents an older/manual on-disk advisory, not the writer's output.
      const olderRecord = encodeJson(live);
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: tempDir,
        instanceId: live.instanceId,
      });
      yield* writeProviderStatusCache({ filePath, provider: live });
      assert.notInclude(yield* fs.readFileString(filePath), '"credentialExpiry"');
      const expectedAuth = {
        status: "authenticated" as const,
        type: "claude.ai",
        email: "owned@example.invalid",
      };
      assert.deepStrictEqual((yield* readProviderStatusCache(filePath))?.auth, expectedAuth);
      yield* fs.writeFileString(filePath, olderRecord);
      assert.deepStrictEqual((yield* readProviderStatusCache(filePath))?.auth, expectedAuth);
      // Even a manually supplied/older cache record cannot mint current native
      // evidence merely because the reusable instance id and driver match.
      const hydrated = hydrateCachedProvider({
        cachedProvider: live,
        fallbackProvider: makeProvider(CLAUDE_AGENT_DRIVER, { auth: { status: "unknown" } }),
      });
      assert.deepStrictEqual(hydrated.auth, expectedAuth);
      assert.strictEqual(hydrated.status, "ready");
      assert.deepStrictEqual(live.auth, {
        status: "authenticated",
        type: "claude.ai",
        email: "owned@example.invalid",
        credentialExpiry: {
          source: "native-result",
          expiresAt: "2026-11-10T00:00:00.000Z",
          observedAt: "2026-11-04T00:00:00.000Z",
        },
      });
    }),
  );

  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  for (const cachedModels of [
    [],
    [
      {
        slug: "native-only",
        name: "Native only",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
    ],
  ] satisfies ReadonlyArray<ServerProvider["models"]>) {
    it.effect(
      `round-trips ${cachedModels.length === 0 ? "empty" : "nonempty"} native catalogue provenance but does not hydrate live qualification`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafe-native-catalogue-cache-",
          });
          const cached = makeProvider(CODEX_DRIVER, {
            auth: { status: "authenticated", type: "chatgpt", email: "cached@example.test" },
            codexModelCatalogSource: "native",
            models: cachedModels,
          });
          const fallback = makeProvider(CODEX_DRIVER, {
            status: "warning",
            auth: { status: "unknown" },
            codexModelCatalogSource: "fallback",
            models: [
              {
                slug: "static-omitted",
                name: "Static omitted",
                isCustom: false,
                capabilities: emptyCapabilities,
              },
            ],
          });
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: tempDir,
            instanceId: cached.instanceId,
          });
          yield* writeProviderStatusCache({ filePath, provider: cached });
          const read = yield* readProviderStatusCache(filePath);
          assert.deepStrictEqual(read, cached);
          assert.ok(read);
          const hydrated = hydrateCachedProvider({
            cachedProvider: read,
            fallbackProvider: fallback,
          });
          assert.deepStrictEqual(hydrated.models, cachedModels);
          assert.deepStrictEqual(hydrated.auth, cached.auth);
          assert.strictEqual(hydrated.codexModelCatalogSource, undefined);
          assert.strictEqual(hydrated.checkedAt, cached.checkedAt);
          assert.strictEqual(hydrated.status, cached.status);
        }),
    );
  }

  it("does not interpret foreign-driver cache metadata as native Codex catalogue proof", () => {
    const foreign = ProviderDriverKind.make("externalDriver");
    const fallback = makeProvider(foreign, {
      models: [
        { slug: "fallback", name: "Fallback", isCustom: false, capabilities: emptyCapabilities },
      ],
    });
    const cached = makeProvider(foreign, {
      codexModelCatalogSource: "native",
      models: [
        { slug: "cached", name: "Cached", isCustom: false, capabilities: emptyCapabilities },
      ],
    });
    const hydrated = hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: fallback });
    assert.deepStrictEqual(hydrated.models, [...fallback.models, ...cached.models]);
    assert.strictEqual(hydrated.codexModelCatalogSource, undefined);
  });

  it("hydrates probe history without reviving the previous scope's schedule", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      probeDiagnostics: {
        attemptCount: 2,
        consecutiveInconclusiveCount: 2,
        lastOutcome: "inconclusive",
        lastStartedAt: "2026-04-10T12:09:56.000Z",
        lastFinishedAt: "2026-04-10T12:10:00.000Z",
        lastDurationMs: 4_000,
        periodicIntervalMs: 300_000,
        periodicPhaseOffsetMs: 42_000,
        nextScheduledAt: "2026-04-10T12:15:42.000Z",
      },
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      probeDiagnostics: {
        attemptCount: 0,
        consecutiveInconclusiveCount: 0,
        lastOutcome: "pending",
        lastStartedAt: null,
        lastFinishedAt: null,
        lastDurationMs: null,
        periodicIntervalMs: 600_000,
        periodicPhaseOffsetMs: 73_000,
        nextScheduledAt: null,
      },
    });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedCodex,
      fallbackProvider: fallbackCodex,
    });

    assert.deepStrictEqual(hydrated.probeDiagnostics, {
      ...cachedCodex.probeDiagnostics!,
      periodicIntervalMs: fallbackCodex.probeDiagnostics?.periodicIntervalMs ?? null,
      periodicPhaseOffsetMs: fallbackCodex.probeDiagnostics?.periodicPhaseOffsetMs ?? null,
      nextScheduledAt: null,
    });
  });

  for (const allowUnsandboxedProbe of [undefined, false, true]) {
    it.effect(
      `requires fresh Grok qualification when current unsandboxed consent is ${String(allowUnsandboxedProbe)}`,
      () =>
        Effect.gen(function* () {
          const fallback = makeProvider(
            GROK_DRIVER,
            yield* buildInitialGrokProviderSnapshot(
              Schema.decodeSync(GrokSettings)(
                allowUnsandboxedProbe === undefined ? {} : { allowUnsandboxedProbe },
              ),
            ),
          );
          const cachedModel = {
            slug: "grok-cached-model",
            name: "Cached Grok model",
            isCustom: false,
            capabilities: emptyCapabilities,
          };
          const oldObservations = [
            {
              status: "ready",
              auth: { status: "authenticated" },
              sandbox: { status: "available" },
            },
            {
              status: "ready",
              auth: { status: "authenticated" },
              sandbox: { status: "not-checked" },
            },
            {
              status: "error",
              auth: { status: "unknown" },
              sandbox: { status: "unavailable", reason: "container-socket-symlink" },
            },
            // Pre-sandbox-metadata caches are equally unbound to the current
            // binary/home/configuration and cannot establish fresh readiness.
            { status: "ready", auth: { status: "authenticated" } },
          ] satisfies ReadonlyArray<Partial<ServerProvider>>;

          for (const observation of oldObservations) {
            const cached = makeProvider(GROK_DRIVER, {
              ...observation,
              checkedAt: "2026-04-10T12:00:00.000Z",
              message: "Historical qualification message",
              models: [cachedModel],
              slashCommands: [{ name: "cached-command" }],
              skills: [{ name: "cached-skill", path: "/old/home/SKILL.md", enabled: true }],
            });
            const hydrated = hydrateCachedProvider({
              cachedProvider: cached,
              fallbackProvider: fallback,
            });
            assert.deepStrictEqual(hydrated, {
              ...fallback,
              models: [cachedModel],
            });
            assert.strictEqual(hydrated.status, "warning");
            assert.deepStrictEqual(hydrated.auth, { status: "unknown" });
            assert.deepStrictEqual(hydrated.sandbox, { status: "not-checked" });
            assert.strictEqual(hydrated.message, "Checking Grok CLI availability...");
          }
        }),
    );
  }

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in Cafe Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });
});
