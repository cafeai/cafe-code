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
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { getWorkspaceServerConfig, patchWorkspaceServerConfig } from "~/environments/workspaceApi";
import { applyWorkspaceStateUpdated, getServerConfig, useServerConfig } from "~/rpc/serverState";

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

export function canUseAtomicWorkspaceApi(environmentId: EnvironmentId | null | undefined): boolean {
  const config = getWorkspaceServerConfig(environmentId ?? undefined);
  if (!config?.environment.capabilities?.workspaceState) return false;
  const targetId = resolveTargetEnvironmentId(environmentId);
  if (!targetId) return false;
  return readEnvironmentApi(targetId)?.workspace !== undefined;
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
    calls.push(workspaceApi.updatePreferences(prefInput));
  }

  if (patch.hiddenSidebarProjectKeys !== undefined) {
    const prevSet = new Set(current.hiddenSidebarProjectKeys);
    const nextSet = new Set(patch.hiddenSidebarProjectKeys);
    for (const projectKey of nextSet) {
      if (!prevSet.has(projectKey)) {
        calls.push(workspaceApi.setProjectHidden({ projectKey, hidden: true }));
      }
    }
    for (const projectKey of prevSet) {
      if (!nextSet.has(projectKey)) {
        calls.push(workspaceApi.setProjectHidden({ projectKey, hidden: false }));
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
        calls.push(workspaceApi.setProjectGroupingOverride({ projectKey, mode: nextMode }));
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
          workspaceApi.toggleModelFavorite({
            provider: item.provider,
            model: item.model,
            favorite: true,
          }),
        );
      }
    }
    for (const [key, item] of prevMap) {
      if (!nextMap.has(key)) {
        calls.push(
          workspaceApi.toggleModelFavorite({
            provider: item.provider,
            model: item.model,
            favorite: false,
          }),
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
          workspaceApi.setProviderModelPreferences({
            instanceId: instanceId as WorkspaceSetProviderModelPreferencesInput["instanceId"],
            hiddenModels: nextPref?.hiddenModels ?? [],
            modelOrder: nextPref?.modelOrder ?? [],
          }),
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
        workspaceApi.setModelPricingOverride({
          modelKey,
          override: nextVal ?? null,
        }),
      );
    }
  }

  if (patch.dismissedTaskAtriumErrors !== undefined) {
    const errorKey = (d: (typeof current.dismissedTaskAtriumErrors)[number]) =>
      `${d.environmentId}\0${d.threadId}\0${d.turnId ?? ""}\0${d.observedAt}`;
    const prevSet = new Set(current.dismissedTaskAtriumErrors.map(errorKey));
    const added = patch.dismissedTaskAtriumErrors.filter((d) => !prevSet.has(errorKey(d)));
    if (added.length > 0) {
      calls.push(workspaceApi.dismissErrors({ dismissals: added }));
    }
  }

  if (patch.dismissedProviderUpdateNotificationKeys !== undefined) {
    const prevSet = new Set(current.dismissedProviderUpdateNotificationKeys);
    for (const key of patch.dismissedProviderUpdateNotificationKeys) {
      if (!prevSet.has(key)) {
        calls.push(workspaceApi.dismissProviderUpdate({ key }));
      }
    }
  }

  if (calls.length === 0) return true;

  // Apply optimistic snapshot immediately on local store.
  if (config.workspaceState) {
    const optimistic: WorkspaceStateSnapshot = {
      ...config.workspaceState,
      preferences: {
        sidebarProjectGroupingMode:
          patch.sidebarProjectGroupingMode ??
          config.workspaceState.preferences.sidebarProjectGroupingMode,
        sidebarProjectSortOrder:
          patch.sidebarProjectSortOrder ??
          config.workspaceState.preferences.sidebarProjectSortOrder,
        sidebarThreadSortOrder:
          patch.sidebarThreadSortOrder ?? config.workspaceState.preferences.sidebarThreadSortOrder,
      },
      hiddenSidebarProjectKeys:
        patch.hiddenSidebarProjectKeys ?? config.workspaceState.hiddenSidebarProjectKeys,
      sidebarProjectGroupingOverrides:
        patch.sidebarProjectGroupingOverrides ??
        config.workspaceState.sidebarProjectGroupingOverrides,
      favorites: patch.favorites ?? config.workspaceState.favorites,
      providerModelPreferences:
        patch.providerModelPreferences ?? config.workspaceState.providerModelPreferences,
      modelPricingOverrides:
        patch.modelPricingOverrides ?? config.workspaceState.modelPricingOverrides,
      dismissedTaskAtriumErrors:
        patch.dismissedTaskAtriumErrors ?? config.workspaceState.dismissedTaskAtriumErrors,
      dismissedProviderUpdateNotificationKeys:
        patch.dismissedProviderUpdateNotificationKeys ??
        config.workspaceState.dismissedProviderUpdateNotificationKeys,
    };
    applyWorkspaceStateSnapshotToStore(input.environmentId, optimistic);
  }

  void Promise.all(calls)
    .then((snapshots) => {
      const latest = snapshots.at(-1);
      if (latest) {
        applyWorkspaceStateSnapshotToStore(input.environmentId, latest);
      }
    })
    .catch((error) => {
      input.onError?.(error);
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
      if (!workspace) return null;
      const promise = fn(workspace);
      if (!promise) return null;
      const next = await promise;
      applyWorkspaceStateSnapshotToStore(environmentId, next);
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
