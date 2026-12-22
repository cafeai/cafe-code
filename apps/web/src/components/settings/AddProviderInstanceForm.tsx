import { useUiLocale, useUiPresentation, UiMessage } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { supportsPrivateProviderHome } from "@cafecode/shared/serverSettings";
import { ChevronRightIcon } from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  defaultInstanceIdForDriver,
  DEFAULT_PROVIDER_INSTANCES,
  ProviderInstanceId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
} from "@cafecode/contracts";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { useServerConfig } from "../../rpc/serverState";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { DRIVER_OPTION_BY_VALUE, DRIVER_OPTIONS } from "./providerDriverMeta";
import {
  MuseLoginDescription,
  PrivateGeminiProfileDescription,
  ProviderAccentColorPicker,
  useHiddenProviderSettingsFieldKeys,
} from "./ProviderInstanceCard";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

function OptionalMark() {
  const uiLocale = useUiLocale();

  return (
    <span className="font-normal text-subtle-foreground">
      {uiText("(optional)", undefined, undefined, uiLocale)}
    </span>
  );
}

/**
 * Normalize a user-provided label into a slug suffix for the instance id.
 * Named accounts prefix the label with the driver slug — e.g. label "Work"
 * on driver "codex" becomes `codex_work`. Output is trimmed to 48 chars so the
 * final composed id stays under the 64-char slug cap enforced by
 * `ProviderInstanceId` in `@cafecode/contracts`.
 */
function slugifyLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

function deriveInstanceId(
  driver: ProviderDriverKind,
  label: string,
  existing: ReadonlySet<string>,
): string {
  const slug = slugifyLabel(label);
  const base = (slug ? `${driver}_${slug}` : String(driver)).slice(0, 64);
  let candidate = base;
  for (let index = 2; existing.has(candidate); index += 1) {
    const suffix = `_${index}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return candidate;
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
const DEFAULT_DRIVER_OPTION = DRIVER_OPTIONS[0]!;
const EMPTY_CONFIG_DRAFT: Record<string, unknown> = {};

/**
 * Validate an instance id against the same slug rules the server applies in
 * `ProviderInstanceId` (see `packages/contracts/src/providerInstance.ts`).
 * Returns a user-facing error string, or `null` if valid.
 */
function validateInstanceId(id: string, existing: ReadonlySet<string>): string | null {
  if (id.length === 0) return uiText("Instance ID is required.");
  if (id.length > 64) return uiText("Instance ID must be 64 characters or fewer.");
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return uiText(
      "Instance ID must start with a letter and use only letters, digits, ''-'', or ''_''.",
    );
  }
  if (existing.has(id)) return uiText("An instance named ''{id}'' already exists.", { id });
  return null;
}

export interface AddedProviderAccount {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly startLogin: boolean;
  readonly instance: ProviderInstanceConfig;
}

function supportsInAppAccountLogin(driver: ProviderDriverKind): boolean {
  return driver === "gemini" || driver === "grok" || driver === "codex" || driver === "claudeAgent";
}

export function AddProviderInstanceForm({
  initialDriver,
  onClose,
  onCreated,
}: {
  initialDriver?: ProviderDriverKind | undefined;
  onClose: () => void;
  onCreated: (created: AddedProviderAccount) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const isDebugDataProfile = useServerConfig()?.dataProfile === "debug";
  const [driver, setDriver] = useState(initialDriver ?? DEFAULT_DRIVER_KIND);
  const [shareMuseState, setShareMuseState] = useState(false);
  const [label, setLabel] = useState("");
  const [accentColor, setAccentColor] = useState("");
  const [customId, setCustomId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [existingHomes, setExistingHomes] = useState<ReadonlySet<ProviderDriverKind>>(new Set());
  const [configByDriver, setConfigByDriver] = useState<Record<string, Record<string, unknown>>>({});
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const instanceIdInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const driverGroup = useRef<HTMLDivElement>(null);

  const existingIds = useMemo(
    () =>
      new Set([
        ...Object.keys(DEFAULT_PROVIDER_INSTANCES),
        ...Object.keys(settings.providers).map((driver) =>
          String(defaultInstanceIdForDriver(ProviderDriverKind.make(driver))),
        ),
        ...Object.keys(settings.providerInstances ?? {}),
      ]),
    [settings.providerInstances, settings.providers],
  );
  const museConfigured = Object.values(settings.providerInstances ?? {}).some(
    (instance) => instance.driver === "muse",
  );
  const needsMuseConsent = driver === "muse" && isDebugDataProfile;
  const cannotAdd = (driver === "muse" && museConfigured) || (needsMuseConsent && !shareMuseState);
  const instanceId = customId ?? deriveInstanceId(driver, label, existingIds);
  const instanceIdError = uiPresentation.validateInstanceId(instanceId, existingIds);
  const showInstanceIdError = hasAttemptedSubmit && instanceIdError !== null;
  const driverOption =
    uiPresentation.DRIVER_OPTION_BY_VALUE[driver] ?? uiPresentation.DEFAULT_DRIVER_OPTION;
  const configDraft = configByDriver[driver] ?? EMPTY_CONFIG_DRAFT;
  const supportsPrivateHome = supportsPrivateProviderHome(driver);
  const privateHome = supportsPrivateHome && !existingHomes.has(driver);
  const canAddAndLogIn = privateHome && supportsInAppAccountLogin(driver);
  const hiddenSettingsFieldKeys = useHiddenProviderSettingsFieldKeys(configDraft, privateHome);

  useEffect(() => {
    const firstControl = initialDriver
      ? nameInput.current
      : driverGroup.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    firstControl?.focus();
  }, [initialDriver]);

  useEffect(() => {
    if (advancedOpen && showInstanceIdError) instanceIdInput.current?.focus();
  }, [advancedOpen, showInstanceIdError]);

  const handleSave = (startLogin: boolean) => {
    if (cannotAdd) return;
    setHasAttemptedSubmit(true);
    if (instanceIdError !== null) {
      setAdvancedOpen(true);
      instanceIdInput.current?.focus();
      return;
    }

    const config = { ...configDraft };
    if (privateHome) delete config.homePath;
    const normalizedAccentColor = normalizeProviderAccentColor(accentColor);
    const trimmedLabel = label.trim();
    const sharedDebugState =
      isDebugDataProfile &&
      (driver === "muse" ? shareMuseState : supportsPrivateHome && !privateHome);
    const nextInstance: ProviderInstanceConfig = {
      driver,
      enabled: true,
      ...(supportsPrivateHome ? { nativeHomeMode: privateHome ? "private" : "existing" } : {}),
      ...(sharedDebugState ? { debugStateSharing: true } : {}),
      ...(trimmedLabel ? { displayName: trimmedLabel } : {}),
      ...(normalizedAccentColor ? { accentColor: normalizedAccentColor } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
    const brandedId = ProviderInstanceId.make(instanceId);
    try {
      updateSettings({
        providerInstances: { ...settings.providerInstances, [brandedId]: nextInstance },
      });
      onCreated({
        instanceId: brandedId,
        driver,
        displayName: trimmedLabel || driverOption.label,
        instance: nextInstance,
        startLogin: startLogin && canAddAndLogIn,
      });
      onClose();
    } catch {
      toastManager.add({
        type: "error",
        title: uiText("Could not add provider", undefined, undefined, uiLocale),
        description: uiText("Update failed.", undefined, undefined, uiLocale),
      });
    }
  };

  return (
    <div className="grid gap-3 border-b border-border-subtle px-4 py-4 sm:px-5">
      <h3 className="text-ui font-semibold">
        {initialDriver === driver
          ? uiText("Add {provider} account", { provider: driverOption.label }, undefined, uiLocale)
          : uiText("Add account", undefined, undefined, uiLocale)}
      </h3>
      <div className="grid gap-2">
        <span id="add-account-provider" className="text-xs font-medium text-muted-foreground">
          {uiText("Provider", undefined, undefined, uiLocale)}
        </span>
        <RadioGroup
          ref={driverGroup}
          value={driver}
          onValueChange={(value) => setDriver(ProviderDriverKind.make(value))}
          aria-labelledby="add-account-provider"
          className="flex-row flex-wrap gap-2"
        >
          {uiPresentation.DRIVER_OPTIONS.map((option) => {
            const Icon = option.icon;
            return (
              <RadioPrimitive.Root
                key={option.value}
                value={option.value}
                className={cn(
                  "focus-ring inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground",
                  option.value === driver
                    ? "border-primary/50 bg-primary/10 text-foreground"
                    : "border-border-subtle",
                )}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden />
                {option.label}
                {option.badgeLabel ? (
                  <Badge variant="warning" size="sm">
                    {option.badgeLabel}
                  </Badge>
                ) : null}
              </RadioPrimitive.Root>
            );
          })}
        </RadioGroup>
      </div>

      {driver === "muse" ? (
        museConfigured ? (
          <p className="text-xs text-muted-foreground">
            {uiText(
              "Muse Code already uses the server’s shared CLI login. Manage it in Accounts.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        ) : (
          <>
            <MuseLoginDescription />
            {needsMuseConsent ? (
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <label htmlFor="add-provider-muse-sharing" className="text-xs font-medium">
                    {uiText("Allow shared native provider state", undefined, undefined, uiLocale)}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {uiText(
                      "Muse Code requires Debug to share the CLI sign-in, configuration and history with Production.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </p>
                </div>
                <Switch
                  id="add-provider-muse-sharing"
                  checked={shareMuseState}
                  onCheckedChange={setShareMuseState}
                />
              </div>
            ) : null}
          </>
        )
      ) : null}
      {driver === "gemini" ? (
        <p className="text-xs text-muted-foreground">
          {privateHome ? (
            <PrivateGeminiProfileDescription />
          ) : (
            uiText(
              "This account uses the server’s existing Antigravity sign-in, history and quota.",
              undefined,
              undefined,
              uiLocale,
            )
          )}
        </p>
      ) : null}

      <label className="grid gap-1.5">
        <span className="text-xs font-medium">
          <UiMessage message={"Display name <slot1></slot1>"} slots={{ slot1: <OptionalMark /> }} />
        </span>
        <Input
          ref={nameInput}
          className="sm:max-w-64"
          placeholder={uiText("e.g. Work or Personal", undefined, undefined, uiLocale)}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </label>

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger className="group focus-ring inline-flex items-center gap-1.5 rounded-md py-1 text-xs font-medium text-muted-foreground hover:text-foreground">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 transition-transform duration-(--duration-fast) group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
          />
          {uiText("Advanced", undefined, undefined, uiLocale)}
        </CollapsibleTrigger>
        <CollapsiblePanel className="-mx-1 px-1">
          <div className="grid gap-4 pt-3 pb-1">
            {driver === "gemini" ? (
              <p className="text-xs text-muted-foreground">
                {uiText(
                  "Antigravity CLI 1.5.28 or newer shows the signed-in email; a display name and color still help tell Gemini accounts apart.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
            ) : null}
            <ProviderAccentColorPicker
              label={uiText("Accent color", undefined, undefined, uiLocale)}
              customColorLabel={uiText(
                "Custom provider accent color",
                undefined,
                undefined,
                uiLocale,
              )}
              value={accentColor}
              onCommit={setAccentColor}
            />
            <label className="grid gap-1.5">
              <span className="text-xs font-medium">
                {uiText("Instance ID", undefined, undefined, uiLocale)}
              </span>
              <Input
                ref={instanceIdInput}
                className="sm:max-w-64"
                value={instanceId}
                onChange={(event) => setCustomId(event.target.value)}
                aria-invalid={showInstanceIdError}
                aria-describedby={showInstanceIdError ? "add-account-id-error" : undefined}
              />
              {showInstanceIdError ? (
                <span
                  id="add-account-id-error"
                  role="alert"
                  className="text-xs text-destructive-foreground"
                >
                  {instanceIdError}
                </span>
              ) : null}
            </label>

            {supportsPrivateHome ? (
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <label htmlFor="add-provider-private-home" className="text-xs font-medium">
                    {driver === "gemini"
                      ? uiText("Create a separate Gemini profile", undefined, undefined, uiLocale)
                      : uiText("Create a private provider home", undefined, undefined, uiLocale)}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {driver === "gemini"
                      ? uiText(
                          "Separate profiles require Antigravity CLI 1.5.16 or newer. Turn this off to use the same Google login as the terminal.",
                          undefined,
                          undefined,
                          uiLocale,
                        )
                      : privateHome
                        ? uiText(
                            "Keep this account’s sign-in, history, and usage limits separate from your other accounts.",
                            undefined,
                            undefined,
                            uiLocale,
                          )
                        : uiText(
                            "Use existing native sign-in and history, including any custom home you specify.",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                  </p>
                </div>
                <Switch
                  id="add-provider-private-home"
                  checked={privateHome}
                  onCheckedChange={(checked) =>
                    setExistingHomes((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(driver);
                      else next.add(driver);
                      return next;
                    })
                  }
                />
              </div>
            ) : null}
            <ProviderSettingsForm
              definition={driverOption}
              value={configDraft}
              idPrefix={`add-provider-${driver}`}
              hiddenFieldKeys={hiddenSettingsFieldKeys}
              onChange={(config) =>
                setConfigByDriver((current) => ({
                  ...current,
                  [driver]: config ?? EMPTY_CONFIG_DRAFT,
                }))
              }
            />
          </div>
        </CollapsiblePanel>
      </Collapsible>

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose}>
          {uiText("Cancel", undefined, undefined, uiLocale)}
        </Button>
        <Button
          variant={canAddAndLogIn ? "outline" : "default"}
          size="sm"
          disabled={cannotAdd}
          onClick={() => handleSave(false)}
        >
          {uiText("Add account", undefined, undefined, uiLocale)}
        </Button>
        {canAddAndLogIn ? (
          <Button size="sm" onClick={() => handleSave(true)}>
            {uiText("Add & log in", undefined, undefined, uiLocale)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const UI_PRESENTATION_SOURCES = {
  DEFAULT_DRIVER_OPTION,
  DRIVER_OPTIONS,
  DRIVER_OPTION_BY_VALUE,
  validateInstanceId,
};
