import { parseScopedThreadKey, scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import {
  ASTREAAI_DISPLAY_NAME,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@cafecode/contracts";
import { useLayoutEffect, useReducer } from "react";
import {
  createEmptyThreadDraft,
  queueEditBackupKey,
  revokeOrphanedDraftPreviewUrls,
  useComposerDraftStore,
} from "./composerDraftStore";
import { retireComposerOutbox } from "./composerOutbox";
import { type AppState, evictServerThreadDetail, useStore } from "./store";

export function astreaContentScope(
  provider: ServerProvider | null | undefined,
): string | undefined {
  const expiry = provider?.auth.credentialExpiry?.expiresAt;
  return provider?.driver === "axiom" &&
    provider.enabled &&
    provider.installed &&
    provider.auth.status === "authenticated" &&
    (!expiry || Date.parse(expiry) > Date.now()) &&
    provider.contentStorage === "astrea-native" &&
    provider.contentScope
    ? provider.contentScope
    : undefined;
}

// The component owns ephemeral previews, dialogs and optimistic rows. Retire
// those too, including inactive Desk panes, whenever an account loses access.
const panes = new Map<string, Set<() => void>>();
export function useAstreaViewerGeneration(environmentId: EnvironmentId, threadId: ThreadId) {
  const [revision, retire] = useReducer((previous: number) => previous + 1, 0);
  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  useLayoutEffect(() => {
    const listeners = panes.get(key) ?? new Set();
    panes.set(key, listeners);
    listeners.add(retire);
    return () => {
      listeners.delete(retire);
      if (!listeners.size) panes.delete(key);
    };
  }, [key]);
  return revision;
}

export function retireAstreaAccount(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  const retired = new Set<ThreadId>();
  const environment = useStore.getState().environmentStateById[environmentId];
  if (environment) {
    for (const threadId of environment.threadIds) {
      if (
        environment.threadShellById[threadId]?.modelSelection?.instanceId === instanceId ||
        environment.threadSessionById[threadId]?.providerInstanceId === instanceId
      )
        retired.add(threadId);
    }
  }
  useComposerDraftStore.setState((state) => {
    const drafts = { ...state.draftsByThreadKey };
    const removed = [];
    for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
      if (draft.nativeInstanceId !== instanceId) continue;
      const ref = state.draftThreadsByThreadKey[key] ?? parseScopedThreadKey(key);
      if (!ref || ref.environmentId !== environmentId) continue;
      retired.add(ref.threadId);
      const backup = queueEditBackupKey(key);
      removed.push(draft, drafts[backup]);
      drafts[key] = {
        ...createEmptyThreadDraft(),
        nativeInstanceId: instanceId,
        activeProvider: instanceId,
      };
      delete drafts[backup];
    }
    if (!removed.length) return state;
    revokeOrphanedDraftPreviewUrls(removed, drafts);
    return { draftsByThreadKey: drafts };
  });
  if (environment && retired.size) {
    useStore.setState((state) => {
      let next: AppState = state;
      for (const threadId of retired) {
        if (!environment.threadShellById[threadId]) continue;
        next = evictServerThreadDetail(next, threadId, environmentId);
      }
      const current = next.environmentStateById[environmentId]!;
      const threadShellById = { ...current.threadShellById };
      const sidebarThreadSummaryById = { ...current.sidebarThreadSummaryById };
      const threadSessionById = { ...current.threadSessionById };
      const queuedFollowUpsByThreadId = { ...current.queuedFollowUpsByThreadId };
      for (const id of retired) {
        const shell = threadShellById[id];
        if (shell) threadShellById[id] = { ...shell, title: ASTREAAI_DISPLAY_NAME, error: null };
        const session = threadSessionById[id];
        if (session?.lastError) {
          const { lastError: _, ...safe } = session;
          threadSessionById[id] = safe;
        }
        const summary = sidebarThreadSummaryById[id];
        if (summary)
          sidebarThreadSummaryById[id] = {
            ...summary,
            title: ASTREAAI_DISPLAY_NAME,
            session: threadSessionById[id] ?? null,
          };
        delete queuedFollowUpsByThreadId[id];
      }
      return {
        environmentStateById: {
          ...next.environmentStateById,
          [environmentId]: {
            ...current,
            threadShellById,
            sidebarThreadSummaryById,
            threadSessionById,
            queuedFollowUpsByThreadId,
          },
        },
      };
    });
  }
  for (const id of retired) {
    retireComposerOutbox(environmentId, id);
    panes.get(scopedThreadKey(scopeThreadRef(environmentId, id)))?.forEach((retire) => retire());
  }
  return retired;
}

/** Observe only changes in authority. Ordinary provider refreshes do not
 * reread, re-encode or resubscribe any conversation. */
export function createAstreaAccountWatcher(
  change: (
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
    available: boolean,
  ) => void,
) {
  const previous = new Map<EnvironmentId, Map<ProviderInstanceId, string | undefined>>();
  const timers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
  function update(environmentId: EnvironmentId, providers: readonly ServerProvider[]) {
    clearTimeout(timers.get(environmentId));
    timers.delete(environmentId);
    const before = previous.get(environmentId);
    const next = new Map<ProviderInstanceId, string | undefined>();
    let expiry = Infinity;
    for (const provider of providers) {
      if (provider.driver !== "axiom") continue;
      const scope = astreaContentScope(provider);
      next.set(provider.instanceId, scope);
      const deadline = provider.auth.credentialExpiry?.expiresAt;
      if (deadline && scope) expiry = Math.min(expiry, Date.parse(deadline));
    }
    // Remember removal as a suspended scope so re-adding that exact account
    // can reattach its previously mounted thread subscriptions.
    if (before) for (const id of before.keys()) if (!next.has(id)) next.set(id, undefined);
    if (next.size) previous.set(environmentId, next);
    else previous.delete(environmentId);
    if (Number.isFinite(expiry))
      timers.set(
        environmentId,
        setTimeout(
          () => update(environmentId, providers),
          Math.max(0, Math.min(expiry - Date.now(), 2_147_483_647)),
        ),
      );
    if (before)
      for (const [instanceId, scope] of before) {
        if (scope !== next.get(instanceId))
          change(environmentId, instanceId, !!next.get(instanceId));
      }
  }
  return {
    update,
    dispose: () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
      previous.clear();
    },
  };
}
