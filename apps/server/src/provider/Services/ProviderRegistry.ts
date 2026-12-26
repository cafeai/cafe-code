/**
 * ProviderRegistry - Provider snapshot service.
 *
 * Owns provider install/auth/version/model snapshots and exposes the latest
 * provider state to transport layers.
 *
 * @module ProviderRegistry
 */
import type {
  ProviderInstanceId,
  ProviderDriverKind,
  ServerProvider,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderAccountRateLimitWindow,
  ServerProviderInstallState,
  ServerProviderUpdateState,
  ProviderUsageResetInput,
  ProviderUsageResetResult,
  ProviderUsageResetError,
  ProviderSkillsResult,
  ProviderSession,
  ServerProviderLoginCodeInput,
  ServerProviderLoginInput,
  ServerProviderDeviceLoginInput,
  ServerProviderLoginResult,
  ServerProviderDeviceLoginEvent,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import type { ProviderAccountQuotaReading, ProviderInstance } from "../ProviderDriver.ts";
import type { ProviderAdapterRequestError } from "../Errors.ts";
import type { ProviderAdapterError } from "../Errors.ts";

export type ProviderMaintenanceActionKind = "update" | "install";

export type ProviderMaintenanceActionInput =
  | {
      readonly instanceId: ProviderInstanceId;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
    }
  | {
      readonly instanceId: ProviderInstanceId;
      readonly action: "install";
      readonly state: ServerProviderInstallState | null;
    };

export interface ProviderRegistryShape {
  readonly loginProviderDeviceCode?: <SessionError>(
    input: ServerProviderDeviceLoginInput,
    listSessions: Effect.Effect<ReadonlyArray<ProviderSession>, SessionError>,
  ) => Stream.Stream<ServerProviderDeviceLoginEvent, ProviderAdapterError>;
  readonly submitProviderLoginCode?: (
    input: ServerProviderLoginCodeInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly loginProvider?: (
    input: ServerProviderLoginInput,
    listSessions: Effect.Effect<ReadonlyArray<ProviderSession>>,
  ) => Effect.Effect<ServerProviderLoginResult, ProviderAdapterError>;
  readonly readInstanceAccountQuota?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAccountQuotaReading>;
  readonly streamInstanceAccountQuotaUpdates?: (
    instanceId: ProviderInstanceId,
  ) => Stream.Stream<void>;
  readonly discoverSkills?: (
    instanceId: ProviderInstanceId,
    cwd: string,
  ) => Effect.Effect<ProviderSkillsResult>;
  readonly usageReset?: (
    input: ProviderUsageResetInput,
  ) => Effect.Effect<ProviderUsageResetResult, ProviderUsageResetError>;
  /**
   * Read the latest provider snapshots for every configured instance.
   * Multiple snapshots may share the same `provider` kind (multiple
   * instances of the same driver) and disambiguate via `instanceId`.
   */
  readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Wait only for this owner's already-admitted initial probe, never request a
   * refresh. The returned instance is the exact settled runtime generation;
   * callers must recheck their routed adapter before reading capabilities.
   * Replacement/removal wakes a waiter to re-observe the new owner, while
   * caller cancellation never cancels the registry-owned probe. A setup defect
   * fails with a fixed, content-free qualification error rather than releasing
   * an uncertified native getter or hanging indefinitely. Optional for
   * legacy and synthetic status services which do not own native adapters.
   */
  readonly awaitInstanceInitialRefresh?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstance | undefined, ProviderAdapterRequestError>;

  /**
   * Refresh all providers, or the default instance of the specified
   * kind when supplied.
   *
   * Retained for back-compat with legacy call sites (WS refresh RPC,
   * orchestration metrics). New code should prefer `refreshInstance`.
   *
   * @deprecated prefer `refreshInstance` for new call sites.
   */
  readonly refresh: (provider?: ProviderDriverKind) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Refresh the specific configured instance. Returns the updated snapshot
   * list. When the instance id is unknown the call resolves with the
   * currently cached list (no error) — matching the legacy `refresh` shim
   * behaviour so transport layers don't have to special-case unknowns.
   */
  readonly refreshInstance: (
    instanceId: ProviderInstanceId,
    expectedDriver?: ProviderDriverKind,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Synchronize live snapshot sources with the current `ProviderInstanceRegistry`
   * immediately (for example, right after a managed provider install or update
   * reconciles a newly activated generation).
   */
  readonly syncInstances?: Effect.Effect<void>;

  /**
   * Refresh only account-usage metadata for one provider instance. This is a
   * no-op for providers without a usage-only capability and intentionally
   * never falls back to the provider's full binary health/authentication
   * probe.
   */
  readonly refreshInstanceAccountUsage: (
    instanceId: ProviderInstanceId,
    expectedDriver?: ProviderDriverKind,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Forward a definitive authentication refusal observed by the native session
   * owner to this registry's instance so the account presents as signed out.
   * No-op for unknown instances or drivers without credential refusal state.
   */
  readonly observeInstanceAuthenticationRefusal?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void>;

  /**
   * Refresh only one instance's provider-owned model catalogue. This is a
   * no-op for drivers that do not expose a bounded model-list path and never
   * falls back to a full installation/authentication/account probe.
   */
  readonly refreshInstanceModels?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Resolve the maintenance capabilities owned by one live provider instance.
   * Falls back to manual-only capabilities when the instance is not live.
   */
  readonly getProviderMaintenanceCapabilitiesForInstance: (
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
  ) => Effect.Effect<ProviderMaintenanceCapabilities>;

  /**
   * Apply volatile maintenance-action state to one configured instance.
   * This state is never persisted to disk. Projects `"update"` onto
   * `ServerProvider.updateState` and `"install"` onto `ServerProvider.installState`.
   */
  readonly setProviderMaintenanceActionState: (
    input: ProviderMaintenanceActionInput,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

  /**
   * Merge an event-sourced account rate-limit update into one instance's snapshot
   * and republish if it changed. Claude reports one complete window at a time;
   * Codex reports a sparse named snapshot that must be merged into its latest
   * `account/rateLimits/read` result. No-ops when the instance is not tracked.
   */
  readonly updateProviderAccountRateLimits: (
    input:
      | {
          readonly instanceId: ProviderInstanceId;
          readonly slot: "primary" | "secondary";
          readonly window: ServerProviderAccountRateLimitWindow;
          readonly checkedAt: string;
        }
      | {
          readonly instanceId: ProviderInstanceId;
          readonly limitId: string;
          readonly snapshot: ServerProviderAccountRateLimitSnapshot;
          readonly checkedAt: string;
        },
  ) => Effect.Effect<void>;

  /**
   * Stream of provider snapshot updates — one emission per aggregated
   * change. The array contains the full current state.
   */
  readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
}

export class ProviderRegistry extends Context.Service<ProviderRegistry, ProviderRegistryShape>()(
  "cafecode/provider/Services/ProviderRegistry",
) {}
