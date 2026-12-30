/**
 * MigrationsLive - Migration runner with inline loader
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * Migrations run automatically when the MigrationLayer is provided,
 * ensuring the database schema is always up-to-date before the application starts.
 */

import * as Migrator from "effect/unstable/sql/Migrator";
import * as Effect from "effect/Effect";
import Migration0084 from "./Migrations/084_ScheduledFollowups.ts";
import * as Schedule from "effect/Schedule";
import * as Option from "effect/Option";
import type { BackendMigrationProgress } from "@cafecode/shared/backendStartupProgress";

import { isSqliteLockTimeoutError } from "./sqliteLockRetry.ts";
import { ServerConfig } from "../config.ts";
import {
  makeBackendMigrationProgressReporter,
  observeBackendMigrationRun,
} from "./backendStartupProgress.ts";

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_ProjectionThreadMessageThreadScopedIdentity.ts";
import Migration0032 from "./Migrations/032_ReconcileCompletedThreadSessions.ts";
import Migration0033 from "./Migrations/033_ReopenActiveTurnsWithPostCompletionActivity.ts";
import Migration0034 from "./Migrations/034_ReconcileRunningActiveTurns.ts";
import Migration0035 from "./Migrations/035_ReconcileActiveTurnSessionStatus.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadActivityRecentIndex.ts";
import Migration0037 from "./Migrations/037_ReconcileCompletedLatestTurnPostCompletionEvents.ts";
import Migration0038 from "./Migrations/038_ProjectionProjectsAdditionalWorkspaceRoots.ts";
import Migration0039 from "./Migrations/039_ReconcileLatestTurnPostCompletionEvents.ts";
import Migration0040 from "./Migrations/040_ProviderDaemonDurability.ts";
import Migration0041 from "./Migrations/041_ProviderSupervisorFoundation.ts";
import Migration0042 from "./Migrations/042_ProviderDaemonEventJournalOwnerKey.ts";
import Migration0043 from "./Migrations/043_ReconcileTerminalActiveThreadSessions.ts";
import Migration0044 from "./Migrations/044_ReconcileStaleActiveTurnPointers.ts";
import Migration0045 from "./Migrations/045_CloseTerminalTurnStreamingMessages.ts";
import Migration0046 from "./Migrations/046_PruneProviderDaemonEventJournalAndStreamingMessages.ts";
import Migration0047 from "./Migrations/047_RecloseLateTerminalTurnStreamingMessages.ts";
import Migration0048 from "./Migrations/048_CloseStaleNonLatestRunningTurns.ts";
import Migration0049 from "./Migrations/049_RecloseReopenedTerminalTurns.ts";
import Migration0050 from "./Migrations/050_ReconcileStoppedRuntimeSessions.ts";
import Migration0051 from "./Migrations/051_ReconcileBackfilledLatestTurnPointers.ts";
import Migration0052 from "./Migrations/052_ReconcileStopAllRuntimeMarkers.ts";
import Migration0053 from "./Migrations/053_CloseLateTerminalStreamingReplays.ts";
import Migration0054 from "./Migrations/054_BackpressureHotPathIndexes.ts";
import Migration0055 from "./Migrations/055_ProjectionThreadActivityTurnPageIndexes.ts";
import Migration0056 from "./Migrations/056_RebuildTruncatedAssistantMessageProjections.ts";
import Migration0058 from "./Migrations/058_UsageStatsDays.ts";
import Migration0059 from "./Migrations/059_DropLegacyUsageStatsProjections.ts";
import Migration0060 from "./Migrations/060_ProjectionTurnCheckpointCompletedAt.ts";
import Migration0061 from "./Migrations/061_UsageStatsTokenBreakdown.ts";
import Migration0062 from "./Migrations/062_ProjectionThreadGoals.ts";
import Migration0063 from "./Migrations/063_UsageStatsTokenDetail.ts";
import Migration0064 from "./Migrations/064_ProviderSubagentHistoryBindings.ts";
import Migration0065 from "./Migrations/065_HardDeletedThreadTombstones.ts";
import Migration0066 from "./Migrations/066_OrchestrationMessageIdentityIndexes.ts";
import Migration0067 from "./Migrations/067_AttachmentContentCommitments.ts";
import Migration0068 from "./Migrations/068_OrchestrationMessageIdentityLedger.ts";
import Migration0069 from "./Migrations/069_OrchestrationMessageIdentityForeignKeyIndexes.ts";
import Migration0070 from "./Migrations/070_UnsettledCodexSteerIntentLedger.ts";
import Migration0071 from "./Migrations/071_ProviderDaemonHardDeleteIdentity.ts";
import Migration0072 from "./Migrations/072_CodexSteerControlBarrierLedger.ts";
import Migration0073 from "./Migrations/073_UsageAccountingCheckpoints.ts";
import Migration0074 from "./Migrations/074_FileAttachmentUploadLifecycle.ts";
import Migration0075 from "./Migrations/075_VirtualDesktops.ts";
import Migration0076 from "./Migrations/076_DesktopObservations.ts";
import Migration0077 from "./Migrations/077_RuntimeRecoveryControls.ts";
import Migration0078 from "./Migrations/078_RepairUsageStatsTokenDetail.ts";
import Migration0079 from "./Migrations/079_UsageStatsModelGeneratingTime.ts";
import Migration0080 from "./Migrations/080_StandaloneThreads.ts";
import Migration0081 from "./Migrations/081_ThreadSubagentLimits.ts";
import Migration0082 from "./Migrations/082_SubagentLifecycleRetention.ts";
import Migration0083 from "./Migrations/083_SubagentRuntimeGeneration.ts";
import Migration0085 from "./Migrations/085_ProviderConversationRewinds.ts";
import Migration0086 from "./Migrations/086_SchedulingSessionCapabilities.ts";
import Migration0087 from "./Migrations/087_SchedulingAccountReview.ts";
import Migration0088 from "./Migrations/088_CodexHistorySafety.ts";
import Migration0089 from "./Migrations/089_DuplicateContextBootstrap.ts";
import Migration0090 from "./Migrations/090_WorkflowLifecycleRetention.ts";
import Migration0091 from "./Migrations/091_CodexTransientRecoveryIntents.ts";
import Migration0092 from "./Migrations/092_LiveWork.ts";
import Migration0093 from "./Migrations/093_RecoveryPresentationIndex.ts";
import Migration0094 from "./Migrations/094_CodexContextWindowOverride.ts";
import Migration0095 from "./Migrations/095_ProviderActivityDiagnostics.ts";
import Migration0096 from "./Migrations/096_GeneratedVisualizations.ts";
import Migration0097 from "./Migrations/097_ChatImages.ts";
import Migration0098 from "./Migrations/098_ReportedUsageCosts.ts";
import Migration0099 from "./Migrations/099_UsageAndCompactionReconciliation.ts";
import Migration0100 from "./Migrations/100_GlideThreadPreferences.ts";
import Migration0101 from "./Migrations/101_GlideDesktopPermission.ts";
import Migration0102 from "./Migrations/102_GlideStopAll.ts";
import Migration0103 from "./Migrations/103_UsageCacheDurations.ts";
import Migration0104 from "./Migrations/104_ThreadContextWindowLookup.ts";
import Migration0105 from "./Migrations/105_CurrentNativeAgentBindings.ts";
import Migration0106 from "./Migrations/106_McpOperations.ts";
import Migration0107 from "./Migrations/107_RelayPairings.ts";
import Migration0108 from "./Migrations/108_ThreadGroupsAndOrigin.ts";
import Migration0109 from "./Migrations/109_McpOperationStorageBudget.ts";
import Migration0110 from "./Migrations/110_FullAccessChats.ts";
import Migration0111 from "./Migrations/111_RetirePlanWorkflow.ts";
import Migration0112 from "./Migrations/112_RememberedAuthSessions.ts";
import Migration0113 from "./Migrations/113_ThreadFollowUpQueue.ts";
import Migration0114 from "./Migrations/114_MultiDaemonSessionRuntimes.ts";
import Migration0115 from "./Migrations/115_WorkspaceState.ts";
import Migration0116 from "./Migrations/116_ThreadReadState.ts";
import Migration0117 from "./Migrations/117_NotificationLedger.ts";
import Migration0118 from "./Migrations/118_CodexPostTurnPercent.ts";
import Migration0119 from "./Migrations/119_SubagentLifecycleSourceIndex.ts";
import Migration0120 from "./Migrations/120_StreamingAssistantRecovery.ts";
import Migration0121 from "./Migrations/121_TurnBoundaryCheckpointsBackfill.ts";
import Migration0122 from "./Migrations/122_ScheduledSteering.ts";
import Migration0123 from "./Migrations/123_VisualizationReferenceRetirement.ts";
import Migration0124 from "./Migrations/124_AttachmentReferenceIndexes.ts";
import Migration0125 from "./Migrations/125_NativeHistory.ts";
import Migration0126 from "./Migrations/126_RepairTurnBoundaryCheckpointOrder.ts";
import Migration0127 from "./Migrations/127_AstreaThreadBindings.ts";
import Migration0128 from "./Migrations/128_AstreaContent.ts";
import Migration0129 from "./Migrations/129_BehaviorPlugins.ts";
import Migration0130 from "./Migrations/130_BehaviorPluginRuntime.ts";
import Migration0131 from "./Migrations/131_StorageMaintenance.ts";

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
export const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "ProjectionThreadMessageThreadScopedIdentity", Migration0031],
  [32, "ReconcileCompletedThreadSessions", Migration0032],
  [33, "ReopenActiveTurnsWithPostCompletionActivity", Migration0033],
  [34, "ReconcileRunningActiveTurns", Migration0034],
  [35, "ReconcileActiveTurnSessionStatus", Migration0035],
  [36, "ProjectionThreadActivityRecentIndex", Migration0036],
  [37, "ReconcileCompletedLatestTurnPostCompletionEvents", Migration0037],
  [38, "ProjectionProjectsAdditionalWorkspaceRoots", Migration0038],
  [39, "ReconcileLatestTurnPostCompletionEvents", Migration0039],
  [40, "ProviderDaemonDurability", Migration0040],
  [41, "ProviderSupervisorFoundation", Migration0041],
  [42, "ProviderDaemonEventJournalOwnerKey", Migration0042],
  [43, "ReconcileTerminalActiveThreadSessions", Migration0043],
  [44, "ReconcileStaleActiveTurnPointers", Migration0044],
  [45, "CloseTerminalTurnStreamingMessages", Migration0045],
  [46, "PruneProviderDaemonEventJournalAndStreamingMessages", Migration0046],
  [47, "RecloseLateTerminalTurnStreamingMessages", Migration0047],
  [48, "CloseStaleNonLatestRunningTurns", Migration0048],
  [49, "RecloseReopenedTerminalTurns", Migration0049],
  [50, "ReconcileStoppedRuntimeSessions", Migration0050],
  [51, "ReconcileBackfilledLatestTurnPointers", Migration0051],
  [52, "ReconcileStopAllRuntimeMarkers", Migration0052],
  [53, "CloseLateTerminalStreamingReplays", Migration0053],
  [54, "BackpressureHotPathIndexes", Migration0054],
  [55, "ProjectionThreadActivityTurnPageIndexes", Migration0055],
  [56, "RebuildTruncatedAssistantMessageProjections", Migration0056],
  // NOTE: id 57 is intentionally skipped. An earlier, unrelated usage-stats
  // attempt shipped a `057_ProjectionUsageStats` migration that already ran on
  // some databases; since the Effect migrator gates purely on numeric id
  // (`currentId <= latestMigrationId`), reusing 57 would be silently skipped on
  // those DBs and this table would never be created. Use the next free id.
  [58, "UsageStatsDays", Migration0058],
  [59, "DropLegacyUsageStatsProjections", Migration0059],
  [60, "ProjectionTurnCheckpointCompletedAt", Migration0060],
  [61, "UsageStatsTokenBreakdown", Migration0061],
  [62, "ProjectionThreadGoals", Migration0062],
  [63, "UsageStatsTokenDetail", Migration0063],
  [64, "ProviderSubagentHistoryBindings", Migration0064],
  [65, "HardDeletedThreadTombstones", Migration0065],
  [66, "OrchestrationMessageIdentityIndexes", Migration0066],
  [67, "AttachmentContentCommitments", Migration0067],
  [68, "OrchestrationMessageIdentityLedger", Migration0068],
  [69, "OrchestrationMessageIdentityForeignKeyIndexes", Migration0069],
  [70, "UnsettledCodexSteerIntentLedger", Migration0070],
  [71, "ProviderDaemonHardDeleteIdentity", Migration0071],
  [72, "CodexSteerControlBarrierLedger", Migration0072],
  [73, "UsageAccountingCheckpoints", Migration0073],
  [74, "FileAttachmentUploadLifecycle", Migration0074],
  [75, "VirtualDesktops", Migration0075],
  [76, "DesktopObservations", Migration0076],
  [77, "RuntimeRecoveryControls", Migration0077],
  [78, "RepairUsageStatsTokenDetail", Migration0078],
  [79, "UsageStatsModelGeneratingTime", Migration0079],
  [80, "StandaloneThreads", Migration0080],
  [81, "ThreadSubagentLimits", Migration0081],
  [82, "SubagentLifecycleRetention", Migration0082],
  [83, "SubagentRuntimeGeneration", Migration0083],
  [84, "ScheduledFollowups", Migration0084],
  [85, "ProviderConversationRewinds", Migration0085],
  [86, "SchedulingSessionCapabilities", Migration0086],
  [87, "SchedulingAccountReview", Migration0087],
  [88, "CodexHistorySafety", Migration0088],
  [89, "DuplicateContextBootstrap", Migration0089],
  [90, "WorkflowLifecycleRetention", Migration0090],
  [91, "CodexTransientRecoveryIntents", Migration0091],
  [92, "LiveWork", Migration0092],
  [93, "RecoveryPresentationIndex", Migration0093],
  [94, "CodexContextWindowOverride", Migration0094],
  [95, "ProviderActivityDiagnostics", Migration0095],
  [96, "GeneratedVisualizations", Migration0096],
  [97, "ChatImages", Migration0097],
  [98, "ReportedUsageCosts", Migration0098],
  [99, "UsageAndCompactionReconciliation", Migration0099],
  [100, "GlideThreadPreferences", Migration0100],
  [101, "GlideDesktopPermission", Migration0101],
  [102, "GlideStopAll", Migration0102],
  [103, "UsageCacheDurations", Migration0103],
  [104, "ThreadContextWindowLookup", Migration0104],
  [105, "CurrentNativeAgentBindings", Migration0105],
  [106, "McpOperations", Migration0106],
  [107, "RelayPairings", Migration0107],
  [108, "ThreadGroupsAndOrigin", Migration0108],
  [109, "McpOperationStorageBudget", Migration0109],
  [110, "FullAccessChats", Migration0110],
  [111, "RetirePlanWorkflow", Migration0111],
  [112, "RememberedAuthSessions", Migration0112],
  [113, "ThreadFollowUpQueue", Migration0113],
  [114, "MultiDaemonSessionRuntimes", Migration0114],
  [115, "WorkspaceState", Migration0115],
  [116, "ThreadReadState", Migration0116],
  [117, "NotificationLedger", Migration0117],
  [118, "CodexPostTurnPercent", Migration0118],
  [119, "SubagentLifecycleSourceIndex", Migration0119],
  [120, "StreamingAssistantRecovery", Migration0120],
  [121, "TurnBoundaryCheckpointsBackfill", Migration0121],
  [122, "ScheduledSteering", Migration0122],
  [123, "VisualizationReferenceRetirement", Migration0123],
  [124, "AttachmentReferenceIndexes", Migration0124],
  [125, "NativeHistory", Migration0125],
  [126, "RepairTurnBoundaryCheckpointOrder", Migration0126],
  [127, "AstreaThreadBindings", Migration0127],
  [128, "AstreaContent", Migration0128],
  [129, "BehaviorPlugins", Migration0129],
  [130, "BehaviorPluginRuntime", Migration0130],
  [131, "StorageMaintenance", Migration0131],
] as const;

export const makeMigrationLoader = (
  throughId?: number,
  report?: (record: BackendMigrationProgress) => void,
) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [
          `${id}_${name}`,
          report === undefined
            ? migration
            : Effect.sync(() => report({ phase: "start", migrationId: id })).pipe(
                Effect.andThen(migration),
              ),
        ]),
    ),
  );

/**
 * Migrator run function - no schema dumping needed
 * Uses the base Migrator.make without platform dependencies
 */
const run = Migrator.make({});

const MIGRATION_LOCK_RETRY_ATTEMPTS = 8;
const MIGRATION_LOCK_RETRY_BASE_DELAY = "50 millis";

export const isMigrationLockTimeoutError = isSqliteLockTimeoutError;

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

/**
 * Run all pending migrations.
 *
 * Creates the migrations tracking table (effect_sql_migrations) if it doesn't exist,
 * then runs any migrations with ID greater than the latest recorded migration.
 *
 * Returns array of [id, name] tuples for migrations that were run.
 *
 * @returns Effect containing array of executed migrations
 */
export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const config = yield* Effect.serviceOption(ServerConfig);
  const report = makeBackendMigrationProgressReporter(
    Option.getOrUndefined(config)?.startupProgressFd,
  );
  yield* Effect.log(
    toMigrationInclusive === undefined
      ? "Running all migrations..."
      : `Running migrations 1 through ${toMigrationInclusive}...`,
  );
  let attempt = 0;
  const runOnce = Effect.suspend(() => {
    attempt += 1;
    // Effect commits all pending schema changes in one outer transaction. The
    // last commit can itself wait on storage, so phase completion must follow
    // the migrator's settlement rather than a single migration's effect.
    return observeBackendMigrationRun(
      (reportStart) => run({ loader: makeMigrationLoader(toMigrationInclusive, reportStart) }),
      report,
    ).pipe(
      Effect.tapError((error) =>
        isMigrationLockTimeoutError(error)
          ? Effect.logWarning("SQLite migration writer lock contention observed").pipe(
              Effect.annotateLogs({
                attempt,
                reason: error.reason._tag,
              }),
            )
          : Effect.void,
      ),
    );
  });
  // Desktop startup intentionally overlaps the provider daemon and main
  // backend. Both open the same database and may discover a cheap pending
  // migration at nearly the same instant. SQLite can return BUSY_SNAPSHOT
  // immediately on the loser's deferred read-to-write transaction even with a
  // busy timeout. Retry only typed transient lock failures, with a bounded
  // exponential schedule; syntax, constraint, and migration defects still
  // fail immediately. Startup migrations themselves must remain bounded and
  // must never rely on this policy to hide a long-running backfill.
  const executedMigrations = yield* runOnce.pipe(
    Effect.retry({
      schedule: Schedule.exponential(MIGRATION_LOCK_RETRY_BASE_DELAY),
      times: MIGRATION_LOCK_RETRY_ATTEMPTS,
      while: isMigrationLockTimeoutError,
    }),
  );
  yield* Effect.log("Migrations ran successfully").pipe(
    Effect.annotateLogs({ migrations: executedMigrations.map(([id, name]) => `${id}_${name}`) }),
  );
  return executedMigrations;
});
