import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import {
  type ChangeEvent,
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  LogInIcon,
  MonitorIcon,
  MoonIcon,
  RefreshCwIcon,
  SunIcon,
  UploadIcon,
} from "lucide-react";

import {
  defaultInstanceIdForDriver,
  type LocalApi,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@cafecode/contracts";
import {
  DEFAULT_APP_ACCENT_COLOR,
  DEFAULT_BRAND_WORDMARK_PREFIX,
  DEFAULT_SIDEBAR_BRAND_IMAGE,
  MAX_BRAND_WORDMARK_PREFIX_LENGTH,
  type AmbianceEffect,
} from "@cafecode/contracts/settings";

import { AMBIANCE_EFFECTS } from "../ambiance/ambianceEffects";
import { APP_BASE_NAME } from "../branding";
import { prepareSidebarBrandImage, uploadSidebarBrandImage } from "../brandingImages";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMacDesktopTitlebar } from "~/hooks/useMacDesktopTitlebar";
import { useSettings, useUpdateSettings } from "~/hooks/useSettings";
import { useSidebarImage, type SidebarImageMode } from "~/hooks/useSidebarImage";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { ensureLocalApi, readLocalApi } from "~/localApi";
import { useServerConfig } from "~/rpc/serverState";
import { normalizeAccentColor } from "../themeAccent";
import { CafeCodeWordmark } from "./CafeCodeWordmark";
import { ClaudeLoginDialog } from "./settings/ClaudeLoginDialog";
import { ColorWheelPicker } from "./settings/ColorWheelPicker";
import { GeminiRemoteLoginDialog } from "./settings/GeminiRemoteLoginDialog";
import { GrokDeviceLoginDialog } from "./settings/GrokDeviceLoginDialog";
import { PROVIDER_CLIENT_DEFINITIONS } from "./settings/providerDriverMeta";
import {
  getProviderInstallStatusLabel,
  getProviderInstallStepIndex,
  INSTALL_PHASE_STEP_COUNT,
  isProviderInstallActive,
} from "./settings/providerInstallPresentation";
import {
  getProviderSummary,
  getProviderVersionLabel,
  PROVIDER_STATUS_STYLES,
} from "./settings/providerStatus";
import { RedactedSensitiveText } from "./settings/RedactedSensitiveText";
import { AccentColorSwatches } from "./settings/SidebarAppearanceSettings";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { DraftInput } from "./ui/draft-input";
import { SegmentedControl } from "./ui/segmented-control";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Spinner } from "./ui/spinner";
import { Switch } from "./ui/switch";
import { stackedThreadToast, toastManager } from "./ui/toast";

const APP_ACCENT_PICKER_FALLBACK = "#2563eb";
const THEME_CHOICES = [
  {
    value: "system",
    get label() {
      return uiText("System");
    },
  },
  {
    value: "light",
    get label() {
      return uiText("Light");
    },
  },
  {
    value: "dark",
    get label() {
      return uiText("Dark");
    },
  },
] as const;

const THEME_ICONS = {
  system: MonitorIcon,
  light: SunIcon,
  dark: MoonIcon,
} as const;

const THEME_PREVIEW_CLASS = {
  system: "bg-[linear-gradient(135deg,#f4f4f5_50%,#18181b_50%)]",
  light: "bg-zinc-100",
  dark: "bg-zinc-900",
} as const;

const CURATED_ONBOARDING_EFFECTS: ReadonlySet<AmbianceEffect> = new Set([
  "stars",
  "rain",
  "snow",
  "aurora",
  "blossom",
]);

interface ProviderSetupGuidance {
  readonly installUrl?: string;
  readonly loginCommand?: string;
}

/**
 * Per-driver docs and manual terminal login command shown as a fallback or
 * alongside in-app install and sign-in actions.
 */
function providerGuidance(driver: ProviderDriverKind): ProviderSetupGuidance | null {
  switch (driver) {
    case "codex":
      return {
        installUrl: "https://developers.openai.com/codex/cli",
        loginCommand: "codex login",
      };
    case "claudeAgent":
      return {
        installUrl: "https://code.claude.com/docs/en/quickstart",
        loginCommand: "claude auth login",
      };
    case "gemini":
      return {
        installUrl: "https://antigravity.google/docs/install?tab=cli",
        loginCommand: "agy acp --login",
      };
    case "grok":
      return {
        installUrl: "https://docs.x.ai/build/overview",
        loginCommand: "grok login",
      };
    case "opencode":
      return {
        installUrl: "https://opencode.ai/docs",
      };
    case "axiom":
      return { installUrl: "https://ai.astrea.systems/downloads" };
    default:
      return null;
  }
}

function openExternalUrl(href: string) {
  void ensureLocalApi()
    .shell.openExternal(href)
    .catch((error) => {
      console.warn("Failed to open link", error);
    });
}

function CopyCommandChip({ command }: { readonly command: string }) {
  const uiLocale = useUiLocale();
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  return (
    <button
      type="button"
      onClick={() => copyToClipboard(command, undefined)}
      aria-label={uiText("Copy command", undefined, undefined, uiLocale)}
      className="focus-ring inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border-subtle bg-muted/50 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground transition-colors duration-(--duration-fast) hover:border-border hover:text-foreground"
    >
      <span className="truncate">{command}</span>
      {isCopied ? (
        <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3 shrink-0" />
      )}
    </button>
  );
}

/** Per-item stagger delay, wired to the `cafe-onboarding-item` keyframe. */
function staggerStyle(index: number): CSSProperties {
  return { "--cafe-onboarding-index": index } as CSSProperties;
}

/**
 * Pick the snapshot to represent a driver in the onboarding list. Prefers the
 * default instance whose id matches the driver kind, then falls back to the
 * first instance the server reported for that driver.
 */
function selectProviderForDriver(
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
): ServerProvider | undefined {
  const forDriver = providers.filter((provider) => provider.driver === driver);
  return (
    forDriver.find((provider) => (provider.instanceId as string) === (driver as string)) ??
    forDriver[0]
  );
}

function hasConfiguredInstanceForDriver(
  settings: ServerSettings | undefined,
  driver: ProviderDriverKind,
): boolean {
  if (!settings) return true;
  if (Object.hasOwn(settings.providers, driver)) return true;
  return Object.values(settings.providerInstances ?? {}).some((entry) => entry.driver === driver);
}

function ProviderStatusDot({
  provider,
  unconfigured = false,
  isInstalling = false,
  hasInstallFailure = false,
}: {
  readonly provider: ServerProvider | undefined;
  readonly unconfigured?: boolean;
  readonly isInstalling?: boolean;
  readonly hasInstallFailure?: boolean;
}) {
  // On first run, an uninstalled CLI is idle rather than an error. Reserve
  // error styling for actual install failures or broken installed runtimes.
  const dotClass = isInstalling
    ? "bg-primary animate-pulse"
    : hasInstallFailure
      ? PROVIDER_STATUS_STYLES.error.dot
      : unconfigured || (provider && !provider.installed)
        ? "bg-status-idle"
        : provider
          ? PROVIDER_STATUS_STYLES[provider.status]?.dot
          : PROVIDER_STATUS_STYLES.checking.dot;
  return <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dotClass)} />;
}

function OnboardingLanguageSelect() {
  const uiLocale = useUiLocale();
  const languagePreference = useSettings((current) => current.languagePreference, {
    environmentId: null,
  });
  const { updateSettings } = useUpdateSettings({ environmentId: null });

  return (
    <Select
      value={languagePreference}
      onValueChange={(value) => {
        if (value === "system" || value === "en" || value === "ja" || value === "ko") {
          updateSettings({ languagePreference: value });
        }
      }}
    >
      <SelectTrigger
        size="sm"
        className="w-40"
        aria-label={uiText("Interface language", undefined, undefined, uiLocale)}
      >
        <SelectValue>
          {languagePreference === "system"
            ? uiText("System default", undefined, undefined, uiLocale)
            : languagePreference === "ja"
              ? uiText("日本語", undefined, "language-self-name", uiLocale)
              : languagePreference === "ko"
                ? uiText("한국어", undefined, "language-self-name", uiLocale)
                : uiText("English", undefined, "language-self-name", uiLocale)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="center" alignItemWithTrigger={false}>
        <SelectItem hideIndicator value="system">
          {uiText("System default", undefined, undefined, uiLocale)}
        </SelectItem>
        <SelectItem hideIndicator value="en">
          {uiText("English", undefined, "language-self-name", uiLocale)}
        </SelectItem>
        <SelectItem hideIndicator value="ja">
          {uiText("日本語", undefined, "language-self-name", uiLocale)}
        </SelectItem>
        <SelectItem hideIndicator value="ko">
          {uiText("한국어", undefined, "language-self-name", uiLocale)}
        </SelectItem>
      </SelectPopup>
    </Select>
  );
}

function IntroPage({
  direction,
  headingRef,
}: {
  readonly direction: "initial" | "forward" | "backward";
  readonly headingRef: React.RefObject<HTMLHeadingElement | null>;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const config = useServerConfig();
  const providers = config?.providers ?? [];

  const readyCount = providers.filter(
    (provider) => provider.enabled && provider.installed && provider.status === "ready",
  ).length;
  const installedCount = providers.filter(
    (provider) => provider.enabled && provider.installed,
  ).length;

  return (
    <div
      className="cafe-onboarding-step grid w-full max-w-md justify-items-center gap-7 text-center"
      data-direction={direction === "initial" ? undefined : direction}
    >
      <div className="grid justify-items-center gap-4">
        <img
          alt={APP_BASE_NAME}
          className="cafe-onboarding-logo size-16 object-contain"
          src="/apple-touch-icon.png"
        />
        <div className="cafe-onboarding-item grid gap-2" style={staggerStyle(1)}>
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="text-balance font-semibold text-2xl tracking-tight outline-none"
          >
            <UiMessage message={"Welcome to <slot1></slot1>"} slots={{ slot1: APP_BASE_NAME }} />
          </h1>
          <p className="text-balance text-sm text-muted-foreground leading-6">
            {uiText(
              "Run coding agents side by side on your machine.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        </div>
      </div>

      {/* Live hardware/CLI snapshot: decorative icon dock paired with the accessible count line. */}
      <div
        className="cafe-onboarding-item grid justify-items-center gap-2.5"
        style={staggerStyle(2)}
      >
        <div
          aria-hidden="true"
          className="inline-flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5"
        >
          {uiPresentation.PROVIDER_CLIENT_DEFINITIONS.map((definition) => {
            const Icon = definition.icon;
            const live = selectProviderForDriver(providers, definition.value);
            const isReady = live?.enabled && live.installed && live.status === "ready";
            const isInstalled = live?.enabled && live.installed;
            return (
              <span
                key={definition.value}
                title={definition.label}
                className={cn(
                  "relative grid size-9 place-items-center rounded-lg border transition-colors duration-(--duration-fast)",
                  isReady
                    ? "border-border-strong bg-elevated text-foreground"
                    : "border-border-subtle bg-muted text-muted-foreground",
                )}
              >
                <Icon aria-hidden="true" className="size-4" />
                {providers.length > 0 ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
                      isReady ? "bg-success" : isInstalled ? "bg-warning" : "bg-status-idle",
                    )}
                  />
                ) : null}
              </span>
            );
          })}
        </div>
        {providers.length > 0 ? (
          <p className="text-xs text-muted-foreground tabular-nums">
            {readyCount > 0
              ? uiText(
                  "{count, plural, one {# provider ready} other {# providers ready}}",
                  { count: readyCount },
                  undefined,
                  uiLocale,
                )
              : installedCount > 0
                ? uiText(
                    "{count, plural, one {# CLI detected, sign in next} other {# CLIs detected, sign in next}}",
                    { count: installedCount },
                    undefined,
                    uiLocale,
                  )
                : uiText("Install or sign in on the next step.", undefined, undefined, uiLocale)}
          </p>
        ) : null}
      </div>

      <div className="cafe-onboarding-item flex items-center gap-2.5" style={staggerStyle(3)}>
        <span className="text-xs text-muted-foreground">
          {uiText("Language", undefined, undefined, uiLocale)}
        </span>
        <OnboardingLanguageSelect />
      </div>
    </div>
  );
}

interface OnboardingDeviceLoginState {
  readonly driver: "gemini" | "grok" | "claudeAgent";
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly verificationMode?: boolean;
  readonly api: LocalApi;
}

function ProvidersPage({
  direction,
  headingRef,
}: {
  readonly direction: "initial" | "forward" | "backward";
  readonly headingRef: React.RefObject<HTMLHeadingElement | null>;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const config = useServerConfig();
  const providers = config?.providers ?? [];
  const installCapabilitiesByDriver = config?.providerInstallCapabilities;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [installingDrivers, setInstallingDrivers] = useState<ReadonlySet<ProviderDriverKind>>(
    () => new Set(),
  );
  const installingDriversRef = useRef(new Set<ProviderDriverKind>());
  const [loggingInInstanceIds, setLoggingInInstanceIds] = useState<ReadonlySet<ProviderInstanceId>>(
    () => new Set(),
  );
  const loggingInInstanceIdsRef = useRef(new Set<ProviderInstanceId>());
  const [deviceLogin, setDeviceLogin] = useState<OnboardingDeviceLoginState | null>(null);

  const refresh = useCallback(() => {
    setIsRefreshing(true);
    ensureLocalApi()
      .server.refreshProviders()
      .catch((error) => {
        console.warn("Failed to refresh providers", error);
      })
      .finally(() => {
        setIsRefreshing(false);
      });
  }, []);

  const installProvider = useCallback(
    async (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId | undefined;
      readonly displayName: string;
    }) => {
      if (installingDriversRef.current.has(input.driver)) return;
      installingDriversRef.current.add(input.driver);
      setInstallingDrivers(new Set(installingDriversRef.current));

      try {
        await ensureLocalApi().server.installProvider({
          provider: input.driver,
          ...(input.instanceId ? { instanceId: input.instanceId } : {}),
        });
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText(
              "Could not install {value0}",
              { value0: input.displayName },
              undefined,
              uiLocale,
            ),
            description: uiText(
              "Automatic installation could not be started.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      } finally {
        installingDriversRef.current.delete(input.driver);
        setInstallingDrivers(new Set(installingDriversRef.current));
      }
    },
    [uiLocale],
  );

  const startLogin = useCallback(
    async (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly displayName: string;
      readonly verificationMode?: boolean;
      readonly useClaudeDialog?: boolean;
    }) => {
      if (input.driver === "gemini") {
        setDeviceLogin({
          driver: "gemini",
          instanceId: input.instanceId,
          displayName: input.displayName,
          ...(input.verificationMode ? { verificationMode: true } : {}),
          api: ensureLocalApi(),
        });
        return;
      }
      if (input.driver === "grok") {
        setDeviceLogin({
          driver: "grok",
          instanceId: input.instanceId,
          displayName: input.displayName,
          api: ensureLocalApi(),
        });
        return;
      }
      if (input.driver === "claudeAgent" && input.useClaudeDialog) {
        setDeviceLogin({
          driver: "claudeAgent",
          instanceId: input.instanceId,
          displayName: input.displayName,
          api: ensureLocalApi(),
        });
        return;
      }

      if (loggingInInstanceIdsRef.current.has(input.instanceId)) return;
      loggingInInstanceIdsRef.current.add(input.instanceId);
      setLoggingInInstanceIds(new Set(loggingInInstanceIdsRef.current));

      try {
        const result = await ensureLocalApi().server.loginProvider({
          instanceId: input.instanceId,
        });
        toastManager.add({
          type: "success",
          title:
            result.outcome === "authenticated"
              ? uiText("{value0} is signed in", { value0: input.displayName }, undefined, uiLocale)
              : uiText("{value0} login opened", { value0: input.displayName }, undefined, uiLocale),
          description:
            result.outcome === "authenticated"
              ? uiText("Provider status has been refreshed.", undefined, undefined, uiLocale)
              : input.driver === "codex" ||
                  input.driver === "claudeAgent" ||
                  input.driver === "axiom"
                ? uiText(
                    "Complete sign-in in your browser. Provider status refreshes automatically when sign-in succeeds.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Complete the login in the window that opened, then refresh status.",
                    undefined,
                    undefined,
                    uiLocale,
                  ),
        });
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText(
              "Could not open {value0} login",
              { value0: input.displayName },
              undefined,
              uiLocale,
            ),
            description:
              error instanceof Error
                ? error.message
                : uiText(
                    "The provider login command could not be started.",
                    undefined,
                    undefined,
                    uiLocale,
                  ),
          }),
        );
      } finally {
        loggingInInstanceIdsRef.current.delete(input.instanceId);
        setLoggingInInstanceIds(new Set(loggingInInstanceIdsRef.current));
      }
    },
    [uiLocale],
  );

  return (
    <div
      className="cafe-onboarding-step grid w-full max-w-2xl gap-5"
      data-direction={direction === "initial" ? undefined : direction}
    >
      <div
        className="cafe-onboarding-item flex items-start justify-between gap-4"
        style={staggerStyle(0)}
      >
        <div className="grid gap-1">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="font-semibold text-2xl tracking-tight outline-none"
          >
            {uiText("Connect a provider", undefined, undefined, uiLocale)}
          </h1>
          <p className="text-sm text-muted-foreground">
            {uiText(
              "Install a CLI or sign in to one you already have.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        </div>
        <Button
          className="shrink-0"
          disabled={isRefreshing}
          onClick={refresh}
          size="sm"
          variant="outline"
        >
          {isRefreshing ? (
            <Spinner aria-hidden="true" className="size-4" />
          ) : (
            <RefreshCwIcon aria-hidden="true" className="size-4" />
          )}
          {uiText("Refresh", undefined, undefined, uiLocale)}
        </Button>
      </div>

      <ul
        className="cafe-onboarding-item divide-y divide-border-subtle overflow-hidden rounded-2xl border border-border bg-card text-card-foreground"
        style={staggerStyle(1)}
      >
        {uiPresentation.PROVIDER_CLIENT_DEFINITIONS.map((definition) => {
          const provider = selectProviderForDriver(providers, definition.value);
          const isUnconfigured =
            providers.length > 0 &&
            provider === undefined &&
            !hasConfiguredInstanceForDriver(config?.settings, definition.value);
          const summary = isUnconfigured
            ? {
                headline: uiText("Not set up", undefined, undefined, uiLocale),
                detail: null,
              }
            : uiPresentation.getProviderSummary(provider);
          const Icon = definition.icon;
          const versionLabel = getProviderVersionLabel(provider?.version);
          const guidance = providerGuidance(definition.value);
          const installState = provider?.installState;
          const isInstalling =
            installingDrivers.has(definition.value) || isProviderInstallActive(provider);
          const hasInstallFailure = installState?.status === "failed" && !provider?.installed;
          const installStepIndex = getProviderInstallStepIndex(installState);
          const isChecking = !isUnconfigured && provider === undefined;
          const canInstall =
            !isChecking &&
            !provider?.installed &&
            (provider?.installCapabilities?.canInstall ??
              installCapabilitiesByDriver?.[definition.value]?.canInstall ??
              false);
          const isReady = Boolean(provider?.installed && provider.status === "ready");
          const isAuthenticated = Boolean(
            provider?.installed && provider.auth.status === "authenticated",
          );
          const authEmail = provider?.auth.email?.trim() || null;
          const hasAstreaAccess = definition.value !== "axiom" || provider?.enabled !== false;
          const canLogIn = Boolean(
            hasAstreaAccess &&
            (definition.value !== "axiom" || provider?.auth.status === "unauthenticated") &&
            provider?.installed &&
            !isAuthenticated &&
            (provider.authActions?.login === true ||
              definition.value === "gemini" ||
              definition.value === "grok"),
          );
          const hasRowAction = Boolean(
            isInstalling ||
            isReady ||
            isAuthenticated ||
            (canLogIn && provider) ||
            canInstall ||
            (hasAstreaAccess && !isChecking && !provider?.installed && guidance?.installUrl),
          );
          const instanceId = provider?.instanceId ?? defaultInstanceIdForDriver(definition.value);
          const isLoggingIn = loggingInInstanceIds.has(instanceId);

          return (
            <li
              key={definition.value}
              className="flex flex-col gap-3 px-4 py-3.5 transition-colors duration-(--duration-fast) sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg border border-border-subtle bg-muted">
                  <Icon aria-hidden="true" className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h2
                      className="font-semibold text-ui"
                      title={versionLabel ? `${definition.label} ${versionLabel}` : undefined}
                    >
                      {definition.label}
                    </h2>
                    {provider?.installed && provider.runtimeSource === "managed" ? (
                      <Badge variant="outline" size="sm">
                        {uiText("Managed", undefined, undefined, uiLocale)}
                      </Badge>
                    ) : null}
                  </div>

                  {isInstalling ? (
                    <div className="mt-1 grid gap-1.5">
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <ProviderStatusDot provider={provider} isInstalling />
                        <span>{getProviderInstallStatusLabel(installState, uiLocale)}</span>
                      </span>
                      <div className="flex max-w-xs items-center gap-1" aria-hidden="true">
                        {Array.from({ length: INSTALL_PHASE_STEP_COUNT }, (_, idx) => (
                          <span
                            key={idx}
                            className={cn(
                              "h-1 flex-1 rounded-full transition-colors duration-(--duration-base)",
                              idx < installStepIndex ? "bg-primary" : "bg-muted",
                            )}
                          />
                        ))}
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <ProviderStatusDot
                            provider={provider}
                            unconfigured={isUnconfigured}
                            hasInstallFailure={hasInstallFailure}
                          />
                          <span>{summary.headline}</span>
                        </span>
                        {isAuthenticated && authEmail ? (
                          <RedactedSensitiveText
                            ariaLabel={uiText(
                              "Toggle account email visibility",
                              undefined,
                              undefined,
                              uiLocale,
                            )}
                            hideTooltip={uiText(
                              "Click to hide email",
                              undefined,
                              undefined,
                              uiLocale,
                            )}
                            revealTooltip={uiText(
                              "Click to reveal email",
                              undefined,
                              undefined,
                              uiLocale,
                            )}
                            value={authEmail}
                            className="text-muted-foreground"
                          />
                        ) : null}
                      </div>

                      {hasInstallFailure ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                          <span className="text-destructive-foreground">
                            {getProviderInstallStatusLabel(installState, uiLocale)}
                          </span>
                          {guidance?.installUrl ? (
                            <button
                              type="button"
                              onClick={() => openExternalUrl(guidance.installUrl!)}
                              className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium text-primary hover:underline"
                            >
                              {uiText("Install manually", undefined, undefined, uiLocale)}
                              <ExternalLinkIcon aria-hidden="true" className="size-3" />
                            </button>
                          ) : null}
                        </div>
                      ) : summary.detail && !hasRowAction ? (
                        <p className="mt-1 text-xs text-muted-foreground leading-5">
                          {summary.detail}
                        </p>
                      ) : null}

                      {provider?.installed && !isAuthenticated ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          {!canLogIn && guidance?.loginCommand ? (
                            <CopyCommandChip command={guidance.loginCommand} />
                          ) : null}
                          {definition.value === "claudeAgent" &&
                          provider.authActions?.deviceCodeLogin ? (
                            <button
                              type="button"
                              onClick={() =>
                                void startLogin({
                                  driver: definition.value,
                                  instanceId,
                                  displayName: provider.displayName ?? definition.label,
                                  useClaudeDialog: true,
                                })
                              }
                              className="focus-ring cursor-pointer rounded-sm text-2xs font-medium text-primary hover:underline"
                            >
                              {uiText("Console, SSO, or code", undefined, undefined, uiLocale)}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2 pl-12 sm:pl-0">
                {isInstalling ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                    <Spinner aria-hidden="true" className="size-3.5" />
                    <span>
                      {installStepIndex}/{INSTALL_PHASE_STEP_COUNT}
                    </span>
                  </span>
                ) : isReady || isAuthenticated ? (
                  <span
                    aria-label={uiText("Ready", undefined, undefined, uiLocale)}
                    className="grid size-6 place-items-center rounded-full bg-success/12 text-success"
                  >
                    <CheckIcon aria-hidden="true" className="size-3.5" />
                  </span>
                ) : canLogIn && provider ? (
                  <Button
                    size="xs"
                    variant="default"
                    className="h-7 gap-1.5 px-2.5"
                    disabled={isLoggingIn}
                    onClick={() =>
                      void startLogin({
                        driver: definition.value,
                        instanceId,
                        displayName: provider.displayName ?? definition.label,
                        ...(provider.authActions?.verificationRequired
                          ? { verificationMode: true }
                          : {}),
                      })
                    }
                  >
                    {isLoggingIn ? (
                      <Spinner aria-hidden="true" className="size-3.5" />
                    ) : (
                      <LogInIcon aria-hidden="true" className="size-3.5" />
                    )}
                    {provider.authActions?.verificationRequired
                      ? uiText("Verify account", undefined, undefined, uiLocale)
                      : uiText("Log in", undefined, undefined, uiLocale)}
                  </Button>
                ) : canInstall ? (
                  <Button
                    size="xs"
                    variant="outline"
                    className="h-7 gap-1.5 px-2.5"
                    onClick={() =>
                      void installProvider({
                        driver: definition.value,
                        instanceId: provider?.instanceId,
                        displayName: provider?.displayName ?? definition.label,
                      })
                    }
                  >
                    <DownloadIcon aria-hidden="true" className="size-3.5" />
                    {installState?.status === "failed"
                      ? uiText("Retry install", undefined, undefined, uiLocale)
                      : uiText("Install", undefined, undefined, uiLocale)}
                  </Button>
                ) : hasAstreaAccess &&
                  !isChecking &&
                  !provider?.installed &&
                  guidance?.installUrl ? (
                  <Button
                    size="xs"
                    variant="outline"
                    className="h-7 gap-1.5 px-2.5"
                    render={
                      <a
                        href={guidance.installUrl}
                        rel="noreferrer"
                        target="_blank"
                        onClick={(event) => {
                          event.preventDefault();
                          openExternalUrl(event.currentTarget.href);
                        }}
                      />
                    }
                  >
                    {uiText("Install guide", undefined, undefined, uiLocale)}
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      {deviceLogin?.driver === "gemini" ? (
        <GeminiRemoteLoginDialog
          api={deviceLogin.api}
          instanceId={deviceLogin.instanceId}
          displayName={deviceLogin.displayName}
          verificationMode={deviceLogin.verificationMode}
          onClose={() => setDeviceLogin(null)}
        />
      ) : null}
      {deviceLogin?.driver === "grok" ? (
        <GrokDeviceLoginDialog
          api={deviceLogin.api}
          instanceId={deviceLogin.instanceId}
          displayName={deviceLogin.displayName}
          onClose={() => setDeviceLogin(null)}
        />
      ) : null}
      {deviceLogin?.driver === "claudeAgent" ? (
        <ClaudeLoginDialog
          api={deviceLogin.api}
          instanceId={deviceLogin.instanceId}
          displayName={deviceLogin.displayName}
          onClose={() => setDeviceLogin(null)}
        />
      ) : null}
    </div>
  );
}

/** Miniature theme preview tile matching Appearance settings. */
function ThemePreviewTile({
  value,
  label,
  selected,
  onSelect,
}: {
  readonly value: "system" | "light" | "dark";
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const Icon = THEME_ICONS[value];
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "focus-ring group grid cursor-pointer overflow-hidden rounded-xl border text-left transition-colors duration-(--duration-fast)",
        selected
          ? "border-primary ring-2 ring-primary/25"
          : "border-border hover:border-border-strong",
      )}
    >
      <span aria-hidden="true" className={cn("flex h-12 gap-1.5 p-2", THEME_PREVIEW_CLASS[value])}>
        <span className="w-1/4 rounded-sm bg-zinc-500/25" />
        <span className="flex flex-1 flex-col gap-1">
          <span className="h-1.5 w-2/3 rounded-sm bg-zinc-500/35" />
          <span className="h-1.5 w-1/2 rounded-sm bg-zinc-500/25" />
          <span className="mt-auto h-2.5 rounded-sm bg-primary/75" />
        </span>
      </span>
      <span className="flex items-center gap-1.5 border-t border-border-subtle bg-card px-2.5 py-1.5 text-xs font-medium text-foreground">
        <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
}

/**
 * Live miniature preview of the app shell. Updates immediately as the user
 * edits code name, theme, accent color, sidebar image, or background effect.
 */
const PREVIEW_SAMPLE = {
  activeThread: "api-auth",
  secondThread: "ui-polish",
  thirdThread: "release-ci",
  branch: "main",
  testSummary: "+ 4 passed (180ms)",
} as const;

function OnboardingWorkspacePreview({
  brandPrefix,
  sidebarImage,
  ambianceEnabled,
  ambianceEffect,
  accentColor,
  showMacDots,
}: {
  readonly brandPrefix: string;
  readonly sidebarImage: ReturnType<typeof useSidebarImage>;
  readonly ambianceEnabled: boolean;
  readonly ambianceEffect: AmbianceEffect;
  readonly accentColor: string | undefined;
  readonly showMacDots: boolean;
}) {
  const uiLocale = useUiLocale();
  const activeEffect = AMBIANCE_EFFECTS.find((entry) => entry.effect === ambianceEffect);

  return (
    <div
      aria-hidden="true"
      className="relative flex overflow-hidden rounded-2xl border border-border bg-background lg:h-full lg:min-h-88"
    >
      {/* Miniature sidebar */}
      <div className="relative flex w-32 shrink-0 flex-col border-r border-border-subtle bg-sunken p-3">
        {showMacDots ? (
          <div className="mb-2.5 flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-border-strong" />
            <span className="size-2 rounded-full bg-border-strong" />
            <span className="size-2 rounded-full bg-border-strong" />
          </div>
        ) : null}
        <div className="min-w-0">
          <CafeCodeWordmark
            prefix={brandPrefix}
            className="truncate text-xs font-semibold text-foreground"
          />
        </div>
        <div className="mt-3 grid gap-1 text-2xs">
          <div className="flex items-center gap-1.5 rounded-md bg-primary/14 px-2 py-1 font-medium text-foreground">
            <span className="size-1.5 shrink-0 rounded-full bg-primary" />
            <span className="truncate">{PREVIEW_SAMPLE.activeThread}</span>
          </div>
          <div className="truncate rounded-md px-2 py-1 text-muted-foreground">
            {PREVIEW_SAMPLE.secondThread}
          </div>
          <div className="hidden truncate rounded-md px-2 py-1 text-muted-foreground lg:block">
            {PREVIEW_SAMPLE.thirdThread}
          </div>
        </div>

        {sidebarImage.mode !== "off" ? (
          <div className="mt-auto pt-3">
            <img
              alt=""
              className="h-16 w-full rounded-lg border border-border-subtle object-cover lg:h-24"
              draggable={false}
              sizes={sidebarImage.sizes}
              src={sidebarImage.src}
              srcSet={sidebarImage.srcSet}
            />
          </div>
        ) : null}
      </div>

      {/* Miniature chat canvas */}
      <div className="relative flex min-h-44 min-w-0 flex-1 flex-col overflow-hidden bg-background p-3.5">
        {ambianceEnabled && activeEffect ? (
          <div
            className={cn(
              "cafe-ambiance-preview cafe-ambiance-preview-overlay pointer-events-none opacity-55",
              activeEffect.previewClass,
            )}
            style={
              accentColor ? ({ "--cafe-ambiance-accent": accentColor } as CSSProperties) : undefined
            }
          />
        ) : null}

        <div className="relative z-10 flex items-center justify-between border-b border-border-subtle pb-2 text-2xs">
          <span className="truncate font-medium text-foreground">
            {PREVIEW_SAMPLE.activeThread}
          </span>
          <span className="rounded-full border border-border-subtle bg-card/80 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground">
            {PREVIEW_SAMPLE.branch}
          </span>
        </div>

        <div className="relative z-10 mt-3 grid gap-2.5 text-2xs">
          <div className="ml-auto max-w-[82%] rounded-xl bg-muted px-2.5 py-1.5 text-foreground">
            {uiText("Add token refresh tests", undefined, undefined, uiLocale)}
          </div>
          <div className="max-w-[90%] space-y-1 text-muted-foreground">
            <p className="leading-4">
              {uiText("Added coverage for expired grants.", undefined, undefined, uiLocale)}
            </p>
            <div className="rounded-md border border-border-subtle bg-card/85 px-2 py-1 font-mono text-[9px] text-foreground">
              {PREVIEW_SAMPLE.testSummary}
            </div>
          </div>
        </div>

        <div className="relative z-10 mt-auto pt-3">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card/90 px-2.5 py-1.5">
            <span className="truncate text-2xs text-muted-foreground">
              {uiText("Ask anything…", undefined, undefined, uiLocale)}
            </span>
            <span className="grid size-5 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground">
              <ArrowRightIcon aria-hidden="true" className="size-3" />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function CustomizeControlRow({
  title,
  control,
  children,
}: {
  readonly title: string;
  readonly control: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="grid gap-2.5 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="font-medium text-ui text-foreground">{title}</span>
        <div className="flex min-w-0 items-center gap-2">{control}</div>
      </div>
      {children}
    </div>
  );
}

/**
 * "Make it yours" pairs a live workspace preview with grouped appearance and
 * workspace controls so every change shows its effect immediately.
 */
function CustomizePage({
  direction,
  headingRef,
  showMacDots,
}: {
  readonly direction: "initial" | "forward" | "backward";
  readonly headingRef: React.RefObject<HTMLHeadingElement | null>;
  readonly showMacDots: boolean;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const environmentId = useWorkspaceEnvironmentId();
  const { theme, setTheme } = useTheme();
  const brandWordmarkPrefix = useSettings((current) => current.brandWordmarkPrefix);
  const appAccentColor = useSettings((current) => current.appAccentColor);
  const themeAccentColor = useSettings((current) => current.themeAccentColor);
  const sidebarBrandImage = useSettings((current) => current.sidebarBrandImage);
  const ambianceEnabled = useSettings((current) => current.ambianceEnabled);
  const ambianceEffect = useSettings((current) => current.ambianceEffect);
  const addProjectBaseDirectory = useSettings((current) => current.addProjectBaseDirectory);
  const { updateSettings } = useUpdateSettings();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageUploading, setImageUploading] = useState(false);
  const [prefixDraft, setPrefixDraft] = useState<{
    readonly saved: string;
    readonly value: string;
  } | null>(null);

  const previewPrefix =
    prefixDraft && prefixDraft.saved === brandWordmarkPrefix
      ? prefixDraft.value
      : brandWordmarkPrefix;
  const brandPrefix = previewPrefix.trim() || DEFAULT_BRAND_WORDMARK_PREFIX;
  const usesDefaultImage = sidebarBrandImage === DEFAULT_SIDEBAR_BRAND_IMAGE;
  const sidebarImage = useSidebarImage();
  const canBrowseFolders = typeof window !== "undefined" && Boolean(window.desktopBridge);

  const previewAccent = useMemo(
    () =>
      normalizeAccentColor(appAccentColor) ?? normalizeAccentColor(themeAccentColor) ?? undefined,
    [appAccentColor, themeAccentColor],
  );

  const curatedEffects = useMemo(
    () => AMBIANCE_EFFECTS.filter((tile) => CURATED_ONBOARDING_EFFECTS.has(tile.effect)),
    [],
  );

  const setSidebarMode = useCallback(
    (next: SidebarImageMode) => {
      if (next === "off") {
        updateSettings({ showSidebarMascot: false });
        return;
      }
      updateSettings({ showSidebarMascot: true, sidebarImageSource: next });
      if (next === "custom" && sidebarBrandImage === null) {
        fileInputRef.current?.click();
      }
    },
    [sidebarBrandImage, updateSettings],
  );

  const handleImageChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (!file) return;
      setImageError(null);
      setImageUploading(true);
      try {
        const prepared = await prepareSidebarBrandImage(file, uiLocale);
        const uploaded = await uploadSidebarBrandImage(prepared, environmentId);
        updateSettings({
          sidebarBrandImage: uploaded,
          sidebarBrandImageDataUrl: "",
          showSidebarMascot: true,
          sidebarImageSource: "custom",
        });
      } catch (error) {
        setImageError(
          error instanceof Error
            ? error.message
            : uiText("Could not upload that image.", undefined, undefined, uiLocale),
        );
      } finally {
        setImageUploading(false);
      }
    },
    [environmentId, updateSettings, uiLocale],
  );

  const browseProjectFolder = useCallback(async () => {
    const api = readLocalApi();
    if (!api) return;
    try {
      const selected = await api.dialogs.pickFolder({
        initialPath: addProjectBaseDirectory || null,
      });
      if (selected) updateSettings({ addProjectBaseDirectory: selected });
    } catch {
      toastManager.add({
        type: "error",
        title: uiText("Could not open the folder picker", undefined, undefined, uiLocale),
      });
    }
  }, [addProjectBaseDirectory, uiLocale, updateSettings]);

  return (
    <div
      className="cafe-onboarding-step grid w-full max-w-[52rem] gap-5"
      data-direction={direction === "initial" ? undefined : direction}
    >
      <div className="cafe-onboarding-item grid gap-1" style={staggerStyle(0)}>
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="font-semibold text-2xl tracking-tight outline-none"
        >
          {uiText("Make it yours", undefined, undefined, uiLocale)}
        </h1>
      </div>

      <div
        className="cafe-onboarding-item grid gap-5 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]"
        style={staggerStyle(1)}
      >
        <div className="sticky top-0 z-20 lg:static">
          <OnboardingWorkspacePreview
            brandPrefix={brandPrefix}
            sidebarImage={sidebarImage}
            ambianceEnabled={ambianceEnabled}
            ambianceEffect={ambianceEffect}
            accentColor={previewAccent}
            showMacDots={showMacDots}
          />
        </div>

        <div className="divide-y divide-border-subtle overflow-hidden rounded-2xl border border-border bg-card">
          <div className="grid gap-2.5 px-4 py-3.5">
            <span className="font-medium text-ui text-foreground">
              {uiText("Theme", undefined, undefined, uiLocale)}
            </span>
            <div
              className="grid grid-cols-3 gap-2"
              role="group"
              aria-label={uiText("Theme", undefined, undefined, uiLocale)}
            >
              {uiPresentation.THEME_CHOICES.map((choice) => (
                <ThemePreviewTile
                  key={choice.value}
                  value={choice.value}
                  label={choice.label}
                  selected={theme === choice.value}
                  onSelect={() => setTheme(choice.value)}
                />
              ))}
            </div>
          </div>

          <CustomizeControlRow
            title={uiText("Accent color", undefined, undefined, uiLocale)}
            control={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  aria-label={uiText("Default accent color", undefined, undefined, uiLocale)}
                  aria-pressed={appAccentColor === DEFAULT_APP_ACCENT_COLOR}
                  className={cn(
                    "size-4.5 cursor-pointer rounded-full ring-1 ring-border ring-inset outline-offset-2",
                    appAccentColor === DEFAULT_APP_ACCENT_COLOR
                      ? "outline-2 outline-foreground"
                      : "outline-hidden",
                    "focus-visible:outline-2 focus-visible:outline-ring",
                  )}
                  style={{ backgroundColor: APP_ACCENT_PICKER_FALLBACK }}
                  onClick={() => updateSettings({ appAccentColor: DEFAULT_APP_ACCENT_COLOR })}
                />
                <AccentColorSwatches />
                <ColorWheelPicker
                  ariaLabel={uiText("App accent color", undefined, undefined, uiLocale)}
                  defaultPickerColor={APP_ACCENT_PICKER_FALLBACK}
                  emptyValue={DEFAULT_APP_ACCENT_COLOR}
                  onCommit={(value) => updateSettings({ appAccentColor: value })}
                  value={appAccentColor}
                />
              </div>
            }
          />

          <CustomizeControlRow
            title={uiText("App name", undefined, undefined, uiLocale)}
            control={
              <div className="flex items-center gap-1.5">
                <DraftInput
                  aria-label={uiText("Branding name", undefined, undefined, uiLocale)}
                  className="w-28"
                  maxLength={MAX_BRAND_WORDMARK_PREFIX_LENGTH}
                  placeholder={DEFAULT_BRAND_WORDMARK_PREFIX}
                  value={brandWordmarkPrefix}
                  onInput={(event) =>
                    setPrefixDraft({
                      saved: brandWordmarkPrefix,
                      value: event.currentTarget.value,
                    })
                  }
                  onCommit={(value) => {
                    setPrefixDraft(null);
                    updateSettings({
                      brandWordmarkPrefix: value.trim().slice(0, MAX_BRAND_WORDMARK_PREFIX_LENGTH),
                    });
                  }}
                />
                <span className="text-xs font-medium text-muted-foreground">
                  {uiText(" Code", undefined, undefined, uiLocale).trim()}
                </span>
              </div>
            }
          />

          <CustomizeControlRow
            title={uiText("Sidebar image", undefined, undefined, uiLocale)}
            control={
              <SegmentedControl<SidebarImageMode>
                aria-label={uiText("Sidebar image", undefined, undefined, uiLocale)}
                value={sidebarImage.mode}
                onValueChange={setSidebarMode}
                options={[
                  { value: "off", label: uiText("Off", undefined, undefined, uiLocale) },
                  { value: "match", label: uiText("Match color", undefined, undefined, uiLocale) },
                  { value: "custom", label: uiText("Custom", undefined, undefined, uiLocale) },
                ]}
              />
            }
          >
            {sidebarImage.mode === "custom" ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={imageUploading}
                  onClick={() => fileInputRef.current?.click()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {imageUploading ? (
                    <Spinner aria-hidden="true" className="size-3.5" />
                  ) : (
                    <UploadIcon aria-hidden="true" className="size-3.5" />
                  )}
                  {usesDefaultImage
                    ? uiText("Upload", undefined, undefined, uiLocale)
                    : uiText("Replace", undefined, undefined, uiLocale)}
                </Button>
                {!usesDefaultImage ? (
                  <Button
                    disabled={imageUploading}
                    onClick={() => {
                      setImageError(null);
                      updateSettings({
                        sidebarBrandImage: DEFAULT_SIDEBAR_BRAND_IMAGE,
                        sidebarBrandImageDataUrl: "",
                        sidebarImageSource: "match",
                      });
                    }}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {uiText("Reset", undefined, undefined, uiLocale)}
                  </Button>
                ) : null}
                {imageError ? (
                  <span className="text-xs text-destructive-foreground">{imageError}</span>
                ) : null}
              </div>
            ) : null}
            <input
              accept="image/*"
              className="hidden"
              onChange={(event) => void handleImageChange(event)}
              ref={fileInputRef}
              disabled={imageUploading}
              type="file"
            />
          </CustomizeControlRow>

          <CustomizeControlRow
            title={uiText("Background effects", undefined, undefined, uiLocale)}
            control={
              <Switch
                checked={ambianceEnabled}
                onCheckedChange={(checked) => updateSettings({ ambianceEnabled: Boolean(checked) })}
                aria-label={uiText("Background effects", undefined, undefined, uiLocale)}
              />
            }
          >
            {ambianceEnabled ? (
              <div
                className="grid grid-cols-5 gap-1.5"
                style={
                  previewAccent
                    ? ({ "--cafe-ambiance-accent": previewAccent } as CSSProperties)
                    : undefined
                }
              >
                {curatedEffects.map((tile) => {
                  const selected = ambianceEffect === tile.effect;
                  return (
                    <button
                      key={tile.effect}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => updateSettings({ ambianceEffect: tile.effect })}
                      className="focus-ring group grid cursor-pointer gap-1 rounded-lg text-center"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "cafe-ambiance-preview block h-8 rounded-md border transition-[border-color,box-shadow] duration-(--duration-fast)",
                          tile.previewClass,
                          selected
                            ? "border-primary ring-2 ring-primary/30"
                            : "border-border group-hover:border-border-strong",
                        )}
                      />
                      <span
                        className={cn(
                          "truncate text-2xs",
                          selected ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {tile.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </CustomizeControlRow>

          <CustomizeControlRow
            title={uiText("Projects folder", undefined, undefined, uiLocale)}
            control={
              <div className="flex items-center gap-1.5">
                <DraftInput
                  className="w-40 font-mono text-xs"
                  value={addProjectBaseDirectory}
                  onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
                  placeholder="~/"
                  spellCheck={false}
                  aria-label={uiText("Add project base directory", undefined, undefined, uiLocale)}
                />
                {canBrowseFolders ? (
                  <Button
                    size="icon-xs"
                    variant="outline"
                    className="size-7"
                    onClick={() => void browseProjectFolder()}
                    aria-label={uiText("Browse", undefined, undefined, uiLocale)}
                  >
                    <FolderOpenIcon aria-hidden="true" className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            }
          />
        </div>
      </div>
    </div>
  );
}

const ONBOARDING_STEPS = ["intro", "providers", "customize"] as const;
type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

const STEP_HEADER_LABEL: Record<OnboardingStep, string> = {
  get intro() {
    return uiText("Welcome");
  },
  get providers() {
    return uiText("Connect a provider");
  },
  get customize() {
    return uiText("Make it yours");
  },
};

/**
 * Full-window first-run onboarding. Rendered by {@link OnboardingSurface} only
 * when `onboardingCompleted` is false. Finishing or skipping flips that flag,
 * which removes this surface so the flow can never loop back to itself.
 */
export function OnboardingScreen() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [stepState, setStepState] = useState<{
    readonly index: number;
    readonly direction: "initial" | "forward" | "backward";
  }>({ index: 0, direction: "initial" });
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const { updateSettings } = useUpdateSettings();
  const macTitlebar = useMacDesktopTitlebar({ includeNarrowDesktop: true });

  const stepIndex = stepState.index;
  const step = ONBOARDING_STEPS[stepIndex] ?? "intro";
  const isFirstStep = stepIndex === 0;
  const isLastStep = stepIndex === ONBOARDING_STEPS.length - 1;
  const isMacPlatform =
    macTitlebar || (typeof navigator !== "undefined" && /mac/i.test(navigator.platform));

  useEffect(() => {
    if (stepState.direction === "initial" || stepIndex < 0) return;
    headingRef.current?.focus({ preventScroll: true });
  }, [stepIndex, stepState.direction]);

  const complete = useCallback(() => {
    updateSettings({ onboardingCompleted: true });
  }, [updateSettings]);

  const goToStep = useCallback((nextIndex: number) => {
    const clamped = Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, nextIndex));
    setStepState((current) => {
      if (clamped === current.index) return current;
      return {
        index: clamped,
        direction: clamped > current.index ? "forward" : "backward",
      };
    });
  }, []);

  const goBack = useCallback(() => goToStep(stepIndex - 1), [goToStep, stepIndex]);
  const goNext = useCallback(() => goToStep(stepIndex + 1), [goToStep, stepIndex]);

  const headerClassName = cn(
    "relative z-10 flex shrink-0 items-center justify-between gap-2 px-4",
    isElectron
      ? "drag-region h-(--app-titlebar-height) wco:h-[env(titlebar-area-height)] wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]"
      : "h-[52px]",
    macTitlebar && "pl-(--app-mac-titlebar-leading-space)",
  );

  return (
    <div
      className="cafe-onboarding fixed inset-0 z-50 flex flex-col overflow-hidden bg-background text-foreground"
      data-testid="onboarding-screen"
      role="dialog"
      aria-modal="true"
      aria-label={uiText("Welcome to {value0}", { value0: APP_BASE_NAME }, undefined, uiLocale)}
    >
      <header className={headerClassName} data-mac-titlebar={macTitlebar}>
        <span className="font-medium text-muted-foreground text-xs tabular-nums">
          {uiText(
            "Step {current} of {total}",
            { current: stepIndex + 1, total: ONBOARDING_STEPS.length },
            undefined,
            uiLocale,
          )}
        </span>
        {isLastStep ? null : (
          <Button
            className="text-muted-foreground hover:text-foreground"
            onClick={complete}
            size="sm"
            variant="ghost"
          >
            {uiText("Skip", undefined, undefined, uiLocale)}
          </Button>
        )}
      </header>

      <main className="relative z-10 flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-8">
        {/* `my-auto` centers vertically when room allows while keeping the top
            scrollable at narrow viewports or high interface scale. */}
        <div className="my-auto flex w-full justify-center" key={step}>
          {step === "intro" ? (
            <IntroPage direction={stepState.direction} headingRef={headingRef} />
          ) : null}
          {step === "providers" ? (
            <ProvidersPage direction={stepState.direction} headingRef={headingRef} />
          ) : null}
          {step === "customize" ? (
            <CustomizePage
              direction={stepState.direction}
              headingRef={headingRef}
              showMacDots={isMacPlatform}
            />
          ) : null}
        </div>
      </main>

      <footer className="relative z-10 flex shrink-0 items-center justify-between gap-3 border-border-subtle border-t px-6 py-3.5">
        <nav
          className="flex items-center"
          aria-label={uiText("Onboarding steps", undefined, undefined, uiLocale)}
        >
          {ONBOARDING_STEPS.map((stepName, index) => {
            const active = index === stepIndex;
            return (
              <button
                key={stepName}
                type="button"
                aria-current={active ? "step" : undefined}
                aria-label={uiPresentation.STEP_HEADER_LABEL[stepName]}
                onClick={() => goToStep(index)}
                className="focus-ring inline-flex h-6 cursor-pointer items-center justify-center rounded-md px-1"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-1.5 rounded-full transition-all duration-(--duration-base) ease-out",
                    active ? "w-5 bg-primary" : "w-1.5 bg-border-strong hover:bg-muted-foreground",
                  )}
                />
              </button>
            );
          })}
        </nav>
        <div className="flex items-center gap-2">
          {isFirstStep ? null : (
            <Button className="group" onClick={goBack} size="sm" variant="outline">
              <ArrowLeftIcon
                aria-hidden="true"
                className="size-4 transition-transform group-hover:-translate-x-0.5"
              />
              {uiText("Back", undefined, undefined, uiLocale)}
            </Button>
          )}
          <Button
            className="group"
            onClick={isLastStep ? complete : goNext}
            size="sm"
            data-testid={isLastStep ? "onboarding-get-started" : "onboarding-next"}
          >
            {isLastStep
              ? uiText("Get started", undefined, undefined, uiLocale)
              : uiText("Next", undefined, undefined, uiLocale)}
            {isLastStep ? null : (
              <ArrowRightIcon
                aria-hidden="true"
                className="size-4 transition-transform group-hover:translate-x-0.5"
              />
            )}
          </Button>
        </div>
      </footer>
    </div>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  PROVIDER_CLIENT_DEFINITIONS,
  STEP_HEADER_LABEL,
  THEME_CHOICES,
  getProviderSummary,
};
