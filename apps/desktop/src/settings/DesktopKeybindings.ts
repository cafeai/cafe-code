import {
  KeybindingsConfig,
  KeybindingsConfigError,
  type KeybindingRule,
  type ResolvedKeybindingsConfig,
  type ServerConfigIssue,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@cafecode/contracts";
import {
  applyRemoveKeybindingRule,
  applyUpsertKeybindingRule,
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
  parseKeybindingsDocument,
} from "@cafecode/shared/keybindings";
import { fromJsonStringPretty } from "@cafecode/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const encodeKeybindingsPretty = Schema.encodeEffect(fromJsonStringPretty(KeybindingsConfig));

export interface DesktopKeybindingsSnapshot {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
  readonly configPath: string;
}

export interface DesktopKeybindingsShape {
  readonly get: Effect.Effect<DesktopKeybindingsSnapshot>;
  readonly upsert: (input: ServerUpsertKeybindingInput) => Effect.Effect<
    {
      readonly keybindings: ResolvedKeybindingsConfig;
      readonly issues: ReadonlyArray<ServerConfigIssue>;
    },
    KeybindingsConfigError
  >;
  readonly remove: (input: ServerRemoveKeybindingInput) => Effect.Effect<
    {
      readonly keybindings: ResolvedKeybindingsConfig;
      readonly issues: ReadonlyArray<ServerConfigIssue>;
    },
    KeybindingsConfigError
  >;
  readonly streamChanges: Stream.Stream<{
    readonly keybindings: ResolvedKeybindingsConfig;
    readonly issues: ReadonlyArray<ServerConfigIssue>;
  }>;
}

export class DesktopKeybindings extends Context.Service<
  DesktopKeybindings,
  DesktopKeybindingsShape
>()("cafecode/desktop/Keybindings") {}

export const layer = Layer.effect(
  DesktopKeybindings,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const semaphore = yield* Semaphore.make(1);
    const changes = yield* PubSub.unbounded<{
      readonly keybindings: ResolvedKeybindingsConfig;
      readonly issues: ReadonlyArray<ServerConfigIssue>;
    }>();

    const readRulesAndState = Effect.gen(function* () {
      const ownRaw = yield* fileSystem
        .readFileString(environment.deviceKeybindingsPath)
        .pipe(Effect.option);
      if (Option.isSome(ownRaw)) {
        return parseKeybindingsDocument(ownRaw.value);
      }
      const legacyRaw = yield* fileSystem
        .readFileString(environment.legacyKeybindingsPath)
        .pipe(Effect.option);
      if (Option.isSome(legacyRaw)) {
        return parseKeybindingsDocument(legacyRaw.value);
      }
      return {
        rules: [] as ReadonlyArray<KeybindingRule>,
        keybindings: [...DEFAULT_RESOLVED_KEYBINDINGS],
        issues: [] as ReadonlyArray<ServerConfigIssue>,
      };
    });

    const writeRules = (rules: ReadonlyArray<KeybindingRule>) =>
      Effect.gen(function* () {
        const directory = path.dirname(environment.deviceKeybindingsPath);
        const suffix = (yield* nextUUIDv4).replace(/-/g, "");
        const tempPath = `${environment.deviceKeybindingsPath}.${process.pid}.${suffix}.tmp`;
        const encoded = yield* encodeKeybindingsPretty(rules).pipe(
          Effect.mapError(
            (cause) =>
              new KeybindingsConfigError({
                configPath: environment.deviceKeybindingsPath,
                detail: "Failed to encode device keybindings.",
                cause,
              }),
          ),
        );
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new KeybindingsConfigError({
                configPath: environment.deviceKeybindingsPath,
                detail: "Failed to prepare device keybindings directory.",
                cause,
              }),
          ),
        );
        yield* fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
          Effect.mapError(
            (cause) =>
              new KeybindingsConfigError({
                configPath: environment.deviceKeybindingsPath,
                detail: "Failed to write device keybindings.",
                cause,
              }),
          ),
        );
        yield* fileSystem.rename(tempPath, environment.deviceKeybindingsPath).pipe(
          Effect.tapError(() => fileSystem.remove(tempPath).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new KeybindingsConfigError({
                configPath: environment.deviceKeybindingsPath,
                detail: "Failed to commit device keybindings.",
                cause,
              }),
          ),
        );
      });

    const get: DesktopKeybindingsShape["get"] = readRulesAndState.pipe(
      Effect.map((state) => ({
        keybindings: state.keybindings,
        issues: state.issues,
        configPath: environment.deviceKeybindingsPath,
      })),
    );

    const mutate = (
      transform: (rules: ReadonlyArray<KeybindingRule>) => ReadonlyArray<KeybindingRule>,
    ) =>
      semaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readRulesAndState;
          if (current.issues.length > 0) {
            return yield* new KeybindingsConfigError({
              configPath: environment.deviceKeybindingsPath,
              detail: current.issues[0]?.message ?? "Device keybindings file is malformed.",
            });
          }
          const nextRules = transform(current.rules);
          yield* writeRules(nextRules);
          const nextResolved = mergeWithDefaultKeybindings(
            compileResolvedKeybindingsConfig(nextRules),
          );
          const payload = {
            keybindings: nextResolved,
            issues: [] as ReadonlyArray<ServerConfigIssue>,
          };
          yield* PubSub.publish(changes, payload);
          return payload;
        }),
      );

    return DesktopKeybindings.of({
      get,
      upsert: (input) => mutate((rules) => applyUpsertKeybindingRule(rules, input)),
      remove: (input) => mutate((rules) => applyRemoveKeybindingRule(rules, input)),
      streamChanges: Stream.fromPubSub(changes),
    });
  }),
);

export const layerTest = (initialRules: ReadonlyArray<KeybindingRule> = []) =>
  Layer.effect(
    DesktopKeybindings,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initialRules);
      const changes = yield* PubSub.unbounded<{
        readonly keybindings: ResolvedKeybindingsConfig;
        readonly issues: ReadonlyArray<ServerConfigIssue>;
      }>();
      const resolve = (rules: ReadonlyArray<KeybindingRule>) =>
        mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules));
      return DesktopKeybindings.of({
        get: Ref.get(ref).pipe(
          Effect.map((rules) => ({
            keybindings: resolve(rules),
            issues: [],
            configPath: "/test/device-keybindings.json",
          })),
        ),
        upsert: (input) =>
          Ref.updateAndGet(ref, (rules) => applyUpsertKeybindingRule(rules, input)).pipe(
            Effect.map((rules) => ({ keybindings: resolve(rules), issues: [] })),
            Effect.tap((payload) => PubSub.publish(changes, payload)),
          ),
        remove: (input) =>
          Ref.updateAndGet(ref, (rules) => applyRemoveKeybindingRule(rules, input)).pipe(
            Effect.map((rules) => ({ keybindings: resolve(rules), issues: [] })),
            Effect.tap((payload) => PubSub.publish(changes, payload)),
          ),
        streamChanges: Stream.fromPubSub(changes),
      });
    }),
  );
