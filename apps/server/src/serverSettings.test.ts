import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import { ServerConfig } from "./config.ts";
import { computerUseOptedIn } from "./provider/codexComputerUseInstallation.ts";
import {
  describeProviderDataProfiles,
  prepareProviderHome,
  providerHome,
} from "./provider/debugProviderProfile.ts";
import { patchProviderEnvironment, patchProviderConfig } from "./mcp/providerSettings.ts";
import {
  redactServerSettingsForClient,
  ServerSettingsLive,
  ServerSettingsService,
} from "./serverSettings.ts";

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonText = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isPersistedDebugSettings = Schema.is(
  Schema.Struct({
    providerInstances: Schema.Struct({
      axiom: Schema.Struct({ debugStateSharing: Schema.Boolean }),
    }),
    providers: Schema.Struct({ codex: Schema.Struct({ enabled: Schema.Boolean }) }),
  }),
);

const makeServerSettingsLayer = (dataProfile?: "production" | "debug") =>
  ServerSettingsLive.pipe(
    Layer.provideMerge(
      Layer.fresh(
        Layer.effect(
          ServerConfig,
          Effect.gen(function* () {
            const config = yield* ServerConfig;
            return { ...config, ...(dataProfile ? { dataProfile } : {}) };
          }),
        ).pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-server-settings-test-",
            }),
          ),
        ),
      ),
    ),
  );

it.layer(NodeServices.layer)("server settings", (it) => {
  for (const profile of ["debug", "production"] as const) {
    it.effect(
      `separates recreated ${profile} accounts for every driver and preserves ordinary edits`,
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          const config = yield* ServerConfig;
          const accounts = [
            "codex",
            "claudeAgent",
            "grok",
            "gemini",
            "muse",
            "opencode",
            "axiom",
          ].map((driver) => ({
            id: ProviderInstanceId.make(`${driver}_personal`),
            driver: ProviderDriverKind.make(driver),
            privateHome:
              ["claudeAgent", "grok", "gemini", "muse"].includes(driver) ||
              (profile === "debug" && driver === "codex"),
          }));
          const providerInstances = Object.fromEntries(
            accounts.map(({ id, driver }) => [
              id,
              {
                driver,
                enabled: true,
                ...(profile === "debug" && (driver === "opencode" || driver === "axiom")
                  ? { debugStateSharing: true }
                  : {}),
              },
            ]),
          );
          const created = yield* service.updateSettings({ providerInstances });
          const edited = yield* service.updateSettings({ providerInstances });
          yield* service.updateSettings({ providerInstances: {} });
          // A full envelope can carry an old generation. The server owns allocation.
          const added = yield* service.updateSettings({
            providerInstances: created.providerInstances,
          });
          yield* service.start;
          const reloaded = yield* service.getSettings;
          const before = describeProviderDataProfiles(config, created.providerInstances);
          const after = describeProviderDataProfiles(config, reloaded.providerInstances);
          for (const { id, driver, privateHome } of accounts) {
            const original = created.providerInstances[id]?.accountGeneration;
            const replacement = added.providerInstances[id]?.accountGeneration;
            assert.isDefined(original);
            assert.strictEqual(edited.providerInstances[id]?.accountGeneration, original);
            assert.isDefined(replacement);
            assert.notStrictEqual(replacement, original);
            assert.strictEqual(reloaded.providerInstances[id]?.accountGeneration, replacement);
            if (privateHome) {
              assert.isDefined(before?.[id]?.nativeHome);
              assert.isDefined(after?.[id]?.nativeHome);
              assert.notStrictEqual(after?.[id]?.nativeHome, before?.[id]?.nativeHome);
              assert.notStrictEqual(after?.[id]?.nativeHome, providerHome(config, driver, id));
            } else {
              assert.isUndefined(after?.[id]?.nativeHome);
              if (profile === "debug") assert.strictEqual(after?.[id]?.scope, "shared");
            }
          }
        }).pipe(Effect.provide(makeServerSettingsLayer(profile))),
    );

    it.effect(
      `keeps the saved ${profile} Muse login and defaults additional accounts to separate private profiles`,
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          const config = yield* ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const shared = ProviderInstanceId.make("muse-existing");
          const first = ProviderInstanceId.make("muse");
          const second = ProviderInstanceId.make("muse-work");
          const muse = { driver: ProviderDriverKind.make("muse"), enabled: true };
          const legacy = { ...muse, debugStateSharing: true };
          yield* fs.writeFileString(
            config.settingsPath,
            encodeJsonText({
              providerInstances: {
                [shared]: legacy,
                [second]: { ...muse, nativeHomeMode: "private" },
              },
            }),
          );
          // A private entry without a server generation was never usable.
          const prior = yield* service.getSettings;
          assert.strictEqual(
            describeProviderDataProfiles(config, prior.providerInstances)?.[second]?.scope,
            "unconfigured",
          );
          const providerInstances = {
            [shared]: legacy,
            [first]: muse,
            [second]: { ...muse, debugStateSharing: true },
          };
          const created = yield* service.updateSettings({ providerInstances });
          const firstGeneration = created.providerInstances[first]?.accountGeneration;
          assert.isDefined(firstGeneration);
          assert.isUndefined(created.providerInstances[shared]?.nativeHomeMode);
          assert.isUndefined(created.providerInstances[shared]?.accountGeneration);
          const profiles = describeProviderDataProfiles(config, created.providerInstances);
          assert.strictEqual(profiles?.[shared]?.scope, profile === "debug" ? "shared" : undefined);
          for (const id of [first, second]) {
            assert.strictEqual(created.providerInstances[id]?.nativeHomeMode, "private");
            assert.isDefined(created.providerInstances[id]?.accountGeneration);
            assert.strictEqual(profiles?.[id]?.scope, "profile-local");
            assert.strictEqual(
              profiles?.[id]?.nativeHome,
              providerHome(config, "muse", id, created.providerInstances[id]?.accountGeneration),
            );
          }
          assert.notStrictEqual(profiles?.[first]?.nativeHome, profiles?.[second]?.nativeHome);

          const existing = { ...legacy, nativeHomeMode: "existing" as const };
          const before = yield* fs.readFileString(config.settingsPath);
          const duplicate = yield* service
            .updateSettingsWith(() =>
              Effect.succeed({ providerInstances: { ...providerInstances, [first]: existing } }),
            )
            .pipe(Effect.flip);
          assert.include(duplicate.detail, "Only one Muse Code account");
          assert.strictEqual(yield* fs.readFileString(config.settingsPath), before);
          yield* service.start;
          const reloaded = yield* service.updateSettings({ providerInstances });
          assert.deepEqual(reloaded.providerInstances, created.providerInstances);

          // Changing account scope in place must also change its resume identity.
          const switched = yield* service.updateSettings({
            providerInstances: { [first]: existing, [second]: muse },
          });
          assert.strictEqual(switched.providerInstances[first]?.nativeHomeMode, "existing");
          assert.notStrictEqual(
            switched.providerInstances[first]?.accountGeneration,
            firstGeneration,
          );
          const fresh = yield* service.updateSettings({
            providerInstances: { [first]: { ...muse, nativeHomeMode: "private" } },
          });
          assert.notStrictEqual(fresh.providerInstances[first]?.accountGeneration, firstGeneration);
          assert.notStrictEqual(
            fresh.providerInstances[first]?.accountGeneration,
            switched.providerInstances[first]?.accountGeneration,
          );
        }).pipe(Effect.provide(makeServerSettingsLayer(profile))),
    );

    it.effect(
      `isolates a re-added private Gemini account from retained ${profile} sign-ins under the same ID`,
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          const config = yield* ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const id = ProviderInstanceId.make("gemini");
          const gemini = { driver: ProviderDriverKind.make("gemini"), enabled: true };
          const privateEntry = { ...gemini, nativeHomeMode: "private" as const };
          const homeOf = (settings: ServerSettings) => {
            const home = describeProviderDataProfiles(config, settings.providerInstances)?.[id]
              ?.nativeHome;
            if (!home) throw new Error("Expected a private Gemini home");
            return home;
          };

          // Simulate an account saved before private homes had their own identity.
          yield* fs.writeFileString(
            config.settingsPath,
            encodeJsonText({ providerInstances: { [id]: privateEntry } }),
          );
          const legacy = providerHome(config, "gemini", id);
          assert.strictEqual(homeOf(yield* service.getSettings), legacy);
          yield* Effect.promise(() => prepareProviderHome(config, legacy));
          const nativeDir = path.join(legacy, "antigravity-cli");
          yield* fs.makeDirectory(nativeDir);
          const token = path.join(nativeDir, "antigravity-oauth-token");
          yield* fs.writeFileString(token, "synthetic-sign-in", { mode: 0o600 });
          const edited = yield* service.updateSettings({ providerInstances: { [id]: gemini } });
          assert.strictEqual(homeOf(edited), legacy);

          yield* service.updateSettings({ providerInstances: {} });
          const added = yield* service.updateSettings({
            providerInstances: { [id]: privateEntry },
          });
          const fresh = homeOf(added);
          assert.notStrictEqual(fresh, legacy);
          yield* Effect.promise(() => prepareProviderHome(config, fresh));
          assert.deepEqual(yield* fs.readDirectory(fresh), []);
          assert.strictEqual(yield* fs.readFileString(token), "synthetic-sign-in");

          // Reload from disk, then round-trip a whole-map edit from an older client.
          yield* service.start;
          assert.strictEqual(homeOf(yield* service.getSettings), fresh);
          yield* service.updateSettings({
            providerInstances: { [id]: { ...gemini, enabled: false } },
          });
          const enabled = yield* service.updateSettings({ providerInstances: { [id]: gemini } });
          assert.strictEqual(homeOf(enabled), fresh);

          // Even a stale map containing the deleted account's full envelope cannot revive it.
          yield* service.updateSettings({ providerInstances: {} });
          const replacement = yield* service.updateSettingsWith(() =>
            Effect.succeed({ providerInstances: added.providerInstances }),
          );
          assert.notStrictEqual(homeOf(replacement), fresh);
          assert.notStrictEqual(homeOf(replacement), legacy);
          const staleEdit = yield* service.updateSettings({
            providerInstances: added.providerInstances,
          });
          assert.strictEqual(homeOf(staleEdit), homeOf(replacement));
        }).pipe(Effect.provide(makeServerSettingsLayer(profile))),
    );

    it.effect(
      `publishes Computer Use consent to fresh ${profile} openings independently of management access`,
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          const { settingsPath } = yield* ServerConfig;
          const optedIn = Effect.promise(() => computerUseOptedIn(settingsPath));
          assert.isFalse(yield* optedIn);
          yield* service.updateSettings({ codexComputerUseEnabled: true });
          assert.isTrue(yield* optedIn);
          yield* service.updateSettings({ mcpEnabled: false });
          assert.isTrue(yield* optedIn);
          const next = yield* service.updateSettings({ codexComputerUseEnabled: false });
          assert.isFalse(next.mcpEnabled);
          assert.isFalse(yield* optedIn);
        }).pipe(Effect.provide(makeServerSettingsLayer(profile))),
    );
  }

  it.effect("defaults new Gemini, Claude and Grok instances to private native homes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const { settingsPath } = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const existingGemini = ProviderInstanceId.make("gemini-existing");
      const newGemini = ProviderInstanceId.make("gemini-personal");
      const newClaude = ProviderInstanceId.make("claude-personal");
      const newGrok = ProviderInstanceId.make("grok-personal");
      const customGrok = ProviderInstanceId.make("grok-custom");
      const primaryClaude = ProviderInstanceId.make("claudeAgent");
      const sharedGemini = ProviderInstanceId.make("gemini-shared");
      const gemini = { driver: ProviderDriverKind.make("gemini"), enabled: true };
      const claude = { driver: ProviderDriverKind.make("claudeAgent"), enabled: true };
      const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
      yield* fs.writeFileString(
        settingsPath,
        encodeJsonText({ providerInstances: { [existingGemini]: gemini } }),
      );
      const entries = {
        [existingGemini]: gemini,
        [newGemini]: gemini,
        [newClaude]: claude,
        [newGrok]: grok,
        [primaryClaude]: claude,
        [customGrok]: { ...grok, config: { homePath: "fixture-native-home" } },
        [sharedGemini]: { ...gemini, nativeHomeMode: "existing" as const },
      };
      yield* service.updateSettings({ providerInstances: entries });
      // A subsequent whole-map update from an older client drops the field.
      yield* service.updateSettings({ providerInstances: entries });
      yield* service.start;
      const { providerInstances } = yield* service.getSettings;
      for (const id of [newGemini, newClaude, newGrok]) {
        assert.strictEqual(providerInstances[id]?.nativeHomeMode, "private");
      }
      for (const id of [existingGemini, primaryClaude, customGrok]) {
        assert.isUndefined(providerInstances[id]?.nativeHomeMode);
      }
      assert.strictEqual(providerInstances[sharedGemini]?.nativeHomeMode, "existing");
      assert.isDefined(providerInstances[sharedGemini]?.accountGeneration);
      assert.isDefined(providerInstances[newGemini]?.accountGeneration);
      assert.isUndefined(providerInstances[newGemini]?.config);
    }).pipe(Effect.provide(makeServerSettingsLayer("production"))),
  );
  it.effect(
    "refuses malformed existing Debug settings without fallback, overwrite or received-content disclosure",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const original = "{ invalid-private-fixture-content";
        yield* fs.writeFileString(config.settingsPath, original);
        const failure = yield* service.getSettings.pipe(Effect.flip);
        assert.strictEqual(failure._tag, "ServerSettingsError");
        assert.include(failure.detail, "original file was preserved");
        assert.notInclude(failure.detail, "invalid-private-fixture-content");
        const updateFailure = yield* service
          .updateSettings({ enableAssistantStreaming: false })
          .pipe(Effect.flip);
        assert.strictEqual(updateFailure._tag, "ServerSettingsError");
        assert.strictEqual(yield* fs.readFileString(config.settingsPath), original);
      }).pipe(Effect.provide(makeServerSettingsLayer("debug"))),
  );
  it.effect(
    "retains Production's existing malformed-settings fallback without rewriting the file",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const original = "{ invalid-production-fixture";
        yield* fs.writeFileString(config.settingsPath, original);
        assert.deepEqual(yield* service.getSettings, DEFAULT_SERVER_SETTINGS);
        assert.strictEqual(yield* fs.readFileString(config.settingsPath), original);
      }).pipe(Effect.provide(makeServerSettingsLayer("production"))),
  );
  it.effect("keeps fresh Debug providers disabled and persists only deliberate account setup", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const fresh = yield* service.getSettings;
      assert.isTrue(Object.values(fresh.providers).every((provider) => provider.enabled === false));
      assert.isTrue(
        Object.values(fresh.providerInstances).every((provider) => provider.enabled === false),
      );
      yield* service.updateSettings({ enableAssistantStreaming: false });
      const axiom = ProviderInstanceId.make("axiom");
      const partial = yield* service.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("private-codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
          },
        },
      });
      assert.strictEqual(partial.providerInstances[axiom]?.enabled, false);
      const enabled = yield* service.updateSettings({
        providerInstances: {
          [axiom]: {
            driver: ProviderDriverKind.make("axiom"),
            enabled: true,
            debugStateSharing: true,
          },
        },
      });
      assert.strictEqual(enabled.providerInstances[axiom]?.debugStateSharing, true);
      assert.strictEqual(enabled.providerInstances[axiom]?.enabled, true);
      assert.strictEqual(enabled.providers.codex.enabled, false);
      const persisted = decodeJsonText(yield* fs.readFileString(config.settingsPath));
      if (!isPersistedDebugSettings(persisted))
        assert.fail("Expected the exact persisted Debug provider settings");
      assert.strictEqual(persisted.providerInstances.axiom.debugStateSharing, true);
      assert.strictEqual(persisted.providers.codex.enabled, false);
      yield* service.start;
      const loaded = yield* service.getSettings;
      assert.strictEqual(loaded.providerInstances[axiom]?.enabled, true);
      assert.strictEqual(loaded.providers.codex.enabled, false);
    }).pipe(Effect.provide(makeServerSettingsLayer("debug"))),
  );
  it.effect(
    "adds the default Axiom account to existing settings and preserves saved disabling",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const original = encodeJsonText({ providerInstances: {} });
        yield* fs.writeFileString(config.settingsPath, original);
        const settings = yield* service.getSettings;
        assert.deepEqual(settings.providerInstances, DEFAULT_SERVER_SETTINGS.providerInstances);
        assert.strictEqual(yield* fs.readFileString(config.settingsPath), original);
        const axiomId = ProviderInstanceId.make("axiom");
        const disabled = {
          driver: ProviderDriverKind.make("axiom"),
          enabled: false,
          config: { binaryPath: "fixture-native-axiom" },
        };
        const saved = yield* service.updateSettings({ providerInstances: { [axiomId]: disabled } });
        assert.deepEqual(saved.providerInstances[axiomId], disabled);
        const persisted = decodeJsonText(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(
          Schema.decodeUnknownSync(ServerSettings)(persisted).providerInstances[axiomId],
          disabled,
        );
        assert.notProperty(saved.providers, "axiom");
        const unrelated = yield* service.updateSettings({ enableAssistantStreaming: false });
        assert.deepEqual(unrelated.providerInstances[axiomId], disabled);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect("decodes nested settings patches", () =>
    Effect.sync(() => {
      const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

      assert.deepEqual(decodePatch({ providers: { codex: { binaryPath: "/tmp/codex" } } }), {
        providers: { codex: { binaryPath: "/tmp/codex" } },
      });

      assert.deepEqual(
        decodePatch({
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        }),
        {
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        },
      );
    }),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownSync(ServerSettings);

        const decoded = decode({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/usr/local/bin/codex",
            homePath: "/Users/julius/.codex",
          },
          claudeAgent: {
            binaryPath: "/usr/local/bin/claude",
            customModels: ["claude-custom"],
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        runtimeSource: "system",
        homePath: "/Users/julius/.codex",
        shadowHomePath: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/usr/local/bin/claude",
        runtimeSource: "system",
        homePath: "",
        customModels: ["claude-custom"],
        launchArgs: "",
      });
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      // Start with Claude text generation selection
      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      // Switch to Codex — the stale Claude "effort" in options must not
      // cause the update to lose the selected model.
      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves custom provider instance text generation selections", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claude_openrouter")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claude_openrouter"),
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "keeps Claude response budgets bound to their exact account and resets by omission",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        const first = ProviderInstanceId.make("claude_output_first");
        const second = ProviderInstanceId.make("claude_output_second");
        const accounts = {
          [first]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { maxOutputTokens: 64_000 },
          },
          [second]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { maxOutputTokens: CLAUDE_MAX_OUTPUT_TOKENS },
          },
        };
        const saved = yield* service.updateSettings({ providerInstances: accounts });
        assert.deepEqual(saved.providerInstances[first]?.config, { maxOutputTokens: 64_000 });
        assert.deepEqual(saved.providerInstances[second]?.config, {
          maxOutputTokens: CLAUDE_MAX_OUTPUT_TOKENS,
        });
        const reset = yield* service.updateSettings({
          providerInstances: {
            ...accounts,
            [first]: { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
          },
        });
        assert.deepEqual(reset.providerInstances[first]?.config, {});
        assert.deepEqual(reset.providerInstances[second]?.config, {
          maxOutputTokens: CLAUDE_MAX_OUTPUT_TOKENS,
        });
        // Whole-map replacement is the reset authority; the prior snapshot must
        // retain the account's old cap rather than being mutated by a later save.
        assert.deepEqual(saved.providerInstances[first]?.config, { maxOutputTokens: 64_000 });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("rejects malformed per-account Claude output caps before persistence", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("claude_output_validation");
      yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { maxOutputTokens: 64_000 },
          },
        },
      });
      const before = yield* fs.readFileString(config.settingsPath);
      for (const maxOutputTokens of [
        0,
        -1,
        1.5,
        CLAUDE_MAX_OUTPUT_TOKENS + 1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "private-cap-sentinel",
        null,
      ]) {
        const result = yield* service
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                environment: [
                  {
                    name: "CAFE_OUTPUT_TEST_SECRET",
                    value: "private-env-sentinel",
                    sensitive: true,
                  },
                ],
                config: { maxOutputTokens },
              },
            },
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.equal(
            result.failure.detail,
            "Claude maximum response tokens must be an integer between 1 and 128000.",
          );
          assert.notInclude(encodeJsonText(result.failure), "private-cap-sentinel");
          assert.notInclude(encodeJsonText(result.failure), "private-env-sentinel");
        }
        assert.equal(yield* fs.readFileString(config.settingsPath), before);
        assert.deepEqual((yield* service.getSettings).providerInstances[instanceId]?.config, {
          maxOutputTokens: 64_000,
        });
      }
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("rejects invalid Claude output caps on a persisted full-settings read", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const persisted =
        '{"providerInstances":{"claude_output_invalid":{"driver":"claudeAgent","config":{"maxOutputTokens":"private-cap-sentinel"}}}}';
      yield* fs.writeFileString(config.settingsPath, persisted);
      const service = yield* ServerSettingsService;
      const result = yield* service.getSettings.pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.notInclude(encodeJsonText(result.failure), "private-cap-sentinel");
      }
      assert.equal(yield* fs.readFileString(config.settingsPath), persisted);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("retains opaque unknown-driver output fields without Claude policy coercion", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService;
      const instanceId = ProviderInstanceId.make("custom_output_driver");
      const opaque = { maxOutputTokens: "custom-driver-owned", future: { privateShape: true } };
      const saved = yield* service.updateSettings({
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("future_driver"), config: opaque },
        },
      });
      assert.deepEqual(saved.providerInstances[instanceId]?.config, opaque);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  for (const fallbackCase of [
    {
      disabled: "claudeAgent",
      savedModel: "claude-sonnet-4-6",
      expected: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    },
    {
      disabled: "codex",
      savedModel: "gpt-6-astra",
      expected: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      },
    },
  ] as const) {
    it.effect(`uses helper defaults when the selected ${fallbackCase.disabled} is disabled`, () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const saved = {
          instanceId: ProviderInstanceId.make(fallbackCase.disabled),
          model: fallbackCase.savedModel,
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        yield* serverSettings.updateSettings({ textGenerationModelSelection: saved });
        const next = yield* serverSettings.updateSettings({
          providers: { [fallbackCase.disabled]: { enabled: false } },
        });
        assert.deepEqual(next.textGenerationModelSelection, fallbackCase.expected);

        // The read-time fallback must not overwrite the saved account/model:
        // re-enabling it restores the user's exact selection and options.
        const restored = yield* serverSettings.updateSettings({
          providers: { [fallbackCase.disabled]: { enabled: true } },
        });
        assert.deepEqual(restored.textGenerationModelSelection, saved);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
    );
  }

  it.effect(
    "uses explicit provider instance enabled state over legacy provider enabled state",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providers: {
            claudeAgent: {
              enabled: false,
            },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves enabled text generation selections for non-built-in drivers", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const instanceId = ProviderInstanceId.make("openrouter_text");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("openrouter"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId,
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId,
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("drops stale text generation options when resetting model selection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("replaces provider instance maps when clearing optional fields", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            accentColor: "#7c3aed",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[codexId], {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        config: { homePath: "~/.codex" },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims provider path settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "  /opt/homebrew/bin/codex  ",
            homePath: "   ",
          },
          claudeAgent: {
            binaryPath: "  /opt/homebrew/bin/claude  ",
          },
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        runtimeSource: "system",
        homePath: "",
        shadowHomePath: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        runtimeSource: "system",
        homePath: "",
        customModels: [],
        launchArgs: "",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims observability settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "  ~/Development  ",
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      });

      assert.equal(next.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(next.observability, {
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("defaults blank binary paths to provider executables", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "   ",
          },
          claudeAgent: {
            binaryPath: "",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "codex");
      assert.equal(next.providers.claudeAgent.binaryPath, "claude");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("writes only non-default server settings to disk", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "/opt/homebrew/bin/codex");

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw), {
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "preserves and explicitly clears MCP-patched secrets through the real secret store",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("mcp_secret_fixture");
        const initial = yield* settings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              environment: [
                { name: "API_KEY", value: "mcp-private-key", sensitive: true },
                { name: "KEEP", value: "plain", sensitive: false },
              ],
              config: {
                serverUrl: "http://127.0.0.1:3000",
                serverPassword: "mcp-private-password",
              },
            },
          },
        });
        const current = initial.providerInstances[instanceId]!;
        const redacted = redactServerSettingsForClient(initial).providerInstances[instanceId]!;
        const preserved = yield* settings.updateSettings({
          providerInstances: {
            [instanceId]: {
              ...current,
              displayName: "Renamed",
              environment: patchProviderEnvironment(current.environment, redacted.environment)!,
              config: patchProviderConfig(
                current.config,
                { serverUrl: "http://127.0.0.1:3001" },
                [],
                true,
                "opencode",
              ),
            },
          },
        });
        assert.equal(
          preserved.providerInstances[instanceId]?.environment?.[0]?.value,
          "mcp-private-key",
        );
        assert.equal(
          (preserved.providerInstances[instanceId]?.config as { serverPassword: string })
            .serverPassword,
          "mcp-private-password",
        );
        const raw = yield* fs.readFileString(config.settingsPath);
        assert.notInclude(raw, "mcp-private-key");
        assert.notInclude(raw, "mcp-private-password");
        const held = preserved.providerInstances[instanceId]!;
        const cleared = yield* settings.updateSettings({
          providerInstances: {
            [instanceId]: {
              ...held,
              environment: patchProviderEnvironment(held.environment, [
                { name: "API_KEY", clear: true },
              ])!,
              config: patchProviderConfig(
                held.config,
                undefined,
                ["serverPassword"],
                false,
                "opencode",
              ),
            },
          },
        });
        assert.deepEqual(
          cleared.providerInstances[instanceId]?.environment?.map((entry) => entry.name),
          ["KEEP"],
        );
        assert.notProperty(cleared.providerInstances[instanceId]?.config, "serverPassword");
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("stores sensitive provider instance environment values outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("codex_personal");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-or-secret", sensitive: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.deepEqual(next.providerInstances[instanceId]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "sk-or-secret",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-secret");
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw).providerInstances.codex_personal.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const roundTripped = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Personal",
            environment: [
              { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.equal(
        roundTripped.providerInstances[instanceId]?.environment?.[0]?.value,
        "sk-or-secret",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "moves sensitive provider environment secrets across rename, double rename, swap, overwrite, and replacement",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const serverConfig = yield* ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_rename_secrets");
        const driver = ProviderDriverKind.make("codex");

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                { name: "FIRST_KEY", value: "secret-one", sensitive: true },
                { name: "SECOND_KEY", value: "secret-two", sensitive: true },
              ],
              config: {},
            },
          },
        });

        // Single rename keeps the stored value and drops previousName from disk and response.
        const renamedOnce = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                {
                  name: "FIRST_KEY_V2",
                  previousName: "FIRST_KEY",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                },
                { name: "SECOND_KEY", value: "", sensitive: true, valueRedacted: true },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(renamedOnce.providerInstances[instanceId]?.environment, [
          { name: "FIRST_KEY_V2", value: "secret-one", sensitive: true, valueRedacted: true },
          { name: "SECOND_KEY", value: "secret-two", sensitive: true, valueRedacted: true },
        ]);
        const rawAfterFirstRename = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(rawAfterFirstRename, "secret-one");
        assert.notInclude(rawAfterFirstRename, "previousName");

        // Rename twice (FIRST_KEY_V2 -> FIRST_KEY_V3).
        const renamedTwice = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                {
                  name: "FIRST_KEY_V3",
                  previousName: "FIRST_KEY_V2",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                },
                { name: "SECOND_KEY", value: "", sensitive: true, valueRedacted: true },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(renamedTwice.providerInstances[instanceId]?.environment, [
          { name: "FIRST_KEY_V3", value: "secret-one", sensitive: true, valueRedacted: true },
          { name: "SECOND_KEY", value: "secret-two", sensitive: true, valueRedacted: true },
        ]);

        // Swap two names in one save (FIRST_KEY_V3 <-> SECOND_KEY).
        const swapped = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                {
                  name: "SECOND_KEY",
                  previousName: "FIRST_KEY_V3",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                },
                {
                  name: "FIRST_KEY_V3",
                  previousName: "SECOND_KEY",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(swapped.providerInstances[instanceId]?.environment, [
          { name: "SECOND_KEY", value: "secret-one", sensitive: true, valueRedacted: true },
          { name: "FIRST_KEY_V3", value: "secret-two", sensitive: true, valueRedacted: true },
        ]);

        // Duplicate target name in the same update is rejected without losing either secret.
        const duplicateFailure = yield* serverSettings
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver,
                environment: [
                  {
                    name: "FIRST_KEY_V3",
                    previousName: "SECOND_KEY",
                    value: "",
                    sensitive: true,
                    valueRedacted: true,
                  },
                  { name: "FIRST_KEY_V3", value: "", sensitive: true, valueRedacted: true },
                ],
                config: {},
              },
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(duplicateFailure._tag, "ServerSettingsError");
        assert.notInclude(duplicateFailure.detail, "secret-one");
        assert.notInclude(duplicateFailure.detail, "secret-two");
        const afterDuplicateReject = yield* serverSettings.getSettings;
        assert.deepEqual(afterDuplicateReject.providerInstances[instanceId]?.environment, [
          { name: "SECOND_KEY", value: "secret-one", sensitive: true, valueRedacted: true },
          { name: "FIRST_KEY_V3", value: "secret-two", sensitive: true, valueRedacted: true },
        ]);

        // Renaming onto an existing name when replacing it moves the source secret and deletes the old key.
        const replaced = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                {
                  name: "FIRST_KEY_V3",
                  previousName: "SECOND_KEY",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(replaced.providerInstances[instanceId]?.environment, [
          { name: "FIRST_KEY_V3", value: "secret-one", sensitive: true, valueRedacted: true },
        ]);

        // Rename plus a new value stores the new value and removes the old secret.
        const renamedWithNewValue = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                {
                  name: "FINAL_KEY",
                  previousName: "FIRST_KEY_V3",
                  value: "secret-three",
                  sensitive: true,
                  valueRedacted: false,
                },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(renamedWithNewValue.providerInstances[instanceId]?.environment, [
          { name: "FINAL_KEY", value: "secret-three", sensitive: true, valueRedacted: true },
        ]);

        // Removing the variable deletes its secret; claiming valueRedacted later reports missing.
        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [],
              config: {},
            },
          },
        });
        const missingAfterRemove = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                { name: "FINAL_KEY", value: "", sensitive: true, valueRedacted: true },
                { name: "FIRST_KEY_V3", value: "", sensitive: true, valueRedacted: true },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(missingAfterRemove.providerInstances[instanceId]?.environment, [
          { name: "FINAL_KEY", value: "", sensitive: true },
          { name: "FIRST_KEY_V3", value: "", sensitive: true },
        ]);
        const redactedMissing = redactServerSettingsForClient(missingAfterRemove);
        assert.deepEqual(redactedMissing.providerInstances[instanceId]?.environment, [
          { name: "FINAL_KEY", value: "", sensitive: true },
          { name: "FIRST_KEY_V3", value: "", sensitive: true },
        ]);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps a moved secret when the same rename is sent twice", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const instanceId = ProviderInstanceId.make("codex_repeated_rename");
      const save = (
        environment: ReadonlyArray<{
          name: string;
          value: string;
          sensitive: boolean;
          valueRedacted?: boolean;
          previousName?: string;
        }>,
      ) =>
        serverSettings
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                environment: [...environment],
                config: {},
              },
            },
          })
          .pipe(Effect.map((next) => next.providerInstances[instanceId]?.environment));
      yield* save([{ name: "OLD_KEY", value: "kept", sensitive: true }]);
      const rename = [
        {
          name: "NEW_KEY",
          previousName: "OLD_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
      ];
      const moved = [{ name: "NEW_KEY", value: "kept", sensitive: true, valueRedacted: true }];
      assert.deepEqual(yield* save(rename), moved);
      assert.deepEqual(yield* save(rename), moved);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("still saves settings that already held a repeated variable name", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        // @effect-diagnostics-next-line preferSchemaOverJson:off - older settings file on disk.
        JSON.stringify({
          providerInstances: {
            codex_repeated_name: {
              driver: "codex",
              environment: [
                { name: "PLAIN", value: "one", sensitive: false },
                { name: "PLAIN", value: "two", sensitive: false },
              ],
              config: {},
            },
          },
        }),
      );
      const serverSettings = yield* ServerSettingsService;
      const next = yield* serverSettings.updateSettings({ mcpEnabled: false });
      assert.isFalse(next.mcpEnabled);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "never claims a missing secret is saved when an older client omits previousName or a secret is absent",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_legacy_secret");
        const driver = ProviderDriverKind.make("codex");

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [{ name: "API_KEY", value: "legacy-secret", sensitive: true }],
              config: {},
            },
          },
        });

        // An older client keeping the same name still preserves the secret.
        const kept = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              displayName: "Updated label",
              environment: [{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        });
        assert.deepEqual(kept.providerInstances[instanceId]?.environment, [
          { name: "API_KEY", value: "legacy-secret", sensitive: true, valueRedacted: true },
        ]);

        // An older client renaming without previousName must not claim the new name has a saved value.
        const legacyRenamed = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver,
              environment: [
                { name: "API_KEY_RENAMED", value: "", sensitive: true, valueRedacted: true },
              ],
              config: {},
            },
          },
        });
        assert.deepEqual(legacyRenamed.providerInstances[instanceId]?.environment, [
          { name: "API_KEY_RENAMED", value: "", sensitive: true },
        ]);
        const redacted = redactServerSettingsForClient(legacyRenamed);
        assert.deepEqual(redacted.providerInstances[instanceId]?.environment, [
          { name: "API_KEY_RENAMED", value: "", sensitive: true },
        ]);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "preserves usable secret values and rolls back partial writes when a secret write fails mid-swap",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        let failSecretWriteOnCount: number | null = null;
        let secretRenameCount = 0;

        const failingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...baseFs,
          rename: (oldPath, newPath) => {
            if (newPath.endsWith(".bin") && failSecretWriteOnCount !== null) {
              secretRenameCount += 1;
              if (secretRenameCount === failSecretWriteOnCount) {
                return Effect.fail(new Error("simulated secret store write failure") as never);
              }
            }
            return baseFs.rename(oldPath, newPath);
          },
        });

        const layer = ServerSettingsLive.pipe(
          Layer.provideMerge(
            Layer.fresh(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3code-server-settings-fail-test-",
              }),
            ),
          ),
          Layer.provide(failingFsLayer),
        );

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettingsService;
          const instanceId = ProviderInstanceId.make("codex_failure_safety");
          const driver = ProviderDriverKind.make("codex");

          yield* serverSettings.updateSettings({
            providerInstances: {
              [instanceId]: {
                driver,
                environment: [
                  { name: "ALPHA_KEY", value: "alpha-secret-value", sensitive: true },
                  { name: "BETA_KEY", value: "beta-secret-value", sensitive: true },
                ],
                config: {},
              },
            },
          });

          // Fail on the 2nd secret write of an A <-> B swap: rollback must restore both keys.
          secretRenameCount = 0;
          failSecretWriteOnCount = 2;
          const swapFailure = yield* serverSettings
            .updateSettings({
              providerInstances: {
                [instanceId]: {
                  driver,
                  environment: [
                    {
                      name: "BETA_KEY",
                      previousName: "ALPHA_KEY",
                      value: "",
                      sensitive: true,
                      valueRedacted: true,
                    },
                    {
                      name: "ALPHA_KEY",
                      previousName: "BETA_KEY",
                      value: "",
                      sensitive: true,
                      valueRedacted: true,
                    },
                  ],
                  config: {},
                },
              },
            })
            .pipe(Effect.flip);
          failSecretWriteOnCount = null;

          assert.strictEqual(swapFailure._tag, "ServerSettingsError");
          assert.notInclude(swapFailure.detail, "alpha-secret-value");
          assert.notInclude(swapFailure.detail, "beta-secret-value");

          const recovered = yield* serverSettings.getSettings;
          assert.deepEqual(recovered.providerInstances[instanceId]?.environment, [
            {
              name: "ALPHA_KEY",
              value: "alpha-secret-value",
              sensitive: true,
              valueRedacted: true,
            },
            { name: "BETA_KEY", value: "beta-secret-value", sensitive: true, valueRedacted: true },
          ]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("redacts OpenCode server passwords from client settings", () =>
    Effect.sync(() => {
      const instanceId = ProviderInstanceId.make("opencode_remote");
      const redacted = redactServerSettingsForClient({
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          opencode: {
            ...DEFAULT_SERVER_SETTINGS.providers.opencode,
            serverPassword: "legacy-secret",
          },
        },
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [instanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            enabled: true,
            config: {
              serverUrl: "https://opencode.example",
              serverPassword: "instance-secret",
            },
          },
        },
      });

      assert.deepInclude(redacted.providers.opencode, {
        serverPassword: "",
        serverPasswordRedacted: true,
      });
      assert.deepInclude(redacted.providerInstances[instanceId]?.config, {
        serverPassword: "",
        serverPasswordRedacted: true,
      });
    }),
  );

  it.effect(
    "stores OpenCode server passwords outside settings.json and removes stale secrets",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const serverConfig = yield* ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("opencode_remote");

        const saved = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              config: {
                serverUrl: "https://opencode.example",
                serverPassword: "instance-secret",
              },
            },
          },
        });

        assert.deepInclude(saved.providerInstances[instanceId]?.config, {
          serverPassword: "instance-secret",
          serverPasswordRedacted: true,
        });
        const persisted = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(persisted, "instance-secret");
        assert.include(persisted, '"serverPasswordRedacted": true');

        yield* serverSettings.updateSettings({ providerInstances: {} });
        const restored = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              config: {
                serverUrl: "https://opencode.example",
                serverPassword: "",
                serverPasswordRedacted: true,
              },
            },
          },
        });
        assert.deepInclude(restored.providerInstances[instanceId]?.config, {
          serverPassword: "",
          serverPasswordRedacted: false,
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
});
