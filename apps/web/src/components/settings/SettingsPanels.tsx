import { getSettingsPageReset } from "./settingsReset";
import { EffectsSettingsSection } from "./AmbianceSettings";
import { DataProfileSettings } from "./DataProfileSettings";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiFormatList, uiText } from "@cafecode/shared/i18n";
import {
  useIsSavedRemoteEnvironment,
  useWorkspaceEnvironmentId,
} from "../../environments/workspace";
import {
  ChevronRightIcon,
  MinusIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type DesktopSourceUpdateState, type DesktopUpdateState } from "@cafecode/contracts";
import {
  DEFAULT_UNIFIED_SETTINGS,
  DEFAULT_APP_ACCENT_COLOR,
  DEFAULT_INTERFACE_SCALE_PERCENT,
  MAX_INTERFACE_SCALE_PERCENT,
  MIN_INTERFACE_SCALE_PERCENT,
  type ChatCopyFormat,
  type DefaultEditorSelection,
  type PowerSaveBlockerMode,
  type SubagentTabBehavior,
} from "@cafecode/contracts/settings";
import { APP_VERSION } from "../../branding";
import { useTheme } from "../../hooks/useTheme";
import { shouldPreviewChatFiles } from "../../editorPreferences";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import {
  setDesktopSourceUpdateStateQueryData,
  useDesktopSourceUpdateState,
} from "../../lib/desktopSourceUpdateReactQuery";
import {
  desktopUpdateQueryKeys,
  setDesktopUpdateStateQueryData,
  useDesktopUpdateState,
} from "../../lib/desktopUpdateReactQuery";
import { canCheckForUpdate, getDesktopUpdateStatus } from "../desktopUpdate.logic";
import { DesktopUpdateActions } from "../sidebar/SidebarUpdatePill";
import { isSidebarDevBadgeAvailable } from "../sidebar/SidebarDevBadge";
import { ensureWorkspaceApi, readWorkspaceApi } from "../../environments/workspaceApi";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { InfoTip } from "../ui/info-tip";
import { SegmentedControl } from "../ui/segmented-control";
import { Switch } from "../ui/switch";
import { MacKeepAwakeSettings } from "./MacKeepAwakeSettings";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatDiagnosticsDescription } from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsTileButton,
  settingsSearchAnchorProps,
} from "./settingsLayout";
import { useServerAvailableEditors, useServerObservability } from "../../rpc/serverState";
import { resolveEditorOpenOptions, type EditorOpenOption } from "../../editorOpenOptions";
import { stepInterfaceScalePercent } from "../../interfaceScale";
import { ColorWheelPicker } from "./ColorWheelPicker";
import { AccentColorSwatches, SidebarSettingsSection } from "./SidebarAppearanceSettings";

// Agent and chat-history pages live in their own modules; these re-exports
// keep existing imports of SettingsPanels working.
export { ProviderSettingsPanel, TextGenerationModelSettingsRow } from "./AgentsSettings";
export { ArchivedThreadsPanel, RecentlyDeletedThreadsPanel } from "./ChatHistorySettings";

const THEME_OPTIONS = [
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

const DEFAULT_APP_ACCENT_PICKER_COLOR = "#2563eb";

const CHAT_COPY_FORMAT_LABELS = {
  get markdown() {
    return uiText("Markdown");
  },
  get plainText() {
    return uiText("Plain text");
  },
} as const satisfies Record<ChatCopyFormat, string>;

const DEFAULT_EDITOR_SYSTEM_VALUE = "system-default" satisfies DefaultEditorSelection;

const POWER_SAVE_BLOCKER_LABELS = {
  get off() {
    return uiText("Off");
  },
  get "during-chats"() {
    return uiText("During chats");
  },
  get always() {
    return uiText("Always");
  },
} as const satisfies Record<PowerSaveBlockerMode, string>;

function DefaultEditorOptionLabel({
  Icon,
  label,
  testId,
}: {
  readonly Icon?: EditorOpenOption["Icon"] | undefined;
  readonly label: string;
  readonly testId?: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2" data-testid={testId}>
      {Icon ? (
        <Icon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground sm:size-3.5"
          data-testid={testId ? `${testId}-icon` : undefined}
        />
      ) : null}
      <span className="truncate">{label}</span>
    </span>
  );
}

function getSourceUpdateBranchLabel(state: DesktopSourceUpdateState | null) {
  if (state?.trackedBranch) {
    return uiText("{branch} branch", { branch: state.trackedBranch });
  }
  if (state?.status === "ignored") {
    return uiText("ignored - not main or dev");
  }
  return uiText("source unavailable");
}

function formatSourceHash(hash: string | null) {
  return hash ? hash.slice(0, 12) : uiText("unknown");
}

function sourceUpdateRequiresRebuild(state: DesktopSourceUpdateState | null) {
  return Boolean(
    state?.trackedBranch &&
    state.localHash &&
    state.runtimeHash &&
    state.localHash !== state.runtimeHash &&
    state.status !== "behind",
  );
}

/** One short status line for the Version row; hashes live in its info tooltip. */
function getSourceUpdateStatus(state: DesktopSourceUpdateState | null, hasDesktopBridge: boolean) {
  if (!hasDesktopBridge) {
    return uiText("Update checks need the desktop app.");
  }
  if (!state || state.status === "idle") {
    return uiText("Not checked yet.");
  }
  if (state.status === "checking") {
    return uiText("Checking…");
  }
  if (!state.trackedBranch) {
    return state.message ?? uiText("Only main and dev are tracked.");
  }
  if (sourceUpdateRequiresRebuild(state)) {
    return uiText("Rebuild to apply ({branch})", { branch: state.trackedBranch });
  }
  if (state.status === "behind") {
    return uiText("Newer {branch} commit available", { branch: state.trackedBranch });
  }
  if (state.status === "current") {
    return uiText("Up to date.");
  }
  return state.message;
}

/** Commit details for the Version row tooltip, or null before a check has run. */
function getSourceUpdateHashLines(state: DesktopSourceUpdateState | null): string[] | null {
  if (!state || state.status === "idle" || state.status === "checking") {
    return null;
  }
  const dirtyLabel =
    state.dirty === null
      ? uiText("dirty state unknown")
      : state.dirty
        ? uiText("dirty")
        : uiText("clean");
  return [
    uiText("Current: {hash} ({dirty})", {
      hash: formatSourceHash(state.localHash),
      dirty: dirtyLabel,
    }),
    uiText("Running build: {hash}", { hash: formatSourceHash(state.runtimeHash) }),
    ...(state.trackedBranch
      ? [
          uiText("Latest origin/{branch}: {hash}", {
            branch: state.trackedBranch,
            hash: formatSourceHash(state.remoteHash),
          }),
        ]
      : []),
  ];
}

function AboutVersionTitle({
  state,
  updateState,
}: {
  readonly state: DesktopSourceUpdateState | null;
  readonly updateState: DesktopUpdateState | null;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  return (
    <span className="inline-flex items-center gap-2">
      <span>{uiText("Version", undefined, undefined, uiLocale)}</span>
      <code className="text-2xs font-medium text-muted-foreground">
        {APP_VERSION} (
        {updateState?.runtimeKind === "source"
          ? uiPresentation.getSourceUpdateBranchLabel(state)
          : updateState?.runtimeKind === "packaged"
            ? uiText("installed app", undefined, undefined, uiLocale)
            : uiText("runtime unavailable", undefined, undefined, uiLocale)}
        )
      </code>
    </span>
  );
}

function AboutVersionSection() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const queryClient = useQueryClient();
  const sourceUpdateStateQuery = useDesktopSourceUpdateState();
  const desktopUpdateStateQuery = useDesktopUpdateState();
  const [checkPending, setCheckPending] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const requestRef = useRef<{
    retired: boolean;
    unsubscribe: (() => void) | null;
  } | null>(null);

  useEffect(
    () => () => {
      const request = requestRef.current;
      requestRef.current = null;
      if (!request) return;
      request.retired = true;
      const unsubscribe = request.unsubscribe;
      request.unsubscribe = null;
      unsubscribe?.();
    },
    [],
  );

  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const sourceUpdateState = sourceUpdateStateQuery.data ?? null;
  const desktopUpdateState = desktopUpdateStateQuery.data ?? null;
  const runtimeKind = desktopUpdateState?.runtimeKind;

  const handleButtonClick = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge || requestRef.current || (runtimeKind !== "source" && runtimeKind !== "packaged"))
      return;
    const request = { retired: false, unsubscribe: null as (() => void) | null };
    requestRef.current = request;
    setCheckPending(true);
    setCheckFailed(false);
    const isCurrent = () =>
      requestRef.current === request && !request.retired && window.desktopBridge === bridge;

    void (async () => {
      try {
        if (runtimeKind === "packaged") {
          // Cancel an older initial read, then observe the native event stream
          // before checking. A delayed IPC return cannot replace a newer event.
          await queryClient.cancelQueries({ queryKey: desktopUpdateQueryKeys.state() });
          if (!isCurrent()) return;
          let receivedSubscriptionUpdate = false;
          request.unsubscribe = bridge.onUpdateState((state) => {
            if (!isCurrent()) return;
            receivedSubscriptionUpdate = true;
            setDesktopUpdateStateQueryData(queryClient, state);
          });
          const result = await bridge.checkForUpdate();
          if (isCurrent() && !receivedSubscriptionUpdate) {
            setDesktopUpdateStateQueryData(queryClient, result.state);
          }
        } else {
          const state = await bridge.checkSourceUpdate();
          if (isCurrent()) setDesktopSourceUpdateStateQueryData(queryClient, state);
        }
      } catch {
        // Received exceptions are opaque; only a fixed, localized failure is UI.
        if (isCurrent()) setCheckFailed(true);
      } finally {
        request.retired = true;
        const unsubscribe = request.unsubscribe;
        request.unsubscribe = null;
        unsubscribe?.();
        if (requestRef.current === request) {
          requestRef.current = null;
          setCheckPending(false);
        }
      }
    })();
  }, [queryClient, runtimeKind]);

  const isChecking =
    checkPending ||
    (runtimeKind === "source"
      ? sourceUpdateState?.status === "checking"
      : desktopUpdateState?.status === "checking");
  const buttonDisabled =
    !hasDesktopBridge ||
    isChecking ||
    (runtimeKind === "packaged"
      ? !canCheckForUpdate(desktopUpdateState)
      : runtimeKind !== "source");
  const status = checkFailed
    ? uiText("Could not check for updates.", undefined, undefined, uiLocale)
    : !hasDesktopBridge
      ? uiText("Update checks need the desktop app.", undefined, undefined, uiLocale)
      : runtimeKind === "source"
        ? uiPresentation.getSourceUpdateStatus(sourceUpdateState, true)
        : runtimeKind === "packaged"
          ? uiPresentation.getDesktopUpdateStatus(desktopUpdateState)
          : uiText("Desktop update information is unavailable.", undefined, undefined, uiLocale);
  const hashLines =
    runtimeKind === "source" ? uiPresentation.getSourceUpdateHashLines(sourceUpdateState) : null;

  return (
    <SettingsRow
      searchId="general.version"
      title={<AboutVersionTitle state={sourceUpdateState} updateState={desktopUpdateState} />}
      description={
        <span className="inline-flex items-center gap-1.5">
          <span>{status}</span>
          {hashLines ? (
            <InfoTip label={uiText("Version details", undefined, undefined, uiLocale)}>
              <span className="block font-mono whitespace-pre-line">{hashLines.join("\n")}</span>
            </InfoTip>
          ) : null}
        </span>
      }
      status={
        runtimeKind === "packaged" ? (
          <DesktopUpdateActions state={desktopUpdateState} dismissible={false} />
        ) : null
      }
      control={
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                disabled={buttonDisabled}
                onClick={handleButtonClick}
              >
                {isChecking ? <Spinner aria-hidden="true" className="size-3.5" /> : null}
                {uiText("Check for updates", undefined, undefined, uiLocale)}
              </Button>
            }
          />
          {!hasDesktopBridge ? (
            <TooltipPopup>
              {uiText("Update checks need the desktop app.", undefined, undefined, uiLocale)}
            </TooltipPopup>
          ) : null}
        </Tooltip>
      }
    />
  );
}

export function useSettingsRestore(onRestored?: () => void, pathname = "/settings/appearance") {
  const uiLocale = useUiLocale();
  const { theme, setTheme } = useTheme();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const clientPreferences = useSettings(
    (current) => ({
      languagePreference: current.languagePreference,
      interfaceScalePercent: current.interfaceScalePercent,
      keepAwakeWithLidClosed: current.keepAwakeWithLidClosed,
    }),
    { environmentId: null },
  );
  const { updateSettings: updateClientPreferences } = useUpdateSettings({ environmentId: null });
  const reset = getSettingsPageReset(
    pathname,
    {
      ...settings,
      interfaceScalePercent: clientPreferences.interfaceScalePercent,
      keepAwakeWithLidClosed: clientPreferences.keepAwakeWithLidClosed,
    },
    {
      desktop: typeof window.desktopBridge?.setPowerSaveBlockerState === "function",
      macKeepAwake:
        typeof window.desktopBridge?.getMacKeepAwakeState === "function" &&
        typeof window.desktopBridge?.setMacKeepAwakeIntent === "function",
      devBadge: isSidebarDevBadgeAvailable(),
    },
    uiLocale,
  );
  const general = pathname === "/settings/general";
  const appearance = pathname === "/settings/appearance";
  const changedSettingLabels = [
    ...(appearance && theme !== "system" ? [uiText("Theme", undefined, undefined, uiLocale)] : []),
    ...(general && clientPreferences.languagePreference !== "system"
      ? [uiText("Language", undefined, undefined, uiLocale)]
      : []),
    ...reset.labels,
  ];
  const restoreDefaults = async () => {
    if (!changedSettingLabels.length) return;
    const confirmed = await (readWorkspaceApi() ?? ensureWorkspaceApi()).dialogs.confirm(
      uiText(
        "Reset this page to defaults?\nThis will reset: {settings}.",
        { settings: uiFormatList(changedSettingLabels, { style: "long", type: "unit" }) },
        undefined,
        uiLocale,
      ),
    );
    if (!confirmed) return;
    if (appearance) setTheme("system");
    if (general)
      updateClientPreferences({ languagePreference: DEFAULT_UNIFIED_SETTINGS.languagePreference });
    const { interfaceScalePercent, keepAwakeWithLidClosed, ...workspacePatch } = reset.patch;
    if (interfaceScalePercent !== undefined) updateClientPreferences({ interfaceScalePercent });
    if (keepAwakeWithLidClosed !== undefined) {
      await window.desktopBridge?.setMacKeepAwakeIntent?.(keepAwakeWithLidClosed);
      updateClientPreferences({ keepAwakeWithLidClosed });
    }
    if (Object.keys(workspacePatch).length > 0) updateSettings(workspacePatch);
    onRestored?.();
  };
  return { changedSettingLabels, restoreDefaults };
}

export function GeneralSettingsPanel() {
  const uiLocale = useUiLocale();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const isRemoteWorkspace = useIsSavedRemoteEnvironment(useWorkspaceEnvironmentId());
  // A native folder picker only knows this computer's files, so Browse is
  // offered only in the desktop app while a local workspace is selected.
  const canBrowseFolders =
    !isRemoteWorkspace && typeof window !== "undefined" && Boolean(window.desktopBridge);
  const browseProjectFolder = useCallback(async () => {
    const api = readLocalApi();
    if (!api) return;
    try {
      const selected = await api.dialogs.pickFolder({
        initialPath: settings.addProjectBaseDirectory || null,
      });
      if (selected) updateSettings({ addProjectBaseDirectory: selected });
    } catch {
      toastManager.add({
        type: "error",
        title: uiText("Could not open the folder picker", undefined, undefined, uiLocale),
      });
    }
  }, [settings.addProjectBaseDirectory, uiLocale, updateSettings]);

  return (
    <SettingsPageContainer title={uiText("General", undefined, undefined, uiLocale)}>
      <SettingsSection title={uiText("Language & region", undefined, undefined, uiLocale)}>
        <LanguageSettingsRow />
        <SettingsRow
          searchId="general.timeFormat"
          title={uiText("Time format", undefined, undefined, uiLocale)}
          resetAction={
            settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
              <SettingResetButton
                label={uiText("time format", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({ timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat })
                }
              />
            ) : null
          }
          control={
            <SegmentedControl
              aria-label={uiText("Timestamp format", undefined, undefined, uiLocale)}
              value={settings.timestampFormat}
              onValueChange={(value) => updateSettings({ timestampFormat: value })}
              options={[
                { value: "locale", label: uiText("System", undefined, undefined, uiLocale) },
                {
                  value: "12-hour",
                  label: uiText("12h", undefined, "time format", uiLocale),
                  ariaLabel: uiText("12-hour", undefined, undefined, uiLocale),
                },
                {
                  value: "24-hour",
                  label: uiText("24h", undefined, "time format", uiLocale),
                  ariaLabel: uiText("24-hour", undefined, undefined, uiLocale),
                },
              ]}
            />
          }
        />
      </SettingsSection>
      <SettingsSection title={uiText("New chats", undefined, undefined, uiLocale)}>
        <SettingsRow
          searchId="general.defaultProjectFolder"
          title={uiText("Project folder", undefined, undefined, uiLocale)}
          resetAction={
            settings.addProjectBaseDirectory !==
            DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
              <SettingResetButton
                label={uiText("project folder", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({
                    addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-2 sm:w-auto">
              <DraftInput
                className="w-full font-mono text-xs sm:w-60"
                value={settings.addProjectBaseDirectory}
                onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
                placeholder="~/"
                spellCheck={false}
                aria-label={uiText("Add project base directory", undefined, undefined, uiLocale)}
              />
              {canBrowseFolders ? (
                <Button size="sm" variant="outline" onClick={() => void browseProjectFolder()}>
                  {uiText("Browse", undefined, undefined, uiLocale)}
                </Button>
              ) : null}
            </div>
          }
        />
        <DefaultEditorSettingsRow />
      </SettingsSection>
      <SystemSettingsSections />
    </SettingsPageContainer>
  );
}

/** Interface language belongs to the current client, even while a remote
 * workspace is selected. Native/server persistence retains the exact enum;
 * choosing English is never normalized to System default. */
export function LanguageSettingsRow() {
  const uiLocale = useUiLocale();
  const settings = useSettings((current) => ({ languagePreference: current.languagePreference }), {
    environmentId: null,
  });
  const { updateSettings } = useUpdateSettings({ environmentId: null });
  return (
    <SettingsRow
      searchId="general.language"
      title={uiText("Language", undefined, undefined, uiLocale)}
      resetAction={
        settings.languagePreference !== "system" ? (
          <SettingResetButton
            label={uiText("language", undefined, undefined, uiLocale)}
            onClick={() => updateSettings({ languagePreference: "system" })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.languagePreference}
          onValueChange={(value) => {
            if (value === "system" || value === "en" || value === "ja" || value === "ko") {
              updateSettings({ languagePreference: value });
            }
          }}
        >
          <SelectTrigger
            className="w-full sm:w-40"
            aria-label={uiText("Interface language", undefined, undefined, uiLocale)}
          >
            <SelectValue>
              {settings.languagePreference === "system"
                ? uiText("System default", undefined, undefined, uiLocale)
                : settings.languagePreference === "ja"
                  ? uiText("日本語", undefined, "language-self-name", uiLocale)
                  : settings.languagePreference === "ko"
                    ? uiText("한국어", undefined, "language-self-name", uiLocale)
                    : uiText("English", undefined, "language-self-name", uiLocale)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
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
      }
    />
  );
}

const THEME_PREVIEW_CLASS = {
  system: "bg-[linear-gradient(135deg,#f4f4f5_50%,#18181b_50%)]",
  light: "bg-zinc-100",
  dark: "bg-zinc-900",
} as const;

/** A miniature window drawn in the theme's own colors. */
function ThemePreview({ theme }: { theme: "system" | "light" | "dark" }) {
  return (
    <span aria-hidden="true" className={cn("flex h-18 gap-1.5 p-2", THEME_PREVIEW_CLASS[theme])}>
      <span className="w-1/4 rounded-md bg-zinc-500/25" />
      <span className="flex flex-1 flex-col gap-1.5">
        <span className="h-2 w-2/3 rounded-sm bg-zinc-500/35" />
        <span className="h-2 w-1/2 rounded-sm bg-zinc-500/25" />
        <span className="mt-auto h-3.5 rounded-md bg-primary/70" />
      </span>
    </span>
  );
}

const THEME_ICONS = { system: MonitorIcon, light: SunIcon, dark: MoonIcon } as const;

export function AppearanceSettingsPanel() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const { theme, setTheme } = useTheme();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const interfaceScalePercent = useSettings((current) => current.interfaceScalePercent, {
    environmentId: null,
  });
  const { updateSettings: updateClientPreferences } = useUpdateSettings({ environmentId: null });

  return (
    <SettingsPageContainer title={uiText("Appearance", undefined, undefined, uiLocale)}>
      <SettingsSection title={uiText("Theme", undefined, undefined, uiLocale)}>
        <div
          className="grid grid-cols-3 gap-3 px-4 pt-4 pb-3 sm:px-5"
          role="group"
          aria-label={uiText("Theme preference", undefined, undefined, uiLocale)}
          {...settingsSearchAnchorProps("appearance.theme", "row")}
        >
          {uiPresentation.THEME_OPTIONS.map((option) => {
            const Icon = THEME_ICONS[option.value];
            return (
              <SettingsTileButton
                key={option.value}
                selected={theme === option.value}
                onSelect={() => setTheme(option.value)}
                label={
                  <>
                    <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    {option.label}
                  </>
                }
              >
                <ThemePreview theme={option.value} />
              </SettingsTileButton>
            );
          })}
        </div>

        <SettingsRow
          searchId="appearance.accentColor"
          title={uiText("Accent", undefined, "accent color", uiLocale)}
          resetAction={
            settings.appAccentColor !== DEFAULT_UNIFIED_SETTINGS.appAccentColor ? (
              <SettingResetButton
                label={uiText("accent color", undefined, undefined, uiLocale)}
                onClick={() => updateSettings({ appAccentColor: DEFAULT_APP_ACCENT_COLOR })}
              />
            ) : null
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-2.5">
              <AccentColorSwatches />
              <ColorWheelPicker
                value={settings.appAccentColor}
                defaultPickerColor={DEFAULT_APP_ACCENT_PICKER_COLOR}
                emptyValue={DEFAULT_APP_ACCENT_COLOR}
                ariaLabel={uiText("Custom accent color", undefined, undefined, uiLocale)}
                onCommit={(value) => updateSettings({ appAccentColor: value })}
              />
            </div>
          }
        />

        <SettingsRow
          searchId="appearance.interfaceSize"
          title={uiText("Interface size", undefined, undefined, uiLocale)}
          resetAction={
            interfaceScalePercent !== DEFAULT_INTERFACE_SCALE_PERCENT ? (
              <SettingResetButton
                label={uiText("interface size", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateClientPreferences({
                    interfaceScalePercent: DEFAULT_INTERFACE_SCALE_PERCENT,
                  })
                }
              />
            ) : null
          }
          control={
            // Buttons rather than a slider: each step resizes the whole page,
            // which moved a slider's thumb out from under the pointer mid-drag.
            <div className="flex h-8 items-center rounded-lg border border-input bg-input/32">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={uiText("Smaller interface", undefined, undefined, uiLocale)}
                disabled={interfaceScalePercent <= MIN_INTERFACE_SCALE_PERCENT}
                onClick={() =>
                  updateClientPreferences({
                    interfaceScalePercent: stepInterfaceScalePercent(interfaceScalePercent, -1),
                  })
                }
              >
                <MinusIcon />
              </Button>
              <span
                aria-live="polite"
                className="w-12 text-center text-xs tabular-nums text-foreground"
              >
                {interfaceScalePercent}%
              </span>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={uiText("Larger interface", undefined, undefined, uiLocale)}
                disabled={interfaceScalePercent >= MAX_INTERFACE_SCALE_PERCENT}
                onClick={() =>
                  updateClientPreferences({
                    interfaceScalePercent: stepInterfaceScalePercent(interfaceScalePercent, 1),
                  })
                }
              >
                <PlusIcon />
              </Button>
            </div>
          }
        />
      </SettingsSection>
      <SidebarSettingsSection />
      <EffectsSettingsSection />
    </SettingsPageContainer>
  );
}

export function ChatSettingsPanel() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const subagentTabLabel = uiText("Subagent tab behavior", undefined, undefined, uiLocale);
  const subagentTabOptions = {
    sidebar: uiText("Sidebar only", undefined, undefined, uiLocale),
    preview: uiText("Preview tab", undefined, undefined, uiLocale),
    open: uiText("Always open as tab", undefined, undefined, uiLocale),
  } satisfies Record<SubagentTabBehavior, string>;

  // Desk, the tab bar and chat clicking are independent: the tab bar and the
  // preview slot still apply in Projects-only mode (docs/desk-tabs.md), so
  // they are siblings rather than settings nested under Desk.
  return (
    <SettingsPageContainer title={uiText("Chats & tabs", undefined, undefined, uiLocale)}>
      <SettingsSection title={uiText("Layout", undefined, undefined, uiLocale)}>
        <SettingsRow
          searchId="appearance.desk"
          title={uiText("Desk", undefined, undefined, uiLocale)}
          description={uiText(
            "A Desk view beside Projects in the sidebar.",
            undefined,
            undefined,
            uiLocale,
          )}
          resetAction={
            settings.deskEnabled !== DEFAULT_UNIFIED_SETTINGS.deskEnabled ? (
              <SettingResetButton
                label={uiText("Desk", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({ deskEnabled: DEFAULT_UNIFIED_SETTINGS.deskEnabled })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.deskEnabled}
              onCheckedChange={(checked) => updateSettings({ deskEnabled: Boolean(checked) })}
              aria-label={uiText("Enable Desk", undefined, undefined, uiLocale)}
            />
          }
        />

        <SettingsRow
          searchId="chats.tabs"
          title={
            <>
              {uiText("Tab bar", undefined, undefined, uiLocale)}
              <InfoTip>
                {uiText(
                  "When off, the top bar shows the current chat's name instead of tabs.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </InfoTip>
            </>
          }
          resetAction={
            settings.showDeskTabs !== DEFAULT_UNIFIED_SETTINGS.showDeskTabs ? (
              <SettingResetButton
                label={uiText("tab bar", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({ showDeskTabs: DEFAULT_UNIFIED_SETTINGS.showDeskTabs })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.showDeskTabs}
              onCheckedChange={(checked) => updateSettings({ showDeskTabs: Boolean(checked) })}
              aria-label={uiText("Show chat tabs", undefined, undefined, uiLocale)}
            />
          }
        />

        <SettingsRow
          searchId="chats.focus"
          title={uiText("Hide sidebar in Focus", undefined, undefined, uiLocale)}
          description={uiText(
            "Start Focus with the sidebar closed. Your usual layout returns when you exit.",
            undefined,
            undefined,
            uiLocale,
          )}
          resetAction={
            settings.focusHideSidebar !== DEFAULT_UNIFIED_SETTINGS.focusHideSidebar ? (
              <SettingResetButton
                label={uiText("Hide sidebar in Focus", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({ focusHideSidebar: DEFAULT_UNIFIED_SETTINGS.focusHideSidebar })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.focusHideSidebar}
              onCheckedChange={(checked) => updateSettings({ focusHideSidebar: Boolean(checked) })}
              aria-label={uiText("Hide sidebar in Focus", undefined, undefined, uiLocale)}
            />
          }
        />

        <SettingsRow
          searchId="chats.clickBehavior"
          title={uiText("Clicking a chat", undefined, undefined, uiLocale)}
          description={uiText(
            "Preview reuses one temporary tab; double-click keeps it.",
            undefined,
            undefined,
            uiLocale,
          )}
          resetAction={
            settings.chatClickBehavior !== DEFAULT_UNIFIED_SETTINGS.chatClickBehavior ? (
              <SettingResetButton
                label={uiText("clicking a chat", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({ chatClickBehavior: DEFAULT_UNIFIED_SETTINGS.chatClickBehavior })
                }
              />
            ) : null
          }
          control={
            <SegmentedControl
              aria-label={uiText("Chat click behavior", undefined, undefined, uiLocale)}
              value={settings.chatClickBehavior}
              onValueChange={(value) => updateSettings({ chatClickBehavior: value })}
              options={[
                { value: "preview", label: uiText("Preview", undefined, undefined, uiLocale) },
                { value: "open", label: uiText("Open tab", undefined, undefined, uiLocale) },
              ]}
            />
          }
        />

        <SettingsRow
          searchId="chats.subagentTabBehavior"
          title={subagentTabLabel}
          description={uiText(
            "In sidebar-only mode, double-click a subagent to pin it to the tab bar.",
            undefined,
            undefined,
            uiLocale,
          )}
          resetAction={
            settings.subagentTabBehavior !== DEFAULT_UNIFIED_SETTINGS.subagentTabBehavior ? (
              <SettingResetButton
                label={subagentTabLabel}
                onClick={() =>
                  updateSettings({
                    subagentTabBehavior: DEFAULT_UNIFIED_SETTINGS.subagentTabBehavior,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.subagentTabBehavior}
              onValueChange={(value) => {
                if (value === "sidebar" || value === "preview" || value === "open") {
                  updateSettings({ subagentTabBehavior: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-52" aria-label={subagentTabLabel}>
                <SelectValue>{subagentTabOptions[settings.subagentTabBehavior]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {Object.entries(subagentTabOptions).map(([value, label]) => (
                  <SelectItem hideIndicator key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          searchId="chats.taskAtrium"
          title={uiText("Atrium button", undefined, undefined, uiLocale)}
          description={uiText(
            "A read-only overview of running chats and subagents.",
            undefined,
            undefined,
            uiLocale,
          )}
          resetAction={
            settings.ambianceAtriumEnabled !== DEFAULT_UNIFIED_SETTINGS.ambianceAtriumEnabled ? (
              <SettingResetButton
                label={uiText("Atrium button", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({
                    ambianceAtriumEnabled: DEFAULT_UNIFIED_SETTINGS.ambianceAtriumEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.ambianceAtriumEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ ambianceAtriumEnabled: Boolean(checked) })
              }
              aria-label={uiText("Enable Task Atrium", undefined, undefined, uiLocale)}
            />
          }
        />
      </SettingsSection>
      <SettingsSection title={uiText("Replies", undefined, undefined, uiLocale)}>
        <SettingsRow
          searchId="chats.assistantOutput"
          title={uiText("Show replies as they're written", undefined, undefined, uiLocale)}
          resetAction={
            settings.enableAssistantStreaming !==
            DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming ? (
              <SettingResetButton
                label={uiText("streaming replies", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({
                    enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.enableAssistantStreaming}
              onCheckedChange={(checked) =>
                updateSettings({ enableAssistantStreaming: Boolean(checked) })
              }
              aria-label={uiText("Stream assistant messages", undefined, undefined, uiLocale)}
            />
          }
        />

        <SettingsRow
          searchId="chats.autoOpenPlan"
          title={uiText("Open finished plans in the side panel", undefined, undefined, uiLocale)}
          resetAction={
            settings.autoOpenPlanSidebar !== DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar ? (
              <SettingResetButton
                label={uiText("auto-open plan panel", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({
                    autoOpenPlanSidebar: DEFAULT_UNIFIED_SETTINGS.autoOpenPlanSidebar,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.autoOpenPlanSidebar}
              onCheckedChange={(checked) =>
                updateSettings({ autoOpenPlanSidebar: Boolean(checked) })
              }
              aria-label={uiText(
                "Open the plan panel automatically",
                undefined,
                undefined,
                uiLocale,
              )}
            />
          }
        />

        <SettingsRow
          searchId="chats.selectionCopy"
          title={uiText("Copy selected text as", undefined, undefined, uiLocale)}
          resetAction={
            settings.chatCopyFormat !== DEFAULT_UNIFIED_SETTINGS.chatCopyFormat ? (
              <SettingResetButton
                label={uiText("chat selection copy", undefined, undefined, uiLocale)}
                onClick={() =>
                  updateSettings({
                    chatCopyFormat: DEFAULT_UNIFIED_SETTINGS.chatCopyFormat,
                  })
                }
              />
            ) : null
          }
          control={
            <SegmentedControl
              aria-label={uiText("Chat selection copy format", undefined, undefined, uiLocale)}
              value={settings.chatCopyFormat}
              onValueChange={(value) => updateSettings({ chatCopyFormat: value })}
              options={[
                { value: "markdown", label: uiPresentation.CHAT_COPY_FORMAT_LABELS.markdown },
                { value: "plainText", label: uiPresentation.CHAT_COPY_FORMAT_LABELS.plainText },
              ]}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

/** Match the drawer's default even if the machine already has a preferred editor. */
function DefaultEditorSettingsRow() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const availableEditors = useServerAvailableEditors();
  const editorOptions = useMemo(
    () => uiPresentation.resolveEditorOpenOptions(navigator.platform, availableEditors),
    [availableEditors, uiPresentation],
  );
  const preview = shouldPreviewChatFiles(settings.previewChatFiles);
  const previewLabel = uiText("Cafe Code preview", undefined, undefined, uiLocale);
  const defaultEditorOption =
    settings.defaultEditor === DEFAULT_EDITOR_SYSTEM_VALUE
      ? null
      : (editorOptions.find((option) => option.value === settings.defaultEditor) ?? null);
  const defaultEditorLabel =
    settings.defaultEditor === DEFAULT_EDITOR_SYSTEM_VALUE
      ? uiText("System default", undefined, undefined, uiLocale)
      : (defaultEditorOption?.label ?? uiText("System default", undefined, undefined, uiLocale));

  return (
    <SettingsRow
      searchId="general.defaultEditor"
      title={uiText("Open file links in", undefined, undefined, uiLocale)}
      resetAction={
        settings.defaultEditor !== DEFAULT_UNIFIED_SETTINGS.defaultEditor ||
        settings.previewChatFiles !== null ? (
          <SettingResetButton
            label={uiText("default editor", undefined, undefined, uiLocale)}
            onClick={() =>
              updateSettings({
                defaultEditor: DEFAULT_UNIFIED_SETTINGS.defaultEditor,
                previewChatFiles: null,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={preview ? "cafe-preview" : settings.defaultEditor}
          onValueChange={(value) => {
            if (value === "cafe-preview") {
              // Retain the external editor for Open externally in the preview.
              updateSettings({ previewChatFiles: true });
              return;
            }
            if (
              value === DEFAULT_EDITOR_SYSTEM_VALUE ||
              editorOptions.some((option) => option.value === value)
            ) {
              updateSettings({
                defaultEditor: value as DefaultEditorSelection,
                previewChatFiles: false,
              });
            }
          }}
        >
          <SelectTrigger
            className="w-full sm:w-48"
            aria-label={uiText("Default editor", undefined, undefined, uiLocale)}
          >
            <SelectValue>
              <DefaultEditorOptionLabel
                Icon={preview ? undefined : defaultEditorOption?.Icon}
                label={preview ? previewLabel : defaultEditorLabel}
                testId="default-editor-selected-option"
              />
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="cafe-preview">
              <DefaultEditorOptionLabel
                label={previewLabel}
                testId="default-editor-option-preview"
              />
            </SelectItem>
            <SelectItem hideIndicator value={DEFAULT_EDITOR_SYSTEM_VALUE}>
              <DefaultEditorOptionLabel
                label={uiText("System default", undefined, undefined, uiLocale)}
                testId="default-editor-option-system-default"
              />
            </SelectItem>
            {editorOptions.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                <DefaultEditorOptionLabel
                  Icon={option.Icon}
                  label={option.label}
                  testId={`default-editor-option-${option.value}`}
                />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function SystemSettingsSections() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const settings = useSettings(undefined, { environmentId: null });
  const { updateSettings } = useUpdateSettings({ environmentId: null });
  const observability = useServerObservability();
  const diagnosticsDescription = uiPresentation.formatDiagnosticsDescription({
    localTracingEnabled: observability?.localTracingEnabled ?? false,
    otlpTracesEnabled: observability?.otlpTracesEnabled ?? false,
    otlpTracesUrl: observability?.otlpTracesUrl,
    otlpMetricsEnabled: observability?.otlpMetricsEnabled ?? false,
    otlpMetricsUrl: observability?.otlpMetricsUrl,
  });

  return (
    <>
      {typeof window.desktopBridge?.setPowerSaveBlockerState === "function" ? (
        <SettingsSection title={uiText("This computer", undefined, undefined, uiLocale)}>
          <SettingsRow
            searchId="general.keepAwake"
            title={uiText("Keep awake", undefined, undefined, uiLocale)}
            description={uiText(
              "Stops this computer and its screen from sleeping.",
              undefined,
              undefined,
              uiLocale,
            )}
            resetAction={
              settings.powerSaveBlockerMode !== DEFAULT_UNIFIED_SETTINGS.powerSaveBlockerMode ? (
                <SettingResetButton
                  label={uiText("keep awake", undefined, undefined, uiLocale)}
                  onClick={() =>
                    updateSettings({
                      powerSaveBlockerMode: DEFAULT_UNIFIED_SETTINGS.powerSaveBlockerMode,
                    })
                  }
                />
              ) : null
            }
            control={
              <SegmentedControl
                aria-label={uiText("Keep awake", undefined, undefined, uiLocale)}
                value={settings.powerSaveBlockerMode}
                onValueChange={(value) => updateSettings({ powerSaveBlockerMode: value })}
                options={[
                  { value: "off", label: uiPresentation.POWER_SAVE_BLOCKER_LABELS.off },
                  {
                    value: "during-chats",
                    label: uiPresentation.POWER_SAVE_BLOCKER_LABELS["during-chats"],
                  },
                  { value: "always", label: uiPresentation.POWER_SAVE_BLOCKER_LABELS.always },
                ]}
              />
            }
          />
          <MacKeepAwakeSettings />
        </SettingsSection>
      ) : null}

      <SettingsSection title={uiText("About", undefined, undefined, uiLocale)}>
        <AboutVersionSection />
        <SettingsRow
          searchId="general.diagnostics"
          title={uiText("Diagnostics", undefined, undefined, uiLocale)}
          description={diagnosticsDescription}
          control={
            <Button
              render={<Link to="/settings/diagnostics" />}
              size="icon-sm"
              variant="ghost"
              aria-label={uiText("Open diagnostics", undefined, undefined, uiLocale)}
            >
              <ChevronRightIcon />
            </Button>
          }
        />
        <DataProfileSettings />
      </SettingsSection>
    </>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  CHAT_COPY_FORMAT_LABELS,
  POWER_SAVE_BLOCKER_LABELS,
  THEME_OPTIONS,
  formatDiagnosticsDescription,
  getDesktopUpdateStatus,
  getSourceUpdateBranchLabel,
  getSourceUpdateHashLines,
  getSourceUpdateStatus,
  resolveEditorOpenOptions,
};
