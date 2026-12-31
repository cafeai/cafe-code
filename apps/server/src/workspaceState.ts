import {
  type ClientSettings,
  type ClientSettingsPatch,
  DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
  DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  DEFAULT_SIDEBAR_THREAD_SORT_ORDER,
  type EnvironmentId,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEYS,
  MAX_MODEL_PRICING_OVERRIDES,
  MAX_TASK_ATRIUM_ERROR_DISMISSALS,
  type ModelRateOverride,
  type ProjectId,
  type ProviderInstanceId,
  type SidebarProjectGroupingMode,
  type SidebarProjectSortOrder,
  type SidebarThreadSortOrder,
  type TaskAtriumErrorDismissal,
  type ThreadId,
  type TurnId,
  WORKSPACE_DESK_MAX_GROUPS,
  WORKSPACE_DESK_MAX_TABS,
  WorkspaceDeskState,
  type WorkspaceDeskLayout,
  type WorkspaceDismissErrorsInput,
  type WorkspaceDismissProviderUpdateInput,
  type WorkspaceSetModelPricingOverrideInput,
  type WorkspaceSetProjectGroupingOverrideInput,
  type WorkspaceSetProjectHiddenInput,
  type WorkspaceSetProjectOrderInput,
  type WorkspaceSetProviderModelPreferencesInput,
  WorkspaceStateError,
  type WorkspaceStateSnapshot,
  type WorkspaceToggleModelFavoriteInput,
  type WorkspaceUpdateDeskInput,
  type WorkspaceUpdatePreferencesInput,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as SqlError from "effect/unstable/sql/SqlError";

import { withWriteTransaction } from "./persistence/sqliteTransaction.ts";
import { ServerClientSettingsService } from "./serverClientSettings.ts";

const WorkspaceDeskStateJson = Schema.fromJsonString(WorkspaceDeskState);
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeDeskStateJson = Schema.decodeUnknownResult(WorkspaceDeskStateJson);
const encodeDeskStateJson = Schema.encodeSync(WorkspaceDeskStateJson);
const decodeStringArrayJson = Schema.decodeUnknownResult(StringArrayJson);
const encodeStringArrayJson = Schema.encodeSync(StringArrayJson);
const isWorkspaceStateError = Schema.is(WorkspaceStateError);

function collectLayoutGroupIds(layout: WorkspaceDeskLayout): string[] {
  return layout.kind === "leaf"
    ? [layout.groupId]
    : [...collectLayoutGroupIds(layout.children[0]), ...collectLayoutGroupIds(layout.children[1])];
}

function validateDeskStructure(desk: WorkspaceDeskState): string | null {
  const groupKeys = Object.keys(desk.groups);
  if (groupKeys.length < 1 || groupKeys.length > WORKSPACE_DESK_MAX_GROUPS) {
    return "Desk group count is out of bounds.";
  }
  const layoutIds = collectLayoutGroupIds(desk.layout);
  const layoutIdSet = new Set(layoutIds);
  if (layoutIds.length !== layoutIdSet.size || layoutIdSet.size !== groupKeys.length) {
    return "Desk layout leaves must match Desk groups one-to-one.";
  }
  for (const key of groupKeys) {
    const group = desk.groups[key];
    if (!group || group.id !== key || !layoutIdSet.has(key)) {
      return "Desk group entry does not match its layout leaf.";
    }
  }
  const seenTabs = new Set<string>();
  let totalTabs = 0;
  for (const group of Object.values(desk.groups)) {
    for (const threadId of group.threadIds) {
      if (seenTabs.has(threadId)) {
        return "Desk contains duplicate thread tabs.";
      }
      seenTabs.add(threadId);
      totalTabs += 1;
      if (totalTabs > WORKSPACE_DESK_MAX_TABS) {
        return "Desk exceeds the maximum open tab limit.";
      }
    }
  }
  // Pins annotate the submitted tabs only. Consume each match to reject
  // duplicate pins as well as references to closed or unrelated threads.
  for (const threadId of desk.pinnedSubagentIds ?? []) {
    if (!seenTabs.delete(threadId)) {
      return "Desk pins must refer to distinct open thread tabs.";
    }
  }
  return null;
}

function toWorkspaceError(message: string, cause?: unknown): WorkspaceStateError {
  return new WorkspaceStateError({
    message,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function parseJsonStringArray(raw: string): readonly string[] {
  const decoded = decodeStringArrayJson(raw);
  return Result.isSuccess(decoded) ? decoded.success : [];
}

export interface WorkspaceStateServiceShape {
  readonly getState: Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly updatePreferences: (
    input: WorkspaceUpdatePreferencesInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly setProjectOrder: (
    input: WorkspaceSetProjectOrderInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly setProjectHidden: (
    input: WorkspaceSetProjectHiddenInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly setProjectGroupingOverride: (
    input: WorkspaceSetProjectGroupingOverrideInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly toggleModelFavorite: (
    input: WorkspaceToggleModelFavoriteInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly setProviderModelPreferences: (
    input: WorkspaceSetProviderModelPreferencesInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly setModelPricingOverride: (
    input: WorkspaceSetModelPricingOverrideInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly dismissErrors: (
    input: WorkspaceDismissErrorsInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly dismissProviderUpdate: (
    input: WorkspaceDismissProviderUpdateInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  readonly updateDesk: (
    input: WorkspaceUpdateDeskInput,
  ) => Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError>;
  /**
   * Keeps normalized SQLite workspace state in sync when an older client
   * writes Tier-3B keys through the legacy `server.updateClientSettings` RPC.
   */
  readonly syncFromLegacyClientSettingsPatch: (patch: ClientSettingsPatch) => Effect.Effect<void>;
  readonly streamChanges: Stream.Stream<WorkspaceStateSnapshot>;
}

export class WorkspaceStateService extends Context.Service<
  WorkspaceStateService,
  WorkspaceStateServiceShape
>()("cafecode/server/WorkspaceStateService") {}

export const WorkspaceStateLive = Layer.effect(
  WorkspaceStateService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const legacyClientSettings = yield* Effect.serviceOption(ServerClientSettingsService);
    const changesPubSub = yield* PubSub.unbounded<WorkspaceStateSnapshot>();
    let seeded = false;

    const nowIso = () => DateTime.formatIso(DateTime.nowUnsafe());

    const seedFromLegacyIfEmpty = Effect.gen(function* () {
      if (seeded) return;
      const existing = yield* sql<{
        readonly singleton: number;
      }>`SELECT singleton FROM workspace_preferences WHERE singleton = 1 LIMIT 1`;
      if (existing.length > 0) {
        seeded = true;
        return;
      }

      const legacy: ClientSettings | null = Option.isSome(legacyClientSettings)
        ? yield* legacyClientSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null))
        : null;
      const timestamp = nowIso();

      yield* withWriteTransaction(
        sql,
        Effect.gen(function* () {
          const check = yield* sql<{
            readonly singleton: number;
          }>`SELECT singleton FROM workspace_preferences WHERE singleton = 1 LIMIT 1`;
          if (check.length > 0) return;

          yield* sql`
            INSERT INTO workspace_preferences (
              singleton,
              sidebar_project_grouping_mode,
              sidebar_project_sort_order,
              sidebar_thread_sort_order,
              revision,
              updated_at
            )
            VALUES (
              1,
              ${legacy?.sidebarProjectGroupingMode ?? DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE},
              ${legacy?.sidebarProjectSortOrder ?? DEFAULT_SIDEBAR_PROJECT_SORT_ORDER},
              ${legacy?.sidebarThreadSortOrder ?? DEFAULT_SIDEBAR_THREAD_SORT_ORDER},
              1,
              ${timestamp}
            )
          `;

          if (!legacy) return;

          for (const key of legacy.hiddenSidebarProjectKeys.slice(
            -MAX_HIDDEN_SIDEBAR_PROJECT_KEYS,
          )) {
            yield* sql`
              INSERT OR IGNORE INTO workspace_hidden_projects (project_key, created_at)
              VALUES (${key}, ${timestamp})
            `;
          }

          for (const [projectKey, mode] of Object.entries(legacy.sidebarProjectGroupingOverrides)) {
            yield* sql`
              INSERT OR REPLACE INTO workspace_project_grouping_overrides (project_key, mode)
              VALUES (${projectKey}, ${mode})
            `;
          }

          let favPos = 0;
          for (const fav of legacy.favorites) {
            yield* sql`
              INSERT OR REPLACE INTO workspace_model_favorites (provider, model, position)
              VALUES (${fav.provider}, ${fav.model}, ${favPos++})
            `;
          }

          for (const [instanceId, prefs] of Object.entries(legacy.providerModelPreferences)) {
            yield* sql`
              INSERT OR REPLACE INTO workspace_provider_model_prefs (
                instance_id,
                hidden_models_json,
                model_order_json
              )
              VALUES (
                ${instanceId},
                ${encodeStringArrayJson(prefs.hiddenModels)},
                ${encodeStringArrayJson(prefs.modelOrder)}
              )
            `;
          }

          let pricingCount = 0;
          for (const [modelKey, rate] of Object.entries(legacy.modelPricingOverrides)) {
            if (pricingCount >= MAX_MODEL_PRICING_OVERRIDES) break;
            pricingCount += 1;
            yield* sql`
              INSERT OR REPLACE INTO workspace_model_pricing_overrides (
                model_key,
                input,
                cached_input,
                cache_write,
                output
              )
              VALUES (${modelKey}, ${rate.input}, ${rate.cachedInput}, ${rate.cacheWrite}, ${rate.output})
            `;
          }

          for (const dismissal of legacy.dismissedTaskAtriumErrors.slice(
            -MAX_TASK_ATRIUM_ERROR_DISMISSALS,
          )) {
            yield* sql`
              INSERT OR REPLACE INTO workspace_dismissed_errors (
                environment_id,
                thread_id,
                turn_id,
                observed_at
              )
              VALUES (
                ${dismissal.environmentId},
                ${dismissal.threadId},
                ${dismissal.turnId},
                ${dismissal.observedAt}
              )
            `;
          }

          for (const key of legacy.dismissedProviderUpdateNotificationKeys.slice(-512)) {
            yield* sql`
              INSERT OR IGNORE INTO workspace_dismissed_provider_updates (update_key, dismissed_at)
              VALUES (${key}, ${timestamp})
            `;
          }
        }),
      );
      seeded = true;
    });

    const bumpRevision = () =>
      sql`
        UPDATE workspace_preferences
        SET revision = revision + 1, updated_at = ${nowIso()}
        WHERE singleton = 1
      `;

    const readSnapshotUnlocked = Effect.gen(function* () {
      const prefRows = yield* sql<{
        readonly sidebarProjectGroupingMode: SidebarProjectGroupingMode;
        readonly sidebarProjectSortOrder: SidebarProjectSortOrder;
        readonly sidebarThreadSortOrder: SidebarThreadSortOrder;
        readonly revision: number;
      }>`
        SELECT
          sidebar_project_grouping_mode AS "sidebarProjectGroupingMode",
          sidebar_project_sort_order AS "sidebarProjectSortOrder",
          sidebar_thread_sort_order AS "sidebarThreadSortOrder",
          revision
        FROM workspace_preferences
        WHERE singleton = 1
      `;
      const pref = prefRows[0];

      const orderRows = yield* sql<{
        readonly projectId: ProjectId;
      }>`SELECT project_id AS "projectId" FROM workspace_project_order ORDER BY position ASC, project_id ASC`;

      const hiddenRows = yield* sql<{
        readonly projectKey: string;
      }>`SELECT project_key AS "projectKey" FROM workspace_hidden_projects ORDER BY created_at ASC, project_key ASC`;

      const groupingRows = yield* sql<{
        readonly projectKey: string;
        readonly mode: SidebarProjectGroupingMode;
      }>`SELECT project_key AS "projectKey", mode FROM workspace_project_grouping_overrides`;

      const favoriteRows = yield* sql<{
        readonly provider: ProviderInstanceId;
        readonly model: string;
      }>`SELECT provider, model FROM workspace_model_favorites ORDER BY position ASC, provider ASC, model ASC`;

      const modelPrefRows = yield* sql<{
        readonly instanceId: ProviderInstanceId;
        readonly hiddenModelsJson: string;
        readonly modelOrderJson: string;
      }>`SELECT instance_id AS "instanceId", hidden_models_json AS "hiddenModelsJson", model_order_json AS "modelOrderJson" FROM workspace_provider_model_prefs`;

      const pricingRows = yield* sql<{
        readonly modelKey: string;
        readonly input: number;
        readonly cachedInput: number;
        readonly cacheWrite: number;
        readonly output: number;
      }>`SELECT model_key AS "modelKey", input, cached_input AS "cachedInput", cache_write AS "cacheWrite", output FROM workspace_model_pricing_overrides`;

      const dismissalRows = yield* sql<{
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly turnId: TurnId | null;
        readonly observedAt: string;
      }>`SELECT environment_id AS "environmentId", thread_id AS "threadId", turn_id AS "turnId", observed_at AS "observedAt" FROM workspace_dismissed_errors ORDER BY observed_at ASC`;

      const updateRows = yield* sql<{
        readonly updateKey: string;
      }>`SELECT update_key AS "updateKey" FROM workspace_dismissed_provider_updates ORDER BY dismissed_at ASC, update_key ASC`;

      const deskRows = yield* sql<{
        readonly deskJson: string;
        readonly revision: number;
      }>`SELECT desk_json AS "deskJson", revision FROM workspace_desk_state WHERE singleton = 1`;

      let desk: WorkspaceDeskState | null = null;
      if (deskRows[0]) {
        const parsed = decodeDeskStateJson(deskRows[0].deskJson);
        if (Result.isSuccess(parsed) && validateDeskStructure(parsed.success) === null) {
          desk = { ...parsed.success, revision: deskRows[0].revision };
        }
      }

      const sidebarProjectGroupingOverrides: Record<string, SidebarProjectGroupingMode> = {};
      for (const row of groupingRows) {
        sidebarProjectGroupingOverrides[row.projectKey] = row.mode;
      }

      const providerModelPreferences: Record<
        ProviderInstanceId,
        { readonly hiddenModels: readonly string[]; readonly modelOrder: readonly string[] }
      > = {};
      for (const row of modelPrefRows) {
        providerModelPreferences[row.instanceId] = {
          hiddenModels: parseJsonStringArray(row.hiddenModelsJson),
          modelOrder: parseJsonStringArray(row.modelOrderJson),
        };
      }

      const modelPricingOverrides: Record<string, ModelRateOverride> = {};
      for (const row of pricingRows) {
        modelPricingOverrides[row.modelKey] = {
          input: row.input,
          cachedInput: row.cachedInput,
          cacheWrite: row.cacheWrite,
          output: row.output,
        };
      }

      return {
        revision: pref?.revision ?? 1,
        preferences: {
          sidebarProjectGroupingMode:
            pref?.sidebarProjectGroupingMode ?? DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
          sidebarProjectSortOrder:
            pref?.sidebarProjectSortOrder ?? DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
          sidebarThreadSortOrder: pref?.sidebarThreadSortOrder ?? DEFAULT_SIDEBAR_THREAD_SORT_ORDER,
        },
        projectOrder: orderRows.map((row) => row.projectId),
        hiddenSidebarProjectKeys: hiddenRows.map((row) => row.projectKey),
        sidebarProjectGroupingOverrides,
        favorites: favoriteRows.map((row) => ({ provider: row.provider, model: row.model })),
        providerModelPreferences,
        modelPricingOverrides,
        dismissedTaskAtriumErrors: dismissalRows.map((row) => ({
          environmentId: row.environmentId,
          threadId: row.threadId,
          turnId: row.turnId,
          observedAt: row.observedAt,
        })) as ReadonlyArray<TaskAtriumErrorDismissal>,
        dismissedProviderUpdateNotificationKeys: updateRows.map((row) => row.updateKey),
        desk,
      };
    });

    const getState: WorkspaceStateServiceShape["getState"] = Effect.gen(function* () {
      yield* seedFromLegacyIfEmpty;
      return yield* readSnapshotUnlocked;
    }).pipe(Effect.mapError((cause) => toWorkspaceError("Failed to read workspace state.", cause)));

    const mutate = (
      operation: string,
      body: Effect.Effect<void, WorkspaceStateError | SqlError.SqlError>,
    ): Effect.Effect<WorkspaceStateSnapshot, WorkspaceStateError> =>
      Effect.gen(function* () {
        yield* seedFromLegacyIfEmpty.pipe(
          Effect.mapError((cause) => toWorkspaceError(`Failed to ${operation}.`, cause)),
        );
        const snapshot = yield* withWriteTransaction(
          sql,
          Effect.gen(function* () {
            yield* body;
            yield* bumpRevision();
            return yield* readSnapshotUnlocked;
          }),
        ).pipe(
          Effect.mapError((cause) =>
            isWorkspaceStateError(cause)
              ? cause
              : toWorkspaceError(`Failed to ${operation}.`, cause),
          ),
        );
        yield* PubSub.publish(changesPubSub, snapshot);
        return snapshot;
      });

    const updatePreferences: WorkspaceStateServiceShape["updatePreferences"] = ({ patch }) =>
      mutate(
        "update workspace preferences",
        Effect.gen(function* () {
          if (patch.sidebarProjectGroupingMode !== undefined) {
            yield* sql`
              UPDATE workspace_preferences
              SET sidebar_project_grouping_mode = ${patch.sidebarProjectGroupingMode}
              WHERE singleton = 1
            `;
          }
          if (patch.sidebarProjectSortOrder !== undefined) {
            yield* sql`
              UPDATE workspace_preferences
              SET sidebar_project_sort_order = ${patch.sidebarProjectSortOrder}
              WHERE singleton = 1
            `;
          }
          if (patch.sidebarThreadSortOrder !== undefined) {
            yield* sql`
              UPDATE workspace_preferences
              SET sidebar_thread_sort_order = ${patch.sidebarThreadSortOrder}
              WHERE singleton = 1
            `;
          }
        }),
      );

    const setProjectOrder: WorkspaceStateServiceShape["setProjectOrder"] = ({ projectIds }) =>
      mutate(
        "update project order",
        Effect.gen(function* () {
          yield* sql`DELETE FROM workspace_project_order`;
          const seen = new Set<string>();
          let pos = 0;
          for (const projectId of projectIds) {
            if (seen.has(projectId)) continue;
            seen.add(projectId);
            yield* sql`
              INSERT INTO workspace_project_order (project_id, position)
              VALUES (${projectId}, ${pos++})
            `;
          }
        }),
      );

    const setProjectHidden: WorkspaceStateServiceShape["setProjectHidden"] = ({
      projectKey,
      hidden,
    }) =>
      mutate(
        "update hidden projects",
        Effect.gen(function* () {
          if (!hidden) {
            yield* sql`DELETE FROM workspace_hidden_projects WHERE project_key = ${projectKey}`;
            return;
          }
          yield* sql`
            INSERT OR REPLACE INTO workspace_hidden_projects (project_key, created_at)
            VALUES (${projectKey}, ${nowIso()})
          `;
          yield* sql`
            DELETE FROM workspace_hidden_projects
            WHERE project_key IN (
              SELECT project_key FROM workspace_hidden_projects
              ORDER BY created_at DESC, project_key DESC
              LIMIT -1 OFFSET ${MAX_HIDDEN_SIDEBAR_PROJECT_KEYS}
            )
          `;
        }),
      );

    const setProjectGroupingOverride: WorkspaceStateServiceShape["setProjectGroupingOverride"] = ({
      projectKey,
      mode,
    }) =>
      mutate(
        "update project grouping override",
        mode === null
          ? sql`DELETE FROM workspace_project_grouping_overrides WHERE project_key = ${projectKey}`.pipe(
              Effect.asVoid,
            )
          : sql`
              INSERT OR REPLACE INTO workspace_project_grouping_overrides (project_key, mode)
              VALUES (${projectKey}, ${mode})
            `.pipe(Effect.asVoid),
      );

    const toggleModelFavorite: WorkspaceStateServiceShape["toggleModelFavorite"] = ({
      provider,
      model,
      favorite,
    }) =>
      mutate(
        "update model favorite",
        Effect.gen(function* () {
          if (!favorite) {
            yield* sql`
              DELETE FROM workspace_model_favorites
              WHERE provider = ${provider} AND model = ${model}
            `;
            return;
          }
          const existing = yield* sql<{
            readonly position: number;
          }>`
            SELECT position FROM workspace_model_favorites
            WHERE provider = ${provider} AND model = ${model}
          `;
          if (existing.length > 0) return;
          const maxRow = yield* sql<{
            readonly maxPos: number | null;
          }>`SELECT MAX(position) AS "maxPos" FROM workspace_model_favorites`;
          const nextPos = (maxRow[0]?.maxPos ?? -1) + 1;
          yield* sql`
            INSERT INTO workspace_model_favorites (provider, model, position)
            VALUES (${provider}, ${model}, ${nextPos})
          `;
        }),
      );

    const setProviderModelPreferences: WorkspaceStateServiceShape["setProviderModelPreferences"] =
      ({ instanceId, hiddenModels, modelOrder }) =>
        mutate(
          "update provider model preferences",
          Effect.gen(function* () {
            if (hiddenModels.length === 0 && modelOrder.length === 0) {
              yield* sql`DELETE FROM workspace_provider_model_prefs WHERE instance_id = ${instanceId}`;
              return;
            }
            yield* sql`
            INSERT OR REPLACE INTO workspace_provider_model_prefs (
              instance_id,
              hidden_models_json,
              model_order_json
            )
            VALUES (
              ${instanceId},
              ${encodeStringArrayJson(hiddenModels)},
              ${encodeStringArrayJson(modelOrder)}
            )
          `;
          }),
        );

    const setModelPricingOverride: WorkspaceStateServiceShape["setModelPricingOverride"] = ({
      modelKey,
      override,
    }) =>
      mutate(
        "update model pricing override",
        Effect.gen(function* () {
          if (override === null) {
            yield* sql`DELETE FROM workspace_model_pricing_overrides WHERE model_key = ${modelKey}`;
            return;
          }
          const countRows = yield* sql<{
            readonly count: number;
          }>`SELECT COUNT(*) AS count FROM workspace_model_pricing_overrides WHERE model_key != ${modelKey}`;
          if ((countRows[0]?.count ?? 0) >= MAX_MODEL_PRICING_OVERRIDES) {
            return yield* toWorkspaceError("Model pricing override limit reached.");
          }
          yield* sql`
            INSERT OR REPLACE INTO workspace_model_pricing_overrides (
              model_key,
              input,
              cached_input,
              cache_write,
              output
            )
            VALUES (${modelKey}, ${override.input}, ${override.cachedInput}, ${override.cacheWrite}, ${override.output})
          `;
        }),
      );

    const dismissErrors: WorkspaceStateServiceShape["dismissErrors"] = ({ dismissals }) =>
      mutate(
        "dismiss workspace errors",
        Effect.gen(function* () {
          for (const dismissal of dismissals) {
            yield* sql`
              INSERT INTO workspace_dismissed_errors (
                environment_id,
                thread_id,
                turn_id,
                observed_at
              )
              VALUES (
                ${dismissal.environmentId},
                ${dismissal.threadId},
                ${dismissal.turnId},
                ${dismissal.observedAt}
              )
              ON CONFLICT(environment_id, thread_id) DO UPDATE SET
                turn_id = CASE
                  WHEN excluded.observed_at >= workspace_dismissed_errors.observed_at
                  THEN excluded.turn_id
                  ELSE workspace_dismissed_errors.turn_id
                END,
                observed_at = CASE
                  WHEN excluded.observed_at >= workspace_dismissed_errors.observed_at
                  THEN excluded.observed_at
                  ELSE workspace_dismissed_errors.observed_at
                END
            `;
          }
          yield* sql`
            DELETE FROM workspace_dismissed_errors
            WHERE (environment_id, thread_id) IN (
              SELECT environment_id, thread_id FROM workspace_dismissed_errors
              ORDER BY observed_at DESC
              LIMIT -1 OFFSET ${MAX_TASK_ATRIUM_ERROR_DISMISSALS}
            )
          `;
        }),
      );

    const dismissProviderUpdate: WorkspaceStateServiceShape["dismissProviderUpdate"] = ({ key }) =>
      mutate(
        "dismiss provider update",
        Effect.gen(function* () {
          yield* sql`
            INSERT OR REPLACE INTO workspace_dismissed_provider_updates (update_key, dismissed_at)
            VALUES (${key}, ${nowIso()})
          `;
          yield* sql`
            DELETE FROM workspace_dismissed_provider_updates
            WHERE update_key IN (
              SELECT update_key FROM workspace_dismissed_provider_updates
              ORDER BY dismissed_at DESC, update_key DESC
              LIMIT -1 OFFSET 512
            )
          `;
        }),
      );

    const updateDesk: WorkspaceStateServiceShape["updateDesk"] = ({ desk, expectedRevision }) =>
      mutate(
        "update workspace desk",
        Effect.gen(function* () {
          const structureError = validateDeskStructure(desk);
          if (structureError !== null) {
            return yield* toWorkspaceError(structureError);
          }
          const existing = yield* sql<{
            readonly revision: number;
          }>`SELECT revision FROM workspace_desk_state WHERE singleton = 1`;
          const currentRevision = existing[0]?.revision ?? 0;
          if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
            // Return the latest authoritative Desk via conflict error so caller
            // merges instead of clobbering another client's newer tab edit.
            return yield* toWorkspaceError("Workspace Desk revision conflict.");
          }
          const nextRevision = currentRevision + 1;
          const stored: WorkspaceDeskState = {
            ...desk,
            revision: nextRevision,
          };
          yield* sql`
            INSERT OR REPLACE INTO workspace_desk_state (singleton, desk_json, revision, updated_at)
            VALUES (1, ${encodeDeskStateJson(stored)}, ${nextRevision}, ${nowIso()})
          `;
        }),
      );

    const syncFromLegacyClientSettingsPatch: WorkspaceStateServiceShape["syncFromLegacyClientSettingsPatch"] =
      (patch) => {
        const hasWorkspaceKeys =
          patch.sidebarProjectGroupingMode !== undefined ||
          patch.sidebarProjectSortOrder !== undefined ||
          patch.sidebarThreadSortOrder !== undefined ||
          patch.hiddenSidebarProjectKeys !== undefined ||
          patch.sidebarProjectGroupingOverrides !== undefined ||
          patch.favorites !== undefined ||
          patch.providerModelPreferences !== undefined ||
          patch.modelPricingOverrides !== undefined ||
          patch.dismissedTaskAtriumErrors !== undefined ||
          patch.dismissedProviderUpdateNotificationKeys !== undefined;
        if (!hasWorkspaceKeys) return Effect.void;
        return mutate(
          "sync legacy client settings patch",
          Effect.gen(function* () {
            const timestamp = nowIso();
            if (patch.sidebarProjectGroupingMode !== undefined) {
              yield* sql`
                UPDATE workspace_preferences
                SET sidebar_project_grouping_mode = ${patch.sidebarProjectGroupingMode}
                WHERE singleton = 1
              `;
            }
            if (patch.sidebarProjectSortOrder !== undefined) {
              yield* sql`
                UPDATE workspace_preferences
                SET sidebar_project_sort_order = ${patch.sidebarProjectSortOrder}
                WHERE singleton = 1
              `;
            }
            if (patch.sidebarThreadSortOrder !== undefined) {
              yield* sql`
                UPDATE workspace_preferences
                SET sidebar_thread_sort_order = ${patch.sidebarThreadSortOrder}
                WHERE singleton = 1
              `;
            }
            if (patch.hiddenSidebarProjectKeys !== undefined) {
              yield* sql`DELETE FROM workspace_hidden_projects`;
              for (const key of patch.hiddenSidebarProjectKeys.slice(
                -MAX_HIDDEN_SIDEBAR_PROJECT_KEYS,
              )) {
                yield* sql`
                  INSERT OR IGNORE INTO workspace_hidden_projects (project_key, created_at)
                  VALUES (${key}, ${timestamp})
                `;
              }
            }
            if (patch.sidebarProjectGroupingOverrides !== undefined) {
              yield* sql`DELETE FROM workspace_project_grouping_overrides`;
              for (const [key, mode] of Object.entries(patch.sidebarProjectGroupingOverrides)) {
                yield* sql`
                  INSERT OR REPLACE INTO workspace_project_grouping_overrides (project_key, mode)
                  VALUES (${key}, ${mode})
                `;
              }
            }
            if (patch.favorites !== undefined) {
              yield* sql`DELETE FROM workspace_model_favorites`;
              let pos = 0;
              for (const fav of patch.favorites) {
                yield* sql`
                  INSERT OR REPLACE INTO workspace_model_favorites (provider, model, position)
                  VALUES (${fav.provider}, ${fav.model}, ${pos++})
                `;
              }
            }
            if (patch.providerModelPreferences !== undefined) {
              yield* sql`DELETE FROM workspace_provider_model_prefs`;
              for (const [instanceId, prefs] of Object.entries(patch.providerModelPreferences)) {
                yield* sql`
                  INSERT OR REPLACE INTO workspace_provider_model_prefs (
                    instance_id,
                    hidden_models_json,
                    model_order_json
                  )
                  VALUES (
                    ${instanceId},
                    ${encodeStringArrayJson(prefs.hiddenModels)},
                    ${encodeStringArrayJson(prefs.modelOrder)}
                  )
                `;
              }
            }
            if (patch.modelPricingOverrides !== undefined) {
              yield* sql`DELETE FROM workspace_model_pricing_overrides`;
              let count = 0;
              for (const [modelKey, rate] of Object.entries(patch.modelPricingOverrides)) {
                if (count >= MAX_MODEL_PRICING_OVERRIDES) break;
                count += 1;
                yield* sql`
                  INSERT OR REPLACE INTO workspace_model_pricing_overrides (
                    model_key,
                    input,
                    cached_input,
                    cache_write,
                    output
                  )
                  VALUES (${modelKey}, ${rate.input}, ${rate.cachedInput}, ${rate.cacheWrite}, ${rate.output})
                `;
              }
            }
            if (patch.dismissedTaskAtriumErrors !== undefined) {
              for (const dismissal of patch.dismissedTaskAtriumErrors.slice(
                -MAX_TASK_ATRIUM_ERROR_DISMISSALS,
              )) {
                yield* sql`
                  INSERT INTO workspace_dismissed_errors (
                    environment_id,
                    thread_id,
                    turn_id,
                    observed_at
                  )
                  VALUES (
                    ${dismissal.environmentId},
                    ${dismissal.threadId},
                    ${dismissal.turnId},
                    ${dismissal.observedAt}
                  )
                  ON CONFLICT(environment_id, thread_id) DO UPDATE SET
                    turn_id = CASE
                      WHEN excluded.observed_at >= workspace_dismissed_errors.observed_at
                      THEN excluded.turn_id
                      ELSE workspace_dismissed_errors.turn_id
                    END,
                    observed_at = CASE
                      WHEN excluded.observed_at >= workspace_dismissed_errors.observed_at
                      THEN excluded.observed_at
                      ELSE workspace_dismissed_errors.observed_at
                    END
                `;
              }
            }
            if (patch.dismissedProviderUpdateNotificationKeys !== undefined) {
              for (const key of patch.dismissedProviderUpdateNotificationKeys.slice(-512)) {
                yield* sql`
                  INSERT OR IGNORE INTO workspace_dismissed_provider_updates (update_key, dismissed_at)
                  VALUES (${key}, ${timestamp})
                `;
              }
            }
          }),
        ).pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
      };

    return {
      getState,
      updatePreferences,
      setProjectOrder,
      setProjectHidden,
      setProjectGroupingOverride,
      toggleModelFavorite,
      setProviderModelPreferences,
      setModelPricingOverride,
      dismissErrors,
      dismissProviderUpdate,
      updateDesk,
      syncFromLegacyClientSettingsPatch,
      streamChanges: Stream.fromPubSub(changesPubSub),
    } satisfies WorkspaceStateServiceShape;
  }),
);
