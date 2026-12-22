import type {
  ClientSettings,
  ClientSettingsPatch,
  EnvironmentId,
  WorkspaceDeskState,
  WorkspaceDismissErrorsInput,
  WorkspaceDismissProviderUpdateInput,
  WorkspaceSetModelPricingOverrideInput,
  WorkspaceSetProjectGroupingOverrideInput,
  WorkspaceSetProjectHiddenInput,
  WorkspaceSetProjectOrderInput,
  WorkspaceSetProviderModelPreferencesInput,
  WorkspaceStateSnapshot,
  WorkspaceToggleModelFavoriteInput,
  WorkspaceUpdateDeskInput,
  WorkspaceUpdatePreferencesInput,
} from "@cafecode/contracts";
import { useCallback, useMemo } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { readPrimaryEnvironmentDescriptor } from "~/environments/primary";
import { useSavedEnvironmentRuntimeStore } from "~/environments/runtime/catalog";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { getWorkspaceServerConfig, patchWorkspaceServerConfig } from "~/environments/workspaceApi";
import { applyWorkspaceStateUpdated, getServerConfig, useServerConfig } from "~/rpc/serverState";

interface WorkspaceOptimisticEntry {
  readonly id: number;
  readonly patch: ClientSettingsPatch;
  status: "pending" | "committed";
}

interface WorkspaceOptimisticChain {
  readonly environmentId: EnvironmentId;
  authoritativeBase: WorkspaceStateSnapshot;
  lastPublished: WorkspaceStateSnapshot;
  readonly entries: Array<WorkspaceOptimisticEntry>;
}

let nextWorkspaceOptimisticEntryId = 1;
const activeWorkspaceOptimisticChains = new Map<EnvironmentId, WorkspaceOptimisticChain>();

export function __resetWorkspaceOptimisticStateForTests(): void {
  activeWorkspaceOptimisticChains.clear();
  nextWorkspaceOptimisticEntryId = 1;
}

function readWorkspaceStateForTarget(targetId: EnvironmentId): WorkspaceStateSnapshot | null {
  const primary = getServerConfig();
  if (primary?.environment.environmentId === targetId) {
    return primary.workspaceState ?? null;
  }
  return (
    useSavedEnvironmentRuntimeStore.getState().byId[targetId]?.serverConfig?.workspaceState ?? null
  );
}

function writeWorkspaceStateForTarget(
  targetId: EnvironmentId,
  snapshot: WorkspaceStateSnapshot,
): void {
  const primary = getServerConfig();
  if (primary?.environment.environmentId === targetId) {
    applyWorkspaceStateUpdated(snapshot);
    return;
  }
  const runtime = useSavedEnvironmentRuntimeStore.getState();
  if (runtime.byId[targetId]?.serverConfig) {
    patchWorkspaceServerConfig(targetId, { workspaceState: snapshot });
  }
}

function applyWorkspacePatchToSnapshot(
  base: WorkspaceStateSnapshot,
  patch: ClientSettingsPatch,
): WorkspaceStateSnapshot {
  return {
    ...base,
    preferences: {
      sidebarProjectGroupingMode:
        patch.sidebarProjectGroupingMode ?? base.preferences.sidebarProjectGroupingMode,
      sidebarProjectSortOrder:
        patch.sidebarProjectSortOrder ?? base.preferences.sidebarProjectSortOrder,
      sidebarThreadSortOrder:
        patch.sidebarThreadSortOrder ?? base.preferences.sidebarThreadSortOrder,
    },
    hiddenSidebarProjectKeys: patch.hiddenSidebarProjectKeys ?? base.hiddenSidebarProjectKeys,
    sidebarProjectGroupingOverrides:
      patch.sidebarProjectGroupingOverrides ?? base.sidebarProjectGroupingOverrides,
    favorites: patch.favorites ?? base.favorites,
    providerModelPreferences: patch.providerModelPreferences ?? base.providerModelPreferences,
    modelPricingOverrides: patch.modelPricingOverrides ?? base.modelPricingOverrides,
    dismissedTaskAtriumErrors: patch.dismissedTaskAtriumErrors ?? base.dismissedTaskAtriumErrors,
    dismissedProviderUpdateNotificationKeys:
      patch.dismissedProviderUpdateNotificationKeys ?? base.dismissedProviderUpdateNotificationKeys,
  };
}

function computeWorkspaceChainEffectiveValue(
  chain: WorkspaceOptimisticChain,
): WorkspaceStateSnapshot {
  let value = chain.authoritativeBase;
  for (const entry of chain.entries) {
    value = applyWorkspacePatchToSnapshot(value, entry.patch);
  }
  return value;
}

function foldLeadingCommittedWorkspaceEntries(chain: WorkspaceOptimisticChain): void {
  while (chain.entries.length > 0 && chain.entries[0]?.status === "committed") {
    chain.entries.shift();
  }
}

function pickHighestRevisionSnapshot(
  snapshots: readonly WorkspaceStateSnapshot[],
): WorkspaceStateSnapshot | null {
  let best: WorkspaceStateSnapshot | null = null;
  for (const snapshot of snapshots) {
    if (best === null || snapshot.revision >= best.revision) {
      best = snapshot;
    }
  }
  return best;
}

function applyAuthoritativeSnapshotToTarget(
  targetId: EnvironmentId,
  snapshot: WorkspaceStateSnapshot,
): void {
  const activeChain = activeWorkspaceOptimisticChains.get(targetId);
  const live = readWorkspaceStateForTarget(targetId);
  if (activeChain && live === activeChain.lastPublished) {
    if (snapshot.revision >= activeChain.authoritativeBase.revision) {
      activeChain.authoritativeBase = snapshot;
      const next = computeWorkspaceChainEffectiveValue(activeChain);
      activeChain.lastPublished = next;
      writeWorkspaceStateForTarget(targetId, next);
    }
    return;
  }
  if (activeChain) {
    activeWorkspaceOptimisticChains.delete(targetId);
  }
  if (live === null || snapshot.revision > live.revision) {
    writeWorkspaceStateForTarget(targetId, snapshot);
  }
}

function invokeWorkspaceCall(
  fn: () => Promise<WorkspaceStateSnapshot>,
): Promise<WorkspaceStateSnapshot> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isPrimaryTarget(environmentId: EnvironmentId | null | undefined): boolean {
  return (
    !environmentId ||
    environmentId === readPrimaryEnvironmentDescriptor()?.environmentId ||
    environmentId === getServerConfig()?.environment.environmentId
  );
}

function resolveTargetEnvironmentId(
  environmentId: EnvironmentId | null | undefined,
): EnvironmentId | null {
  if (environmentId) return environmentId;
  return (
    readPrimaryEnvironmentDescriptor()?.environmentId ??
    getServerConfig()?.environment.environmentId ??
    null
  );
}

export function applyWorkspaceStateSnapshotToStore(
  environmentId: EnvironmentId | null | undefined,
  snapshot: WorkspaceStateSnapshot,
): void {
  if (isPrimaryTarget(environmentId)) {
    applyWorkspaceStateUpdated(snapshot);
    return;
  }
  if (environmentId) {
    patchWorkspaceServerConfig(environmentId, { workspaceState: snapshot });
  }
}

export function projectWorkspaceStateIntoClientSettings(
  clientSettings: ClientSettings,
  workspaceState: WorkspaceStateSnapshot | null | undefined,
): ClientSettings {
  if (!workspaceState) return clientSettings;
  return {
    ...clientSettings,
    sidebarProjectGroupingMode: workspaceState.preferences.sidebarProjectGroupingMode,
    sidebarProjectSortOrder: workspaceState.preferences.sidebarProjectSortOrder,
    sidebarThreadSortOrder: workspaceState.preferences.sidebarThreadSortOrder,
    hiddenSidebarProjectKeys: workspaceState.hiddenSidebarProjectKeys,
    sidebarProjectGroupingOverrides: workspaceState.sidebarProjectGroupingOverrides,
    favorites: workspaceState.favorites,
    providerModelPreferences: workspaceState.providerModelPreferences,
    modelPricingOverrides: workspaceState.modelPricingOverrides,
    dismissedTaskAtriumErrors: workspaceState.dismissedTaskAtriumErrors,
    dismissedProviderUpdateNotificationKeys: workspaceState.dismissedProviderUpdateNotificationKeys,
  };
}

/**
 * Translates a legacy bulk Tier-3B `ClientSettingsPatch` into atomic
 * `workspace.*` RPCs whenever the target server advertises `workspaceState`.
 * Returns `true` if handled via atomic workspace RPCs, `false` if caller should
 * fall back to `server.updateClientSettings` (older server or unit test stub).
 */
export function dispatchAtomicWorkspacePatch(input: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly current: ClientSettings;
  readonly patch: ClientSettingsPatch;
  readonly onError?: (error: unknown) => void;
}): boolean {
  const config = getWorkspaceServerConfig(input.environmentId ?? undefined);
  if (!config?.environment.capabilities?.workspaceState) return false;
  const targetId = resolveTargetEnvironmentId(input.environmentId);
  const workspaceApi = targetId ? readEnvironmentApi(targetId)?.workspace : undefined;
  if (!workspaceApi || !targetId) return false;

  const { current, patch } = input;
  const calls: Array<Promise<WorkspaceStateSnapshot>> = [];

  if (
    patch.sidebarProjectGroupingMode !== undefined ||
    patch.sidebarProjectSortOrder !== undefined ||
    patch.sidebarThreadSortOrder !== undefined
  ) {
    const prefInput: WorkspaceUpdatePreferencesInput = {
      patch: {
        ...(patch.sidebarProjectGroupingMode !== undefined
          ? { sidebarProjectGroupingMode: patch.sidebarProjectGroupingMode }
          : {}),
        ...(patch.sidebarProjectSortOrder !== undefined
          ? { sidebarProjectSortOrder: patch.sidebarProjectSortOrder }
          : {}),
        ...(patch.sidebarThreadSortOrder !== undefined
          ? { sidebarThreadSortOrder: patch.sidebarThreadSortOrder }
          : {}),
      },
    };
    calls.push(invokeWorkspaceCall(() => workspaceApi.updatePreferences(prefInput)));
  }

  if (patch.hiddenSidebarProjectKeys !== undefined) {
    const prevSet = new Set(current.hiddenSidebarProjectKeys);
    const nextSet = new Set(patch.hiddenSidebarProjectKeys);
    for (const projectKey of nextSet) {
      if (!prevSet.has(projectKey)) {
        calls.push(
          invokeWorkspaceCall(() => workspaceApi.setProjectHidden({ projectKey, hidden: true })),
        );
      }
    }
    for (const projectKey of prevSet) {
      if (!nextSet.has(projectKey)) {
        calls.push(
          invokeWorkspaceCall(() => workspaceApi.setProjectHidden({ projectKey, hidden: false })),
        );
      }
    }
  }

  if (patch.sidebarProjectGroupingOverrides !== undefined) {
    const prev = current.sidebarProjectGroupingOverrides;
    const next = patch.sidebarProjectGroupingOverrides;
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const projectKey of keys) {
      const prevMode = prev[projectKey] ?? null;
      const nextMode = next[projectKey] ?? null;
      if (prevMode !== nextMode) {
        calls.push(
          invokeWorkspaceCall(() =>
            workspaceApi.setProjectGroupingOverride({ projectKey, mode: nextMode }),
          ),
        );
      }
    }
  }

  if (patch.favorites !== undefined) {
    const keyOf = (item: { readonly provider: string; readonly model: string }) =>
      `${item.provider}\0${item.model}`;
    const prevMap = new Map(current.favorites.map((item) => [keyOf(item), item] as const));
    const nextMap = new Map(patch.favorites.map((item) => [keyOf(item), item] as const));
    for (const [key, item] of nextMap) {
      if (!prevMap.has(key)) {
        calls.push(
          invokeWorkspaceCall(() =>
            workspaceApi.toggleModelFavorite({
              provider: item.provider,
              model: item.model,
              favorite: true,
            }),
          ),
        );
      }
    }
    for (const [key, item] of prevMap) {
      if (!nextMap.has(key)) {
        calls.push(
          invokeWorkspaceCall(() =>
            workspaceApi.toggleModelFavorite({
              provider: item.provider,
              model: item.model,
              favorite: false,
            }),
          ),
        );
      }
    }
  }

  if (patch.providerModelPreferences !== undefined) {
    const prev = current.providerModelPreferences;
    const next = patch.providerModelPreferences;
    const instanceIds = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const instanceId of instanceIds) {
      const prevPref = prev[instanceId as keyof typeof prev];
      const nextPref = next[instanceId as keyof typeof next];
      if (JSON.stringify(prevPref) !== JSON.stringify(nextPref)) {
        calls.push(
          invokeWorkspaceCall(() =>
            workspaceApi.setProviderModelPreferences({
              instanceId: instanceId as WorkspaceSetProviderModelPreferencesInput["instanceId"],
              hiddenModels: nextPref?.hiddenModels ?? [],
              modelOrder: nextPref?.modelOrder ?? [],
            }),
          ),
        );
      }
    }
  }

  if (patch.modelPricingOverrides !== undefined) {
    const prev = current.modelPricingOverrides;
    const next = patch.modelPricingOverrides;
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const modelKey of keys) {
      const prevVal = prev[modelKey];
      const nextVal = next[modelKey];
      if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
      calls.push(
        invokeWorkspaceCall(() =>
          workspaceApi.setModelPricingOverride({
            modelKey,
            override: nextVal ?? null,
          }),
        ),
      );
    }
  }

  if (patch.dismissedTaskAtriumErrors !== undefined) {
    const errorKey = (d: (typeof current.dismissedTaskAtriumErrors)[number]) =>
      `${d.environmentId}\0${d.threadId}\0${d.turnId ?? ""}\0${d.observedAt}`;
    const prevSet = new Set(current.dismissedTaskAtriumErrors.map(errorKey));
    const added = patch.dismissedTaskAtriumErrors.filter((d) => !prevSet.has(errorKey(d)));
    if (added.length > 0) {
      calls.push(invokeWorkspaceCall(() => workspaceApi.dismissErrors({ dismissals: added })));
    }
  }

  if (patch.dismissedProviderUpdateNotificationKeys !== undefined) {
    const prevSet = new Set(current.dismissedProviderUpdateNotificationKeys);
    for (const key of patch.dismissedProviderUpdateNotificationKeys) {
      if (!prevSet.has(key)) {
        calls.push(invokeWorkspaceCall(() => workspaceApi.dismissProviderUpdate({ key })));
      }
    }
  }

  if (calls.length === 0) return true;

  // Apply optimistic snapshot immediately on local store, bound to this exact
  // target environment so later failures roll back without clobbering newer
  // authoritative snapshots, overlapping committed writes, or another server.
  let ownedChain: WorkspaceOptimisticChain | null = null;
  let ownedEntryId: number | null = null;
  const currentWorkspaceState = readWorkspaceStateForTarget(targetId);
  if (currentWorkspaceState) {
    const entryId = nextWorkspaceOptimisticEntryId++;
    const entry: WorkspaceOptimisticEntry = {
      id: entryId,
      patch,
      status: "pending",
    };
    const existingChain = activeWorkspaceOptimisticChains.get(targetId);
    if (existingChain && existingChain.lastPublished === currentWorkspaceState) {
      ownedChain = existingChain;
      ownedChain.entries.push(entry);
    } else {
      ownedChain = {
        environmentId: targetId,
        authoritativeBase: currentWorkspaceState,
        lastPublished: currentWorkspaceState,
        entries: [entry],
      };
      activeWorkspaceOptimisticChains.set(targetId, ownedChain);
    }
    ownedEntryId = entryId;
    const optimistic = computeWorkspaceChainEffectiveValue(ownedChain);
    ownedChain.lastPublished = optimistic;
    writeWorkspaceStateForTarget(targetId, optimistic);
  }

  void Promise.allSettled(calls).then((results) => {
    const fulfilledSnapshots: WorkspaceStateSnapshot[] = [];
    let hasRejection = false;
    let firstRejection: unknown = undefined;
    for (const result of results) {
      if (result.status === "fulfilled") {
        fulfilledSnapshots.push(result.value);
      } else if (!hasRejection) {
        hasRejection = true;
        firstRejection = result.reason;
      }
    }
    const bestSnapshot = pickHighestRevisionSnapshot(fulfilledSnapshots);

    const activeChain = activeWorkspaceOptimisticChains.get(targetId);
    const live = readWorkspaceStateForTarget(targetId);

    if (
      ownedChain !== null &&
      ownedEntryId !== null &&
      activeChain === ownedChain &&
      live === ownedChain.lastPublished
    ) {
      if (bestSnapshot && bestSnapshot.revision >= ownedChain.authoritativeBase.revision) {
        ownedChain.authoritativeBase = bestSnapshot;
      }
      const entryIndex = ownedChain.entries.findIndex((item) => item.id === ownedEntryId);
      if (entryIndex !== -1) {
        if (hasRejection) {
          ownedChain.entries.splice(entryIndex, 1);
        } else {
          ownedChain.entries[entryIndex]!.status = "committed";
        }
        foldLeadingCommittedWorkspaceEntries(ownedChain);
      }
      if (ownedChain.entries.length === 0) {
        activeWorkspaceOptimisticChains.delete(targetId);
        writeWorkspaceStateForTarget(targetId, ownedChain.authoritativeBase);
      } else {
        const next = computeWorkspaceChainEffectiveValue(ownedChain);
        ownedChain.lastPublished = next;
        writeWorkspaceStateForTarget(targetId, next);
      }
    } else {
      // Either no optimistic chain was started, an external authoritative
      // snapshot superseded it, or a newer chain replaced it.
      if (ownedChain !== null && activeChain === ownedChain) {
        activeWorkspaceOptimisticChains.delete(targetId);
      }
      if (bestSnapshot) {
        applyAuthoritativeSnapshotToTarget(targetId, bestSnapshot);
      }
    }

    if (hasRejection) {
      input.onError?.(firstRejection);
    }
  });

  return true;
}

export function useWorkspaceState(options?: { readonly environmentId?: EnvironmentId | null }) {
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const environmentId =
    options && "environmentId" in options ? options.environmentId : workspaceEnvironmentId;
  const serverConfig = useServerConfig(environmentId);
  const state = serverConfig?.workspaceState ?? null;
  const supported = Boolean(serverConfig?.environment.capabilities?.workspaceState);

  const runMutation = useCallback(
    async (
      fn: (
        workspace: NonNullable<ReturnType<typeof readEnvironmentApi>>["workspace"],
      ) => Promise<WorkspaceStateSnapshot> | undefined,
    ): Promise<WorkspaceStateSnapshot | null> => {
      const targetId = resolveTargetEnvironmentId(environmentId);
      const workspace = targetId ? readEnvironmentApi(targetId)?.workspace : undefined;
      if (!workspace || !targetId) return null;
      const promise = fn(workspace);
      if (!promise) return null;
      const next = await promise;
      applyAuthoritativeSnapshotToTarget(targetId, next);
      return next;
    },
    [environmentId],
  );

  return useMemo(
    () => ({
      state,
      supported,
      updatePreferences: (input: WorkspaceUpdatePreferencesInput) =>
        runMutation((w) => w?.updatePreferences(input)),
      setProjectOrder: (input: WorkspaceSetProjectOrderInput) =>
        runMutation((w) => w?.setProjectOrder(input)),
      setProjectHidden: (input: WorkspaceSetProjectHiddenInput) =>
        runMutation((w) => w?.setProjectHidden(input)),
      setProjectGroupingOverride: (input: WorkspaceSetProjectGroupingOverrideInput) =>
        runMutation((w) => w?.setProjectGroupingOverride(input)),
      toggleModelFavorite: (input: WorkspaceToggleModelFavoriteInput) =>
        runMutation((w) => w?.toggleModelFavorite(input)),
      setProviderModelPreferences: (input: WorkspaceSetProviderModelPreferencesInput) =>
        runMutation((w) => w?.setProviderModelPreferences(input)),
      setModelPricingOverride: (input: WorkspaceSetModelPricingOverrideInput) =>
        runMutation((w) => w?.setModelPricingOverride(input)),
      dismissErrors: (input: WorkspaceDismissErrorsInput) =>
        runMutation((w) => w?.dismissErrors(input)),
      dismissProviderUpdate: (input: WorkspaceDismissProviderUpdateInput) =>
        runMutation((w) => w?.dismissProviderUpdate(input)),
      updateDesk: (input: WorkspaceUpdateDeskInput) => runMutation((w) => w?.updateDesk(input)),
      desk: (state?.desk ?? null) as WorkspaceDeskState | null,
    }),
    [runMutation, state, supported],
  );
}
