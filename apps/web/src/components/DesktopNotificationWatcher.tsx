import { ASTREAAI_DISPLAY_NAME } from "@cafecode/contracts";
import type {
  EnvironmentId,
  ScopedThreadRef,
  ServerNotificationPayload,
  ThreadId,
} from "@cafecode/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDeskStore } from "../deskStore";
import { getUiLocale, subscribeUiLocale, uiText } from "@cafecode/shared/i18n";
import { useParams, useRouter } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";

import { hasImmediateClientQueuedFollowUp } from "../chatPaneContext";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { deskTabKey } from "../deskModel";
import { useStore } from "../store";
import { useWorkspaceSidebarThreads } from "../environments/workspaceData";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { usePrimaryEnvironmentId } from "../environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime/catalog";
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
  parseDesktopThreadNotificationTag,
  sendDesktopNotification,
} from "../lib/desktopNotifications";
import {
  buildAndroidNativePushSyncKey,
  syncAndroidNativePushSubscription,
  unregisterAndroidNativePushToken,
} from "../lib/androidNativePush";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import { isAgentCreatedChat } from "./Sidebar.logic";
import {
  cancelOtherNotificationReveals,
  requestNotificationReveal,
} from "./sidebar/notificationReveal";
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

async function dismissNativeOrBrowserNotification(
  tag: string,
  pageNotifications: Map<string, Notification>,
): Promise<void> {
  const pageNotification = pageNotifications.get(tag);
  if (pageNotification) {
    pageNotifications.delete(tag);
    try {
      pageNotification.close();
    } catch {
      // Ignore browser Notification close errors.
    }
  }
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
  readonly pageNotifications: Map<string, Notification>;
  readonly onClick?: (tag: string) => void;
}): Promise<void> {
  if (isElectron || hasNativeNotificationBridge()) {
    await sendDesktopNotification({
      title: input.title,
      body: input.body,
      tag: input.tag,
    });
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      const notification = new Notification(input.title, {
        body: input.body,
        tag: input.tag,
      });
      const release = () => {
        if (input.pageNotifications.get(input.tag) === notification) {
          input.pageNotifications.delete(input.tag);
        }
      };
      // The browser silently replaces a shown notification with the same tag.
      // Closing the old one here would make every update alert again. Its late
      // close event is ignored because `release` checks the exact instance.
      input.pageNotifications.set(input.tag, notification);
      notification.onclose = release;
      notification.onerror = release;
      notification.onclick = () => {
        if (typeof window !== "undefined") {
          window.focus();
        }
        input.onClick?.(input.tag);
        release();
        notification.close();
      };
    } catch {
      // Ignore browser Notification constructor errors (e.g. mobile Chrome SW-only).
    }
  }
}

const PENDING_TAP_TTL_MS = 15_000;

interface PendingNotificationTap {
  readonly tag: string;
  readonly environmentId: EnvironmentId;
  readonly capturedRouteKey: string | null;
  readonly expiresAtMs: number;
}

type NotificationTagResolution =
  | { readonly status: "found"; readonly threadRef: ScopedThreadRef }
  | { readonly status: "pending"; readonly environmentId: EnvironmentId }
  | { readonly status: "invalid" | "unavailable" };

// This is a local presentation preference only. Never suppress an approval
// or a question, mark a chat read, or touch the notification subscription.
function quietCompletion(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  const focused = useDeskStore.getState().focusedThread;
  return (
    focused !== null && (focused.environmentId !== environmentId || focused.threadId !== threadId)
  );
}

function hasImmediateQueuedFollowUpForThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  const editingItemId =
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(environmentId, threadId))
      ?.queueEditingItemId ?? null;
  if (
    hasImmediateClientQueuedFollowUp(environmentId, threadId, {
      isEditing: editingItemId !== null,
    })
  ) {
    return true;
  }
  const envState = useStore.getState().environmentStateById[environmentId];
  if (!envState || envState.followUpQueuePausedByThreadId?.[threadId] === true) {
    return false;
  }
  const head = envState.queuedFollowUpsByThreadId?.[threadId]?.[0];
  return head !== undefined && head.blockedCode === null && editingItemId !== head.id;
}

// OS and background notifications can outlive the viewer session and the
// authenticated environment. A missing provider is not permission to use a title.
function notificationTitle(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: string,
  provider?: string,
) {
  const owner =
    provider ??
    useStore.getState().environmentStateById[environmentId]?.sidebarThreadSummaryById?.[threadId]
      ?.session?.provider;
  if (
    owner === "axiom" ||
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(environmentId, threadId))
      ?.nativeInstanceId
  )
    return ASTREAAI_DISPLAY_NAME;
  return owner ? title.slice(0, 256) : "Cafe Code";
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
  const activeRouteKey = routeTarget ? deskTabKey(routeTarget) : null;
  // A service-worker click loads a new document. Capture its target before
  // removing the URL marker so a Strict Mode effect replay can still reveal it.
  const [pushLaunch] = useState(() =>
    !isElectron &&
    window.location.search === "?fromNotification=1" &&
    routeTarget?.kind === "server"
      ? routeTarget.threadRef
      : null,
  );
  const pushUrlCleaned = useRef(false);
  const activeThreadKeyRef = useRef(activeThreadKey);
  activeThreadKeyRef.current = activeThreadKey;
  const activeRouteKeyRef = useRef(activeRouteKey);
  activeRouteKeyRef.current = activeRouteKey;
  const environmentIdRef = useRef(environmentId);
  environmentIdRef.current = environmentId;
  const primaryEnvironmentIdRef = useRef(primaryEnvironmentId);
  primaryEnvironmentIdRef.current = primaryEnvironmentId;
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
  const pageNotificationsByTagRef = useRef(new Map<string, Notification>());
  const isMountedRef = useRef(true);
  const legacyWatcherActiveRef = useRef(true);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const pendingTapRef = useRef<PendingNotificationTap | null>(null);
  const [androidPushToken, setAndroidPushToken] = useState<string | null>(null);
  const [androidPushSyncNonce, setAndroidPushSyncNonce] = useState(0);
  const [uiLocale, setUiLocaleState] = useState(() => getUiLocale());
  const syncedAndroidPushKeyByEnvRef = useRef(new Map<EnvironmentId, string>());
  const lastRegisteredAndroidTokenByEnvRef = useRef(new Map<EnvironmentId, string>());
  const nativeSupported = isElectron || hasNativeNotificationBridge();

  useEffect(() => {
    isMountedRef.current = true;
    if (pushLaunch) requestNotificationReveal(pushLaunch);
    const pageNotifications = pageNotificationsByTagRef.current;
    return () => {
      isMountedRef.current = false;
      pageNotifications.clear();
      cancelOtherNotificationReveals(null);
    };
  }, [pushLaunch]);

  useEffect(() => {
    if (
      routeTarget?.kind === "server" &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    ) {
      const tag = desktopThreadNotificationTag(routeTarget.threadRef);
      if (pageNotificationsByTagRef.current.has(tag)) {
        void dismissNativeOrBrowserNotification(tag, pageNotificationsByTagRef.current);
      }
    }
  }, [routeTarget]);

  useEffect(() => {
    cancelOtherNotificationReveals(activeRouteKey);
    if (
      pendingTapRef.current !== null &&
      pendingTapRef.current.capturedRouteKey !== activeRouteKey
    ) {
      pendingTapRef.current = null;
    }
  }, [activeRouteKey]);

  useEffect(() => {
    if (!pushLaunch || pushUrlCleaned.current) return;
    pushUrlCleaned.current = true;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(pushLaunch),
      replace: true,
      search: {},
    });
  }, [pushLaunch, router]);

  const resolveNotificationTagTarget = (tag: string): NotificationTagResolution => {
    const currentThread = threadsRef.current.find(
      (candidate) =>
        candidate.archivedAt == null &&
        tag === desktopThreadNotificationTag(scopeThreadRef(candidate.environmentId, candidate.id)),
    );
    if (currentThread) {
      return {
        status: "found",
        threadRef: scopeThreadRef(currentThread.environmentId, currentThread.id),
      };
    }

    const parsed = parseDesktopThreadNotificationTag(tag);
    if (!parsed) {
      return { status: "invalid" };
    }

    const envState = useStore.getState().environmentStateById[parsed.environmentId];
    const shell = envState?.threadShellById[parsed.threadId];
    const summary = envState?.sidebarThreadSummaryById[parsed.threadId];
    const notArchived =
      (shell !== undefined || summary !== undefined) &&
      (shell?.archivedAt ?? null) === null &&
      (summary?.archivedAt ?? null) === null;
    if (notArchived) {
      return {
        status: "found",
        threadRef: scopeThreadRef(parsed.environmentId, parsed.threadId),
      };
    }

    const knownEnvironment =
      parsed.environmentId === environmentIdRef.current ||
      parsed.environmentId === primaryEnvironmentIdRef.current ||
      Boolean(useSavedEnvironmentRegistryStore.getState().byId[parsed.environmentId]) ||
      envState !== undefined;
    if (knownEnvironment && !envState?.bootstrapComplete) {
      return { status: "pending", environmentId: parsed.environmentId };
    }

    return { status: "unavailable" };
  };

  const navigateToClickedThread = (threadRef: ScopedThreadRef) => {
    pendingTapRef.current = null;
    useTaskAtriumStore.getState().setOpen(false);
    useCommandPaletteStore.getState().setOpen(false);
    useCommandPaletteStore.getState().clearOpenIntent();
    requestNotificationReveal(threadRef);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleNotificationClickRef = useRef<(tag: string) => void>(() => {});
  handleNotificationClickRef.current = (tag: string) => {
    const resolution = resolveNotificationTagTarget(tag);
    if (resolution.status === "found") {
      navigateToClickedThread(resolution.threadRef);
      return;
    }
    if (resolution.status === "pending") {
      pendingTapRef.current = {
        tag,
        environmentId: resolution.environmentId,
        capturedRouteKey: activeRouteKeyRef.current,
        expiresAtMs: Date.now() + PENDING_TAP_TTL_MS,
      };
      return;
    }
    pendingTapRef.current = null;
  };

  const flushPendingTapRef = useRef<() => void>(() => {});
  flushPendingTapRef.current = () => {
    const pending = pendingTapRef.current;
    if (!pending) return;
    if (
      Date.now() > pending.expiresAtMs ||
      pending.capturedRouteKey !== activeRouteKeyRef.current
    ) {
      pendingTapRef.current = null;
      return;
    }
    const resolution = resolveNotificationTagTarget(pending.tag);
    if (resolution.status === "found") {
      navigateToClickedThread(resolution.threadRef);
      return;
    }
    if (resolution.status !== "pending") {
      pendingTapRef.current = null;
    }
  };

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
    const handleClick = (tag: string) => {
      handleNotificationClickRef.current(tag);
    };
    const offDesktop = window.desktopBridge?.onNotificationClick?.(handleClick);
    const android = readAndroidBridge();
    const offAndroid = android?.onNativeEvent((event) => {
      if (event.type === "notification-click") {
        handleClick(event.tag);
      }
    });
    if (android?.consumePendingNotificationTag) {
      void android
        .consumePendingNotificationTag()
        .then((tag) => {
          if (isMountedRef.current && tag) {
            handleClick(tag);
          }
        })
        .catch(() => {});
    }
    return () => {
      offDesktop?.();
      offAndroid?.();
    };
  }, [nativeSupported, router]);

  useEffect(() => {
    if (pendingTapRef.current) {
      flushPendingTapRef.current();
    }
  }, [threads]);

  useEffect(() => {
    return useStore.subscribe(() => {
      if (pendingTapRef.current) {
        flushPendingTapRef.current();
      }
    });
  }, []);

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
          const staleTags = new Set<string>();
          for (const staleTag of prevSet) {
            if (!nextSet.has(staleTag)) {
              staleTags.add(staleTag);
            }
          }
          for (const tag of pageNotificationsByTagRef.current.keys()) {
            if (
              !nextSet.has(tag) &&
              parseDesktopThreadNotificationTag(tag)?.environmentId === envId
            ) {
              staleTags.add(tag);
            }
          }
          for (const staleTag of staleTags) {
            void dismissNativeOrBrowserNotification(staleTag, pageNotificationsByTagRef.current);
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
            void dismissNativeOrBrowserNotification(tag, pageNotificationsByTagRef.current);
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
          if (
            notification.kind === "completion" &&
            (quietCompletion(envId, notification.threadId) ||
              hasImmediateQueuedFollowUpForThread(envId, notification.threadId))
          ) {
            return;
          }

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
            title: notificationTitle(envId, notification.threadId, notification.title),
            body: localizedNotificationBody(notification.kind),
            tag: notification.tag,
            pageNotifications: pageNotificationsByTagRef.current,
            onClick: (tag) => handleNotificationClickRef.current(tag),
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
    legacyWatcherActiveRef.current = true;
    statesByKeyRef.current = null;
    const pending = pendingByKeyRef.current;
    return () => {
      legacyWatcherActiveRef.current = false;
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
        hasQueuedFollowUp:
          thread.session?.orchestrationStatus === "starting" ||
          hasImmediateQueuedFollowUpForThread(thread.environmentId, thread.id),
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
        if (!legacyWatcherActiveRef.current || pendingByKeyRef.current.get(key) !== candidate)
          return;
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
        if (
          kind === "completion" &&
          (quietCompletion(thread.environmentId, thread.id) ||
            hasImmediateQueuedFollowUpForThread(thread.environmentId, thread.id))
        ) {
          return;
        }
        void sendDesktopNotification({
          title: notificationTitle(
            thread.environmentId,
            thread.id,
            thread.title,
            thread.session?.provider,
          ),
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
