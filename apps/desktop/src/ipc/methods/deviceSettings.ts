import {
  DevicePreferencesSchema,
  GitPluginRequest,
  GitPluginResult,
  RenderPluginPreferences,
  MachineSettingsPatch,
  MachineSettingsSchema,
  ResolvedKeybindingsConfig,
  ServerConfigIssue,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopDevicePreferences from "../../settings/DesktopDevicePreferences.ts";
import * as DesktopKeybindings from "../../settings/DesktopKeybindings.ts";
import { reviewGitPlugin as readGitPlugin } from "../../settings/gitPlugin.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const DeviceKeybindingsSnapshotSchema = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: Schema.Array(ServerConfigIssue),
  configPath: Schema.String,
});

export const getMachineSettings = makeIpcMethod({
  channel: IpcChannels.GET_MACHINE_SETTINGS_CHANNEL,
  payload: Schema.Void,
  result: MachineSettingsSchema,
  handler: Effect.fn("desktop.ipc.machineSettings.get")(function* () {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    return DesktopAppSettings.extractMachineSettings(yield* appSettings.get);
  }),
});

export const setMachineSettings = makeIpcMethod({
  channel: IpcChannels.SET_MACHINE_SETTINGS_CHANNEL,
  payload: MachineSettingsPatch,
  result: MachineSettingsSchema,
  handler: Effect.fn("desktop.ipc.machineSettings.set")(function* (patch) {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const change = yield* appSettings.setMachineSettings(patch);
    return DesktopAppSettings.extractMachineSettings(change.settings);
  }),
});

export const getSystemIdleSeconds = makeIpcMethod({
  channel: IpcChannels.GET_SYSTEM_IDLE_SECONDS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Number,
  handler: Effect.fn("desktop.ipc.systemIdleSeconds.get")(function* () {
    return yield* Effect.sync(() => {
      try {
        const seconds = Electron.powerMonitor.getSystemIdleTime();
        return Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
      } catch {
        return 0;
      }
    });
  }),
});

export const getDevicePreferences = makeIpcMethod({
  channel: IpcChannels.GET_DEVICE_PREFERENCES_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DevicePreferencesSchema),
  handler: Effect.fn("desktop.ipc.devicePreferences.get")(function* () {
    const devicePreferences = yield* DesktopDevicePreferences.DesktopDevicePreferences;
    return Option.getOrNull(yield* devicePreferences.get);
  }),
});

// Limit archive expansion to one per desktop across all windows. Never hold
// the preferences writer during network access or preview.
const archiveReader = Semaphore.makeUnsafe(1);
export const reviewGitPlugin = makeIpcMethod({
  channel: IpcChannels.REVIEW_GIT_PLUGIN_CHANNEL,
  payload: GitPluginRequest,
  result: GitPluginResult,
  handler: Effect.fn("desktop.ipc.plugins.reviewGit")(function* (input) {
    return yield* Effect.promise((signal) => readGitPlugin(input, signal)).pipe(
      archiveReader.withPermits(1),
    );
  }),
});

export const setDevicePreferences = makeIpcMethod({
  channel: IpcChannels.SET_DEVICE_PREFERENCES_CHANNEL,
  payload: Schema.Struct({
    ...DevicePreferencesSchema.fields,
    expectedPlugins: Schema.optionalKey(RenderPluginPreferences),
  }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.devicePreferences.set")(function* ({
    expectedPlugins,
    ...preferences
  }) {
    const devicePreferences = yield* DesktopDevicePreferences.DesktopDevicePreferences;
    yield* devicePreferences.set(preferences, expectedPlugins);
  }),
});

export const getDeviceKeybindings = makeIpcMethod({
  channel: IpcChannels.GET_DEVICE_KEYBINDINGS_CHANNEL,
  payload: Schema.Void,
  result: DeviceKeybindingsSnapshotSchema,
  handler: Effect.fn("desktop.ipc.deviceKeybindings.get")(function* () {
    const keybindings = yield* DesktopKeybindings.DesktopKeybindings;
    return yield* keybindings.get;
  }),
});

export const upsertDeviceKeybinding = makeIpcMethod({
  channel: IpcChannels.UPSERT_DEVICE_KEYBINDING_CHANNEL,
  payload: ServerUpsertKeybindingInput,
  result: ServerUpsertKeybindingResult,
  handler: Effect.fn("desktop.ipc.deviceKeybindings.upsert")(function* (input) {
    const keybindings = yield* DesktopKeybindings.DesktopKeybindings;
    const updated = yield* keybindings.upsert(input);
    return {
      keybindings: updated.keybindings,
      issues: updated.issues,
    };
  }),
});

export const removeDeviceKeybinding = makeIpcMethod({
  channel: IpcChannels.REMOVE_DEVICE_KEYBINDING_CHANNEL,
  payload: ServerRemoveKeybindingInput,
  result: ServerRemoveKeybindingResult,
  handler: Effect.fn("desktop.ipc.deviceKeybindings.remove")(function* (input) {
    const keybindings = yield* DesktopKeybindings.DesktopKeybindings;
    const updated = yield* keybindings.remove(input);
    return {
      keybindings: updated.keybindings,
      issues: updated.issues,
    };
  }),
});

export const installDeviceSettingsSubscriptions = Effect.gen(function* () {
  const preferences = yield* DesktopDevicePreferences.DesktopDevicePreferences;
  const keybindings = yield* DesktopKeybindings.DesktopKeybindings;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* Stream.runForEach(preferences.pluginChanges, (payload) =>
    electronWindow.sendAll(IpcChannels.RENDER_PLUGINS_CHANGED_CHANNEL, payload),
  ).pipe(Effect.forkScoped);
  yield* Stream.runForEach(keybindings.streamChanges, (payload) =>
    electronWindow.sendAll(IpcChannels.DEVICE_KEYBINDINGS_CHANGED_CHANNEL, payload),
  ).pipe(Effect.forkScoped);
});
