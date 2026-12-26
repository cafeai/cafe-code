import {
  ClientSettingsSchema,
  DEFAULT_DEVICE_PREFERENCES,
  RenderPluginPreferences,
  DevicePreferencesSchema,
  extractDevicePreferences,
  type DevicePreferences,
} from "@cafecode/contracts";
import { fromLenientJson } from "@cafecode/shared/schemaJson";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type { DesktopPluginHandler } from "@cafecode/shared/desktopPlugins";
import { preparePluginCommand } from "./desktopPluginLibrary.ts";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const DevicePreferencesJson = fromLenientJson(DevicePreferencesSchema);
const LegacyClientSettingsJson = fromLenientJson(ClientSettingsSchema);
const decodeDevicePreferencesJson = Schema.decodeEffect(DevicePreferencesJson);
const encodeDevicePreferencesJson = Schema.encodeEffect(DevicePreferencesJson);
const decodeLegacyClientSettingsJson = Schema.decodeEffect(LegacyClientSettingsJson);

class StalePluginEdit extends Data.TaggedError("StalePluginEdit")<{}> {}
const samePlugins = Schema.toEquivalence(RenderPluginPreferences);

export class DesktopDevicePreferencesWriteError extends Data.TaggedError(
  "DesktopDevicePreferencesWriteError",
)<{
  readonly cause: StorageError | StalePluginEdit;
}> {
  override get message() {
    return `Failed to write desktop device preferences: ${this.cause.message}`;
  }
}

export interface DesktopDevicePreferencesShape {
  readonly get: Effect.Effect<Option.Option<DevicePreferences>>;
  readonly set: (
    preferences: DevicePreferences,
    expectedPlugins?: RenderPluginPreferences,
  ) => Effect.Effect<void, DesktopDevicePreferencesWriteError>;
  readonly managePlugins: DesktopPluginHandler;
  readonly disablePlugins: (ids: readonly string[]) => Effect.Effect<boolean>;
  readonly pluginChanges: Stream.Stream<RenderPluginPreferences>;
}

export class DesktopDevicePreferences extends Context.Service<
  DesktopDevicePreferences,
  DesktopDevicePreferencesShape
>()("cafecode/desktop/DevicePreferences") {}

const readIfPresent = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.readFileString(file).pipe(
    Effect.map(Option.some),
    Effect.catch((error) =>
      error.reason._tag === "NotFound" ? Effect.succeed(Option.none<string>()) : Effect.fail(error),
    ),
  );

const readDevicePreferences = (
  fileSystem: FileSystem.FileSystem,
  preferencesPath: string,
  legacyClientSettingsPath: string,
) =>
  Effect.gen(function* () {
    const raw = yield* readIfPresent(fileSystem, preferencesPath);
    if (Option.isSome(raw)) return Option.some(yield* decodeDevicePreferencesJson(raw.value));
    // Only a genuinely missing file permits seeding from legacy settings.
    const legacy = yield* readIfPresent(fileSystem, legacyClientSettingsPath);
    if (Option.isNone(legacy)) return Option.none<DevicePreferences>();
    return Option.some(
      extractDevicePreferences(yield* decodeLegacyClientSettingsJson(legacy.value)),
    );
  });

const writeDevicePreferences = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly preferencesPath: string;
  readonly preferences: DevicePreferences;
}): Effect.fn.Return<void, PlatformError.PlatformError | Schema.SchemaError> {
  const directory = input.path.dirname(input.preferencesPath);
  const suffix = (yield* nextUUIDv4).replace(/-/g, "");
  const tempPath = `${input.preferencesPath}.${process.pid}.${suffix}.tmp`;
  const encoded = yield* encodeDevicePreferencesJson(input.preferences);
  yield* input.fileSystem.makeDirectory(directory, { recursive: true });
  yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`);
  yield* input.fileSystem.rename(tempPath, input.preferencesPath);
});

type StorageError = PlatformError.PlatformError | Schema.SchemaError;

function pluginsOf({
  installedRenderPlugins,
  enabledRenderPlugins,
}: RenderPluginPreferences): RenderPluginPreferences {
  return { installedRenderPlugins, enabledRenderPlugins };
}

const make = Effect.fnUntraced(function* (
  read: Effect.Effect<Option.Option<DevicePreferences>, StorageError>,
  write: (value: DevicePreferences) => Effect.Effect<void, StorageError>,
) {
  const writer = (yield* Semaphore.make(1)).withPermits(1);
  const changes = yield* PubSub.sliding<RenderPluginPreferences>(1);
  const latest = read.pipe(Effect.map(Option.getOrElse(() => DEFAULT_DEVICE_PREFERENCES)));
  return DesktopDevicePreferences.of({
    get: read.pipe(
      Effect.orElseSucceed(() => Option.none<DevicePreferences>()),
      Effect.withSpan("desktop.devicePreferences.get"),
    ),
    pluginChanges: Stream.fromPubSub(changes),
    set: (preferences, expectedPlugins) =>
      Effect.gen(function* () {
        const current = pluginsOf(yield* latest);
        // Ordinary UI writes carry a whole optimistic snapshot. Only an
        // explicit edit based on this exact library may replace its fields.
        if (!expectedPlugins) return yield* write({ ...preferences, ...current });
        if (!samePlugins(current, expectedPlugins)) {
          yield* PubSub.publish(changes, current);
          return yield* new StalePluginEdit();
        }
        yield* write(preferences);
      }).pipe(
        writer,
        Effect.mapError((cause) => new DesktopDevicePreferencesWriteError({ cause })),
        Effect.withSpan("desktop.devicePreferences.set"),
      ),
    // Recovery must work even when parsing an installed theme fails. Use the
    // same writer and notification as other library edits, without resolving
    // plugin content, replacing snapshots or touching unrelated preferences.
    disablePlugins: (ids) =>
      Effect.gen(function* () {
        const current = yield* latest;
        const disabled = new Set(ids);
        const enabledRenderPlugins = disabled.has("*")
          ? []
          : current.enabledRenderPlugins.filter((id) => !disabled.has(id));
        const next = { ...current, enabledRenderPlugins };
        if (enabledRenderPlugins.length !== current.enabledRenderPlugins.length) yield* write(next);
        yield* PubSub.publish(changes, pluginsOf(next));
        return true;
      }).pipe(
        writer,
        Effect.orElseSucceed(() => false),
      ),
    managePlugins: (command) =>
      Effect.gen(function* () {
        const current = yield* latest;
        const { patch, result } = yield* Effect.promise(() =>
          preparePluginCommand(current, command),
        );
        if (patch) {
          yield* write({ ...current, ...patch });
          yield* PubSub.publish(changes, patch);
        }
        return result;
      }).pipe(
        writer,
        Effect.orElseSucceed(() => ({ kind: "error", reason: "unavailable" }) as const),
      ),
  });
});

export const layer = Layer.effect(
  DesktopDevicePreferences,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const preferencesPath = environment.devicePreferencesPath;
    return yield* make(
      readDevicePreferences(fileSystem, preferencesPath, environment.clientSettingsPath),
      (preferences) => writeDevicePreferences({ fileSystem, path, preferencesPath, preferences }),
    );
  }),
);

export const layerTest = (initialPreferences: Option.Option<DevicePreferences> = Option.none()) =>
  Layer.effect(
    DesktopDevicePreferences,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initialPreferences);
      return yield* make(Ref.get(ref), (preferences) => Ref.set(ref, Option.some(preferences)));
    }),
  );
