import { Debouncer } from "@tanstack/react-pacer";
import { parseScopedThreadKey } from "@cafecode/client-runtime";
import type { EnvironmentId } from "@cafecode/contracts";
import { create } from "zustand";
import { normalizeChatRightPanelWidth } from "./rightPanelLayout";

export const PERSISTED_STATE_KEY = "cafe-code:ui-state:v1";
const LEGACY_PERSISTED_STATE_KEYS = [
  "cafecode:ui-state:v1",
  "cafecode:renderer-state:v8",
  "cafecode:renderer-state:v7",
  "cafecode:renderer-state:v6",
  "cafecode:renderer-state:v5",
  "cafecode:renderer-state:v4",
  "cafecode:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
] as const;

export interface PersistedUiState {
  collapsedProjectKeys?: string[];
  expandedProjectKeys?: string[];
  projectOrderKeys?: string[];
  collapsedProjectCwds?: string[];
  expandedProjectCwds?: string[];
  projectOrderCwds?: string[];
  defaultAdvertisedEndpointKey?: string | null;
  navigationSidebarOpen?: boolean;
  threadLastVisitedAtById?: Record<string, string>;
  threadLastOpenedAtById?: Record<string, string>;
  pinnedThreadKeys?: string[];
  threadPlanSidebarOpenById?: Record<string, boolean>;
  composerTabCollapsed?: boolean;
  /** Legacy independent tab choices, read only during migration. */
  codeReviewCollapsed?: boolean;
  messageDeliveryCollapsed?: boolean;
  /** Legacy per-thread preferences, read only when migrating to the global choice. */
  threadCodeReviewCollapsedById?: Record<string, boolean>;
  sessionRailDocked?: boolean;
  chatRightPanelWidth?: number | null;
  contextWindowCollapsed?: boolean;
  standaloneChatsExpanded?: boolean;
  projectsSectionExpanded?: boolean;
  expandedThreadGroupKeys?: string[];
  collapsedQuotaBucketIds?: string[];
}

export interface UiProjectState {
  projectExpandedById: Record<string, boolean>;
  projectOrder: string[];
  /**
   * Whether the sidebar's projectless Chats section is open. A local layout
   * preference like project folders; collapsing it never hides the active chat.
   */
  standaloneChatsExpanded: boolean;
  /**
   * Whether the sidebar's Projects section is open. Like the Chats section, a
   * local layout preference; collapsing it never hides the active chat's project.
   */
  projectsSectionExpanded: boolean;
  /**
   * Agent-created thread groups the user expanded, keyed by environment and
   * group ID. Groups start collapsed, so only expanded keys are stored, newest
   * last and bounded. Presentation only: it never changes a group or chat.
   */
  expandedThreadGroupKeys: readonly string[];
}

export const MAX_EXPANDED_THREAD_GROUP_KEYS = 256;
export const MAX_COLLAPSED_QUOTA_BUCKET_IDS = 128;
const MAX_QUOTA_BUCKET_ID_LENGTH = 256;

export interface UiThreadState {
  /** Local recency is independent of read cursors, which can be seeded at turn completion. */
  threadLastOpenedAtById: Record<string, string>;
  pinnedThreadKeys: ReadonlySet<string>;
  threadLastVisitedAtById: Record<string, string>;
  /**
   * Explicit per-thread plan/task sidebar preference keyed by scoped thread key.
   * Absence means "no user choice yet", so ChatView may apply the global
   * initial auto-open setting. Both `true` and `false` are meaningful user
   * choices and must survive new task updates for that thread.
   */
  threadPlanSidebarOpenById: Record<string, boolean>;
}

export interface UiComposerTabState {
  /** One editor-wide choice for the shared tab, across every chat/server/pane. */
  composerTabCollapsed: boolean;
}

export interface UiEndpointState {
  defaultAdvertisedEndpointKey: string | null;
}

export interface UiNavigationState {
  navigationSidebarOpen: boolean;
}

export interface UiSessionRailState {
  /**
   * Global composer-vs-side placement for the current-turn checklist,
   * active subagents, and context/quota details. This is a layout
   * preference, not the authored-plan sidebar, and it must not be
   * inferred from `autoOpenPlanSidebar` or per-thread plan state.
   */
  sessionRailDocked: boolean;
  /** Client-local preferred width shared by the docked Tasks and authored-plan column. */
  chatRightPanelWidth: number | null;
  /** Shared by the docked, popover, and mobile context usage section. */
  contextWindowCollapsed: boolean;
  /** Multi-bucket quota group IDs minimized by the user across sessions. */
  collapsedQuotaBucketIds: readonly string[];
}

export interface UiState
  extends
    UiProjectState,
    UiThreadState,
    UiComposerTabState,
    UiEndpointState,
    UiNavigationState,
    UiSessionRailState {}

export interface SyncProjectInput {
  /** Physical project key (env + cwd). Used for manual sort order. */
  key: string;
  /** Logical group key. Used for expand/collapse state. */
  logicalKey: string;
  cwd: string;
  /** Owning environment ID, used to avoid pruning offline/unhydrated remote projects. */
  environmentId?: EnvironmentId | undefined;
}

export interface SyncThreadInput {
  key: string;
  seedVisitedAt?: string | undefined;
}

const initialState: UiState = {
  projectExpandedById: {},
  projectOrder: [],
  standaloneChatsExpanded: true,
  projectsSectionExpanded: true,
  expandedThreadGroupKeys: [],
  threadLastOpenedAtById: {},
  pinnedThreadKeys: new Set(),
  threadLastVisitedAtById: {},
  threadPlanSidebarOpenById: {},
  composerTabCollapsed: false,
  defaultAdvertisedEndpointKey: null,
  navigationSidebarOpen: true,
  sessionRailDocked: false,
  chatRightPanelWidth: null,
  contextWindowCollapsed: false,
  collapsedQuotaBucketIds: [],
};

const persistedCollapsedProjectKeys = new Set<string>();
const persistedExpandedProjectKeys = new Set<string>();
const persistedProjectOrderKeys: string[] = [];
const persistedCollapsedProjectCwds = new Set<string>();
const persistedExpandedProjectCwds = new Set<string>();
const persistedProjectOrderCwds: string[] = [];
// Pre-fix persisted shape only listed expanded cwds, so anything not listed
// was treated as collapsed. Track whether the loaded blob carried the new
// `collapsedProjectCwds` / `collapsedProjectKeys` field so we can preserve that
// legacy semantic for one session after upgrade, until persistState rewrites in
// the new shape.
let persistedProjectStateUsesLegacyShape = false;
const currentProjectCwdById = new Map<string, string>();
const currentProjectEnvById = new Map<string, EnvironmentId>();
const currentProjectCwdsByLogicalKey = new Map<string, string[]>();
const currentProjectKeysByLogicalKey = new Map<string, string[]>();
const currentLogicalKeyByPhysicalKey = new Map<string, string>();
const currentEnvsByLogicalKey = new Map<string, Set<EnvironmentId>>();
let legacyKeysCleanedUp = false;
let applyingCrossTabStorageSync = false;

function extractEnvironmentIdFromPhysicalKey(key: string): string | null {
  const separatorIndex = key.indexOf(":");
  if (separatorIndex <= 0) return null;
  const candidate = key.slice(0, separatorIndex);
  // Guard against Windows drive letters like `C:\foo` in legacy unscoped keys.
  return candidate.length > 1 ? candidate : null;
}

function mergeMonotonicThreadVisits(
  current: Record<string, string>,
  incoming: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    const existing = merged[key];
    if (!existing) {
      merged[key] = value;
      continue;
    }
    const existingMs = Date.parse(existing);
    const incomingMs = Date.parse(value);
    if (Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs > existingMs)) {
      merged[key] = value;
    }
  }
  return merged;
}

// Renderer storage is user-controlled input. Keep the persisted read-cursor
// map bounded so a corrupt profile cannot turn startup hydration into
// unbounded allocation or timestamp parsing work. Normal scoped thread keys
// are far below this limit, and syncThreads prunes records for deleted threads
// after the authoritative shell snapshot arrives.
const MAX_PERSISTED_THREAD_VISIT_ENTRIES = 10_000;
const MAX_PERSISTED_THREAD_KEY_LENGTH = 512;
const MAX_PERSISTED_TIMESTAMP_LENGTH = 64;
const MAX_LEGACY_CODE_REVIEW_COLLAPSE_ENTRIES = 10_000;

function readPersistedState(): UiState {
  if (typeof window === "undefined") {
    return initialState;
  }
  try {
    const raw = window.localStorage.getItem(PERSISTED_STATE_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        const legacyRaw = window.localStorage.getItem(legacyKey);
        if (!legacyRaw) {
          continue;
        }
        return hydratePersistedUiState(JSON.parse(legacyRaw) as PersistedUiState);
      }
      return initialState;
    }
    const parsed = JSON.parse(raw) as PersistedUiState;
    return hydratePersistedUiState(parsed);
  } catch {
    return initialState;
  }
}

function sanitizeThreadVisitRecord(input: unknown): Record<string, string> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const sanitizedEntries: Array<[string, string]> = [];
  let inspected = 0;
  for (const threadKey in input as Record<string, unknown>) {
    if (inspected >= MAX_PERSISTED_THREAD_VISIT_ENTRIES) {
      break;
    }
    inspected += 1;
    if (!Object.hasOwn(input, threadKey)) {
      continue;
    }
    const visitedAt = (input as Record<string, unknown>)[threadKey];
    if (
      threadKey.length === 0 ||
      threadKey.length > MAX_PERSISTED_THREAD_KEY_LENGTH ||
      typeof visitedAt !== "string" ||
      visitedAt.length === 0 ||
      visitedAt.length > MAX_PERSISTED_TIMESTAMP_LENGTH ||
      !Number.isFinite(Date.parse(visitedAt))
    ) {
      continue;
    }
    sanitizedEntries.push([threadKey, visitedAt]);
  }
  return Object.fromEntries(sanitizedEntries);
}

function sanitizeBooleanRecord(input: unknown): Record<string, boolean> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(
      (entry): entry is [string, boolean] => entry[0].length > 0 && typeof entry[1] === "boolean",
    ),
  );
}

function sanitizeBoundedKeys(
  input: unknown,
  maxLength: number,
  maxEntries: number,
  trim = false,
): string[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return [
    ...new Set(
      input
        .filter((key): key is string => typeof key === "string")
        .map((key) => (trim ? key.trim() : key))
        .filter((key) => key.length > 0 && key.length <= maxLength),
    ),
  ].slice(-maxEntries);
}

function updateBoundedKeyList(
  current: readonly string[],
  key: string,
  present: boolean,
  maxEntries: number,
): readonly string[] {
  if (current.includes(key) === present) {
    return current;
  }
  const remaining = current.filter((entry) => entry !== key);
  return present ? [...remaining, key].slice(-maxEntries) : remaining;
}

function hasLegacyCodeReviewCollapsed(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  let inspected = 0;
  for (const threadKey in input as Record<string, unknown>) {
    if (inspected >= MAX_LEGACY_CODE_REVIEW_COLLAPSE_ENTRIES) break;
    inspected += 1;
    if (
      Object.hasOwn(input, threadKey) &&
      threadKey.length <= MAX_PERSISTED_THREAD_KEY_LENGTH &&
      parseScopedThreadKey(threadKey) !== null &&
      (input as Record<string, unknown>)[threadKey] === true
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Decode the durable renderer preferences used during a fresh application
 * startup. In particular, completed-turn read cursors must be restored before
 * sidebar status derivation runs; otherwise every completed turn appears new
 * after each restart even though the user already opened it.
 */
export function hydratePersistedUiState(parsed: PersistedUiState): UiState {
  hydratePersistedProjectState(parsed);
  return {
    ...initialState,
    defaultAdvertisedEndpointKey:
      typeof parsed.defaultAdvertisedEndpointKey === "string" &&
      parsed.defaultAdvertisedEndpointKey.length > 0
        ? parsed.defaultAdvertisedEndpointKey
        : null,
    navigationSidebarOpen:
      typeof parsed.navigationSidebarOpen === "boolean" ? parsed.navigationSidebarOpen : true,
    threadLastOpenedAtById: sanitizeThreadVisitRecord(parsed.threadLastOpenedAtById),
    pinnedThreadKeys: new Set(
      sanitizeBoundedKeys(
        parsed.pinnedThreadKeys,
        MAX_PERSISTED_THREAD_KEY_LENGTH,
        MAX_PERSISTED_THREAD_VISIT_ENTRIES,
      ).filter((key) => parseScopedThreadKey(key) !== null),
    ),
    threadLastVisitedAtById: sanitizeThreadVisitRecord(parsed.threadLastVisitedAtById),
    threadPlanSidebarOpenById: sanitizeBooleanRecord(parsed.threadPlanSidebarOpenById),
    // Independent legacy tabs did not record gesture order. Preserve a valid
    // minimized choice from either; an explicit shared choice always wins.
    // An explicit old review choice also supersedes its per-thread legacy map.
    composerTabCollapsed:
      typeof parsed.composerTabCollapsed === "boolean"
        ? parsed.composerTabCollapsed
        : parsed.codeReviewCollapsed === true ||
          parsed.messageDeliveryCollapsed === true ||
          (typeof parsed.codeReviewCollapsed !== "boolean" &&
            hasLegacyCodeReviewCollapsed(parsed.threadCodeReviewCollapsedById)),
    sessionRailDocked: parsed.sessionRailDocked === true,
    chatRightPanelWidth: normalizeChatRightPanelWidth(parsed.chatRightPanelWidth),
    contextWindowCollapsed: parsed.contextWindowCollapsed === true,
    standaloneChatsExpanded: parsed.standaloneChatsExpanded !== false,
    projectsSectionExpanded: parsed.projectsSectionExpanded !== false,
    expandedThreadGroupKeys: sanitizeBoundedKeys(
      parsed.expandedThreadGroupKeys,
      512,
      MAX_EXPANDED_THREAD_GROUP_KEYS,
    ),
    collapsedQuotaBucketIds: sanitizeBoundedKeys(
      parsed.collapsedQuotaBucketIds,
      MAX_QUOTA_BUCKET_ID_LENGTH,
      MAX_COLLAPSED_QUOTA_BUCKET_IDS,
      true,
    ),
  };
}

export function hydratePersistedProjectState(parsed: PersistedUiState): void {
  persistedCollapsedProjectKeys.clear();
  persistedExpandedProjectKeys.clear();
  persistedProjectOrderKeys.length = 0;
  persistedCollapsedProjectCwds.clear();
  persistedExpandedProjectCwds.clear();
  persistedProjectOrderCwds.length = 0;
  persistedProjectStateUsesLegacyShape =
    !Array.isArray(parsed.collapsedProjectKeys) && !Array.isArray(parsed.collapsedProjectCwds);
  for (const key of parsed.collapsedProjectKeys ?? []) {
    if (typeof key === "string" && key.length > 0) {
      persistedCollapsedProjectKeys.add(key);
    }
  }
  for (const key of parsed.expandedProjectKeys ?? []) {
    if (typeof key === "string" && key.length > 0) {
      persistedExpandedProjectKeys.add(key);
    }
  }
  for (const key of parsed.projectOrderKeys ?? []) {
    if (typeof key === "string" && key.length > 0 && !persistedProjectOrderKeys.includes(key)) {
      persistedProjectOrderKeys.push(key);
    }
  }
  for (const cwd of parsed.collapsedProjectCwds ?? []) {
    if (typeof cwd === "string" && cwd.length > 0) {
      persistedCollapsedProjectCwds.add(cwd);
    }
  }
  for (const cwd of parsed.expandedProjectCwds ?? []) {
    if (typeof cwd === "string" && cwd.length > 0) {
      persistedExpandedProjectCwds.add(cwd);
    }
  }
  for (const cwd of parsed.projectOrderCwds ?? []) {
    if (typeof cwd === "string" && cwd.length > 0 && !persistedProjectOrderCwds.includes(cwd)) {
      persistedProjectOrderCwds.push(cwd);
    }
  }
}

export function persistState(state: UiState): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    // Persist collapsed keys + legacy cwds explicitly so an empty/missing field
    // unambiguously means "first install" rather than "user collapsed everything";
    // without this, the syncProjects fallback would re-expand all rows on next launch.
    const activePhysicalKeys = new Set(currentProjectCwdById.keys());
    const collapsedProjectKeys = [
      ...new Set([
        ...Object.entries(state.projectExpandedById)
          .filter(([, expanded]) => !expanded)
          .flatMap(([logicalKey]) => currentProjectKeysByLogicalKey.get(logicalKey) ?? []),
        ...[...persistedCollapsedProjectKeys].filter((key) => !activePhysicalKeys.has(key)),
      ]),
    ];
    const expandedProjectKeys = [
      ...new Set([
        ...Object.entries(state.projectExpandedById)
          .filter(([, expanded]) => expanded)
          .flatMap(([logicalKey]) => currentProjectKeysByLogicalKey.get(logicalKey) ?? []),
        ...[...persistedExpandedProjectKeys].filter((key) => !activePhysicalKeys.has(key)),
      ]),
    ];
    const activeOrderedKeys = state.projectOrder.filter((key) => activePhysicalKeys.has(key));
    const retainedOrderKeys = persistedProjectOrderKeys.filter(
      (key) => !activePhysicalKeys.has(key) && !activeOrderedKeys.includes(key),
    );
    const projectOrderKeys = [...activeOrderedKeys, ...retainedOrderKeys];

    const collapsedProjectCwds = Object.entries(state.projectExpandedById)
      .filter(([, expanded]) => !expanded)
      .flatMap(([logicalKey]) => currentProjectCwdsByLogicalKey.get(logicalKey) ?? []);
    const expandedProjectCwds = Object.entries(state.projectExpandedById)
      .filter(([, expanded]) => expanded)
      .flatMap(([logicalKey]) => currentProjectCwdsByLogicalKey.get(logicalKey) ?? []);
    const projectOrderCwds = state.projectOrder.flatMap((projectId) => {
      const cwd = currentProjectCwdById.get(projectId);
      return cwd ? [cwd] : [];
    });
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({
        collapsedProjectKeys,
        expandedProjectKeys,
        projectOrderKeys,
        collapsedProjectCwds,
        expandedProjectCwds,
        projectOrderCwds,
        defaultAdvertisedEndpointKey: state.defaultAdvertisedEndpointKey,
        navigationSidebarOpen: state.navigationSidebarOpen,
        pinnedThreadKeys: [...state.pinnedThreadKeys],
        threadLastOpenedAtById: state.threadLastOpenedAtById,
        threadLastVisitedAtById: state.threadLastVisitedAtById,
        threadPlanSidebarOpenById: state.threadPlanSidebarOpenById,
        composerTabCollapsed: state.composerTabCollapsed,
        sessionRailDocked: state.sessionRailDocked,
        chatRightPanelWidth: state.chatRightPanelWidth,
        contextWindowCollapsed: state.contextWindowCollapsed,
        standaloneChatsExpanded: state.standaloneChatsExpanded,
        projectsSectionExpanded: state.projectsSectionExpanded,
        expandedThreadGroupKeys: [...state.expandedThreadGroupKeys],
        collapsedQuotaBucketIds: [...state.collapsedQuotaBucketIds],
      } satisfies PersistedUiState),
    );
    if (!legacyKeysCleanedUp) {
      legacyKeysCleanedUp = true;
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        window.localStorage.removeItem(legacyKey);
      }
    }
  } catch {
    // Ignore quota/storage errors to avoid breaking chat UX.
  }
}

const debouncedPersistState = new Debouncer(persistState, { wait: 500 });

function recordsEqual<T>(left: Record<string, T>, right: Record<string, T>): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }
  for (const [key, value] of leftEntries) {
    if (right[key] !== value) {
      return false;
    }
  }
  return true;
}

function projectOrdersEqual(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length && left.every((projectId, index) => projectId === right[index])
  );
}

export function syncProjects(
  state: UiState,
  projects: readonly SyncProjectInput[],
  hydratedEnvironmentIds?: ReadonlySet<EnvironmentId>,
): UiState {
  const previousProjectCwdById = new Map(currentProjectCwdById);
  const previousLogicalKeyByPhysicalKey = new Map(currentLogicalKeyByPhysicalKey);
  const previousEnvsByLogicalKey = new Map(currentEnvsByLogicalKey);
  currentProjectCwdById.clear();
  currentProjectEnvById.clear();
  currentLogicalKeyByPhysicalKey.clear();
  currentProjectKeysByLogicalKey.clear();
  currentEnvsByLogicalKey.clear();
  for (const project of projects) {
    currentProjectCwdById.set(project.key, project.cwd);
    if (project.environmentId) {
      currentProjectEnvById.set(project.key, project.environmentId);
      const envSet = currentEnvsByLogicalKey.get(project.logicalKey) ?? new Set<EnvironmentId>();
      envSet.add(project.environmentId);
      currentEnvsByLogicalKey.set(project.logicalKey, envSet);
    }
    currentLogicalKeyByPhysicalKey.set(project.key, project.logicalKey);
    const keys = currentProjectKeysByLogicalKey.get(project.logicalKey);
    if (keys) {
      if (!keys.includes(project.key)) {
        keys.push(project.key);
      }
    } else {
      currentProjectKeysByLogicalKey.set(project.logicalKey, [project.key]);
    }
  }
  currentProjectCwdsByLogicalKey.clear();
  for (const project of projects) {
    const cwds = currentProjectCwdsByLogicalKey.get(project.logicalKey);
    if (cwds) {
      if (!cwds.includes(project.cwd)) {
        cwds.push(project.cwd);
      }
    } else {
      currentProjectCwdsByLogicalKey.set(project.logicalKey, [project.cwd]);
    }
  }
  // Build reverse map: for each new logical key, which previous logical keys
  // did its member projects live under? Lets us preserve expand state when a
  // project's logical key changes (e.g. late-arriving repo metadata flips the
  // group identity).
  const previousLogicalKeysByNewLogicalKey = new Map<string, Set<string>>();
  for (const project of projects) {
    const previousLogicalKey = previousLogicalKeyByPhysicalKey.get(project.key);
    if (!previousLogicalKey || previousLogicalKey === project.logicalKey) {
      continue;
    }
    const set = previousLogicalKeysByNewLogicalKey.get(project.logicalKey);
    if (set) {
      set.add(previousLogicalKey);
    } else {
      previousLogicalKeysByNewLogicalKey.set(project.logicalKey, new Set([previousLogicalKey]));
    }
  }
  const cwdMappingChanged =
    previousProjectCwdById.size !== currentProjectCwdById.size ||
    projects.some((project) => previousProjectCwdById.get(project.key) !== project.cwd);

  const nextExpandedById: Record<string, boolean> = {};
  const previousExpandedById = state.projectExpandedById;
  // Retain expansion state for offline/unhydrated remote environments so
  // primary startup never wipes remote folder state before reconnect.
  if (hydratedEnvironmentIds) {
    for (const [logicalKey, expanded] of Object.entries(previousExpandedById)) {
      const prevEnvs = previousEnvsByLogicalKey.get(logicalKey);
      const inferredEnv = extractEnvironmentIdFromPhysicalKey(logicalKey);
      const belongsOnlyToUnhydrated =
        prevEnvs && prevEnvs.size > 0
          ? [...prevEnvs].every((envId) => !hydratedEnvironmentIds.has(envId))
          : inferredEnv !== null && !hydratedEnvironmentIds.has(inferredEnv as EnvironmentId);
      if (belongsOnlyToUnhydrated) {
        nextExpandedById[logicalKey] = expanded;
      }
    }
  }
  const persistedOrderByKey = new Map(
    persistedProjectOrderKeys.map((key, index) => [key, index] as const),
  );
  const persistedOrderByCwd = new Map(
    persistedProjectOrderCwds.map((cwd, index) => [cwd, index] as const),
  );
  const mappedProjects = projects.map((project, index) => {
    if (!(project.logicalKey in nextExpandedById)) {
      const groupKeys = currentProjectKeysByLogicalKey.get(project.logicalKey) ?? [project.key];
      const groupCwds = currentProjectCwdsByLogicalKey.get(project.logicalKey) ?? [project.cwd];
      const fallbackFromPreviousLogicalKey = (() => {
        const previousKeys = previousLogicalKeysByNewLogicalKey.get(project.logicalKey);
        if (!previousKeys) {
          return undefined;
        }
        for (const previousKey of previousKeys) {
          if (previousKey in previousExpandedById) {
            return previousExpandedById[previousKey];
          }
        }
        return undefined;
      })();
      const fallbackFromPersistedShape = (() => {
        if (groupKeys.some((key) => persistedExpandedProjectKeys.has(key))) {
          return true;
        }
        if (groupKeys.some((key) => persistedCollapsedProjectKeys.has(key))) {
          return false;
        }
        if (groupCwds.some((cwd) => persistedExpandedProjectCwds.has(cwd))) {
          return true;
        }
        if (groupCwds.some((cwd) => persistedCollapsedProjectCwds.has(cwd))) {
          return false;
        }
        if (persistedProjectStateUsesLegacyShape && persistedExpandedProjectCwds.size > 0) {
          return false;
        }
        return true;
      })();
      const expanded =
        previousExpandedById[project.logicalKey] ??
        fallbackFromPreviousLogicalKey ??
        fallbackFromPersistedShape;
      nextExpandedById[project.logicalKey] = expanded;
    }
    return {
      id: project.key,
      cwd: project.cwd,
      incomingIndex: index,
    };
  });

  const nextProjectOrder =
    state.projectOrder.length > 0
      ? (() => {
          const currentProjectIds = new Set(mappedProjects.map((project) => project.id));
          const nextProjectIdByCwd = new Map(
            mappedProjects.map((project) => [project.cwd, project.id] as const),
          );
          const usedProjectIds = new Set<string>();
          const orderedProjectIds: string[] = [];

          for (const projectId of state.projectOrder) {
            const matchedProjectId =
              (currentProjectIds.has(projectId) ? projectId : undefined) ??
              (() => {
                if (hydratedEnvironmentIds) {
                  const inferredEnv = extractEnvironmentIdFromPhysicalKey(projectId);
                  if (inferredEnv && !hydratedEnvironmentIds.has(inferredEnv as EnvironmentId)) {
                    return projectId;
                  }
                }
                const previousCwd = previousProjectCwdById.get(projectId);
                return previousCwd ? nextProjectIdByCwd.get(previousCwd) : undefined;
              })();
            if (!matchedProjectId || usedProjectIds.has(matchedProjectId)) {
              continue;
            }
            usedProjectIds.add(matchedProjectId);
            orderedProjectIds.push(matchedProjectId);
          }

          for (const project of mappedProjects) {
            if (usedProjectIds.has(project.id)) {
              continue;
            }
            orderedProjectIds.push(project.id);
          }

          return orderedProjectIds;
        })()
      : mappedProjects
          .map((project) => ({
            id: project.id,
            incomingIndex: project.incomingIndex,
            orderIndex:
              persistedOrderByKey.get(project.id) ??
              persistedOrderByCwd.get(project.cwd) ??
              Math.max(persistedProjectOrderKeys.length, persistedProjectOrderCwds.length) +
                project.incomingIndex,
          }))
          .toSorted((left, right) => {
            const byOrder = left.orderIndex - right.orderIndex;
            if (byOrder !== 0) {
              return byOrder;
            }
            return left.incomingIndex - right.incomingIndex;
          })
          .map((project) => project.id);

  if (
    recordsEqual(state.projectExpandedById, nextExpandedById) &&
    projectOrdersEqual(state.projectOrder, nextProjectOrder) &&
    !cwdMappingChanged
  ) {
    return state;
  }

  return {
    ...state,
    projectExpandedById: nextExpandedById,
    projectOrder: nextProjectOrder,
  };
}

function retainThreadNavigation(state: UiState, keep: (key: string) => boolean) {
  const pins = [...state.pinnedThreadKeys].filter(keep);
  const opens = Object.fromEntries(
    Object.entries(state.threadLastOpenedAtById).filter(([key]) => keep(key)),
  );
  return {
    pinnedThreadKeys:
      pins.length === state.pinnedThreadKeys.size ? state.pinnedThreadKeys : new Set(pins),
    threadLastOpenedAtById: recordsEqual(state.threadLastOpenedAtById, opens)
      ? state.threadLastOpenedAtById
      : opens,
  };
}

export function syncThreads(
  state: UiState,
  threads: readonly SyncThreadInput[],
  hydratedEnvironmentIds?: ReadonlySet<EnvironmentId>,
): UiState {
  const retainedThreadIds = new Set(threads.map((thread) => thread.key));
  const shouldKeepThreadKey = (threadKey: string): boolean => {
    if (retainedThreadIds.has(threadKey)) {
      return true;
    }
    if (!hydratedEnvironmentIds) {
      return false;
    }
    const parsed = parseScopedThreadKey(threadKey);
    // Keep persisted UI state for remote environments whose shell snapshot has
    // not hydrated yet (e.g. offline/reconnecting at startup).
    return parsed !== null && !hydratedEnvironmentIds.has(parsed.environmentId);
  };
  const navigation = retainThreadNavigation(state, shouldKeepThreadKey);
  const nextThreadLastVisitedAtById = Object.fromEntries(
    Object.entries(state.threadLastVisitedAtById).filter(([threadId]) =>
      shouldKeepThreadKey(threadId),
    ),
  );
  const nextThreadPlanSidebarOpenById = Object.fromEntries(
    Object.entries(state.threadPlanSidebarOpenById).filter(([threadId]) =>
      shouldKeepThreadKey(threadId),
    ),
  );
  for (const thread of threads) {
    if (
      nextThreadLastVisitedAtById[thread.key] === undefined &&
      thread.seedVisitedAt !== undefined &&
      thread.seedVisitedAt.length > 0
    ) {
      nextThreadLastVisitedAtById[thread.key] = thread.seedVisitedAt;
    }
  }
  if (
    navigation.pinnedThreadKeys === state.pinnedThreadKeys &&
    navigation.threadLastOpenedAtById === state.threadLastOpenedAtById &&
    recordsEqual(state.threadLastVisitedAtById, nextThreadLastVisitedAtById) &&
    recordsEqual(state.threadPlanSidebarOpenById, nextThreadPlanSidebarOpenById)
  ) {
    return state;
  }
  return {
    ...state,
    ...navigation,
    threadLastVisitedAtById: nextThreadLastVisitedAtById,
    threadPlanSidebarOpenById: nextThreadPlanSidebarOpenById,
  };
}

function isThreadUiKeyForPrimaryEnvironment(
  threadKey: string,
  primaryEnvironmentId: EnvironmentId,
): boolean {
  const threadRef = parseScopedThreadKey(threadKey);
  return threadRef === null || threadRef.environmentId === primaryEnvironmentId;
}

export function removeThreadUiForNonPrimaryEnvironment(
  state: UiState,
  primaryEnvironmentId: EnvironmentId,
): UiState {
  const navigation = retainThreadNavigation(state, (key) =>
    isThreadUiKeyForPrimaryEnvironment(key, primaryEnvironmentId),
  );
  const threadLastVisitedAtById = Object.fromEntries(
    Object.entries(state.threadLastVisitedAtById).filter(([threadKey]) =>
      isThreadUiKeyForPrimaryEnvironment(threadKey, primaryEnvironmentId),
    ),
  );
  const threadPlanSidebarOpenById = Object.fromEntries(
    Object.entries(state.threadPlanSidebarOpenById).filter(([threadKey]) =>
      isThreadUiKeyForPrimaryEnvironment(threadKey, primaryEnvironmentId),
    ),
  );
  if (
    navigation.pinnedThreadKeys === state.pinnedThreadKeys &&
    navigation.threadLastOpenedAtById === state.threadLastOpenedAtById &&
    recordsEqual(state.threadLastVisitedAtById, threadLastVisitedAtById) &&
    recordsEqual(state.threadPlanSidebarOpenById, threadPlanSidebarOpenById)
  ) {
    return state;
  }
  return {
    ...state,
    ...navigation,
    threadLastVisitedAtById,
    threadPlanSidebarOpenById,
  };
}

export function setThreadPinned(state: UiState, key: string, pinned: boolean): UiState {
  if (
    state.pinnedThreadKeys.has(key) === pinned ||
    key.length > MAX_PERSISTED_THREAD_KEY_LENGTH ||
    !parseScopedThreadKey(key)
  )
    return state;
  const pinnedThreadKeys = new Set(state.pinnedThreadKeys);
  if (pinned) pinnedThreadKeys.add(key);
  else pinnedThreadKeys.delete(key);
  return { ...state, pinnedThreadKeys };
}

export function markThreadOpened(state: UiState, key: string, at: string): UiState {
  if (
    key.length > MAX_PERSISTED_THREAD_KEY_LENGTH ||
    !parseScopedThreadKey(key) ||
    !Number.isFinite(Date.parse(at)) ||
    Date.parse(state.threadLastOpenedAtById[key] ?? "") >= Date.parse(at)
  )
    return state;
  return { ...state, threadLastOpenedAtById: { ...state.threadLastOpenedAtById, [key]: at } };
}

export function markThreadVisited(state: UiState, threadId: string, visitedAt?: string): UiState {
  const at = visitedAt ?? new Date().toISOString();
  const visitedAtMs = Date.parse(at);
  const previousVisitedAt = state.threadLastVisitedAtById[threadId];
  const previousVisitedAtMs = previousVisitedAt ? Date.parse(previousVisitedAt) : NaN;
  if (
    Number.isFinite(previousVisitedAtMs) &&
    Number.isFinite(visitedAtMs) &&
    previousVisitedAtMs >= visitedAtMs
  ) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: {
      ...state.threadLastVisitedAtById,
      [threadId]: at,
    },
  };
}

export function clearThreadUi(state: UiState, threadId: string): UiState {
  const hasVisitedState = threadId in state.threadLastVisitedAtById;
  const hasPlanSidebarState = threadId in state.threadPlanSidebarOpenById;
  if (
    !hasVisitedState &&
    !hasPlanSidebarState &&
    !state.pinnedThreadKeys.has(threadId) &&
    !(threadId in state.threadLastOpenedAtById)
  ) {
    return state;
  }
  const nextThreadLastVisitedAtById = { ...state.threadLastVisitedAtById };
  const nextThreadPlanSidebarOpenById = { ...state.threadPlanSidebarOpenById };
  delete nextThreadLastVisitedAtById[threadId];
  delete nextThreadPlanSidebarOpenById[threadId];
  return {
    ...state,
    ...retainThreadNavigation(state, (key) => key !== threadId),
    threadLastVisitedAtById: nextThreadLastVisitedAtById,
    threadPlanSidebarOpenById: nextThreadPlanSidebarOpenById,
  };
}

export function setThreadPlanSidebarOpen(state: UiState, threadId: string, open: boolean): UiState {
  if (state.threadPlanSidebarOpenById[threadId] === open) {
    return state;
  }
  return {
    ...state,
    threadPlanSidebarOpenById: {
      ...state.threadPlanSidebarOpenById,
      [threadId]: open,
    },
  };
}

export function setComposerTabCollapsed(state: UiState, collapsed: boolean): UiState {
  if (state.composerTabCollapsed === collapsed) return state;
  return {
    ...state,
    composerTabCollapsed: collapsed,
  };
}

export function setDefaultAdvertisedEndpointKey(state: UiState, key: string | null): UiState {
  const nextKey = key && key.length > 0 ? key : null;
  if (state.defaultAdvertisedEndpointKey === nextKey) {
    return state;
  }
  return {
    ...state,
    defaultAdvertisedEndpointKey: nextKey,
  };
}

export function setNavigationSidebarOpen(state: UiState, open: boolean): UiState {
  if (state.navigationSidebarOpen === open) {
    return state;
  }
  return {
    ...state,
    navigationSidebarOpen: open,
  };
}

export function setSessionRailDocked(state: UiState, docked: boolean): UiState {
  if (state.sessionRailDocked === docked) {
    return state;
  }
  return {
    ...state,
    sessionRailDocked: docked,
  };
}

export function setChatRightPanelWidth(state: UiState, width: number | null): UiState {
  const nextWidth = normalizeChatRightPanelWidth(width);
  if ((width !== null && nextWidth === null) || state.chatRightPanelWidth === nextWidth) {
    return state;
  }
  return { ...state, chatRightPanelWidth: nextWidth };
}

export function setStandaloneChatsExpanded(state: UiState, expanded: boolean): UiState {
  if (state.standaloneChatsExpanded === expanded) {
    return state;
  }
  return {
    ...state,
    standaloneChatsExpanded: expanded,
  };
}

export function setThreadGroupExpanded(state: UiState, key: string, expanded: boolean): UiState {
  const next = updateBoundedKeyList(
    state.expandedThreadGroupKeys,
    key,
    expanded,
    MAX_EXPANDED_THREAD_GROUP_KEYS,
  );
  if (next === state.expandedThreadGroupKeys) return state;
  return {
    ...state,
    expandedThreadGroupKeys: next,
  };
}

export function setQuotaBucketCollapsed(
  state: UiState,
  bucketId: string,
  collapsed: boolean,
): UiState {
  const normalized = bucketId.trim();
  if (normalized.length === 0 || normalized.length > MAX_QUOTA_BUCKET_ID_LENGTH) {
    return state;
  }
  const next = updateBoundedKeyList(
    state.collapsedQuotaBucketIds,
    normalized,
    collapsed,
    MAX_COLLAPSED_QUOTA_BUCKET_IDS,
  );
  if (next === state.collapsedQuotaBucketIds) return state;
  return {
    ...state,
    collapsedQuotaBucketIds: next,
  };
}

export function setProjectsSectionExpanded(state: UiState, expanded: boolean): UiState {
  if (state.projectsSectionExpanded === expanded) {
    return state;
  }
  return {
    ...state,
    projectsSectionExpanded: expanded,
  };
}

export function toggleProject(state: UiState, projectId: string): UiState {
  const expanded = state.projectExpandedById[projectId] ?? true;
  return {
    ...state,
    projectExpandedById: {
      ...state.projectExpandedById,
      [projectId]: !expanded,
    },
  };
}

export function setProjectExpanded(state: UiState, projectId: string, expanded: boolean): UiState {
  if ((state.projectExpandedById[projectId] ?? true) === expanded) {
    return state;
  }
  return {
    ...state,
    projectExpandedById: {
      ...state.projectExpandedById,
      [projectId]: expanded,
    },
  };
}

export function reorderProjects(
  state: UiState,
  draggedProjectIds: readonly string[],
  targetProjectIds: readonly string[],
): UiState {
  if (draggedProjectIds.length === 0) {
    return state;
  }
  const draggedSet = new Set(draggedProjectIds);
  const targetSet = new Set(targetProjectIds);
  if (draggedProjectIds.every((id) => targetSet.has(id))) {
    return state;
  }

  const originalTargetIndex = state.projectOrder.findIndex((id) => targetSet.has(id));
  if (originalTargetIndex < 0) {
    return state;
  }

  const projectOrder = [...state.projectOrder];

  const removed: string[] = [];
  let draggedBeforeTarget = 0;
  for (let i = projectOrder.length - 1; i >= 0; i--) {
    if (draggedSet.has(projectOrder[i]!)) {
      removed.unshift(projectOrder.splice(i, 1)[0]!);
      if (i < originalTargetIndex) {
        draggedBeforeTarget++;
      }
    }
  }
  if (removed.length === 0) {
    return state;
  }

  const insertIndex = originalTargetIndex - Math.max(0, draggedBeforeTarget - 1);
  projectOrder.splice(insertIndex, 0, ...removed);
  return {
    ...state,
    projectOrder,
  };
}

interface UiStateStore extends UiState {
  syncProjects: (
    projects: readonly SyncProjectInput[],
    hydratedEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ) => void;
  syncThreads: (
    threads: readonly SyncThreadInput[],
    hydratedEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ) => void;
  removeThreadUiForNonPrimaryEnvironment: (primaryEnvironmentId: EnvironmentId) => void;
  setThreadPinned: (key: string, pinned: boolean) => void;
  markThreadOpened: (key: string) => void;
  markThreadVisited: (threadId: string, visitedAt?: string) => void;
  clearThreadUi: (threadId: string) => void;
  setThreadPlanSidebarOpen: (threadId: string, open: boolean) => void;
  setComposerTabCollapsed: (collapsed: boolean) => void;
  setDefaultAdvertisedEndpointKey: (key: string | null) => void;
  setNavigationSidebarOpen: (open: boolean) => void;
  setSessionRailDocked: (docked: boolean) => void;
  setChatRightPanelWidth: (width: number | null) => void;
  setContextWindowCollapsed: (collapsed: boolean) => void;
  setStandaloneChatsExpanded: (expanded: boolean) => void;
  setProjectsSectionExpanded: (expanded: boolean) => void;
  setThreadGroupExpanded: (key: string, expanded: boolean) => void;
  setQuotaBucketCollapsed: (bucketId: string, collapsed: boolean) => void;
  toggleProject: (projectId: string) => void;
  setProjectExpanded: (projectId: string, expanded: boolean) => void;
  reorderProjects: (
    draggedProjectIds: readonly string[],
    targetProjectIds: readonly string[],
  ) => void;
}

export const useUiStateStore = create<UiStateStore>((set) => ({
  ...readPersistedState(),
  syncProjects: (projects, hydratedEnvironmentIds) =>
    set((state) => syncProjects(state, projects, hydratedEnvironmentIds)),
  syncThreads: (threads, hydratedEnvironmentIds) =>
    set((state) => syncThreads(state, threads, hydratedEnvironmentIds)),
  removeThreadUiForNonPrimaryEnvironment: (primaryEnvironmentId) =>
    set((state) => removeThreadUiForNonPrimaryEnvironment(state, primaryEnvironmentId)),
  setThreadPinned: (key, pinned) => set((state) => setThreadPinned(state, key, pinned)),
  markThreadOpened: (key) => set((state) => markThreadOpened(state, key, new Date().toISOString())),
  markThreadVisited: (threadId, visitedAt) =>
    set((state) => markThreadVisited(state, threadId, visitedAt)),
  clearThreadUi: (threadId) => set((state) => clearThreadUi(state, threadId)),
  setThreadPlanSidebarOpen: (threadId, open) =>
    set((state) => setThreadPlanSidebarOpen(state, threadId, open)),
  setComposerTabCollapsed: (collapsed) => set((state) => setComposerTabCollapsed(state, collapsed)),
  setDefaultAdvertisedEndpointKey: (key) =>
    set((state) => setDefaultAdvertisedEndpointKey(state, key)),
  setNavigationSidebarOpen: (open) => set((state) => setNavigationSidebarOpen(state, open)),
  setSessionRailDocked: (docked) => set((state) => setSessionRailDocked(state, docked)),
  setChatRightPanelWidth: (width) => set((state) => setChatRightPanelWidth(state, width)),
  setContextWindowCollapsed: (collapsed) => set({ contextWindowCollapsed: collapsed }),
  setStandaloneChatsExpanded: (expanded) =>
    set((state) => setStandaloneChatsExpanded(state, expanded)),
  setProjectsSectionExpanded: (expanded) =>
    set((state) => setProjectsSectionExpanded(state, expanded)),
  setThreadGroupExpanded: (key, expanded) =>
    set((state) => setThreadGroupExpanded(state, key, expanded)),
  setQuotaBucketCollapsed: (bucketId, collapsed) =>
    set((state) => setQuotaBucketCollapsed(state, bucketId, collapsed)),
  toggleProject: (projectId) => set((state) => toggleProject(state, projectId)),
  setProjectExpanded: (projectId, expanded) =>
    set((state) => setProjectExpanded(state, projectId, expanded)),
  reorderProjects: (draggedProjectIds, targetProjectIds) =>
    set((state) => reorderProjects(state, draggedProjectIds, targetProjectIds)),
}));

useUiStateStore.subscribe((state) => {
  if (applyingCrossTabStorageSync) {
    return;
  }
  debouncedPersistState.maybeExecute(state);
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    debouncedPersistState.flush();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== PERSISTED_STATE_KEY || !event.newValue) {
      return;
    }
    try {
      const parsed = JSON.parse(event.newValue) as PersistedUiState;
      const incoming = hydratePersistedUiState(parsed);
      applyingCrossTabStorageSync = true;
      useUiStateStore.setState((current) => ({
        ...current,
        pinnedThreadKeys: incoming.pinnedThreadKeys,
        threadLastOpenedAtById: mergeMonotonicThreadVisits(
          current.threadLastOpenedAtById,
          incoming.threadLastOpenedAtById,
        ),
        threadLastVisitedAtById: mergeMonotonicThreadVisits(
          current.threadLastVisitedAtById,
          incoming.threadLastVisitedAtById,
        ),
        threadPlanSidebarOpenById: {
          ...current.threadPlanSidebarOpenById,
          ...incoming.threadPlanSidebarOpenById,
        },
        composerTabCollapsed: incoming.composerTabCollapsed,
        defaultAdvertisedEndpointKey: incoming.defaultAdvertisedEndpointKey,
        navigationSidebarOpen: incoming.navigationSidebarOpen,
        sessionRailDocked: incoming.sessionRailDocked,
        chatRightPanelWidth: incoming.chatRightPanelWidth,
        contextWindowCollapsed: incoming.contextWindowCollapsed,
        standaloneChatsExpanded: incoming.standaloneChatsExpanded,
        projectsSectionExpanded: incoming.projectsSectionExpanded,
        expandedThreadGroupKeys: incoming.expandedThreadGroupKeys,
        collapsedQuotaBucketIds: incoming.collapsedQuotaBucketIds,
      }));
    } catch {
      // Ignore malformed storage frames from external writers.
    } finally {
      applyingCrossTabStorageSync = false;
    }
  });
}
