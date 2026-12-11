import type { ClientPresenceKind, EnvironmentId, ThreadId } from "@cafecode/contracts";
import { useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";

import { deskGroupIds } from "../deskModel";
import { useDeskStore } from "../deskStore";
import { readEnvironmentApi } from "../environmentApi";
import { readAndroidBridge } from "../environments/android/bridge";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime/catalog";
import { useServerConfig } from "../rpc/serverState";
import { resolveThreadRouteTarget } from "../threadRoutes";

const PRESENCE_HEARTBEAT_INTERVAL_MS = 30_000;
const DESKTOP_IDLE_THRESHOLD_SECONDS = 60;

function detectClientPresenceKind(): ClientPresenceKind {
  if (typeof window !== "undefined" && window.desktopBridge) {
    return "desktop";
  }
  if (readAndroidBridge()) {
    return "mobile";
  }
  if (
    typeof navigator !== "undefined" &&
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  ) {
    return "mobile";
  }
  return "web";
}

function isDocumentCurrentlyFocused(): boolean {
  if (typeof document === "undefined") return true;
  if (document.visibilityState !== "visible") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

/**
 * Reports this device's focus, OS idle activity, and currently visible thread
 * IDs to every connected Cafe server that advertises `clientPresence`.
 *
 * Drives two server behaviors:
 * 1. Suppresses notifications when the user is actively viewing that thread.
 * 2. Feeds the server's 15-minute Desktop-inactivity clock so phones only start
 *    receiving alerts (and catch-up alerts) once Desktop has been inactive for
 *    15 minutes, and auto-clear as soon as Desktop resumes.
 */
export function ClientPresenceReporter() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryServerConfig = useServerConfig(null);
  const savedRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const desk = useDeskStore((state) => state.desk);
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });

  const capableEnvironmentIds = useMemo<readonly EnvironmentId[]>(() => {
    const ids: EnvironmentId[] = [];
    if (
      primaryEnvironmentId &&
      primaryServerConfig?.environment.capabilities?.clientPresence === true
    ) {
      ids.push(primaryEnvironmentId);
    }
    for (const [envId, entry] of Object.entries(savedRuntimeById)) {
      if (
        entry?.connectionState === "connected" &&
        entry.serverConfig?.environment.capabilities?.clientPresence === true &&
        !ids.includes(envId as EnvironmentId)
      ) {
        ids.push(envId as EnvironmentId);
      }
    }
    return ids;
  }, [primaryEnvironmentId, primaryServerConfig, savedRuntimeById]);

  const visibleThreadsByEnv = useMemo(() => {
    const map = new Map<EnvironmentId, ThreadId[]>();
    const add = (envId: EnvironmentId, threadId: ThreadId) => {
      let list = map.get(envId);
      if (!list) {
        list = [];
        map.set(envId, list);
      }
      if (!list.includes(threadId)) {
        list.push(threadId);
      }
    };
    if (desk.environmentId) {
      for (const groupId of deskGroupIds(desk.layout)) {
        const group = desk.groups[groupId];
        if (!group?.activeTabKey) continue;
        const target = desk.targets[group.activeTabKey];
        if (target?.kind === "server") {
          add(target.threadRef.environmentId, target.threadRef.threadId);
        }
      }
    }
    if (routeTarget?.kind === "server") {
      add(routeTarget.threadRef.environmentId, routeTarget.threadRef.threadId);
    }
    return map;
  }, [desk, routeTarget]);

  const visibleRef = useRef(visibleThreadsByEnv);
  visibleRef.current = visibleThreadsByEnv;
  const capableIdsRef = useRef(capableEnvironmentIds);
  capableIdsRef.current = capableEnvironmentIds;

  useEffect(() => {
    if (capableEnvironmentIds.length === 0) return;
    let disposed = false;
    const clientKind = detectClientPresenceKind();

    const reportNow = async () => {
      if (disposed) return;
      const focused = isDocumentCurrentlyFocused();
      let userActive = focused;
      if (
        focused &&
        clientKind === "desktop" &&
        typeof window !== "undefined" &&
        typeof window.desktopBridge?.getSystemIdleSeconds === "function"
      ) {
        try {
          const idleSeconds = await window.desktopBridge.getSystemIdleSeconds();
          userActive = idleSeconds < DESKTOP_IDLE_THRESHOLD_SECONDS;
        } catch {
          userActive = focused;
        }
      }
      if (disposed) return;

      for (const envId of capableIdsRef.current) {
        const envApi = readEnvironmentApi(envId);
        if (!envApi?.presence) continue;
        const visibleThreadIds = visibleRef.current.get(envId) ?? [];
        void envApi.presence
          .report({
            clientKind,
            focused,
            userActive,
            visibleThreadIds,
          })
          .catch(() => undefined);
      }
    };

    void reportNow();
    const intervalId = window.setInterval(() => {
      void reportNow();
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    const onFocusOrVisibility = () => {
      void reportNow();
    };
    window.addEventListener("focus", onFocusOrVisibility);
    window.addEventListener("blur", onFocusOrVisibility);
    document.addEventListener("visibilitychange", onFocusOrVisibility);

    return () => {
      disposed = true;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onFocusOrVisibility);
      window.removeEventListener("blur", onFocusOrVisibility);
      document.removeEventListener("visibilitychange", onFocusOrVisibility);
    };
  }, [capableEnvironmentIds, visibleThreadsByEnv]);

  return null;
}
