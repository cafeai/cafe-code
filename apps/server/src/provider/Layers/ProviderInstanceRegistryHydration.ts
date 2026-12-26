/**
 * ProviderInstanceRegistryHydration — derive a `ProviderInstanceConfigMap`
 * from `ServerSettings` and keep `ProviderInstanceRegistry` in sync with it.
 *
 * The server still reads two shapes:
 *
 *   1. `settings.providerInstances` — the new driver-agnostic map the
 *      registry expects. Keyed by `ProviderInstanceId`, values are
 *      `ProviderInstanceConfig` envelopes. Retired first-party driver entries
 *      are ignored so old settings do not surface as broken provider cards.
 *   2. `settings.providers.<kind>` — the legacy single-instance-per-driver
 *      fields (`providers.codex`, `providers.claudeAgent`, …). These are
 *      the source of truth for every deployment that hasn't been migrated
 *      yet to an explicit `providerInstances` entry.
 *
 * This module bridges (2) into (1) and wires the resulting map into a
 * mutable registry. For every built-in driver whose id is not already
 * present in `providerInstances` (keyed on
 * `defaultInstanceIdForDriver(driverKind)` — literally the driver kind as a
 * routing slug), we synthesize an envelope from the legacy field. The
 * registry decodes both flavours through the same `configSchema` and ends
 * up with one uniform `ProviderInstance` per entry.
 *
 * Explicit `providerInstances` entries always win — users can already
 * override the legacy `providers.<kind>` blob by authoring a
 * `providerInstances.codex` entry with a matching driver, and we don't
 * want the synthesized envelope to silently stomp their config.
 *
 * Hot-reload
 * ----------
 * On layer build we:
 *   1. Read the current `ServerSettings` once and use it to seed the
 *      registry's initial state via `makeProviderInstanceRegistry`.
 *   2. Fork a daemon fiber (lifetime tied to the layer's scope) that
 *      subscribes to `ServerSettingsService.streamChanges` and calls
 *      `ProviderInstanceRegistryMutator.reconcile` on every emission.
 *   3. Watch owner-approved driver registrations independently of settings.
 *
 * Failures inside the watcher are logged and swallowed so a single bad
 * settings emission cannot kill the registry. Unknown drivers and invalid
 * configs already round-trip through the registry's own "unavailable"
 * shadow bucket.
 *
 * @module provider/Layers/ProviderInstanceRegistryHydration
 */
import {
  defaultInstanceIdForDriver,
  isRetiredProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ServerSettings,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerConfig } from "../../config.ts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "../builtInDrivers.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderInstanceRegistryMutator } from "../Services/ProviderInstanceRegistryMutator.ts";
import { makeApprovedDriverCatalog } from "../ApprovedDriverCatalog.ts";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistryLive.ts";

/**
 * Synthesize a `ProviderInstanceConfigMap` from a `ServerSettings` snapshot.
 *
 * Strategy:
 *   1. Copy explicit `settings.providerInstances` entries for active drivers.
 *   2. For each built-in driver whose `defaultInstanceIdForDriver(id)` key
 *      is *not* already in the explicit map, synthesize an entry from the
 *      matching legacy `settings.providers.<kind>` blob.
 *
 * The returned map is the input the registry consumes; pure & exported
 * separately so the hydration logic can be exercised by unit tests
 * without layering.
 */
export const deriveProviderInstanceConfigMap = (
  settings: ServerSettings,
): ProviderInstanceConfigMap => {
  const merged: Record<string, ProviderInstanceConfig> = Object.fromEntries(
    Object.entries(settings.providerInstances).filter(
      ([, instance]) => !isRetiredProviderDriverKind(instance.driver),
    ),
  );

  for (const driver of BUILT_IN_DRIVERS) {
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) {
      // Explicit `providerInstances` entry for this slot — user-authored
      // config always wins over the legacy mirror.
      continue;
    }

    // Only built-in drivers have a legacy mirror; the registry's
    // `providers` struct is keyed on the same literal slug as
    // `driverKind`. Access is dynamic (the driver kind is a branded string),
    // but it's constrained to `keyof settings.providers` by the union of
    // built-in driver kinds.
    const legacyKey = driver.driverKind as keyof ServerSettings["providers"];
    const legacyConfig = settings.providers[legacyKey];
    if (legacyConfig === undefined) {
      continue;
    }

    merged[instanceId] = {
      driver: driver.driverKind,
      config: legacyConfig,
    };
  }

  return merged as ProviderInstanceConfigMap;
};

/**
 * Live in both the server and the actual session owner. A catalog refresh
 * always reconciles the most recent settings. Coalesce changes from one
 * source while the other is waiting for provider retirement.
 */
export const ProviderInstanceRegistryHydrationLive: Layer.Layer<
  ProviderInstanceRegistry | ProviderInstanceRegistryMutator,
  never,
  BuiltInDriversEnv | ServerSettingsService
> = Layer.effectContext(
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const profile = yield* ServerConfig;
    const catalog = yield* makeApprovedDriverCatalog;
    yield* catalog.refresh;
    let configMap = yield* serverSettings.getSettings.pipe(
      Effect.map(deriveProviderInstanceConfigMap),
      Effect.orElseSucceed(() => ({})),
    );
    const { registry, mutator } = yield* makeProviderInstanceRegistry<BuiltInDriversEnv>({
      drivers: BUILT_IN_DRIVERS,
      approvedDrivers: catalog.drivers,
      configMap,
      profile,
    });
    const reconcile = Effect.suspend(() => mutator.reconcile(configMap)).pipe(
      Effect.catchCause(() => Effect.logError("Provider instance reconciliation failed.")),
    );
    yield* serverSettings.streamChanges.pipe(
      Stream.runForEach((settings) => {
        configMap = deriveProviderInstanceConfigMap(settings);
        return reconcile;
      }),
      Effect.forkScoped,
    );
    if (catalog.poll) {
      yield* Effect.gen(function* () {
        // No event subscription or token callback. The durable check at the
        // operation boundary also fences a revocation between polls.
        yield* Effect.sleep("1 second");
        if (yield* catalog.refresh) yield* reconcile;
      }).pipe(Effect.forever, Effect.forkScoped);
    }
    return Context.make(ProviderInstanceRegistry, registry).pipe(
      Context.add(ProviderInstanceRegistryMutator, {
        reconcile: (next) =>
          Effect.suspend(() => {
            configMap = next;
            return mutator.reconcile(next);
          }),
      }),
    );
  }),
);
