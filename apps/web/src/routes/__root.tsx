import { useUiLocale, useUiPresentation } from "~/i18n";
import { resolveUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";
import { type ServerLifecycleWelcomePayload } from "@cafecode/contracts";
import { scopedProjectKey, scopeProjectRef } from "@cafecode/client-runtime";
import {
  Outlet,
  createRootRouteWithContext,
  type ErrorComponentProps,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { QueryClient, useQueryClient } from "@tanstack/react-query";

import { AmbianceLayer } from "../ambiance/AmbianceLayer";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { TaskAtriumOverlay } from "../components/atrium/TaskAtriumOverlay";
import { ThreadSecretsDialogHost } from "../components/ThreadSecretsDialog";
import { APP_DISPLAY_NAME } from "../branding";
import { ComposerOutboxProvider } from "../composerOutbox";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { usePrimaryEnvironmentId } from "../environments/primary";
import {
  readWorkspaceEnvironmentId,
  useWorkspaceEnvironmentId,
  WorkspaceEnvironmentProvider,
} from "../environments/workspace";
import { CommandPalette } from "../components/CommandPalette";
import { InitialBackendBootstrapSurface } from "../components/InitialBackendBootstrapSurface";
import { OnboardingSurface } from "../components/OnboardingSurface";
import { SplashScreen } from "../components/SplashScreen";
import { ClientPresenceReporter } from "../components/ClientPresenceReporter";
import { DesktopNotificationWatcher } from "../components/DesktopNotificationWatcher";
import { ProviderUpdateLaunchNotification } from "../components/ProviderUpdateLaunchNotification";
import {
  WebSocketConnectionCoordinator,
  WebSocketConnectionSurface,
} from "../components/WebSocketConnectionSurface";
import { Button } from "../components/ui/button";
import {
  AnchoredToastProvider,
  stackedThreadToast,
  ToastProvider,
  toastManager,
} from "../components/ui/toast";
import { TooltipProvider } from "../components/ui/tooltip";
import { resolveAndPersistPreferredEditor } from "../editorPreferences";
import { readLocalApi } from "../localApi";
import { getLocalShellCapabilities } from "../localCapabilities";
import { useSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { RenderPlugins } from "../renderPlugins/RenderPlugins";
import {
  hasNonDefaultWorkspaceDeskStructure,
  resolveDeskOpenPolicy,
  toWorkspaceDeskState,
} from "../deskModel";
import { subscribeDeskStructuralChanges, useDeskStore } from "../deskStore";
import { readEnvironmentApi } from "../environmentApi";
import { applyWorkspaceStateSnapshotToStore } from "../hooks/useWorkspaceState";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  getServerConfigUpdatedNotification,
  ServerConfigUpdatedNotification,
  startServerStateSync,
  useServerConfig,
  useServerConfigUpdatedSubscription,
  useServerWelcomeSubscription,
} from "../rpc/serverState";
import { selectAnyThreadRunning, useStore } from "../store";
import { useUiStateStore } from "../uiStateStore";
import { syncBrowserChromeTheme, useTheme } from "../hooks/useTheme";
import {
  applyAppAccentColor,
  applySidebarAccentColor,
  applySidebarStarMotion,
  applySidebarStarSpeed,
} from "../themeAccent";
import { applyInterfaceScalePercent } from "../interfaceScale";
import { applyWebAppBranding } from "../webAppBranding";
import { resolveWebAppBranding } from "@cafecode/shared/webAppBranding";
import {
  ensureEnvironmentConnectionBootstrapped,
  getPrimaryEnvironmentConnection,
  startEnvironmentConnectionService,
} from "../environments/runtime";
import { configureClientTracing } from "../observability/clientTracing";
import {
  applyCafeBackgroundAnimations,
  clearCafeBackgroundAnimations,
  startCafeDocumentVisibilitySync,
} from "../documentVisibility";
import { startCafePowerSourceSync } from "../lib/powerSource";
import { startStatusAnimationBeat } from "../lib/statusAnimationBeat";
import {
  ensurePrimaryEnvironmentReady,
  getPrimaryKnownEnvironment,
  resolveInitialServerAuthGateState,
  updatePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import {
  readActiveRelayIdFromSession,
  saveRelayTargetLabel,
  saveRelayTargetLastPath,
} from "../environments/relay/androidMetadata";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  beforeLoad: async () => {
    const [, authGateState] = await Promise.all([
      ensurePrimaryEnvironmentReady(),
      resolveInitialServerAuthGateState(),
    ]);
    return {
      authGateState,
    };
  },
  component: RootRouteWithTooltipGroup,
  errorComponent: RootRouteErrorView,
  // While the environment/auth gate resolves on first load, keep showing the
  // same logo index.html painted instead of a blank page. No minimum display
  // time: the splash must never hold back a ready app.
  pendingComponent: SplashScreen,
  pendingMinMs: 0,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

/**
 * One app-wide tooltip group: the first tooltip waits for a deliberate hover,
 * then neighbouring tooltips open instantly while the pointer moves between
 * controls (until `timeout` passes with none open). Triggers that set their
 * own `delay` keep it.
 */
function RootRouteWithTooltipGroup() {
  return (
    <TooltipProvider delay={400} closeDelay={0} timeout={400}>
      <RootRouteView />
    </TooltipProvider>
  );
}

function RootRouteView() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const { authGateState } = Route.useRouteContext();
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";
  const [shutdownOverlayVisible, setShutdownOverlayVisible] = useState(false);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      syncBrowserChromeTheme();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [pathname]);

  useEffect(() => startCafeDocumentVisibilitySync(), []);
  // Presentation only: which power source this device reports, and one shared
  // beat for every looping status indicator.
  useEffect(() => startCafePowerSourceSync(), []);
  useEffect(() => startStatusAnimationBeat(), []);

  useEffect(() => {
    if (!primaryEnvironmentAuthenticated) {
      return;
    }
    const activeRelayId = readActiveRelayIdFromSession();
    if (!activeRelayId) {
      return;
    }
    const known = getPrimaryKnownEnvironment();
    if (known?.label) {
      saveRelayTargetLabel(activeRelayId, known.label);
    }
    saveRelayTargetLastPath(activeRelayId, pathname);
  }, [pathname, primaryEnvironmentAuthenticated]);

  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") {
      return;
    }

    const unsubscribe = onMenuAction((action) => {
      if (action === "desktop-shutdown-started") {
        setShutdownOverlayVisible(true);
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, []);

  const shutdownOverlay = shutdownOverlayVisible ? <DesktopShutdownOverlay /> : null;

  if (pathname === "/pair") {
    return (
      <>
        <Outlet />
        {shutdownOverlay}
      </>
    );
  }

  if (authGateState.status !== "authenticated") {
    return (
      <>
        <Outlet />
        {shutdownOverlay}
      </>
    );
  }

  const appShell = (
    <WorkspaceEnvironmentProvider>
      <AppearanceSettingsSync />
      <WebAppBrandingSync />
      <DeskOpenPolicySync />
      <DeskServerSync />
      <RenderPlugins>
        <TaskAtriumOverlay />
        <ThreadSecretsDialogHost />
        <AmbianceLayer />
        <PowerSaveBlockerSync />
        {primaryEnvironmentAuthenticated ? <ProviderUpdateLaunchNotification /> : null}
        {primaryEnvironmentAuthenticated ? <ClientPresenceReporter /> : null}
        {primaryEnvironmentAuthenticated ? <DesktopNotificationWatcher /> : null}
        <CommandPalette>
          <AppSidebarLayout>
            <ComposerOutboxProvider>
              <Outlet />
            </ComposerOutboxProvider>
          </AppSidebarLayout>
        </CommandPalette>
      </RenderPlugins>
    </WorkspaceEnvironmentProvider>
  );

  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <LanguageSettingsSync />
        {primaryEnvironmentAuthenticated ? <AuthenticatedTracingBootstrap /> : null}
        {primaryEnvironmentAuthenticated ? <ServerStateBootstrap /> : null}
        <EnvironmentConnectionManagerBootstrap />
        {primaryEnvironmentAuthenticated ? <EventRouter /> : null}
        {primaryEnvironmentAuthenticated ? <WebSocketConnectionCoordinator /> : null}
        {primaryEnvironmentAuthenticated ? (
          <WebSocketConnectionSurface>
            <InitialBackendBootstrapSurface>
              <OnboardingSurface>{appShell}</OnboardingSurface>
            </InitialBackendBootstrapSurface>
          </WebSocketConnectionSurface>
        ) : (
          appShell
        )}
        <ConfirmDialogHost />
        {shutdownOverlay}
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

/** Primary client presentation only. Remote pane/provider settings cannot
 * change this process's language, and a locale update never remounts chats or
 * starts/stops/replays a provider turn. Native main independently observes the
 * exact same saved preference for its menus/auxiliary windows. */
function LanguageSettingsSync() {
  const preference = useSettings((settings) => settings.languagePreference, {
    environmentId: null,
  });
  const hydrated = useClientSettingsHydrated({ environmentId: null });
  useEffect(() => {
    if (!hydrated) return;
    const languages = window.desktopBridge?.systemUiLocale
      ? [window.desktopBridge.systemUiLocale]
      : navigator.languages?.length
        ? navigator.languages
        : [navigator.language];
    setUiLocale(resolveUiLocale(preference, languages));
  }, [preference, hydrated]);
  return null;
}

function DesktopShutdownOverlay() {
  const uiLocale = useUiLocale();

  return (
    <div
      aria-live="assertive"
      aria-modal="true"
      className="cafe-shutdown-overlay fixed inset-0 z-[1000] flex items-center justify-center px-6 text-foreground"
      role="dialog"
    >
      <div className="cafe-shutdown-panel relative flex min-w-0 flex-col items-center gap-5 rounded-2xl px-8 py-7 text-center shadow-2xl">
        <div aria-hidden="true" className="cafe-shutdown-spinner">
          <span />
          <span />
          <span />
        </div>
        <div className="grid gap-1">
          <div className="flex items-center justify-center gap-2 text-sm font-semibold tracking-normal">
            <span>{uiText("See ya later...", undefined, undefined, uiLocale)}</span>
            <span aria-hidden="true" className="cafe-shutdown-heart">
              {uiText("💙", undefined, undefined, uiLocale)}
            </span>
          </div>
          <div className="max-w-56 text-xs leading-5 text-muted-foreground">
            {uiText(
              "Saving your progress before Cafe Code takes a nap.",
              undefined,
              undefined,
              uiLocale,
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function RootRouteErrorView({ error, reset }: ErrorComponentProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const message = uiPresentation.errorMessage(error);
  const details = uiPresentation.errorDetails(error);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-red-500)_16%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>

      <section className="relative w-full max-w-xl rounded-2xl border border-border/80 bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {APP_DISPLAY_NAME}
        </p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
          {uiText("Something went wrong.", undefined, undefined, uiLocale)}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{message}</p>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => reset()}>
            {uiText("Try again", undefined, undefined, uiLocale)}
          </Button>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            {uiText("Reload app", undefined, undefined, uiLocale)}
          </Button>
        </div>

        <details className="group mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
          <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium text-muted-foreground">
            <span className="group-open:hidden">
              {uiText("Show error details", undefined, undefined, uiLocale)}
            </span>
            <span className="hidden group-open:inline">
              {uiText("Hide error details", undefined, undefined, uiLocale)}
            </span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs text-foreground/85">
            {details}
          </pre>
        </details>
      </section>
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return uiText("An unexpected router error occurred.");
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return uiText("No additional error details are available.");
  }
}

function ServerStateBootstrap() {
  useEffect(() => {
    if (!getPrimaryKnownEnvironment()) {
      return;
    }

    return startServerStateSync(getPrimaryEnvironmentConnection().client.server);
  }, []);

  return null;
}

function AuthenticatedTracingBootstrap() {
  useEffect(() => {
    void configureClientTracing();
  }, []);

  return null;
}

function EnvironmentConnectionManagerBootstrap() {
  const queryClient = useQueryClient();

  useEffect(() => {
    return startEnvironmentConnectionService(queryClient);
  }, [queryClient]);

  return null;
}

function PowerSaveBlockerSync() {
  const mode = useSettings((settings) => settings.powerSaveBlockerMode, { environmentId: null });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const chatsRunning = useStore((state) => selectAnyThreadRunning(state, primaryEnvironmentId));

  useEffect(() => {
    const setPowerSaveBlockerState = window.desktopBridge?.setPowerSaveBlockerState;
    if (typeof setPowerSaveBlockerState !== "function") {
      return;
    }

    void setPowerSaveBlockerState({ mode, chatsRunning }).catch((error) => {
      console.error("[POWER_SAVE_BLOCKER] failed to sync state", error);
    });
  }, [chatsRunning, mode]);

  return null;
}

/** The Desk store stays free of settings/transport imports; this mirrors the
 * selected workspace's Desk and chat-tab settings into its open policy. */
function DeskOpenPolicySync() {
  const deskEnabled = useSettings((settings) => settings.deskEnabled);
  const showDeskTabs = useSettings((settings) => settings.showDeskTabs);
  const policy = resolveDeskOpenPolicy({ deskEnabled, showDeskTabs });
  useEffect(() => {
    useDeskStore.getState().setOpenPolicy(policy);
  }, [policy]);
  return null;
}

/** Syncs structural Desk layout/tabs with servers advertising `serverDesk`
 * while keeping viewport selection, focus, previews, drafts and undo local. */
function DeskServerSync() {
  const deskEnvironmentId = useDeskStore((state) => state.desk.environmentId);
  const serverConfig = useServerConfig(deskEnvironmentId);
  const serverDeskSupported = Boolean(serverConfig?.environment.capabilities?.serverDesk);
  const remoteDesk = serverConfig?.workspaceState?.desk ?? null;
  const seededEnvironmentsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!deskEnvironmentId || !serverDeskSupported) return;
    if (remoteDesk !== null) {
      useDeskStore.getState().applyServerDesk(deskEnvironmentId, remoteDesk);
      return;
    }
    if (seededEnvironmentsRef.current.has(deskEnvironmentId)) return;
    const localDesk = useDeskStore.getState().desk;
    if (localDesk.environmentId !== deskEnvironmentId) return;
    if (!hasNonDefaultWorkspaceDeskStructure(localDesk)) return;
    const workspaceApi = readEnvironmentApi(deskEnvironmentId)?.workspace;
    if (!workspaceApi) return;
    seededEnvironmentsRef.current.add(deskEnvironmentId);
    const seed = toWorkspaceDeskState(localDesk, 0);
    void workspaceApi
      .updateDesk({ desk: seed })
      .then((snapshot) => {
        applyWorkspaceStateSnapshotToStore(deskEnvironmentId, snapshot);
        if (snapshot.desk) {
          useDeskStore.getState().applyServerDesk(deskEnvironmentId, snapshot.desk);
        }
      })
      .catch(() => {
        seededEnvironmentsRef.current.delete(deskEnvironmentId);
      });
  }, [deskEnvironmentId, remoteDesk, serverDeskSupported]);

  useEffect(() => {
    if (!deskEnvironmentId || !serverDeskSupported) return;
    return subscribeDeskStructuralChanges((changedEnvId, nextDesk) => {
      if (changedEnvId !== deskEnvironmentId) return;
      const workspaceApi = readEnvironmentApi(changedEnvId)?.workspace;
      if (!workspaceApi) return;
      const currentRevision = useDeskStore.getState().serverDeskRevision;
      const nextPayload = toWorkspaceDeskState(nextDesk, (currentRevision ?? 0) + 1);
      void workspaceApi
        .updateDesk({
          desk: nextPayload,
          ...(currentRevision !== null ? { expectedRevision: currentRevision } : {}),
        })
        .then((snapshot) => {
          applyWorkspaceStateSnapshotToStore(changedEnvId, snapshot);
          if (snapshot.desk) {
            useDeskStore.getState().applyServerDesk(changedEnvId, snapshot.desk);
          }
        })
        .catch(() => {
          void workspaceApi
            .getState()
            .then((snapshot) => {
              applyWorkspaceStateSnapshotToStore(changedEnvId, snapshot);
              if (snapshot.desk) {
                useDeskStore.getState().applyServerDesk(changedEnvId, snapshot.desk);
              }
            })
            .catch(() => undefined);
        });
    });
  }, [deskEnvironmentId, serverDeskSupported]);

  return null;
}

function WebAppBrandingSync() {
  // Only authoritative primary-origin settings may replace the server's boot
  // token. A selected remote or the settings store's initial defaults cannot.
  const settings = useServerConfig(null)?.clientSettings;
  useEffect(() => {
    if (settings) applyWebAppBranding(document, resolveWebAppBranding(settings));
  }, [settings]);
  return null;
}

function AppearanceSettingsSync() {
  const appAccentColor = useSettings((settings) => settings.appAccentColor);
  const { resolvedTheme } = useTheme();
  // Interface size belongs to this client across every selected server.
  const interfaceScalePercent = useSettings((settings) => settings.interfaceScalePercent, {
    environmentId: null,
  });
  const continueBackgroundAnimations = useSettings(
    (settings) => settings.continueBackgroundAnimations,
  );
  const sidebarStarSpeed = useSettings((settings) => settings.sidebarStarSpeed);
  const sidebarStarMotion = useSettings((settings) => settings.sidebarStarMotion);

  // Drawn a little brighter in light mode and deeper in dark mode (themeAccent.ts).
  useEffect(() => {
    applyAppAccentColor(appAccentColor, resolvedTheme);
    const frame = window.requestAnimationFrame(() => {
      syncBrowserChromeTheme();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      applyAppAccentColor(undefined, resolvedTheme);
    };
  }, [appAccentColor, resolvedTheme]);

  useEffect(() => {
    applyInterfaceScalePercent(interfaceScalePercent);
    return () => {
      applyInterfaceScalePercent(undefined);
    };
  }, [interfaceScalePercent]);

  // The sidebar's stars, glow and tint always follow the accent color.
  useEffect(() => {
    applySidebarAccentColor(appAccentColor);
    const frame = window.requestAnimationFrame(() => {
      syncBrowserChromeTheme();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      applySidebarAccentColor(undefined);
    };
  }, [appAccentColor]);

  useEffect(() => {
    applyCafeBackgroundAnimations(continueBackgroundAnimations);
    return () => {
      clearCafeBackgroundAnimations();
    };
  }, [continueBackgroundAnimations]);

  useEffect(() => {
    applySidebarStarSpeed(sidebarStarSpeed);
    return () => {
      applySidebarStarSpeed(undefined);
    };
  }, [sidebarStarSpeed]);

  useEffect(() => {
    applySidebarStarMotion(sidebarStarMotion);
    return () => {
      applySidebarStarMotion(undefined);
    };
  }, [sidebarStarMotion]);

  return null;
}

function EventRouter() {
  const uiLocale = useUiLocale();

  const setActiveEnvironmentId = useStore((store) => store.setActiveEnvironmentId);
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const seenServerConfigUpdateIdRef = useRef(getServerConfigUpdatedNotification()?.id ?? 0);
  const lastKeybindingsSuccessToastAtRef = useRef(0);
  const disposedRef = useRef(false);
  const serverConfig = useServerConfig();

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    updatePrimaryEnvironmentDescriptor(payload.environment);
    setActiveEnvironmentId(payload.environment.environmentId);
    const activeRelayId = readActiveRelayIdFromSession();
    if (activeRelayId && payload.environment.label) {
      saveRelayTargetLabel(activeRelayId, payload.environment.label);
    }
    void (async () => {
      await ensureEnvironmentConnectionBootstrapped(payload.environment.environmentId);
      if (disposedRef.current) {
        return;
      }

      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      const bootstrapEnvironmentState =
        useStore.getState().environmentStateById[payload.environment.environmentId];
      const bootstrapProject =
        bootstrapEnvironmentState?.projectById[payload.bootstrapProjectId] ?? null;
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);

      if (
        readPathname() !== "/" ||
        readWorkspaceEnvironmentId() !== payload.environment.environmentId
      ) {
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  const handleServerConfigUpdated = useEffectEvent(
    (notification: ServerConfigUpdatedNotification | null) => {
      if (!notification) return;

      const { id, payload, source } = notification;
      if (id <= seenServerConfigUpdateIdRef.current) {
        return;
      }
      seenServerConfigUpdateIdRef.current = id;
      if (
        source !== "keybindingsUpdated" ||
        readWorkspaceEnvironmentId() !== serverConfig?.environment.environmentId
      ) {
        return;
      }

      const issue = payload.issues.find((entry) => entry.kind.startsWith("keybindings."));
      if (!issue) {
        const now = Date.now();
        if (now - lastKeybindingsSuccessToastAtRef.current < 2_000) {
          return;
        }
        lastKeybindingsSuccessToastAtRef.current = now;
        toastManager.add({
          type: "success",
          title: uiText("Keybindings updated", undefined, undefined, uiLocale),
          description: uiText(
            "Keybindings configuration reloaded successfully.",
            undefined,
            undefined,
            uiLocale,
          ),
        });
        return;
      }

      const canOpenLocalEditor = getLocalShellCapabilities().canOpenLocalEditor;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: uiText("Invalid keybindings configuration", undefined, undefined, uiLocale),
          description: issue.message,
          ...(canOpenLocalEditor
            ? {
                actionVariant: "outline" as const,
                actionProps: {
                  children: uiText("Open keybindings.json", undefined, undefined, uiLocale),
                  onClick: () => {
                    const api = readLocalApi();
                    if (!api) {
                      return;
                    }

                    void Promise.resolve(serverConfig ?? api.server.getConfig())
                      .then((config) => {
                        const editor = resolveAndPersistPreferredEditor(config.availableEditors);
                        if (!editor) {
                          throw new Error("No available editors found.");
                        }
                        return api.shell.openInEditor(config.keybindingsConfigPath, editor);
                      })
                      .catch((error) => {
                        toastManager.add(
                          stackedThreadToast({
                            type: "error",
                            title: uiText(
                              "Unable to open keybindings file",
                              undefined,
                              undefined,
                              uiLocale,
                            ),
                            description:
                              error instanceof Error
                                ? error.message === "No available editors found."
                                  ? uiText(
                                      "No available editors found.",
                                      undefined,
                                      undefined,
                                      uiLocale,
                                    )
                                  : error.message
                                : uiText(
                                    "Unknown error opening file.",
                                    undefined,
                                    undefined,
                                    uiLocale,
                                  ),
                          }),
                        );
                      });
                  },
                },
              }
            : {}),
        }),
      );
    },
  );

  useEffect(() => {
    if (!serverConfig) {
      return;
    }

    updatePrimaryEnvironmentDescriptor(serverConfig.environment);
    setActiveEnvironmentId(serverConfig.environment.environmentId);
    const activeRelayId = readActiveRelayIdFromSession();
    if (activeRelayId && serverConfig.environment.label) {
      saveRelayTargetLabel(activeRelayId, serverConfig.environment.label);
    }
  }, [serverConfig, setActiveEnvironmentId]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
    };
  }, []);

  useServerWelcomeSubscription(handleWelcome);
  useServerConfigUpdatedSubscription(handleServerConfigUpdated);

  return null;
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { errorDetails, errorMessage };
