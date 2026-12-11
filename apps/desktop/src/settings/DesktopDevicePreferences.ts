import {
  ClientSettingsSchema,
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
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const DevicePreferencesJson = fromLenientJson(DevicePreferencesSchema);
const LegacyClientSettingsJson = fromLenientJson(ClientSettingsSchema);
const decodeDevicePreferencesJson = Schema.decodeEffect(DevicePreferencesJson);
const encodeDevicePreferencesJson = Schema.encodeEffect(DevicePreferencesJson);
const decodeLegacyClientSettingsJson = Schema.decodeEffect(LegacyClientSettingsJson);

export class DesktopDevicePreferencesWriteError extends Data.TaggedError(
  "DesktopDevicePreferencesWriteError",
)<{
  readonly cause: PlatformError.PlatformError | Schema.SchemaError;
}> {
  override get message() {
    return `Failed to write desktop device preferences: ${this.cause.message}`;
  }
}

export interface DesktopDevicePreferencesShape {
  readonly get: Effect.Effect<Option.Option<DevicePreferences>>;
  readonly set: (
    preferences: DevicePreferences,
  ) => Effect.Effect<void, DesktopDevicePreferencesWriteError>;
}

export class DesktopDevicePreferences extends Context.Service<
  DesktopDevicePreferences,
  DesktopDevicePreferencesShape
>()("cafecode/desktop/DevicePreferences") {}

const readDevicePreferences = (
  fileSystem: FileSystem.FileSystem,
  preferencesPath: string,
  legacyClientSettingsPath: string,
): Effect.Effect<Option.Option<DevicePreferences>> =>
  Effect.gen(function* () {
    const rawOption = yield* fileSystem.readFileString(preferencesPath).pipe(Effect.option);
    if (Option.isSome(rawOption)) {
      return yield* decodeDevicePreferencesJson(rawOption.value).pipe(
        Effect.map((preferences) => Option.some(preferences)),
        Effect.catch(() => Effect.succeed(Option.none<DevicePreferences>())),
      );
    }
    // One-time read-only seed from legacy `client-settings.json` on upgrades so
    // existing desktop users retain their language, notifications, scale, and
    // ambiance until their first write persists `device-preferences.json`.
    const legacyRaw = yield* fileSystem
      .readFileString(legacyClientSettingsPath)
      .pipe(Effect.option);
    if (Option.isNone(legacyRaw)) {
      return Option.none<DevicePreferences>();
    }
    return yield* decodeLegacyClientSettingsJson(legacyRaw.value).pipe(
      Effect.map((legacy) => Option.some(extractDevicePreferences(legacy))),
      Effect.catch(() => Effect.succeed(Option.none<DevicePreferences>())),
    );
  });

const writeDevicePreferences = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly preferencesPath: string;
  readonly preferences: DevicePreferences;
}): Effect.fn.Return<void, PlatformError.PlatformError | Schema.SchemaError> {
  const directory = input.path.dirname(input.preferencesPath);
  const suffix = (yield* Random.nextUUIDv4).replace(/-/g, "");
  const tempPath = `${input.preferencesPath}.${process.pid}.${suffix}.tmp`;
  const encoded = yield* encodeDevicePreferencesJson(input.preferences);
  yield* input.fileSystem.makeDirectory(directory, { recursive: true });
  yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`);
  yield* input.fileSystem.rename(tempPath, input.preferencesPath);
});

export const layer = Layer.effect(
  DesktopDevicePreferences,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    return DesktopDevicePreferences.of({
      get: readDevicePreferences(
        fileSystem,
        environment.devicePreferencesPath,
        environment.clientSettingsPath,
      ).pipe(Effect.withSpan("desktop.devicePreferences.get")),
      set: (preferences) =>
        writeDevicePreferences({
          fileSystem,
          path,
          preferencesPath: environment.devicePreferencesPath,
          preferences,
        }).pipe(
          Effect.mapError((cause) => new DesktopDevicePreferencesWriteError({ cause })),
          Effect.withSpan("desktop.devicePreferences.set"),
        ),
    });
  }),
);

export const layerTest = (initialPreferences: Option.Option<DevicePreferences> = Option.none()) =>
  Layer.effect(
    DesktopDevicePreferences,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initialPreferences);
      return DesktopDevicePreferences.of({
        get: Ref.get(ref),
        set: (preferences) => Ref.set(ref, Option.some(preferences)),
      });
    }),
  );
