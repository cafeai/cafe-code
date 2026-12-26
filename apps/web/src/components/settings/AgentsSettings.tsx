import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import {
  useWorkspaceEnvironmentId,
  useIsSavedRemoteEnvironment,
} from "../../environments/workspace";
import {
  getPrimarySessionRole,
  subscribePrimarySessionRole,
  usePrimaryEnvironmentId,
} from "../../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { useWsConnectionStatus } from "../../rpc/wsConnectionState";
import { providerSkillsScopeRevision } from "../chat/useProviderSkills";
import { geminiQuotaTarget } from "../chat/useGeminiQuotaRefresh";
import {
  ArrowLeftIcon,
  CopyIcon,
  FileTextIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  defaultInstanceIdForDriver,
  DEFAULT_PROVIDER_INSTANCES,
  isRetiredProviderDriverKind,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  isPluginProviderAccount,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLoginMethod,
  type EnvironmentId,
  type LocalApi,
} from "@cafecode/contracts";
import { ClaudeLoginDialog } from "./ClaudeLoginDialog";
import { CodexDeviceLoginDialog } from "./CodexDeviceLoginDialog";
import { GeminiRemoteLoginDialog } from "./GeminiRemoteLoginDialog";
import { MuseAccountDialog, type MuseAccountTarget } from "./MuseAccountDialog";
import { GrokDeviceLoginDialog } from "./GrokDeviceLoginDialog";
import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { createModelSelection } from "@cafecode/shared/model";
import * as Equal from "effect/Equal";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { useBusyKeys } from "../../hooks/useBusyKeys";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { ensureWorkspaceApi } from "../../environments/workspaceApi";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { openInPreferredEditor } from "../../editorPreferences";
import { InfoTip } from "../ui/info-tip";
import { AgentAccessSettingsSection } from "./McpSettings";
import { formatRelativeTime } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AddProviderInstanceForm, type AddedProviderAccount } from "./AddProviderInstanceForm";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  isProviderUpdateActive,
  type ProviderUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { isProviderInstallActive } from "./providerInstallPresentation";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import {
  DRIVER_OPTIONS,
  getDriverOption,
  pluginDriverOptions,
  pluginDriverOption,
} from "./providerDriverMeta";
import { useBehaviorCatalog } from "../../behaviorPlugins/catalog";
import { buildProviderInstanceUpdatePatch } from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsReveal,
  SettingsRow,
  SettingsSection,
  useRelativeTimeTick,
} from "./settingsLayout";
import { useServerConfig, useServerProviders } from "../../rpc/serverState";

function canRestartProviderRuntime(driver: ProviderDriverKind): boolean {
  return driver === "codex" || driver === "claudeAgent" || driver === "gemini";
}

function usePluginDriverOptions() {
  const catalog = useBehaviorCatalog(useWorkspaceEnvironmentId());
  return useMemo(() => pluginDriverOptions(catalog), [catalog]);
}

function supportsNamingModel(provider: ServerProvider): boolean {
  return !provider.pluginDriver && provider.driver !== "gemini" && provider.driver !== "muse";
}

function museProfile(instance: ProviderInstanceConfig | undefined, debug: boolean) {
  if (
    instance?.driver !== "muse" ||
    instance.enabled === false ||
    !instance.accountGeneration ||
    (instance.nativeHomeMode !== "private" && debug && !instance.debugStateSharing)
  )
    return undefined;
  return {
    accountGeneration: instance.accountGeneration,
    shared: instance.nativeHomeMode !== "private",
  };
}

function museAccountTarget(
  instance: ProviderInstanceConfig,
  provider: ServerProvider | undefined,
  debug: boolean,
) {
  const profile = museProfile(instance, debug);
  if (
    !profile ||
    provider?.driver !== "muse" ||
    !provider.enabled ||
    !provider.installed ||
    provider.accountGeneration !== profile.accountGeneration ||
    !provider.authActions?.login ||
    !provider.authActions.deviceCodeLogin
  )
    return undefined;
  return { ...profile, instanceId: provider.instanceId };
}

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

function withoutProviderInstanceKey<V>(
  record: Readonly<Record<ProviderInstanceId, V>> | undefined,
  key: ProviderInstanceId,
): Record<ProviderInstanceId, V> {
  const next = { ...record } as Record<ProviderInstanceId, V>;
  delete next[key];
  return next;
}

function withoutProviderInstanceFavorites(
  favorites: ReadonlyArray<{ readonly provider: ProviderInstanceId; readonly model: string }>,
  instanceId: ProviderInstanceId,
) {
  return favorites.filter((favorite) => favorite.provider !== instanceId);
}

// Legacy defaults remain in providers; newer built-in accounts (Axiom) live
// entirely in providerInstances and join the rows below without a mirror.
const PROVIDER_SETTINGS = DRIVER_OPTIONS.filter((definition) =>
  Object.hasOwn(DEFAULT_UNIFIED_SETTINGS.providers, definition.value),
).map((definition) => ({ provider: definition.value }));

function ProviderLastChecked({ lastCheckedAt }: { lastCheckedAt: string | null }) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  useRelativeTimeTick();
  const lastCheckedRelative = lastCheckedAt
    ? uiPresentation.formatRelativeTime(lastCheckedAt)
    : null;

  if (!lastCheckedRelative) {
    return null;
  }

  return (
    <span className="text-2xs text-subtle-foreground">
      {lastCheckedRelative.suffix ? (
        <>
          {uiText("Checked ", undefined, undefined, uiLocale)}
          <span className="font-mono tabular-nums">{lastCheckedRelative.value}</span>{" "}
          {lastCheckedRelative.suffix}
        </>
      ) : (
        <>
          {uiText("Checked ", undefined, undefined, uiLocale)}
          {lastCheckedRelative.value}
        </>
      )}
    </span>
  );
}

export function TextGenerationModelSettingsRow() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders().filter(supportsNamingModel);
  const textGenerationModelSelection = uiPresentation.resolveAppModelSelectionState(
    settings,
    serverProviders,
  );
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
  const gitModelInstanceEntries = sortProviderInstanceEntries(
    deriveProviderInstanceEntries(serverProviders),
  );
  const textGenInstanceEntry = gitModelInstanceEntries.find(
    (entry) => entry.instanceId === textGenInstanceId,
  );
  const textGenProvider: ProviderDriverKind =
    textGenInstanceEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const gitModelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    textGenInstanceId,
    textGenModel,
  );
  const isGitWritingModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );

  return (
    <SettingsRow
      searchId="providers.namingModel"
      title={uiText("Automatic naming model", undefined, undefined, uiLocale)}
      description={uiText("Writes chat titles and branch names.", undefined, undefined, uiLocale)}
      resetAction={
        isGitWritingModelDirty ? (
          <SettingResetButton
            label={uiText("automatic naming model", undefined, undefined, uiLocale)}
            onClick={() =>
              updateSettings({
                textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
              })
            }
          />
        ) : null
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <ProviderModelPicker
            activeInstanceId={textGenInstanceId}
            model={textGenModel}
            lockedProvider={null}
            instanceEntries={gitModelInstanceEntries}
            modelOptionsByInstance={gitModelOptionsByInstance}
            triggerVariant="outline"
            triggerClassName="min-w-0 max-w-none shrink-0 text-foreground"
            onInstanceModelChange={(instanceId, model) => {
              updateSettings({
                textGenerationModelSelection: uiPresentation.resolveAppModelSelectionState(
                  {
                    ...settings,
                    textGenerationModelSelection: createModelSelection(instanceId, model),
                  },
                  serverProviders,
                ),
              });
            }}
          />
          <TraitsPicker
            provider={textGenProvider}
            models={
              // Use the exact instance's models so custom text-generation instances
              // keep their own model list instead of falling back to the default kind.
              (textGenInstanceEntry?.models ?? []).map((model) => ({
                ...model,
                ...(textGenProvider === "codex" && model.capabilities
                  ? {
                      capabilities: {
                        ...model.capabilities,
                        optionDescriptors: model.capabilities.optionDescriptors?.filter(
                          (option) => option.id !== "cyberAccessProgram",
                        ),
                      },
                    }
                  : {}),
              }))
            }
            model={textGenModel}
            prompt=""
            onPromptChange={() => {}}
            modelOptions={textGenModelOptions}
            allowPromptInjectedEffort={false}
            triggerVariant="outline"
            triggerClassName="min-w-0 max-w-none shrink-0 text-foreground"
            onModelOptionsChange={(nextOptions) => {
              updateSettings({
                textGenerationModelSelection: uiPresentation.resolveAppModelSelectionState(
                  {
                    ...settings,
                    textGenerationModelSelection: createModelSelection(
                      textGenInstanceId,
                      textGenModel,
                      nextOptions,
                    ),
                  },
                  serverProviders,
                ),
              });
            }}
          />
        </div>
      }
    />
  );
}

/**
 * Opens the server's custom-instructions file (or copies its path when this
 * client cannot launch a local editor). Failures use fixed copy only: the
 * received error can name private paths.
 */
function CustomInstructionsSettingsRow() {
  const uiLocale = useUiLocale();
  const [isOpening, setIsOpening] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorContent, setEditorContent] = useState("");
  const [isLoadingPrompt, setIsLoadingPrompt] = useState(false);
  const [isSavingPrompt, setIsSavingPrompt] = useState(false);
  const nativeEnvironmentId = useWorkspaceEnvironmentId();
  const serverConfig = useServerConfig(nativeEnvironmentId);
  const canOpenLocalEditor = getLocalShellCapabilities(nativeEnvironmentId).canOpenLocalEditor;
  const canEditRemotely =
    !canOpenLocalEditor && Boolean(serverConfig?.environment.capabilities?.serverSystemPrompt);

  const openRemoteEditor = useCallback(() => {
    setIsLoadingPrompt(true);
    setEditorOpen(true);
    const api = ensureWorkspaceApi(nativeEnvironmentId);
    const getPrompt = api.server.getSystemPrompt;
    if (!getPrompt) {
      setIsLoadingPrompt(false);
      setEditorOpen(false);
      return;
    }
    void getPrompt()
      .then((result) => {
        setEditorContent(result.content);
      })
      .catch(() => {
        setEditorOpen(false);
        toastManager.add({
          title: uiText("Unable to load custom instructions", undefined, undefined, uiLocale),
          description: uiText(
            "Check your connection and owner access before trying again.",
            undefined,
            undefined,
            uiLocale,
          ),
          type: "error",
        });
      })
      .finally(() => {
        setIsLoadingPrompt(false);
      });
  }, [nativeEnvironmentId, uiLocale]);

  const saveRemotePrompt = useCallback(() => {
    const api = ensureWorkspaceApi(nativeEnvironmentId);
    const setPrompt = api.server.setSystemPrompt;
    if (!setPrompt) return;
    setIsSavingPrompt(true);
    void setPrompt({ content: editorContent })
      .then((result) => {
        setEditorContent(result.content);
        setEditorOpen(false);
        toastManager.add({
          title: uiText("Custom instructions saved", undefined, undefined, uiLocale),
          type: "success",
        });
      })
      .catch(() => {
        toastManager.add({
          title: uiText("Unable to save custom instructions", undefined, undefined, uiLocale),
          description: uiText(
            "Check your connection and owner access before trying again.",
            undefined,
            undefined,
            uiLocale,
          ),
          type: "error",
        });
      })
      .finally(() => {
        setIsSavingPrompt(false);
      });
  }, [editorContent, nativeEnvironmentId, uiLocale]);

  const openSystemPromptFile = useCallback(() => {
    if (canEditRemotely) {
      openRemoteEditor();
      return;
    }
    setIsOpening(true);
    void Promise.resolve()
      .then(() => {
        const api = ensureWorkspaceApi();
        return api.server.openSystemPromptFile().then(async ({ path }) => {
          if (!canOpenLocalEditor) {
            await copyTextToClipboard(path);
            toastManager.add({
              title: uiText("Path copied", undefined, undefined, uiLocale),
              description: path,
              type: "success",
            });
            return;
          }
          return openInPreferredEditor(api, path);
        });
      })
      .catch(() => {
        toastManager.add({
          title: canOpenLocalEditor
            ? uiText("Unable to open system prompt file", undefined, undefined, uiLocale)
            : uiText("Unable to copy system prompt path", undefined, undefined, uiLocale),
          description: canOpenLocalEditor
            ? uiText("The system prompt file was not opened.", undefined, undefined, uiLocale)
            : uiText("The system prompt path was not copied.", undefined, undefined, uiLocale),
          type: "error",
        });
      })
      .finally(() => {
        setIsOpening(false);
      });
  }, [canEditRemotely, canOpenLocalEditor, openRemoteEditor, uiLocale]);

  return (
    <>
      <SettingsRow
        searchId="providers.customInstructions"
        title={
          <span className="inline-flex items-center gap-1.5">
            {uiText("Custom instructions", undefined, undefined, uiLocale)}
            <InfoTip
              label={uiText("When custom instructions apply", undefined, undefined, uiLocale)}
            >
              {uiText(
                "Codex applies edits at the next session start or resume. Claude may keep its recorded instructions until compaction or a new session. Other providers add them before the first message.",
                undefined,
                undefined,
                uiLocale,
              )}
            </InfoTip>
          </span>
        }
        description={uiText(
          "Applied as session instructions in Codex and Claude.",
          undefined,
          undefined,
          uiLocale,
        )}
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isOpening || isLoadingPrompt}
            onClick={openSystemPromptFile}
          >
            {isOpening || isLoadingPrompt ? (
              <Spinner className="size-4" aria-hidden="true" />
            ) : canOpenLocalEditor ? (
              <FileTextIcon className="size-4" aria-hidden />
            ) : canEditRemotely ? (
              <PencilIcon className="size-4" aria-hidden />
            ) : (
              <CopyIcon className="size-4" aria-hidden />
            )}
            {canOpenLocalEditor
              ? uiText("Open file", undefined, undefined, uiLocale)
              : canEditRemotely
                ? uiText("Edit", undefined, undefined, uiLocale)
                : uiText("Copy path", undefined, undefined, uiLocale)}
          </Button>
        }
      />
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {uiText("Custom instructions", undefined, undefined, uiLocale)}
            </DialogTitle>
            <DialogDescription>
              {uiText(
                "Applied as session instructions on the selected server.",
                undefined,
                undefined,
                uiLocale,
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              value={editorContent}
              onChange={(event) => setEditorContent(event.target.value)}
              disabled={isLoadingPrompt || isSavingPrompt}
              rows={14}
              className="font-mono text-xs"
              placeholder={uiText(
                "Write custom instructions applied to sessions on this server…",
                undefined,
                undefined,
                uiLocale,
              )}
            />
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={isSavingPrompt}
              onClick={() => setEditorOpen(false)}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button
              type="button"
              disabled={isLoadingPrompt || isSavingPrompt}
              onClick={saveRemotePrompt}
            >
              {isSavingPrompt ? <Spinner className="size-4" aria-hidden="true" /> : null}
              {uiText("Save", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function ProviderSettingsPanel({
  accountId,
  onSelectAccount: selectAccount,
}: {
  accountId: ProviderInstanceId | null;
  onSelectAccount: (accountId: ProviderInstanceId | null) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const environmentId = useWorkspaceEnvironmentId();
  const pluginOptions = usePluginDriverOptions();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const quotaConnectionStatus = useWsConnectionStatus();
  const quotaSavedConnectionState = useSavedEnvironmentRuntimeStore((state) =>
    environmentId ? state.byId[environmentId]?.connectionState : undefined,
  );
  const quotaConnected =
    environmentId === primaryEnvironmentId
      ? quotaConnectionStatus.phase === "connected"
      : quotaSavedConnectionState === "connected";
  const remote = useIsSavedRemoteEnvironment(environmentId);
  const remoteRole = useSavedEnvironmentRuntimeStore((state) =>
    environmentId ? state.byId[environmentId]?.role : undefined,
  );
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverConfig = useServerConfig(environmentId);
  const providers = useServerProviders();
  const primaryRole = useSyncExternalStore(
    subscribePrimarySessionRole,
    getPrimarySessionRole,
    getPrimarySessionRole,
  );
  const isOwner = (remote ? remoteRole : primaryRole) === "owner";
  const museConnected =
    !remote ||
    (quotaSavedConnectionState === "connected" &&
      (remoteRole === "owner" || remoteRole === "client"));
  const debug = useServerConfig()?.dataProfile === "debug";
  const [museAction, setMuseAction] = useState<
    | (MuseAccountTarget & {
        readonly environmentId: EnvironmentId | null;
      })
    | null
  >(null);
  const currentMuse =
    museAction && museProfile(settings.providerInstances[museAction.instanceId], debug);
  const museActionCurrent =
    museAction &&
    currentMuse &&
    museConnected &&
    museAction.environmentId === environmentId &&
    museAction.accountGeneration === currentMuse.accountGeneration &&
    museAction.shared === currentMuse.shared &&
    (museAction.action !== "sign-out" || isOwner);
  // Discard the intent before a later settings snapshot could make it match again.
  if (museAction && !museActionCurrent) setMuseAction(null);
  const openMuseAction = useCallback(
    (target: Omit<MuseAccountTarget, "api">) => {
      setMuseAction({ ...target, environmentId, api: ensureWorkspaceApi(environmentId) });
    },
    [environmentId],
  );
  const [addingAccount, setAddingAccount] = useState<AddedProviderAccount>();
  // A legacy account and an optimistic add both lack a generation. Withhold
  // status for the exact local draft until the server supplies its own entry,
  // even if the deleted account's first status arrives after the click.
  const serverProviders = useMemo(
    () =>
      providers.filter((provider) => {
        if (
          addingAccount?.instanceId === provider.instanceId &&
          settings.providerInstances[provider.instanceId] === addingAccount.instance
        )
          return false;
        // Muse publishes this placeholder before the first check. It is neither
        // a missing install nor a reason to consume an Add & log in request.
        return !(
          provider.driver === "muse" &&
          provider.status === "warning" &&
          !provider.installed &&
          provider.auth.status === "unknown"
        );
      }),
    [addingAccount, providers, settings.providerInstances],
  );
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [addAccountIntent, setAddAccount] = useState<{
    readonly initialDriver: ProviderDriverKind | undefined;
    readonly environmentId: EnvironmentId | null;
  } | null>(null);
  const addAccount = addAccountIntent?.environmentId === environmentId ? addAccountIntent : null;
  const [pendingAutoLogin, setPendingAutoLogin] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly displayName: string;
    readonly museGeneration?: string;
  } | null>(null);
  const { busyKeys: updatingProviderDrivers, run: runUpdateOnce } =
    useBusyKeys<ProviderDriverKind>();
  const { busyKeys: restartingProviderRuntimeInstanceIds, run: runRestartOnce } =
    useBusyKeys<ProviderInstanceId>();
  const { busyKeys: loggingInProviderInstanceIds, run: runLoginOnce } =
    useBusyKeys<ProviderInstanceId>();
  const { busyKeys: installingProviderInstanceIds, run: runInstallOnce } =
    useBusyKeys<ProviderInstanceId>();
  const focusAccountBack = useCallback((button: HTMLButtonElement | null) => {
    button?.focus({ preventScroll: true });
  }, []);
  const [deviceLogin, setDeviceLogin] = useState<{
    readonly driver: "codex" | "gemini" | "grok" | "claudeAgent";
    readonly environmentId: EnvironmentId | null;
    readonly instanceId: ProviderInstanceId;
    readonly displayName: string;
    readonly verificationMode?: boolean;
    readonly initialMethod?: ServerProviderLoginMethod;
    readonly api: LocalApi;
  } | null>(null);
  useEffect(() => {
    setDeviceLogin(null);
    setAddingAccount(undefined);
    setPendingAutoLogin(null);
    setAddAccount(null);
  }, [environmentId]);
  const openAddAccount = (initialDriver?: ProviderDriverKind) => {
    setAddAccount({ initialDriver, environmentId });
    if (accountId) selectAccount(null);
  };
  const refreshingRef = useRef(false);

  const providerUpdateCandidates = useMemo(
    () => collectProviderUpdateCandidates(serverProviders),
    [serverProviders],
  );
  const providerUpdateCandidateByInstanceId = useMemo(
    () => new Map(providerUpdateCandidates.map((candidate) => [candidate.instanceId, candidate])),
    [providerUpdateCandidates],
  );
  const visibleProviderSettings = PROVIDER_SETTINGS;
  const textGenerationModelSelection = uiPresentation.resolveAppModelSelectionState(
    settings,
    serverProviders.filter(supportsNamingModel),
  );
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const lastCheckedAt =
    serverProviders.length > 0
      ? serverProviders.reduce(
          (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
          serverProviders[0]!.checkedAt,
        )
      : null;

  const refreshProviders = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    void ensureWorkspaceApi()
      .server.refreshProviders()
      .catch((error: unknown) => {
        console.warn("Failed to refresh providers", error);
      })
      .finally(() => {
        refreshingRef.current = false;
        setIsRefreshingProviders(false);
      });
  }, []);

  const runProviderUpdate = useCallback(
    (candidate: ProviderUpdateCandidate) =>
      runUpdateOnce(candidate.driver, async () => {
        try {
          await ensureWorkspaceApi().server.updateProvider({
            provider: candidate.driver,
            instanceId: candidate.instanceId,
          });
        } catch {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText(
                "Could not update {value0}",
                {
                  value0: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver,
                },
                undefined,
                uiLocale,
              ),
              description: uiText(
                "The provider update command could not be started.",
                undefined,
                undefined,
                uiLocale,
              ),
            }),
          );
        }
      }),
    [runUpdateOnce, uiLocale],
  );

  const runProviderInstall = useCallback(
    async (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly displayName: string;
    }) =>
      runInstallOnce(input.instanceId, async () => {
        try {
          await ensureWorkspaceApi().server.installProvider({
            provider: input.driver,
            instanceId: input.instanceId,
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
        }
      }),
    [runInstallOnce, uiLocale],
  );

  const restartProviderRuntime = useCallback(
    (input: { readonly instanceId: ProviderInstanceId; readonly displayName: string }) =>
      runRestartOnce(input.instanceId, async () => {
        try {
          const api = ensureWorkspaceApi();
          const confirmed = await api.dialogs.confirm(
            uiText(
              "Restart {value0}? Running turns may be interrupted.",
              {
                value0: input.displayName,
              },
              undefined,
              uiLocale,
            ),
          );
          if (!confirmed) {
            return;
          }

          const result = await api.server.restartProviderRuntime({
            instanceId: input.instanceId,
          });
          toastManager.add({
            type: "success",
            title: uiText("{value0} restarted", { value0: input.displayName }, undefined, uiLocale),
            description: uiText(
              "Stopped {count} active {count, plural, one {session} other {sessions}}.",
              { count: result.stoppedSessionCount },
              undefined,
              uiLocale,
            ),
          });
        } catch {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText(
                "Could not restart {value0}",
                { value0: input.displayName },
                undefined,
                uiLocale,
              ),
              description: uiText(
                "The provider runtime restart could not be started.",
                undefined,
                undefined,
                uiLocale,
              ),
            }),
          );
        }
      }),
    [runRestartOnce, uiLocale],
  );

  const logInProvider = useCallback(
    (input: {
      readonly instanceId: ProviderInstanceId;
      readonly displayName: string;
      readonly browser: boolean;
    }) =>
      runLoginOnce(input.instanceId, async () => {
        try {
          const result = await ensureWorkspaceApi().server.loginProvider({
            instanceId: input.instanceId,
          });
          toastManager.add({
            type: "success",
            title:
              result.outcome === "authenticated"
                ? uiText(
                    "{value0} is signed in",
                    { value0: input.displayName },
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "{value0} login opened",
                    { value0: input.displayName },
                    undefined,
                    uiLocale,
                  ),
            description:
              result.outcome === "authenticated"
                ? uiText("Provider status has been refreshed.", undefined, undefined, uiLocale)
                : input.browser
                  ? remote
                    ? uiText(
                        "Complete sign-in in the browser on the server computer. Provider status refreshes automatically when sign-in succeeds.",
                        undefined,
                        undefined,
                        uiLocale,
                      )
                    : uiText(
                        "Complete sign-in in your browser. Provider status refreshes automatically when sign-in succeeds.",
                        undefined,
                        undefined,
                        uiLocale,
                      )
                  : remote
                    ? uiText(
                        "Complete provider sign-in in the PowerShell window on the server PC, then refresh status.",
                        undefined,
                        undefined,
                        uiLocale,
                      )
                    : uiText(
                        "Complete the provider login in the PowerShell window, then refresh status.",
                        undefined,
                        undefined,
                        uiLocale,
                      ),
          });
        } catch {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText(
                "Could not open {value0} login",
                { value0: input.displayName },
                undefined,
                uiLocale,
              ),
              description: uiText(
                "The provider login command could not be started.",
                undefined,
                undefined,
                uiLocale,
              ),
            }),
          );
        }
      }),
    [remote, runLoginOnce, uiLocale],
  );

  const getProviderLoginDisabledReason = useCallback(
    (driver: ProviderDriverKind, liveProvider: ServerProvider | undefined): string | undefined => {
      if (!remote) return undefined;
      if (driver === "muse" && !museConnected) {
        return uiText("Connect to this server before signing in.", undefined, undefined, uiLocale);
      }
      if (driver === "gemini") {
        if (remoteRole !== "owner" && remoteRole !== "client") {
          return uiText(
            "Connect to this server before signing in.",
            undefined,
            undefined,
            uiLocale,
          );
        }
        return !liveProvider?.authActions?.deviceCodeLogin
          ? uiText(
              "Update Cafe on the server to use remote Gemini sign-in.",
              undefined,
              undefined,
              uiLocale,
            )
          : undefined;
      }
      if (driver === "grok") {
        if (remoteRole !== "owner" && remoteRole !== "client") {
          return uiText(
            "Connect to this server before signing in.",
            undefined,
            undefined,
            uiLocale,
          );
        }
        return !liveProvider?.authActions?.deviceCodeLogin
          ? uiText(
              "Update Cafe on the server to use remote Grok sign-in.",
              undefined,
              undefined,
              uiLocale,
            )
          : undefined;
      }
      if (driver === "claudeAgent") {
        if (remoteRole !== "owner" && remoteRole !== "client") {
          return uiText(
            "Connect to this server before signing in.",
            undefined,
            undefined,
            uiLocale,
          );
        }
        return !liveProvider?.authActions?.deviceCodeLogin
          ? uiText(
              "Update Cafe on the server to use remote Claude sign-in.",
              undefined,
              undefined,
              uiLocale,
            )
          : undefined;
      }
      if (driver === "codex") {
        if (remoteRole !== "owner" && remoteRole !== "client") {
          return uiText(
            "Connect to this server before signing in.",
            undefined,
            undefined,
            uiLocale,
          );
        }
        return remoteRole === "client" && !liveProvider?.authActions?.deviceCodeLogin
          ? uiText(
              "Update Cafe and Codex on the server to use device-code sign-in.",
              undefined,
              undefined,
              uiLocale,
            )
          : undefined;
      }
      return undefined;
    },
    [remote, remoteRole, museConnected, uiLocale],
  );

  const startProviderLogin = useCallback(
    (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly displayName: string;
      readonly verificationMode?: boolean;
      readonly useDialog?: boolean;
      readonly initialMethod?: ServerProviderLoginMethod;
    }) => {
      if (input.driver === "gemini") {
        setDeviceLogin({
          driver: "gemini",
          environmentId,
          instanceId: input.instanceId,
          displayName: input.displayName,
          ...(input.verificationMode ? { verificationMode: true } : {}),
          api: ensureWorkspaceApi(environmentId),
        });
        return;
      }
      if (input.driver === "grok") {
        setDeviceLogin({
          driver: "grok",
          environmentId,
          instanceId: input.instanceId,
          displayName: input.displayName,
          api: ensureWorkspaceApi(environmentId),
        });
        return;
      }
      if (input.driver === "claudeAgent" && (remote || input.useDialog)) {
        setDeviceLogin({
          driver: "claudeAgent",
          environmentId,
          instanceId: input.instanceId,
          displayName: input.displayName,
          ...(input.initialMethod ? { initialMethod: input.initialMethod } : {}),
          api: ensureWorkspaceApi(environmentId),
        });
        return;
      }
      if (input.driver === "codex" && remote && remoteRole === "client") {
        setDeviceLogin({
          driver: "codex",
          environmentId,
          instanceId: input.instanceId,
          displayName: input.displayName,
          api: ensureWorkspaceApi(environmentId),
        });
        return;
      }
      void logInProvider({
        instanceId: input.instanceId,
        displayName: input.displayName,
        browser:
          input.driver === "axiom" || input.driver === "codex" || input.driver === "claudeAgent",
      });
    },
    [environmentId, logInProvider, remote, remoteRole],
  );

  useEffect(() => {
    if (!pendingAutoLogin) return;
    if (pendingAutoLogin.environmentId !== environmentId) {
      setPendingAutoLogin(null);
      return;
    }
    const configured = settings.providerInstances?.[pendingAutoLogin.instanceId];
    // A rollback or a second account reusing the ID must not inherit the
    // first user's Add & log in gesture while its initial check is pending.
    if (
      pendingAutoLogin.driver === "muse" &&
      (!museConnected ||
        museAction ||
        deviceLogin ||
        configured?.nativeHomeMode !== "private" ||
        (pendingAutoLogin.museGeneration &&
          pendingAutoLogin.museGeneration !== configured.accountGeneration))
    ) {
      setPendingAutoLogin(null);
      return;
    }
    if (!configured) return;
    if (configured.driver !== pendingAutoLogin.driver || configured.enabled === false) {
      setPendingAutoLogin(null);
      return;
    }
    const liveProvider = serverProviders.find(
      (candidate) =>
        candidate.instanceId === pendingAutoLogin.instanceId &&
        candidate.driver === pendingAutoLogin.driver,
    );
    if (!liveProvider) {
      if (
        pendingAutoLogin.driver === "muse" &&
        configured.accountGeneration &&
        !pendingAutoLogin.museGeneration
      ) {
        setPendingAutoLogin({ ...pendingAutoLogin, museGeneration: configured.accountGeneration });
      }
      return;
    }
    if (pendingAutoLogin.driver === "muse") {
      const profile = museAccountTarget(configured, liveProvider, debug);
      setPendingAutoLogin(null);
      if (
        profile &&
        !profile.shared &&
        liveProvider.auth.status === "unauthenticated" &&
        !getProviderLoginDisabledReason(pendingAutoLogin.driver, liveProvider)
      ) {
        openMuseAction({
          ...profile,
          displayName: configured.displayName?.trim() || pendingAutoLogin.displayName,
          action: "login",
        });
      }
      return;
    }
    const canLogIn =
      liveProvider.authActions?.login === true &&
      liveProvider.installed &&
      liveProvider.auth.status !== "authenticated";
    if (canLogIn) {
      const disabledReason = getProviderLoginDisabledReason(pendingAutoLogin.driver, liveProvider);
      setPendingAutoLogin(null);
      if (disabledReason === undefined) {
        startProviderLogin({
          driver: pendingAutoLogin.driver,
          instanceId: pendingAutoLogin.instanceId,
          displayName: pendingAutoLogin.displayName,
        });
      }
      return;
    }
    // Clear once the initial probe finishes in a state where login is not needed
    // or cannot run (already authenticated, missing CLI, or unsupported runtime).
    if (
      liveProvider.auth.status === "authenticated" ||
      liveProvider.status === "ready" ||
      liveProvider.status === "error" ||
      liveProvider.status === "disabled"
    ) {
      setPendingAutoLogin(null);
    }
  }, [
    environmentId,
    getProviderLoginDisabledReason,
    debug,
    museAction,
    museConnected,
    deviceLogin,
    openMuseAction,
    pendingAutoLogin,
    serverProviders,
    settings.providerInstances,
    startProviderLogin,
  ]);

  const handleAccountCreated = useCallback(
    (created: AddedProviderAccount) => {
      setAddingAccount(created);
      if (!created.startLogin) return;
      setPendingAutoLogin({
        environmentId,
        instanceId: created.instanceId,
        driver: created.driver,
        displayName: created.displayName,
      });
    },
    [environmentId],
  );

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    if (isRetiredProviderDriverKind(instance.driver)) continue;
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const defaultSlotIdsBySource = new Set<string>([
    ...visibleProviderSettings.map((providerSettings) =>
      String(defaultInstanceIdForDriver(providerSettings.provider)),
    ),
    ...Object.keys(DEFAULT_PROVIDER_INSTANCES),
  ]);

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const legacyProviders = settings.providers as Record<string, LegacyProviderSettings>;
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings
    >;
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    const legacyConfig = legacyProviders[providerSettings.provider]!;
    const defaultLegacyConfig = defaultLegacyProviders[providerSettings.provider]!;
    const effectiveInstance: ProviderInstanceConfig =
      explicitInstance ??
      ({
        driver,
        enabled: legacyConfig.enabled,
        config: legacyConfig,
      } satisfies ProviderInstanceConfig);
    const isDirty =
      explicitInstance !== undefined || !Equal.equals(legacyConfig, defaultLegacyConfig);
    rows.push({
      instanceId: defaultInstanceId,
      instance: effectiveInstance,
      driver,
      isDefault: true,
      isDirty,
    });
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({ instanceId: id, instance, driver: instance.driver, isDefault: false });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      const builtInDefault = DEFAULT_PROVIDER_INSTANCES[id];
      const matchesBuiltInDefault = builtInDefault?.driver === instance.driver;
      rows.push({
        instanceId: id,
        instance,
        driver: instance.driver,
        isDefault:
          defaultSlotIdsBySource.has(String(id)) &&
          (builtInDefault === undefined || matchesBuiltInDefault),
        isDirty: matchesBuiltInDefault && !Equal.equals(instance, builtInDefault),
      });
    }
  }

  const updateProviderInstance = (
    row: InstanceRow,
    next: ProviderInstanceConfig,
    options?: {
      readonly textGenerationModelSelection?: Parameters<
        typeof buildProviderInstanceUpdatePatch
      >[0]["textGenerationModelSelection"];
    },
  ) => {
    updateSettings(
      buildProviderInstanceUpdatePatch({
        settings,
        instanceId: row.instanceId,
        instance: next,
        driver: row.driver,
        isDefault: row.isDefault,
        textGenerationModelSelection: options?.textGenerationModelSelection,
      }),
    );
  };

  const deleteProviderInstance = (id: ProviderInstanceId) => {
    setPendingAutoLogin((current) => (current?.instanceId === id ? null : current));
    updateSettings({
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, id),
      providerModelPreferences: withoutProviderInstanceKey(settings.providerModelPreferences, id),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], id),
      ...(settings.defaultProviderInstanceId === id ? { defaultProviderInstanceId: null } : {}),
    });
  };

  const updateProviderModelPreferences = (
    instanceId: ProviderInstanceId,
    next: {
      readonly hiddenModels: ReadonlyArray<string>;
      readonly modelOrder: ReadonlyArray<string>;
    },
  ) => {
    const hiddenModels = [...new Set(next.hiddenModels.filter((slug) => slug.trim().length > 0))];
    const modelOrder = [...new Set(next.modelOrder.filter((slug) => slug.trim().length > 0))];
    const rest = withoutProviderInstanceKey(settings.providerModelPreferences, instanceId);
    updateSettings({
      providerModelPreferences:
        hiddenModels.length === 0 && modelOrder.length === 0
          ? rest
          : {
              ...rest,
              [instanceId]: {
                hiddenModels,
                modelOrder,
              },
            },
    });
  };

  const updateProviderFavoriteModels = (
    instanceId: ProviderInstanceId,
    nextFavoriteModels: ReadonlyArray<string>,
  ) => {
    const favoriteModels = [
      ...new Set(nextFavoriteModels.map((slug) => slug.trim()).filter((slug) => slug.length > 0)),
    ];
    updateSettings({
      favorites: [
        ...withoutProviderInstanceFavorites(settings.favorites ?? [], instanceId),
        ...favoriteModels.map((model) => ({ provider: instanceId, model })),
      ],
    });
  };

  const resetDefaultInstance = (driverKind: ProviderDriverKind) => {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
    const defaultLegacyProvider = defaultLegacyProviders[driverKind];
    if (
      defaultLegacyProvider === undefined &&
      DEFAULT_PROVIDER_INSTANCES[defaultInstanceId] === undefined
    )
      return;
    updateSettings({
      ...(defaultLegacyProvider !== undefined
        ? {
            providers: {
              ...settings.providers,
              [driverKind]: defaultLegacyProvider,
            } as typeof settings.providers,
          }
        : {}),
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, defaultInstanceId),
      providerModelPreferences: withoutProviderInstanceKey(
        settings.providerModelPreferences,
        defaultInstanceId,
      ),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], defaultInstanceId),
    });
  };

  const selectedAccount = rows.find((row) => row.instanceId === accountId);
  const accountRows = (selectedAccount ? [selectedAccount] : rows).map((row) => {
    const isFirstRowForDriver = rows.find((candidate) => candidate.driver === row.driver) === row;
    const liveProvider = serverProviders.find(
      (candidate) => candidate.instanceId === row.instanceId,
    );
    const pluginAccount = isPluginProviderAccount(row.instance.config)
      ? row.instance.config
      : undefined;
    const driverOption =
      uiPresentation.getDriverOption(row.driver) ??
      (pluginAccount
        ? (pluginOptions.find(
            (option) => option.value === row.driver && option.pluginId === pluginAccount.pluginId,
          ) ??
          (liveProvider?.pluginDriver?.pluginId === pluginAccount.pluginId
            ? pluginDriverOption(row.driver, liveProvider.pluginDriver)
            : undefined))
        : undefined);
    const updateCandidate = liveProvider
      ? providerUpdateCandidateByInstanceId.get(liveProvider.instanceId)
      : undefined;
    const isDriverUpdateRunning =
      updateCandidate !== undefined &&
      (updatingProviderDrivers.has(updateCandidate.driver) ||
        serverProviders.some(
          (provider) =>
            provider.driver === updateCandidate.driver && isProviderUpdateActive(provider),
        ));
    const showInlineUpdateButton =
      updateCandidate !== undefined &&
      hasOneClickUpdateProviderCandidate(updateCandidate, serverProviders);
    const canRunInlineUpdate =
      updateCandidate !== undefined &&
      canOneClickUpdateProviderCandidate(updateCandidate, serverProviders) &&
      !updatingProviderDrivers.has(updateCandidate.driver);
    const modelPreferences = settings.providerModelPreferences?.[row.instanceId] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    const favoriteModels = (settings.favorites ?? [])
      .filter((favorite) => favorite.provider === row.instanceId)
      .map((favorite) => favorite.model);
    const resetLabel = driverOption?.label ?? String(row.driver);
    const providerDisplayName =
      row.instance.displayName?.trim() || driverOption?.label || String(row.driver);
    const muse = museAccountTarget(row.instance, liveProvider, debug);
    const museTarget = muse && { ...muse, displayName: providerDisplayName };
    const canLogInProvider =
      row.driver !== "muse" &&
      liveProvider?.authActions?.login === true &&
      liveProvider.installed &&
      liveProvider.auth.status !== "authenticated" &&
      (row.instance.enabled ?? true);
    const headerAction =
      row.isDefault && row.isDirty ? (
        <SettingResetButton
          label={uiText("{value0} provider settings", { value0: resetLabel }, undefined, uiLocale)}
          onClick={() => resetDefaultInstance(row.driver)}
        />
      ) : null;
    return (
      <ProviderInstanceCard
        key={row.instanceId}
        instanceId={row.instanceId}
        instance={row.instance}
        driverOption={driverOption}
        liveProvider={liveProvider}
        geminiQuotaTarget={
          quotaConnected ? geminiQuotaTarget(environmentId, liveProvider) : undefined
        }
        quotaContext={
          environmentId && row.driver === "claudeAgent"
            ? {
                environmentId,
                input: { instanceId: row.instanceId },
                scopeRevision: providerSkillsScopeRevision({
                  cwd: null,
                  instanceId: row.instanceId,
                  settings,
                  snapshot: liveProvider ?? null,
                }),
                connected: quotaConnected,
              }
            : undefined
        }
        isSettingsOpen={selectedAccount !== undefined}
        onSettingsOpenChange={(open) => {
          if (open) {
            setAddAccount(null);
            selectAccount(row.instanceId);
          }
        }}
        isDefaultProvider={settings.defaultProviderInstanceId === row.instanceId}
        onSetDefaultProvider={(next) =>
          updateSettings({ defaultProviderInstanceId: next ? row.instanceId : null })
        }
        onUpdate={(next) => {
          const wasEnabled = row.instance.enabled ?? true;
          const isDisabling = next.enabled === false && wasEnabled;
          const shouldClearTextGen = isDisabling && textGenInstanceId === row.instanceId;
          if (shouldClearTextGen) {
            updateProviderInstance(row, next, {
              textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
            });
          } else {
            updateProviderInstance(row, next);
          }
        }}
        onDelete={row.isDefault ? undefined : () => deleteProviderInstance(row.instanceId)}
        headerAction={headerAction}
        hiddenModels={modelPreferences.hiddenModels}
        favoriteModels={favoriteModels}
        modelOrder={modelPreferences.modelOrder}
        onHiddenModelsChange={(hiddenModels) =>
          updateProviderModelPreferences(row.instanceId, {
            ...modelPreferences,
            hiddenModels,
          })
        }
        onFavoriteModelsChange={(favoriteModels) =>
          updateProviderFavoriteModels(row.instanceId, favoriteModels)
        }
        onModelOrderChange={(modelOrder) =>
          updateProviderModelPreferences(row.instanceId, {
            ...modelPreferences,
            modelOrder,
          })
        }
        onRunInstall={
          !remote &&
          liveProvider &&
          !liveProvider.installed &&
          (liveProvider.installCapabilities?.canInstall ??
            serverConfig?.providerInstallCapabilities?.[row.driver]?.canInstall ??
            false)
            ? () =>
                void runProviderInstall({
                  driver: row.driver,
                  instanceId: row.instanceId,
                  displayName: providerDisplayName,
                })
            : undefined
        }
        isInstalling={
          installingProviderInstanceIds.has(row.instanceId) || isProviderInstallActive(liveProvider)
        }
        onRunUpdate={
          showInlineUpdateButton && updateCandidate
            ? () => {
                if (!canRunInlineUpdate) {
                  return;
                }
                void runProviderUpdate(updateCandidate);
              }
            : undefined
        }
        isUpdating={showInlineUpdateButton ? isDriverUpdateRunning : undefined}
        onSignOut={
          museTarget && museConnected && isOwner && liveProvider?.auth.status === "authenticated"
            ? () => openMuseAction({ ...museTarget, action: "sign-out" })
            : undefined
        }
        onLogIn={
          museTarget
            ? () =>
                openMuseAction({
                  ...museTarget,
                  action:
                    liveProvider?.auth.status === "authenticated" ? "reauthenticate" : "login",
                })
            : canLogInProvider
              ? () =>
                  startProviderLogin({
                    driver: row.driver,
                    instanceId: row.instanceId,
                    displayName: providerDisplayName,
                    ...(liveProvider?.authActions?.verificationRequired
                      ? { verificationMode: true }
                      : {}),
                  })
              : undefined
        }
        onLogInWithOptions={
          row.driver === "claudeAgent" &&
          canLogInProvider &&
          !remote &&
          liveProvider?.authActions?.deviceCodeLogin === true
            ? () =>
                startProviderLogin({
                  driver: row.driver,
                  instanceId: row.instanceId,
                  displayName: providerDisplayName,
                  useDialog: true,
                })
            : undefined
        }
        loginDisabledReason={
          museTarget || canLogInProvider
            ? getProviderLoginDisabledReason(row.driver, liveProvider)
            : undefined
        }
        isLoggingIn={
          loggingInProviderInstanceIds.has(row.instanceId) ||
          pendingAutoLogin?.instanceId === row.instanceId
        }
        onAddAccount={
          isFirstRowForDriver && driverOption && !driverOption.pluginId
            ? () => openAddAccount(row.driver)
            : undefined
        }
        onRestartRuntime={
          canRestartProviderRuntime(row.driver)
            ? () =>
                void restartProviderRuntime({
                  instanceId: row.instanceId,
                  displayName: providerDisplayName,
                })
            : undefined
        }
        isRestartingRuntime={restartingProviderRuntimeInstanceIds.has(row.instanceId)}
      />
    );
  });

  const settingsPage = (
    <SettingsPageContainer
      key={selectedAccount ? `account:${selectedAccount.instanceId}` : "accounts"}
      title={selectedAccount ? undefined : uiText("Agents", undefined, undefined, uiLocale)}
    >
      {selectedAccount ? (
        <div className="space-y-3">
          <Button
            variant="ghost"
            size="sm"
            ref={focusAccountBack}
            onClick={() => selectAccount(null)}
          >
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            {uiText("Back to accounts", undefined, undefined, uiLocale)}
          </Button>
          <SettingsSection>{accountRows}</SettingsSection>
        </div>
      ) : (
        <>
          <SettingsSection title={uiText("Defaults", undefined, undefined, uiLocale)}>
            <CustomInstructionsSettingsRow />
            <TextGenerationModelSettingsRow />
          </SettingsSection>
          <SettingsSection
            title={uiText("Accounts", undefined, undefined, uiLocale)}
            searchId="providers.accounts"
            headerAction={
              <div className="flex items-center gap-1.5">
                <ProviderLastChecked lastCheckedAt={lastCheckedAt} />
                {addAccount ? null : (
                  <Button size="xs" variant="outline" onClick={() => openAddAccount()}>
                    <PlusIcon className="size-3" />
                    {uiText("Add account", undefined, undefined, uiLocale)}
                  </Button>
                )}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                        disabled={isRefreshingProviders}
                        onClick={() => void refreshProviders()}
                        aria-label={uiText(
                          "Refresh provider status",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                      >
                        {isRefreshingProviders ? (
                          <Spinner aria-hidden="true" className="size-3" />
                        ) : (
                          <RefreshCwIcon className="size-3" />
                        )}
                      </Button>
                    }
                  />
                  <TooltipPopup side="top">
                    {uiText("Refresh provider status", undefined, undefined, uiLocale)}
                  </TooltipPopup>
                </Tooltip>
              </div>
            }
          >
            <SettingsReveal open={addAccount !== null}>
              {addAccount ? (
                <AddProviderInstanceForm
                  key={addAccount.initialDriver ?? "choose"}
                  initialDriver={addAccount.initialDriver}
                  pluginOptions={pluginOptions}
                  onClose={() => setAddAccount(null)}
                  onCreated={handleAccountCreated}
                />
              ) : null}
            </SettingsReveal>
            <div>{accountRows}</div>
          </SettingsSection>

          <AgentAccessSettingsSection />
        </>
      )}

      {deviceLogin &&
        deviceLogin.environmentId === environmentId &&
        (deviceLogin.driver === "gemini" ? (
          <GeminiRemoteLoginDialog
            api={deviceLogin.api}
            instanceId={deviceLogin.instanceId}
            displayName={deviceLogin.displayName}
            verificationMode={deviceLogin.verificationMode}
            onClose={() => setDeviceLogin(null)}
          />
        ) : deviceLogin.driver === "grok" ? (
          <GrokDeviceLoginDialog
            key={deviceLogin.instanceId}
            api={deviceLogin.api}
            instanceId={deviceLogin.instanceId}
            displayName={deviceLogin.displayName}
            onClose={() => setDeviceLogin(null)}
          />
        ) : deviceLogin.driver === "claudeAgent" ? (
          <ClaudeLoginDialog
            api={deviceLogin.api}
            instanceId={deviceLogin.instanceId}
            displayName={deviceLogin.displayName}
            initialMethod={deviceLogin.initialMethod}
            onClose={() => setDeviceLogin(null)}
          />
        ) : (
          <CodexDeviceLoginDialog
            api={deviceLogin.api}
            instanceId={deviceLogin.instanceId}
            displayName={deviceLogin.displayName}
            onClose={() => setDeviceLogin(null)}
          />
        ))}
    </SettingsPageContainer>
  );
  // Switching between the list and account detail remounts the keyed settings
  // page. A browser sign-in belongs to the original gesture, never the page key.
  return (
    <>
      {settingsPage}
      {museAction && museActionCurrent && (
        <MuseAccountDialog
          key={museAction.accountGeneration}
          target={museAction}
          onClose={() => setMuseAction(null)}
        />
      )}
    </>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  formatRelativeTime,
  getDriverOption,
  resolveAppModelSelectionState,
};
