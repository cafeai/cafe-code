import type { EnvironmentId, UsageStatsGetResult, UsageStatsSnapshot } from "@cafecode/contracts";
import { useSyncExternalStore } from "react";
import { readWorkspaceEnvironmentId, useWorkspaceEnvironmentId } from "~/environments/workspace";

import { isTransportConnectionErrorMessage } from "~/rpc/transportError";

const DETAIL_REFRESH_INTERVAL_MS = 5_000;
const NOOP = () => undefined;

export type UsageStatsDetailPhase = "error" | "idle" | "loading" | "ready" | "stale";
export type UsageStatsDetailErrorCategory = "disposed" | "timeout" | "transport" | "unknown";

type Runtime = typeof import("~/environments/runtime");
type Connection = ReturnType<Runtime["getPrimaryEnvironmentConnection"]>;

/** Narrow, identity-stable live stream for the exact owner of the displayed ledger.
 * Only Settings consumes it. No client or live subscription survives the final unmount. */
export type UsageLiveSource = (listener: (event: UsageStatsSnapshot) => void) => () => void;

export interface UsageStatsDetailSnapshot {
  readonly source: UsageLiveSource | null;
  readonly data: UsageStatsGetResult | null;
  readonly phase: UsageStatsDetailPhase;
  readonly lastErrorCategory: UsageStatsDetailErrorCategory | null;
  readonly lastSuccessAt: string | null;
}

export interface UsageStatsDetailDiagnostics {
  readonly active: boolean;
  readonly consumerCount: number;
  readonly cacheAvailable: boolean;
  readonly inFlight: boolean;
  readonly attemptCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly reconnectRefreshCount: number;
  readonly lastStartedAt: string | null;
  readonly lastFinishedAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastDurationMs: number | null;
  readonly lastOutcome: "error" | "success" | null;
  readonly lastErrorCategory: UsageStatsDetailErrorCategory | null;
  readonly lastDayCount: number | null;
  readonly lastTokenBreakdownCount: number | null;
}

const EMPTY_SNAPSHOT: UsageStatsDetailSnapshot = Object.freeze({
  source: null,
  data: null,
  phase: "idle",
  lastErrorCategory: null,
  lastSuccessAt: null,
});

export function createUsageStatsDetailResource(environmentId: EnvironmentId | null) {
  let snapshot: UsageStatsDetailSnapshot = EMPTY_SNAPSHOT;
  let active = false;
  let intervalId: number | null = null;
  let unsubscribeConnectionOpened: (() => void) | null = null;
  let loadedRuntime: Runtime | undefined;
  let unsubscribeRegistry: (() => void) | null = null;
  let connection: Connection | null = null;
  let source: UsageLiveSource | null = null;
  let inFlight: object | null = null;
  let refreshAfterFlight = false;
  const listeners = new Set<() => void>();

  let diagnostics: UsageStatsDetailDiagnostics = {
    active: false,
    consumerCount: 0,
    cacheAvailable: false,
    inFlight: false,
    attemptCount: 0,
    successCount: 0,
    failureCount: 0,
    reconnectRefreshCount: 0,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastSuccessAt: null,
    lastDurationMs: null,
    lastOutcome: null,
    lastErrorCategory: null,
    lastDayCount: null,
    lastTokenBreakdownCount: null,
  };

  function visible(): boolean {
    return typeof document === "undefined" || document.visibilityState === "visible";
  }

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function updateSnapshot(next: UsageStatsDetailSnapshot): void {
    snapshot = next;
    emit();
  }

  function classifyError(error: unknown): UsageStatsDetailErrorCategory {
    const name = error instanceof Error ? error.name.toLowerCase() : "";
    const message = error instanceof Error ? error.message : String(error);
    if (name.includes("abort") || name.includes("interrupt") || message === "Transport disposed") {
      return "disposed";
    }
    if (name.includes("timeout") || message.toLowerCase().includes("timed out")) {
      return "timeout";
    }
    return isTransportConnectionErrorMessage(message) ? "transport" : "unknown";
  }

  function detachConnection(): void {
    // Invalidate before unsubscribe. A late result, error or queued reconnect
    // from a disposed client must not publish or release a replacement's slot.
    inFlight = null;
    refreshAfterFlight = false;
    connection = null;
    source = null;
    unsubscribeConnectionOpened?.();
    unsubscribeConnectionOpened = null;
    diagnostics = { ...diagnostics, inFlight: false };
    if (snapshot.source !== null) {
      updateSnapshot({ ...snapshot, source: null, phase: "stale" });
    }
  }

  function observeRegistry(runtime: Runtime, id: EnvironmentId): void {
    if (unsubscribeRegistry) return;
    // Observe registration even when a saved workspace was initially offline.
    // Reads here must never bootstrap a client or select a different workspace.
    unsubscribeRegistry = runtime.subscribeEnvironmentConnections(() => {
      const next = runtime.readEnvironmentConnection(id);
      if (!active || next === connection) return;
      detachConnection();
      if (next) {
        requestRefresh("reconnect");
      } else if (snapshot.data === null) {
        updateSnapshot({ ...snapshot, phase: "error", lastErrorCategory: "disposed" });
      }
    });
  }

  function resolveConnection(runtime: Runtime): Connection {
    // An environment ID can outlive several connections. Resolve it afresh
    // before each low-frequency poll and bind the reopen signal to that owner.
    if (environmentId) observeRegistry(runtime, environmentId);
    const current = environmentId
      ? runtime.requireEnvironmentConnection(environmentId)
      : runtime.getPrimaryEnvironmentConnection();
    if (!environmentId) observeRegistry(runtime, current.environmentId);
    if (connection !== current) {
      unsubscribeConnectionOpened?.();
      const bound: UsageLiveSource = (listener) => {
        if (source !== bound) return NOOP;
        return current.client.server.subscribeUsageStats((event) => {
          if (source === bound) listener(event);
        });
      };
      unsubscribeConnectionOpened = current.client.subscribeConnectionOpened((event) => {
        if (source === bound && event.reconnected) requestRefresh("reconnect");
      });
      connection = current;
      source = bound;
    }
    return current;
  }

  function requestRefresh(reason: "interval" | "mount" | "reconnect" | "visible"): void {
    if (!active || !visible()) return;
    if (inFlight !== null) {
      // A timer tick does not add information while an equally fresh request is
      // already pending. A reconnect is different: the in-flight request may
      // belong to an obsolete transport session, so retain one (and only one)
      // follow-up refresh. Mount and visibility signals merely join the current
      // request and must not create a sequential duplicate.
      if (reason === "reconnect") refreshAfterFlight = true;
      return;
    }

    const startedAtMs = performance.now();
    const startedAt = new Date().toISOString();
    diagnostics = {
      ...diagnostics,
      inFlight: true,
      attemptCount: diagnostics.attemptCount + 1,
      reconnectRefreshCount: diagnostics.reconnectRefreshCount + (reason === "reconnect" ? 1 : 0),
      lastStartedAt: startedAt,
    };
    const request = {};
    inFlight = request;
    if (snapshot.data === null) {
      updateSnapshot({ ...snapshot, phase: "loading", lastErrorCategory: null });
    }

    void (async () => {
      try {
        // Cache the module, never its connection lookup or a rejected import.
        const runtime = loadedRuntime ?? (await import("~/environments/runtime"));
        if (inFlight !== request) return;
        loadedRuntime = runtime;
        const current = resolveConnection(runtime);
        if (inFlight !== request) return;
        const result = await current.client.server.getUsageStats();
        if (inFlight !== request || refreshAfterFlight) return;
        const finishedAt = new Date().toISOString();
        diagnostics = {
          ...diagnostics,
          inFlight: false,
          cacheAvailable: true,
          successCount: diagnostics.successCount + 1,
          lastFinishedAt: finishedAt,
          lastSuccessAt: finishedAt,
          lastDurationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
          lastOutcome: "success",
          lastErrorCategory: null,
          lastDayCount: result.days.length,
          lastTokenBreakdownCount: result.tokenBreakdown.length,
        };
        updateSnapshot({
          source,
          data: result,
          phase: "ready",
          lastErrorCategory: null,
          lastSuccessAt: finishedAt,
        });
      } catch (error) {
        if (inFlight !== request || refreshAfterFlight) return;
        const category = classifyError(error);
        diagnostics = {
          ...diagnostics,
          inFlight: false,
          failureCount: diagnostics.failureCount + 1,
          lastFinishedAt: new Date().toISOString(),
          lastDurationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
          lastOutcome: "error",
          lastErrorCategory: category,
        };
        updateSnapshot({
          ...snapshot,
          phase: snapshot.data === null ? "error" : "stale",
          lastErrorCategory: category,
        });
      } finally {
        if (inFlight === request) {
          inFlight = null;
          diagnostics = { ...diagnostics, inFlight: false };
          const shouldRefreshAgain = refreshAfterFlight;
          refreshAfterFlight = false;
          if (shouldRefreshAgain) requestRefresh("reconnect");
        }
      }
    })();
  }

  function stopInterval(): void {
    if (intervalId === null) return;
    window.clearInterval(intervalId);
    intervalId = null;
  }

  function syncVisibility(): void {
    if (!active || !visible()) {
      stopInterval();
      return;
    }
    if (intervalId !== null) return;
    requestRefresh(snapshot.data === null ? "mount" : "visible");
    intervalId = window.setInterval(() => requestRefresh("interval"), DETAIL_REFRESH_INTERVAL_MS);
  }

  function start(): void {
    if (active || typeof window === "undefined") return;
    active = true;
    diagnostics = { ...diagnostics, active: true, consumerCount: listeners.size };
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
  }

  function stop(): void {
    if (!active) return;
    active = false;
    stopInterval();
    unsubscribeRegistry?.();
    unsubscribeRegistry = null;
    detachConnection();
    document.removeEventListener("visibilitychange", syncVisibility);
    diagnostics = { ...diagnostics, active: false, consumerCount: listeners.size };
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    diagnostics = { ...diagnostics, consumerCount: listeners.size };
    start();
    return () => {
      listeners.delete(listener);
      diagnostics = { ...diagnostics, consumerCount: listeners.size };
      if (listeners.size === 0) stop();
    };
  }

  /**
   * Payload-free diagnostic for the local desktop debug endpoint. Counts and
   * timings are safe to retain; usage rows, provider/model names, URLs, and
   * transport error messages deliberately never enter this object.
   */
  function getDiagnostics(): UsageStatsDetailDiagnostics {
    return { ...diagnostics };
  }

  /** Test-only reset. Production intentionally retains the last good detail across unmounts. */
  function reset(): void {
    listeners.clear();
    stop();
    snapshot = EMPTY_SNAPSHOT;
    diagnostics = {
      active: false,
      consumerCount: 0,
      cacheAvailable: false,
      inFlight: false,
      attemptCount: 0,
      successCount: 0,
      failureCount: 0,
      reconnectRefreshCount: 0,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSuccessAt: null,
      lastDurationMs: null,
      lastOutcome: null,
      lastErrorCategory: null,
      lastDayCount: null,
      lastTokenBreakdownCount: null,
    };
  }

  return { subscribe, getSnapshot: () => snapshot, getDiagnostics, reset };
}

const resources = new Map<string, ReturnType<typeof createUsageStatsDetailResource>>();
function getResource(environmentId: EnvironmentId | null) {
  const key = environmentId ?? "primary";
  let resource = resources.get(key);
  if (!resource) {
    resource = createUsageStatsDetailResource(environmentId);
    resources.set(key, resource);
  }
  return resource;
}

export function useUsageStatsDetail(enabled: boolean): UsageStatsDetailSnapshot {
  const environmentId = useWorkspaceEnvironmentId();
  const resource = getResource(environmentId);
  const current = useSyncExternalStore(
    enabled ? resource.subscribe : () => NOOP,
    resource.getSnapshot,
    resource.getSnapshot,
  );
  return enabled ? current : EMPTY_SNAPSHOT;
}

export function getUsageStatsDetailDiagnostics(): UsageStatsDetailDiagnostics {
  return getResource(readWorkspaceEnvironmentId()).getDiagnostics();
}
export function resetUsageStatsDetailResourceForTests(): void {
  for (const resource of resources.values()) resource.reset();
  resources.clear();
}

// Finite source-owned labels/helpers only; no received or user data.
