import { meterZip } from "@cafecode/shared/test/pluginZip";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_DEVICE_PREFERENCES } from "@cafecode/contracts";
import { ClientSettingsSchema } from "@cafecode/contracts/settings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const encodeClientSettingsJson = Schema.encodeSync(Schema.fromJsonString(ClientSettingsSchema));

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";
import * as DesktopDevicePreferences from "./DesktopDevicePreferences.ts";
import * as DesktopKeybindings from "./DesktopKeybindings.ts";

function layersArchive(id: string, extra: Record<string, unknown> = {}) {
  const layers = Array.from({ length: 16 }, () => ({ paint: "#222222" }));
  return Buffer.from(meterZip(id, "Layers", layers, extra)).toString("base64");
}

function makeEnvironmentLayer(baseDir: string) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "0.0.17",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ CAFE_CODE_HOME: baseDir })),
    ),
  );
}

describe("Desktop 3-tier settings & device keybindings", () => {
  it.effect(
    "seeds machine settings from legacy client-settings.json and persists updates cleanly",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-desktop-machine-settings-",
        });
        const envLayer = makeEnvironmentLayer(baseDir);
        const testLayer = DesktopAppSettings.layer.pipe(
          Layer.provideMerge(envLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const env = yield* DesktopEnvironment.DesktopEnvironment;
          const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* fileSystem.makeDirectory(env.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            env.clientSettingsPath,
            encodeClientSettingsJson({
              ...DEFAULT_CLIENT_SETTINGS,
              defaultEditor: "vscode",
              powerSaveBlockerMode: "always",
              keepAwakeWithLidClosed: true,
            }),
          );

          const loaded = yield* appSettings.load;
          assert.equal(loaded.defaultEditor, "vscode");
          assert.equal(loaded.powerSaveBlockerMode, "always");
          assert.equal(loaded.keepAwakeWithLidClosed, true);

          const changed = yield* appSettings.setMachineSettings({
            defaultEditor: "cursor",
            keepAwakeWithLidClosed: false,
          });
          assert.isTrue(changed.changed);
          assert.equal(changed.settings.defaultEditor, "cursor");
          assert.equal(changed.settings.keepAwakeWithLidClosed, false);

          // Reloading reads persisted desktop-settings.json (does not re-seed legacy file).
          const reloaded = yield* appSettings.load;
          assert.equal(reloaded.defaultEditor, "cursor");
          assert.equal(reloaded.keepAwakeWithLidClosed, false);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "seeds DesktopDevicePreferences from legacy client-settings.json and persists device-preferences.json",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-desktop-device-prefs-",
        });
        const envLayer = makeEnvironmentLayer(baseDir);
        const testLayer = DesktopDevicePreferences.layer.pipe(
          Layer.provideMerge(envLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const env = yield* DesktopEnvironment.DesktopEnvironment;
          const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
          yield* fileSystem.makeDirectory(env.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            env.clientSettingsPath,
            encodeClientSettingsJson({
              ...DEFAULT_CLIENT_SETTINGS,
              languagePreference: "ja",
              interfaceScalePercent: 110,
            }),
          );

          const seeded = yield* prefs.get;
          assert.isTrue(Option.isSome(seeded));
          if (Option.isSome(seeded)) {
            assert.equal(seeded.value.languagePreference, "ja");
            assert.equal(seeded.value.interfaceScalePercent, 110);
            assert.isTrue(seeded.value.chatFileWordWrap);
            assert.equal(seeded.value.pdfSizingMode, "fit-width");
            assert.deepEqual(seeded.value.enabledRenderPlugins, []);
            assert.deepEqual(seeded.value.installedRenderPlugins, []);
          }

          yield* prefs.set(
            {
              ...DEFAULT_DEVICE_PREFERENCES,
              enabledRenderPlugins: ["slime"],
              installedRenderPlugins: ['{"format":1,"id":"slime"}'],
              languagePreference: "ko",
              notificationsEnabled: true,
              chatFileWordWrap: false,
              pdfSizingMode: "fit-window",
            },
            DEFAULT_DEVICE_PREFERENCES,
          );
          const reloaded = yield* prefs.get;
          assert.isTrue(Option.isSome(reloaded));
          if (Option.isSome(reloaded)) {
            assert.equal(reloaded.value.languagePreference, "ko");
            assert.equal(reloaded.value.notificationsEnabled, true);
            assert.isFalse(reloaded.value.chatFileWordWrap);
            assert.equal(reloaded.value.pdfSizingMode, "fit-window");
            assert.deepEqual(reloaded.value.enabledRenderPlugins, ["slime"]);
            assert.deepEqual(reloaded.value.installedRenderPlugins, ['{"format":1,"id":"slime"}']);
          }
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "round-trips management changes on disk and refuses to overwrite unreadable preferences",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-plugin-settings-" });
        yield* Effect.gen(function* () {
          const { devicePreferencesPath } = yield* DesktopEnvironment.DesktopEnvironment;
          const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
          const archiveBase64 = Buffer.from(
            meterZip("petal", "Petal", [{ paint: "#ffaacc" }]),
          ).toString("base64");
          const command = { kind: "install", id: "petal", archiveBase64 } as const;
          const saved = yield* prefs.managePlugins(command);
          if (saved.kind !== "saved") throw new Error("Expected a saved plugin");
          yield* prefs.managePlugins({
            kind: "setEnabled",
            id: "petal",
            enabled: true,
            sha256: saved.sha256,
          });
          assert.deepEqual(Option.getOrThrow(yield* prefs.get).enabledRenderPlugins, ["petal"]);
          const before = Option.getOrThrow(yield* prefs.get);
          assert.isTrue(yield* prefs.disablePlugins(["*"]));
          assert.deepEqual(Option.getOrThrow(yield* prefs.get), {
            ...before,
            enabledRenderPlugins: [],
          });
          assert.isTrue(yield* Effect.isFailure(prefs.set(before, before)));
          yield* fs.writeFileString(devicePreferencesPath, "{");
          assert.isFalse(yield* prefs.disablePlugins(["*"]));
          assert.deepEqual(yield* prefs.managePlugins(command), {
            kind: "error",
            reason: "unavailable",
          });
          assert.equal(yield* fs.readFileString(devicePreferencesPath), "{");
        }).pipe(
          Effect.provide(
            DesktopDevicePreferences.layer.pipe(Layer.provideMerge(makeEnvironmentLayer(root))),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("protects the exact plugin revision across desktop settings and management edits", () =>
    Effect.gen(function* () {
      const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
      const id = "firefly";
      const archive = (name: string) =>
        Buffer.from(meterZip(id, name, " ".repeat(32 * 1024) + '[{"paint":"#ff0099"}]')).toString(
          "base64",
        );
      const first = yield* prefs.managePlugins({
        kind: "install",
        id,
        archiveBase64: archive("Firefly"),
      });
      if (first.kind !== "saved") throw new Error("Expected saved revision");
      assert.isFalse(first.enabled);
      yield* prefs.managePlugins({ kind: "setEnabled", id, sha256: first.sha256, enabled: true });
      yield* prefs.set({ ...DEFAULT_DEVICE_PREFERENCES, languagePreference: "ko" });
      const stored = Option.getOrThrow(yield* prefs.get);
      assert.deepEqual(stored.enabledRenderPlugins, [id]);
      assert.lengthOf(stored.installedRenderPlugins, 1);
      assert.include(stored.installedRenderPlugins[0]!, '"name":"Firefly"');
      assert.include(stored.installedRenderPlugins[0]!, '"version":"1.0.0"');
      const changed = archive("Firefly Two");
      assert.deepEqual(
        yield* prefs.managePlugins({ kind: "install", id, archiveBase64: changed }),
        {
          kind: "error",
          reason: "changed",
        },
      );
      const second = yield* prefs.managePlugins({
        kind: "install",
        id,
        archiveBase64: changed,
        replaceSha256: first.sha256,
      });
      if (second.kind !== "saved") throw new Error("Expected replacement");
      assert.isFalse(second.enabled);
      assert.notEqual(first.sha256, second.sha256);
      assert.deepEqual(
        yield* prefs.managePlugins({ kind: "setEnabled", id, sha256: first.sha256, enabled: true }),
        { kind: "error", reason: "changed" },
      );
      assert.deepEqual(yield* prefs.managePlugins({ kind: "remove", id, sha256: first.sha256 }), {
        kind: "error",
        reason: "changed",
      });
      assert.isTrue(yield* Effect.isFailure(prefs.set(DEFAULT_DEVICE_PREFERENCES, stored)));
      const library = yield* prefs.managePlugins({ kind: "list" });
      if (library.kind !== "library") throw new Error("Expected a library");
      assert.equal(library.plugins[0]?.name, "Firefly Two");
      assert.isFalse(library.plugins[0]?.enabled);
      assert.notProperty(library.plugins[0]!, "source");
      assert.notProperty(library.plugins[0]!, "archiveBase64");
      assert.equal(library.plugins[0]?.version, "1.0.0");
      yield* prefs.managePlugins({ kind: "remove", id, sha256: second.sha256 });
      const after = Option.getOrThrow(yield* prefs.get);
      assert.equal(after.languagePreference, "ko");
      assert.deepEqual(after.installedRenderPlugins, []);
      assert.deepEqual(after.enabledRenderPlugins, []);
    }).pipe(Effect.provide(DesktopDevicePreferences.layerTest())),
  );

  it.effect(
    "refuses executable, oversized, mismatched and conflicting plugins without changing the selection",
    () =>
      Effect.gen(function* () {
        const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
        for (const bad of [
          layersArchive("other"),
          layersArchive("test", { script: "run" }),
          layersArchive("test", { name: "星".repeat(6000) }),
          layersArchive("test") + "=",
          "A".repeat(1024 * 1024 + 4),
          Buffer.from(
            '{"format":1,"id":"test","name":"Layers","slots":{"progressFill":[{"paint":"#222222"}]}}',
          ).toString("base64"),
        ]) {
          assert.deepEqual(
            yield* prefs.managePlugins({ kind: "install", id: "test", archiveBase64: bad }),
            { kind: "error", reason: "invalid" },
          );
        }
        for (const id of ["one", "two", "three"]) {
          const saved = yield* prefs.managePlugins({
            kind: "install",
            id,
            archiveBase64: layersArchive(id),
          });
          if (saved.kind !== "saved") throw new Error("Expected a revision");
          const enabled = yield* prefs.managePlugins({
            kind: "setEnabled",
            id,
            sha256: saved.sha256,
            enabled: true,
          });
          if (id === "three") assert.deepEqual(enabled, { kind: "error", reason: "incompatible" });
        }
        assert.deepEqual(Option.getOrThrow(yield* prefs.get).enabledRenderPlugins, ["one", "two"]);
      }).pipe(Effect.provide(DesktopDevicePreferences.layerTest())),
  );

  it.effect("keeps a slow plugin install from overwriting a later removal", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writes: string[] = [];
      const files = FileSystem.layerNoop({
        readFileString: () => Effect.sync(() => writes.at(-1) ?? "{}"),
        makeDirectory: () => Effect.void,
        writeFileString: (_, data) =>
          Effect.sync(() => {
            writes.push(data);
          }),
        rename: () =>
          writes.length === 1
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      const layer = DesktopDevicePreferences.layer.pipe(
        Layer.provide(makeEnvironmentLayer("/fixture")),
        Layer.provide(files),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
        const install = yield* Effect.forkChild(
          prefs.set(
            {
              ...DEFAULT_DEVICE_PREFERENCES,
              installedRenderPlugins: ["fixture"],
            },
            DEFAULT_DEVICE_PREFERENCES,
          ),
        );
        yield* Deferred.await(entered);
        const removal = yield* Effect.forkChild(
          prefs.set(DEFAULT_DEVICE_PREFERENCES, {
            installedRenderPlugins: ["fixture"],
            enabledRenderPlugins: [],
          }),
          {
            startImmediately: true,
          },
        );
        assert.lengthOf(writes, 1);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(install);
        yield* Fiber.join(removal);
        assert.lengthOf(writes, 2);
        assert.include(writes[0]!, "fixture");
        assert.notInclude(writes[1]!, "fixture");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("stores device-local keybindings independently and supports upsert and remove", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cafe-desktop-keybindings-",
      });
      const envLayer = makeEnvironmentLayer(baseDir);
      const testLayer = DesktopKeybindings.layer.pipe(
        Layer.provideMerge(envLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const kb = yield* DesktopKeybindings.DesktopKeybindings;
        const initial = yield* kb.get;
        assert.isTrue(initial.keybindings.length > 0);
        assert.equal(initial.issues.length, 0);

        const updated = yield* kb.upsert({
          command: "commandPalette.toggle",
          key: "mod+shift+p",
        });
        assert.isTrue(
          updated.keybindings.some(
            (entry) =>
              entry.command === "commandPalette.toggle" &&
              entry.shortcut.modKey &&
              entry.shortcut.shiftKey &&
              entry.shortcut.key === "p",
          ),
        );

        const removed = yield* kb.remove({
          command: "commandPalette.toggle",
          key: "mod+shift+p",
        });
        assert.isFalse(
          removed.keybindings.some(
            (entry) =>
              entry.command === "commandPalette.toggle" &&
              entry.shortcut.modKey &&
              entry.shortcut.shiftKey &&
              entry.shortcut.key === "p",
          ),
        );
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
