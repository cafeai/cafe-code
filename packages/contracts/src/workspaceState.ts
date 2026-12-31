import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  DEFAULT_MODEL_PRICING_OVERRIDES,
  DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
  DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  DEFAULT_SIDEBAR_THREAD_SORT_ORDER,
  HiddenSidebarProjectKeys,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH,
  MAX_TASK_ATRIUM_ERROR_DISMISSALS,
  ModelPricingOverrides,
  ModelRateOverride,
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
  SidebarThreadSortOrder,
  TaskAtriumErrorDismissal,
} from "./settings.ts";

export const WORKSPACE_DESK_MAX_GROUPS = 4;
export const WORKSPACE_DESK_MAX_TABS = 256;
export const WORKSPACE_DESK_MAX_ID_LENGTH = 256;
export const WORKSPACE_DESK_MAX_NAME_LENGTH = 80;

const DeskIdString = TrimmedNonEmptyString.check(Schema.isMaxLength(WORKSPACE_DESK_MAX_ID_LENGTH));
const DeskGroupNameString = TrimmedNonEmptyString.check(
  Schema.isMaxLength(WORKSPACE_DESK_MAX_NAME_LENGTH),
);

/**
 * Shared Desk group persisted per server. Contains only durable server thread
 * identities and presentation order — never device-local `draft:` tabs,
 * temporary previews, active tab selection, or per-viewport rail docking.
 */
export const WorkspaceDeskGroup = Schema.Struct({
  id: DeskIdString,
  name: DeskGroupNameString,
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(WORKSPACE_DESK_MAX_TABS)),
});
export type WorkspaceDeskGroup = typeof WorkspaceDeskGroup.Type;

export type WorkspaceDeskLayout =
  | { readonly kind: "leaf"; readonly groupId: string }
  | {
      readonly kind: "split";
      readonly id: string;
      readonly axis: "x" | "y";
      readonly ratio: number;
      readonly children: readonly [WorkspaceDeskLayout, WorkspaceDeskLayout];
    };

export const WorkspaceDeskLayoutSchema: Schema.Codec<WorkspaceDeskLayout> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("leaf"),
    groupId: DeskIdString,
  }),
  Schema.Struct({
    kind: Schema.Literal("split"),
    id: DeskIdString,
    axis: Schema.Literals(["x", "y"]),
    ratio: Schema.Number.check(Schema.isBetween({ minimum: 0.2, maximum: 0.8 })),
    children: Schema.Tuple([
      Schema.suspend((): Schema.Codec<WorkspaceDeskLayout> => WorkspaceDeskLayoutSchema),
      Schema.suspend((): Schema.Codec<WorkspaceDeskLayout> => WorkspaceDeskLayoutSchema),
    ]),
  }),
]);

export const WorkspaceDeskState = Schema.Struct({
  groups: Schema.Record(DeskIdString, WorkspaceDeskGroup),
  // Only explicit pins travel with their durable tabs. Desks saved before
  // sidebar-only viewing have no pins. The server validates membership.
  pinnedSubagentIds: Schema.optionalKey(
    Schema.Array(ThreadId.check(Schema.isMaxLength(WORKSPACE_DESK_MAX_ID_LENGTH))).check(
      Schema.isMaxLength(WORKSPACE_DESK_MAX_TABS),
    ),
  ),
  layout: WorkspaceDeskLayoutSchema,
  nextId: PositiveInt.check(Schema.isLessThanOrEqualTo(1_000_000_000)),
  revision: NonNegativeInt,
});
export type WorkspaceDeskState = typeof WorkspaceDeskState.Type;

export const WorkspacePreferences = Schema.Struct({
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
});
export type WorkspacePreferences = typeof WorkspacePreferences.Type;

export const WorkspacePreferencesPatch = Schema.Struct({
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
});
export type WorkspacePreferencesPatch = typeof WorkspacePreferencesPatch.Type;

export const WorkspaceModelFavorite = Schema.Struct({
  provider: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export type WorkspaceModelFavorite = typeof WorkspaceModelFavorite.Type;

export const WorkspaceProviderModelPreference = Schema.Struct({
  hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type WorkspaceProviderModelPreference = typeof WorkspaceProviderModelPreference.Type;

export const WorkspaceStateSnapshot = Schema.Struct({
  revision: NonNegativeInt,
  preferences: WorkspacePreferences,
  projectOrder: Schema.Array(ProjectId).check(Schema.isMaxLength(2_048)),
  hiddenSidebarProjectKeys: HiddenSidebarProjectKeys,
  sidebarProjectGroupingOverrides: Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  favorites: Schema.Array(WorkspaceModelFavorite).check(Schema.isMaxLength(1_024)),
  providerModelPreferences: Schema.Record(ProviderInstanceId, WorkspaceProviderModelPreference),
  modelPricingOverrides: ModelPricingOverrides,
  dismissedTaskAtriumErrors: Schema.Array(TaskAtriumErrorDismissal).check(
    Schema.isMaxLength(MAX_TASK_ATRIUM_ERROR_DISMISSALS),
  ),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(512),
  ),
  desk: Schema.NullOr(WorkspaceDeskState),
});
export type WorkspaceStateSnapshot = typeof WorkspaceStateSnapshot.Type;

export const DEFAULT_WORKSPACE_STATE_SNAPSHOT: WorkspaceStateSnapshot = {
  revision: 0,
  preferences: {
    sidebarProjectGroupingMode: DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
    sidebarProjectSortOrder: DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
    sidebarThreadSortOrder: DEFAULT_SIDEBAR_THREAD_SORT_ORDER,
  },
  projectOrder: [],
  hiddenSidebarProjectKeys: [],
  sidebarProjectGroupingOverrides: {},
  favorites: [],
  providerModelPreferences: {},
  modelPricingOverrides: DEFAULT_MODEL_PRICING_OVERRIDES,
  dismissedTaskAtriumErrors: [],
  dismissedProviderUpdateNotificationKeys: [],
  desk: null,
};

// ── Atomic Workspace State RPC Inputs & Error ───────────────────────────────

export const WorkspaceUpdatePreferencesInput = Schema.Struct({
  patch: WorkspacePreferencesPatch,
});
export type WorkspaceUpdatePreferencesInput = typeof WorkspaceUpdatePreferencesInput.Type;

export const WorkspaceSetProjectOrderInput = Schema.Struct({
  projectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(2_048)),
});
export type WorkspaceSetProjectOrderInput = typeof WorkspaceSetProjectOrderInput.Type;

export const WorkspaceSetProjectHiddenInput = Schema.Struct({
  projectKey: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH),
  ),
  hidden: Schema.Boolean,
});
export type WorkspaceSetProjectHiddenInput = typeof WorkspaceSetProjectHiddenInput.Type;

export const WorkspaceSetProjectGroupingOverrideInput = Schema.Struct({
  projectKey: TrimmedNonEmptyString.check(
    Schema.isMaxLength(MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH),
  ),
  mode: Schema.NullOr(SidebarProjectGroupingMode),
});
export type WorkspaceSetProjectGroupingOverrideInput =
  typeof WorkspaceSetProjectGroupingOverrideInput.Type;

export const WorkspaceToggleModelFavoriteInput = Schema.Struct({
  provider: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  favorite: Schema.Boolean,
});
export type WorkspaceToggleModelFavoriteInput = typeof WorkspaceToggleModelFavoriteInput.Type;

export const WorkspaceSetProviderModelPreferencesInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  hiddenModels: Schema.Array(Schema.String).check(Schema.isMaxLength(1_024)),
  modelOrder: Schema.Array(Schema.String).check(Schema.isMaxLength(1_024)),
});
export type WorkspaceSetProviderModelPreferencesInput =
  typeof WorkspaceSetProviderModelPreferencesInput.Type;

export const WorkspaceSetModelPricingOverrideInput = Schema.Struct({
  modelKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  override: Schema.NullOr(ModelRateOverride),
});
export type WorkspaceSetModelPricingOverrideInput =
  typeof WorkspaceSetModelPricingOverrideInput.Type;

export const WorkspaceDismissErrorsInput = Schema.Struct({
  dismissals: Schema.Array(TaskAtriumErrorDismissal).check(
    Schema.isMaxLength(MAX_TASK_ATRIUM_ERROR_DISMISSALS),
  ),
});
export type WorkspaceDismissErrorsInput = typeof WorkspaceDismissErrorsInput.Type;

export const WorkspaceDismissProviderUpdateInput = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type WorkspaceDismissProviderUpdateInput = typeof WorkspaceDismissProviderUpdateInput.Type;

export const WorkspaceUpdateDeskInput = Schema.Struct({
  desk: WorkspaceDeskState,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type WorkspaceUpdateDeskInput = typeof WorkspaceUpdateDeskInput.Type;

export class WorkspaceStateError extends Schema.TaggedErrorClass<WorkspaceStateError>()(
  "WorkspaceStateError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
