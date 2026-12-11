import { DEFAULT_CLIENT_SETTINGS, DEFAULT_DEVICE_PREFERENCES } from "@cafecode/contracts";
import { ClientSettingsSchema } from "@cafecode/contracts/settings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
          }

          yield* prefs.set({
            ...DEFAULT_DEVICE_PREFERENCES,
            languagePreference: "ko",
            notificationsEnabled: true,
          });
          const reloaded = yield* prefs.get;
          assert.isTrue(Option.isSome(reloaded));
          if (Option.isSome(reloaded)) {
            assert.equal(reloaded.value.languagePreference, "ko");
            assert.equal(reloaded.value.notificationsEnabled, true);
          }
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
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
