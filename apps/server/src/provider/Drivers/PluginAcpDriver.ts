import {
  PluginProviderAccount,
  type ProviderDriverKind,
  type ServerProvider,
  TextGenerationError,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcessSpawner } from "effect/unstable/process";
import type { ApprovedDriver, ApprovedDriverRef } from "../ApprovedDriverCatalog.ts";
import {
  awaitDriverRetirement,
  connectPluginAcp,
  pluginEnvironment,
} from "../acp/PluginAcpPeer.ts";
import { makePluginAcpAdapter } from "../Layers/PluginAcpAdapter.ts";
import { ProviderDriverError } from "../Errors.ts";
import type { ProviderDriver } from "../ProviderDriver.ts";
import { pluginAcpAccountKey } from "../providerContinuation.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";

const account = Schema.decodeUnknownOption(PluginProviderAccount);
const clock = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export function makePluginAcpDriver(
  provider: ProviderDriverKind,
  current: ApprovedDriverRef,
  probeSlots: Semaphore.Semaphore,
): ProviderDriver<unknown, ChildProcessSpawner.ChildProcessSpawner | Path.Path> {
  const latest = () => SubscriptionRef.getUnsafe(current);
  return {
    driverKind: provider,
    metadata: {
      get displayName() {
        return latest()?.driver.name ?? String(provider);
      },
      supportsMultipleInstances: false,
    },
    // Decode privately below. Generic schema failure diagnostics would
    // otherwise echo arbitrary historical driver settings into the UI.
    configSchema: Schema.Unknown,
    defaultConfig: () => null,
    create: (input) =>
      Effect.gen(function* () {
        const { instanceId, enabled, displayName, accentColor, savedEntry } = input;
        const initial = latest();
        const saved = Option.getOrUndefined(account(input.config, { onExcessProperty: "error" }));
        const accountGeneration = savedEntry?.accountGeneration;
        if (
          !initial ||
          !accountGeneration ||
          !saved ||
          saved.pluginId !== initial.pluginId ||
          String(instanceId) !== String(provider) ||
          input.environment.length ||
          savedEntry?.nativeHomeMode === "private" ||
          !input.processEnvironment
        ) {
          return yield* new ProviderDriverError({
            driver: provider,
            instanceId,
            detail:
              "Add this external provider as its own account in Settings. Historical accounts and launch overrides are unavailable.",
          });
        }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const lifetime = yield* Scope.Scope;
        const paths = yield* Path.Path;
        const env = pluginEnvironment(input.processEnvironment, paths);
        const continuationIdentity = {
          driverKind: provider,
          // The durable cursor separately binds the immutable revision, so
          // an update cannot be mistaken for a change of account requiring
          // a fresh transcript bootstrap into a different native session.
          continuationKey: pluginAcpAccountKey(provider, instanceId, accountGeneration),
        };
        const snapshotOf = (
          approved: ApprovedDriver,
          state: "checking" | "ready" | "error",
          checkedAt: string,
        ): ServerProvider => {
          const { driver } = approved;
          const ready = enabled && state === "ready";
          const reason = !enabled
            ? "External provider disabled."
            : state === "checking"
              ? "Checking the approved external ACP provider."
              : "External ACP provider unavailable. Check the installed executable, sign-in and supported models, then refresh.";
          return {
            instanceId,
            driver: provider,
            displayName: displayName ?? driver.name,
            ...(accentColor ? { accentColor } : {}),
            continuation: { groupKey: continuationIdentity.continuationKey },
            pluginDriver: {
              pluginId: approved.pluginId,
              digest: approved.digest,
              name: driver.name,
              protocol: "acp",
            },
            enabled,
            installed: ready,
            checkedAt,
            status: !enabled
              ? "disabled"
              : ready
                ? "ready"
                : state === "checking"
                  ? "warning"
                  : "error",
            ...(ready
              ? {}
              : { availability: "unavailable", unavailableReason: reason, message: reason }),
            version: null,
            auth: { status: "unknown" },
            models: ready
              ? driver.models.map(({ id, name }, index) => ({
                  slug: id,
                  name,
                  isDefault: index === 0,
                  isCustom: false,
                  capabilities: {
                    inputModalities: ["text"],
                    fileMimeTypes: [],
                    optionDescriptors: [],
                    supportsAutoMode: false,
                  },
                }))
              : [],
            slashCommands: [],
            skills: [],
            runtimeCapabilities: {
              liveSteer: "unsupported",
              threadGoals: "unsupported",
              cafeSecrets: false,
            },
          };
        };
        const snapshots = yield* SubscriptionRef.make(
          snapshotOf(initial, "checking", yield* clock),
        );
        const getSnapshot = SubscriptionRef.get(snapshots);
        let failureEpoch = 0;
        const publish = (approved: ApprovedDriver, state: "ready" | "error" | "checking") =>
          Effect.gen(function* () {
            const timestamp = yield* clock;
            if (lifetime.state._tag !== "Closed" && approved === latest()) {
              yield* SubscriptionRef.set(snapshots, snapshotOf(approved, state, timestamp));
            }
          });
        const probe = yield* Semaphore.make(1);
        const retired = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(retired, undefined));
        // No probe during ZIP inspection or install. Only an explicitly added
        // account runs an initialize-only probe. Starting a conversation for
        // discovery would create unrelated provider-owned history.
        const refresh = probe
          .withPermitsIfAvailable(1)(
            Effect.gen(function* () {
              const approved = latest();
              if (!enabled || !approved || lifetime.state._tag === "Closed") return;
              const epoch = failureEpoch;
              const ok = yield* probeSlots
                .withPermits(1)(
                  connectPluginAcp({
                    approved,
                    env,
                    spawner,
                    paths,
                    isCurrent: () => lifetime.state._tag !== "Closed" && latest() === approved,
                  }).pipe(
                    Effect.asVoid,
                    Effect.timeout("5 seconds"),
                    Effect.scoped,
                    Effect.isSuccess,
                  ),
                )
                .pipe(
                  Effect.raceFirst(awaitDriverRetirement(current, approved).pipe(Effect.as(false))),
                  Effect.raceFirst(Deferred.await(retired).pipe(Effect.as(false))),
                );
              if (failureEpoch === epoch) yield* publish(approved, ok ? "ready" : "error");
            }),
          )
          .pipe(Effect.andThen(getSnapshot));
        yield* SubscriptionRef.changes(current).pipe(
          Stream.runForEach((next) => {
            if (!next || next === initial) return Effect.void;
            return publish(next, "checking").pipe(
              Effect.andThen(probe.withPermits(1)(Effect.void)),
              Effect.andThen(refresh),
            );
          }),
          Effect.forkScoped,
        );
        const adapter = yield* makePluginAcpAdapter({
          provider,
          instanceId,
          accountGeneration,
          current,
          enabled,
          env,
          spawner,
          paths,
          onFailure: (approval) =>
            Effect.gen(function* () {
              if (approval !== latest()) return;
              failureEpoch += 1;
              yield* publish(approval, "error");
            }),
        });
        return {
          instanceId,
          driverKind: provider,
          displayName,
          accentColor,
          enabled,
          continuationIdentity,
          adapter,
          snapshot: {
            getSnapshot,
            getCurrentSnapshot: getSnapshot,
            refresh,
            streamChanges: SubscriptionRef.changes(snapshots),
            maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
              provider,
              packageName: null,
            }),
          },
          textGeneration: {
            generateThreadTitle: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "External ACP providers support assigned chat sessions only.",
                }),
              ),
          },
        };
      }),
  };
}
