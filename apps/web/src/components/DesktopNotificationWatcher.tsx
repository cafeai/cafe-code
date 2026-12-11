import type { EnvironmentId, ServerNotificationPayload } from "@cafecode/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { getUiLocale, subscribeUiLocale, uiText } from "@cafecode/shared/i18n";
import { useParams, useRouter } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";

import { useWorkspaceSidebarThreads } from "../environments/workspaceData";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime/catalog";
import { isElectron } from "../env";
import { readAndroidBridge } from "../environments/android/bridge";
import { useSettings } from "../hooks/useSettings";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { readEnvironmentApi } from "../environmentApi";
import { useServerConfig } from "../rpc/serverState";
import { shouldNotifyScheduledTurn } from "../lib/scheduledNotification";
import {
  desktopThreadNotificationTag,
  hasNativeNotificationBridge,
  sendDesktopNotification,
} from "../lib/desktopNotifications";
import {
  buildAndroidNativePushSyncKey,
  syncAndroidNativePushSubscription,
  unregisterAndroidNativePushToken,
} from "../lib/androidNativePush";
import { isAgentCreatedChat } from "./Sidebar.logic";
import {
  getThreadNotificationKind,
  isThreadNotificationPending,
  type ThreadNotificationKind,
  type ThreadNotificationState,
} from "../lib/threadNotification";

function localizedNotificationBody(kind: ServerNotificationPayload["kind"]): string {
  const locale = getUiLocale();
  switch (kind) {
    case "user-input":
      return uiText("Waiting for your input", undefined, undefined, locale);
    case "approval":
      return uiText("Waiting for your approval", undefined, undefined, locale);
    case "completion":
      return uiText("Finished running", undefined, undefined, locale);
  }
}

async function dismissNativeOrBrowserNotification(tag: string): Promise<void> {
  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.dismissNotification === "function"
  ) {
    await window.desktopBridge.dismissNotification(tag).catch(() => undefined);
  }
  const android = readAndroidBridge();
  if (typeof android?.cancelNotification === "function") {
    await android.cancelNotification(tag).catch(() => undefined);
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) {
        const notifications = await registration.getNotifications({ tag });
        for (const notification of notifications) {
          notification.close();
        }
      }
    } catch {
      // Ignore service worker lookup errors in sandboxed/headless environments.
    }
  }
}

async function deliverDeviceNotification(input: {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
}): Promise<void> {
  if (isElectron || hasNativeNotificationBridge()) {
    await sendDesktopNotification(input);
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      new Notification(input.title, { body: input.body, tag: input.tag });
    } catch {
      // Ignore browser Notification constructor errors (e.g. mobile Chrome SW-only).
    }
  }
}

/**
 * Coordinates live notifications and cross-device notification dismissal across
 * ALL connected environments (primary + saved remotes).
 *
 * - For servers advertising `clientPresence`, subscribes to the server's
 *   `subscribeNotifications` stream (which enforces the 15-minute Desktop
 *   inactivity window, catch-up flush, and cross-device dismiss events).
 * - For older servers without `clientPresence`, retains the existing local
 *   thread-transition fallback on native Electron / Android bridges.
 * - Always respects THIS device's Tier-2 notification preferences.
 */
export function DesktopNotificationWatcher() {
  const settings = useSettings();
  const environmentId = useWorkspaceEnvironmentId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryServerConfig = useServerConfig(null);
  const savedRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const threads = useWorkspaceSidebarThreads();
  const router = useRouter();
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const activeThreadKey =
    routeTarget?.kind === "server" ? scopedThreadKey(routeTarget.threadRef) : null;
  const activeThreadKeyRef = useRef(activeThreadKey);
  activeThreadKeyRef.current = activeThreadKey;
  const preferencesRef = useRef(settings);
  preferencesRef.current = settings;
  const statesByKeyRef = useRef<Map<string, ThreadNotificationState> | null>(null);
  const pendingByKeyRef = useRef(
    new Map<
      string,
      {
        readonly kind: ThreadNotificationKind;
        readonly turnId: ThreadNotificationState["turnId"];
      }
    >(),
  );
  const activeTagsByEnvRef = useRef(new Map<EnvironmentId, Set<string>>());
  const mountedRef = useRef(true);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const pendingTapTagRef = useRef<string | null>(null);
  const [androidPushToken, setAndroidPushToken] = useState<string | null>(null);
  const [androidPushSyncNonce, setAndroidPushSyncNonce] = useState(0);
  const [uiLocale, setUiLocaleState] = useState(() => getUiLocale());
  const syncedAndroidPushKeyByEnvRef = useRef(new Map<EnvironmentId, string>());
  const lastRegisteredAndroidTokenByEnvRef = useRef(new Map<EnvironmentId, string>());
  const nativeSupported = isElectron || hasNativeNotificationBridge();

  const serverNotificationEnvIds = useMemo<readonly EnvironmentId[]>(() => {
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

  const activeWorkspaceUsesServerNotifications = useMemo(() => {
    if (!environmentId) return false;
    return serverNotificationEnvIds.includes(environmentId);
  }, [environmentId, serverNotificationEnvIds]);

  // 1. Native notification tap routing (Desktop & Android).
  useEffect(() => {
    if (!nativeSupported) return;
    const routeByTag = (tag: string): boolean => {
      const thread = threadsRef.current.find(
        (candidate) =>
          tag ===
          desktopThreadNotificationTag(scopeThreadRef(candidate.environmentId, candidate.id)),
      );
      if (!thread) return false;
      pendingTapTagRef.current = null;
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
      });
      return true;
    };
    const handleNotificationClick = (tag: string) => {
      if (!routeByTag(tag)) {
        pendingTapTagRef.current = tag;
      }
    };
    if (pendingTapTagRef.current) {
      routeByTag(pendingTapTagRef.current);
    }
    const offDesktop = window.desktopBridge?.onNotificationClick?.(handleNotificationClick);
    const android = readAndroidBridge();
    const offAndroid = android?.onNativeEvent((event) => {
      if (event.type === "notification-click") {
        handleNotificationClick(event.tag);
      }
    });
    if (android?.consumePendingNotificationTag) {
      void android
        .consumePendingNotificationTag()
        .then((tag) => {
          if (mountedRef.current && tag) {
            handleNotificationClick(tag);
          }
        })
        .catch(() => {});
    }
    return () => {
      offDesktop?.();
      offAndroid?.();
    };
  }, [nativeSupported, router, threads]);

  // 2. Server-driven multi-environment notification & dismissal stream.
  useEffect(() => {
    if (serverNotificationEnvIds.length === 0) return;
    const cleanups: Array<() => void> = [];

    for (const envId of serverNotificationEnvIds) {
      const envApi = readEnvironmentApi(envId);
      if (!envApi?.notifications) continue;
      const unsub = envApi.notifications.subscribe((event) => {
        if (event.type === "snapshot") {
          const nextSet = new Set(event.activeTags);
          const prevSet = activeTagsByEnvRef.current.get(envId) ?? new Set<string>();
          activeTagsByEnvRef.current.set(envId, nextSet);
          // Dismiss any locally displayed banners for this server that were
          // already read/resolved while disconnected.
          for (const staleTag of prevSet) {
            if (!nextSet.has(staleTag)) {
              void dismissNativeOrBrowserNotification(staleTag);
            }
          }
          const android = readAndroidBridge();
          if (typeof android?.reconcileActiveNotifications === "function") {
            const allActive = [...activeTagsByEnvRef.current.values()].flatMap((set) => [...set]);
            void android.reconcileActiveNotifications(allActive).catch(() => undefined);
          }
          return;
        }

        if (event.type === "dismiss") {
          const envTags = activeTagsByEnvRef.current.get(envId);
          for (const tag of event.tags) {
            envTags?.delete(tag);
            void dismissNativeOrBrowserNotification(tag);
          }
          return;
        }

        if (event.type === "notify") {
          const { notification } = event;
          const enabled =
            notification.kind === "completion"
              ? preferencesRef.current.notificationsEnabled
              : preferencesRef.current.userInputNotificationsEnabled;
          if (!enabled) return;

          const key = scopedThreadKey(scopeThreadRef(envId, notification.threadId));
          if (
            key === activeThreadKeyRef.current &&
            document.visibilityState === "visible" &&
            document.hasFocus()
          ) {
            return;
          }

          let envTags = activeTagsByEnvRef.current.get(envId);
          if (!envTags) {
            envTags = new Set<string>();
            activeTagsByEnvRef.current.set(envId, envTags);
          }
          envTags.add(notification.tag);

          void deliverDeviceNotification({
            title: notification.title.slice(0, 256),
            body: localizedNotificationBody(notification.kind),
            tag: notification.tag,
          });
        }
      });
      cleanups.push(unsub);
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [serverNotificationEnvIds]);

  // 2b. Android native FCM push token acquisition & multi-environment registration.
  useEffect(() => {
    const android = readAndroidBridge();
    if (typeof android?.getNativePushToken !== "function") {
      return;
    }
    let cancelled = false;
    void android
      .getNativePushToken()
      .then((token) => {
        if (cancelled) return;
        const normalized = token?.trim() ?? "";
        if (normalized.length > 0) {
          setAndroidPushToken(normalized);
        }
      })
      .catch(() => undefined);

    const offNative = android.onNativeEvent((event) => {
      if (event.type === "push-token") {
        const normalized = event.token.trim();
        if (normalized.length > 0) {
          setAndroidPushToken(normalized);
        }
      } else if (event.type === "resume" || event.type === "network-available") {
        setAndroidPushSyncNonce((value) => value + 1);
      }
    });
    const offLocale = subscribeUiLocale(() => {
      setUiLocaleState(getUiLocale());
    });

    return () => {
      cancelled = true;
      offNative();
      offLocale();
    };
  }, []);

  useEffect(() => {
    if (!androidPushToken || serverNotificationEnvIds.length === 0) {
      return;
    }
    const controller = new AbortController();

    for (const envId of serverNotificationEnvIds) {
      const syncKey = buildAndroidNativePushSyncKey({
        environmentId: envId,
        token: androidPushToken,
        notifyOnCompletion: settings.notificationsEnabled,
        notifyOnUserInput: settings.userInputNotificationsEnabled,
        uiLocale,
      });
      if (syncedAndroidPushKeyByEnvRef.current.get(envId) === syncKey) {
        continue;
      }
      const previousToken = lastRegisteredAndroidTokenByEnvRef.current.get(envId);
      const tokenRotated = previousToken !== undefined && previousToken !== androidPushToken;
      void (async () => {
        if (tokenRotated) {
          await unregisterAndroidNativePushToken({
            environmentId: envId,
            token: previousToken,
            signal: controller.signal,
          }).catch(() => undefined);
        }
        const ok = await syncAndroidNativePushSubscription({
          environmentId: envId,
          token: androidPushToken,
          notifyOnCompletion: settings.notificationsEnabled,
          notifyOnUserInput: settings.userInputNotificationsEnabled,
          uiLocale,
          signal: controller.signal,
        });
        if (ok && !controller.signal.aborted) {
          syncedAndroidPushKeyByEnvRef.current.set(envId, syncKey);
          if (settings.notificationsEnabled || settings.userInputNotificationsEnabled) {
            lastRegisteredAndroidTokenByEnvRef.current.set(envId, androidPushToken);
          } else {
            lastRegisteredAndroidTokenByEnvRef.current.delete(envId);
          }
        }
      })();
    }

    return () => {
      controller.abort();
    };
  }, [
    androidPushSyncNonce,
    androidPushToken,
    serverNotificationEnvIds,
    settings.notificationsEnabled,
    settings.userInputNotificationsEnabled,
    uiLocale,
  ]);

  // 3. Legacy fallback for older servers without `clientPresence` stream.
  useEffect(() => {
    mountedRef.current = true;
    statesByKeyRef.current = null;
    const pending = pendingByKeyRef.current;
    return () => {
      mountedRef.current = false;
      pending.clear();
    };
  }, [environmentId]);

  useEffect(() => {
    if (!nativeSupported || activeWorkspaceUsesServerNotifications) return;
    const previous = statesByKeyRef.current;
    const next = new Map<string, ThreadNotificationState>();
    for (const thread of threads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const running = thread.session?.status === "running" && thread.session.activeTurnId != null;
      const current = {
        running,
        turnId: thread.session?.activeTurnId ?? null,
        userInputPending:
          thread.hasPendingUserInput ||
          (thread.session?.provider === "gemini" &&
            (running || thread.session.status === "ready") &&
            thread.hasPendingApprovals),
      };
      next.set(key, current);
      const pending = pendingByKeyRef.current.get(key);
      if (
        pending &&
        (!isThreadNotificationPending(pending.kind, current) ||
          (pending.kind === "user-input" && pending.turnId !== current.turnId))
      ) {
        pendingByKeyRef.current.delete(key);
      }
    }
    for (const key of pendingByKeyRef.current.keys()) {
      if (!next.has(key)) pendingByKeyRef.current.delete(key);
    }
    statesByKeyRef.current = next;
    if (previous === null) return;
    if (
      !preferencesRef.current.notificationsEnabled &&
      !preferencesRef.current.userInputNotificationsEnabled
    )
      return;

    for (const thread of threads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const previousTurn = previous.get(key);
      const current = next.get(key)!;
      const kind = getThreadNotificationKind(previousTurn, current, preferencesRef.current);
      if (!kind) continue;
      if (isAgentCreatedChat(thread)) continue;
      if (
        key === activeThreadKeyRef.current &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      )
        continue;

      const turnId = kind === "user-input" ? current.turnId : previousTurn!.turnId;
      const candidate = { kind, turnId };
      pendingByKeyRef.current.set(key, candidate);
      void shouldNotifyScheduledTurn(
        readEnvironmentApi(thread.environmentId),
        thread.id,
        turnId,
      ).then((notify) => {
        if (!mountedRef.current || pendingByKeyRef.current.get(key) !== candidate) return;
        pendingByKeyRef.current.delete(key);
        const enabled =
          kind === "user-input"
            ? preferencesRef.current.userInputNotificationsEnabled
            : preferencesRef.current.notificationsEnabled;
        if (!notify || !enabled) return;
        if (
          key === activeThreadKeyRef.current &&
          document.visibilityState === "visible" &&
          document.hasFocus()
        )
          return;
        void sendDesktopNotification({
          title: thread.title.slice(0, 256),
          body:
            kind === "user-input"
              ? uiText("Waiting for your input", undefined, undefined, getUiLocale())
              : uiText("Finished running", undefined, undefined, getUiLocale()),
          tag: desktopThreadNotificationTag(scopeThreadRef(thread.environmentId, thread.id)),
        });
      });
    }
  }, [activeWorkspaceUsesServerNotifications, nativeSupported, router, threads]);

  return null;
}
