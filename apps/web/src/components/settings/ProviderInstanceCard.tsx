import { useUiLocale, useUiPresentation } from "~/i18n";
("use client");

import { uiText } from "@cafecode/shared/i18n";
import { DEFAULT_CODEX_POST_TURN_PERCENT } from "@cafecode/shared/codexCompaction";
import { UiMessage } from "~/i18n";
import {
  ArrowUpCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  LogInIcon,
  LogOutIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  isProviderDriverKind,
  isPluginProviderAccount,
  validCodexContextWindowOverride,
  validCodexPostTurnPercent,
  type ProviderInstanceConfig,
  type ProviderInstanceDefaultOption,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@cafecode/contracts";

import { cn } from "../../lib/utils";
import { codexManualTokenLimit } from "../../codexContextWindow";
import { CodexPostTurnControl, postTurnMode } from "../chat/CodexPostTurnControl";
import { ProviderUsageResetButton } from "../ProviderUsageResetButton";
import { ProviderAccountQuotaDetails } from "../ProviderAccountQuotaDetails";
import { useProviderQuota, type ProviderQuotaContext } from "../chat/useProviderQuota";
import type { GeminiQuotaTarget } from "../chat/useGeminiQuotaRefresh";
import { ensureWorkspaceApi } from "../../environments/workspaceApi";
import {
  formatCodexRateLimitPresentation,
  accountQuotaStatus,
  shouldSurfaceProviderAccountRateLimits,
} from "../../lib/codexRateLimits";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { supportsCustomModels } from "../../modelSelection";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { useServerConfig } from "../../rpc/serverState";
import { subagentLimitKey, validSubagentLimit } from "../../subagentConcurrency";
import {
  buildAccountSubagentLimitUpdate,
  resolveAccountSubagentLimitField,
  type AccountSubagentLimitField,
} from "./providerAccountSubagentLimit";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { InfoTip } from "../ui/info-tip";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { DriverOption } from "./providerDriverMeta";
import { ProviderSettingsForm, readProviderConfigString } from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderUpdateFailureDetails } from "./ProviderUpdateFailureDetails";
import {
  getProviderInstallStatusLabel,
  getProviderInstallStepIndex,
  INSTALL_PHASE_STEP_COUNT,
  isProviderInstallActive,
} from "./providerInstallPresentation";
import { GrokSandboxSettings } from "./GrokSandboxSettings";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import {
  getProviderVersionAdvisoryPresentation,
  PROVIDER_STATUS_STYLES,
  getProviderSummary,
  getProviderCredentialExpiryPresentation,
  getProviderVersionLabel,
  type ProviderStatusKey,
} from "./providerStatus";
import { settingsSearchAnchorProps } from "./settingsLayout";
import { settingsSearchProviderAnchorId } from "./settingsSearchIndex";

// Accent colours are user data (a per-account marker), not theme colours, so
// these preset values are deliberately literal.
export const PROVIDER_ACCENT_SWATCHES = [
  "#2563eb",
  "#16a34a",
  "#ea580c",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
] as const;

const ACCENT_SWATCH_CLASS_NAME =
  "focus-ring relative size-6 shrink-0 cursor-pointer rounded-full border border-border transition-transform duration-(--duration-fast) ease-out hover:scale-105";
// Selection uses a neutral ring so it stays distinct from the accent focus ring.
const ACCENT_SWATCH_SELECTED_CLASS_NAME =
  "ring-2 ring-foreground ring-offset-2 ring-offset-popover";
// The custom-colour swatch shows a colour wheel until a custom colour is chosen.
const ACCENT_COLOR_WHEEL_CLASS_NAME =
  "bg-[conic-gradient(from_40deg,#ef4444,#f97316,#facc15,#22c55e,#06b6d4,#3b82f6,#8b5cf6,#ef4444)]";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const EMPTY_PROVIDER_ENVIRONMENT: ReadonlyArray<ProviderInstanceEnvironmentVariable> = [];

let environmentVariableDraftId = 0;
const nextEnvironmentVariableDraftId = () => `provider-env-${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly savedName?: string;
  readonly dirty?: boolean;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
): EnvironmentDraftRow {
  return {
    id: nextEnvironmentVariableDraftId(),
    savedName: variable.name,
    dirty: false,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

function environmentVariableEquals(
  a: ProviderInstanceEnvironmentVariable,
  b: ProviderInstanceEnvironmentVariable,
): boolean {
  return (
    a.name === b.name &&
    a.value === b.value &&
    a.sensitive === b.sensitive &&
    Boolean(a.valueRedacted) === Boolean(b.valueRedacted)
  );
}

function environmentListEquals(
  a: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  b: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return (
    a.length === b.length && a.every((entry, index) => environmentVariableEquals(entry, b[index]!))
  );
}

function reconcileEnvironmentRows(
  currentRows: ReadonlyArray<EnvironmentDraftRow>,
  nextServerEnvironment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReadonlyArray<EnvironmentDraftRow> {
  const nextByName = new Map(nextServerEnvironment.map((entry) => [entry.name, entry] as const));
  const matchedServerNames = new Set<string>();
  const keptRows: EnvironmentDraftRow[] = [];

  for (const row of currentRows) {
    if (row.savedName === undefined) {
      keptRows.push(row);
      continue;
    }
    const serverEntry = nextByName.get(row.savedName);
    if (serverEntry !== undefined) {
      matchedServerNames.add(serverEntry.name);
      if (row.dirty) {
        keptRows.push(row);
      } else {
        keptRows.push({
          id: row.id,
          savedName: serverEntry.name,
          dirty: false,
          name: serverEntry.name,
          value: serverEntry.value,
          sensitive: serverEntry.sensitive,
          ...(serverEntry.valueRedacted !== undefined
            ? { valueRedacted: serverEntry.valueRedacted }
            : {}),
        });
      }
    } else if (row.dirty) {
      keptRows.push(row);
    }
  }

  const addedServerRows: EnvironmentDraftRow[] = [];
  for (const serverEntry of nextServerEnvironment) {
    if (!matchedServerNames.has(serverEntry.name)) {
      addedServerRows.push(makeEnvironmentDraftRow(serverEntry));
    }
  }

  if (addedServerRows.length === 0) {
    return keptRows;
  }

  // Place externally added saved rows ahead of unsaved draft rows so in-progress
  // drafts remain intact at the bottom without disturbing their React keys.
  const firstDraftIndex = keptRows.findIndex((row) => row.savedName === undefined);
  if (firstDraftIndex < 0) {
    return [...keptRows, ...addedServerRows];
  }
  return [
    ...keptRows.slice(0, firstDraftIndex),
    ...addedServerRows,
    ...keptRows.slice(firstDraftIndex),
  ];
}

function buildPublishedEnvironment(
  nextRows: ReadonlyArray<EnvironmentDraftRow>,
): ProviderInstanceEnvironmentVariable[] | null {
  const published: ProviderInstanceEnvironmentVariable[] = [];
  const seenNames = new Set<string>();
  for (const row of nextRows) {
    const name = row.name.trim();
    if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) {
      if (
        name.length > 0 ||
        row.value.length > 0 ||
        row.sensitive !== true ||
        row.valueRedacted !== undefined
      ) {
        return null;
      }
      continue;
    }
    if (seenNames.has(name)) {
      return null;
    }
    seenNames.add(name);
    const { id: _id, savedName, dirty: _dirty, ...rest } = row;
    published.push({
      ...rest,
      name,
      ...(row.sensitive && row.valueRedacted && savedName && savedName !== name
        ? { previousName: savedName }
        : {}),
    });
  }
  return published;
}

/**
 * Read a string[] at `key` from the opaque config blob, filtering out
 * non-string entries. Used for `customModels`, which is always typed as
 * `string[]` by the concrete driver schemas but arrives here as
 * `Schema.Unknown`.
 */
function readConfigStringArray(config: unknown, key: string): ReadonlyArray<string> {
  if (config === null || typeof config !== "object") return [];
  const value = (config as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Set `key` to an arbitrary value on the opaque config blob. Unlike
 * provider settings field updates, does not drop empty-looking values — the
 * caller is responsible for deciding whether an empty array / empty
 * object should be stored explicitly (e.g. `customModels: []` is a
 * meaningful "user cleared their custom list" state distinct from
 * "driver default").
 */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<string>;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    (input.liveModels ?? [])
      .filter((model) => model.isCustom)
      .map((model) => [model.slug, model] as const),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  const customModels = input.customModels.map(
    (slug) =>
      liveCustomModelsBySlug.get(slug) ?? {
        slug,
        name: slug,
        isCustom: true,
        capabilities: null,
      },
  );
  return [...serverModels, ...customModels];
}

function ProviderAuthEmail(props: {
  readonly email: string | undefined;
  readonly prefix?: string;
  readonly separator?: boolean;
}) {
  const trimmed = props.email?.trim();
  if (!trimmed) return null;

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
      {props.separator ? <span aria-hidden>·</span> : null}
      {props.prefix ? <span className="text-subtle-foreground">{props.prefix}</span> : null}
      <RedactedSensitiveText
        value={trimmed}
        ariaLabel="Toggle account email visibility"
        revealTooltip="Click to reveal email"
        hideTooltip="Click to hide email"
        className="[overflow-wrap:anywhere]"
      />
    </span>
  );
}

/**
 * Preset accent swatches plus one custom colour, all the same circular
 * control. A swatch commits immediately; the custom colour commits when its
 * native picker closes (blur), so dragging through the picker does not save
 * every intermediate value. Shared with the add-provider dialog.
 */
export function ProviderAccentColorPicker(props: {
  readonly label: ReactNode;
  readonly customColorLabel: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => void;
}) {
  const uiLocale = useUiLocale();

  const labelId = useId();
  const [draft, setDraft] = useState(props.value ?? "");
  const [isEditing, setIsEditing] = useState(false);
  const draftColor = normalizeProviderAccentColor(draft);
  const selectedSwatch = PROVIDER_ACCENT_SWATCHES.find(
    (swatch) => swatch === draftColor?.toLowerCase(),
  );
  const customColor = draftColor && !selectedSwatch ? draftColor : null;

  useEffect(() => {
    if (isEditing) return;
    setDraft(props.value ?? "");
  }, [isEditing, props.value]);

  const commitDraft = () => {
    setIsEditing(false);
    props.onCommit(draftColor ?? "");
  };

  const commitSwatch = (swatch: string) => {
    setIsEditing(false);
    setDraft(swatch);
    props.onCommit(swatch);
  };

  return (
    <div className="grid gap-2">
      <span id={labelId} className="text-xs font-medium text-foreground">
        {props.label}
      </span>
      <div
        role="group"
        aria-labelledby={labelId}
        className="flex min-h-7 min-w-0 flex-wrap items-center gap-2"
      >
        {PROVIDER_ACCENT_SWATCHES.map((swatch) => {
          const selected = selectedSwatch === swatch;
          return (
            <button
              key={swatch}
              type="button"
              className={cn(
                ACCENT_SWATCH_CLASS_NAME,
                selected && ACCENT_SWATCH_SELECTED_CLASS_NAME,
              )}
              style={{ backgroundColor: swatch }}
              onClick={() => commitSwatch(swatch)}
              aria-label={uiText("Use {value0} accent", { value0: swatch }, undefined, uiLocale)}
              aria-pressed={selected}
            />
          );
        })}
        <label
          className={cn(
            ACCENT_SWATCH_CLASS_NAME,
            "overflow-hidden has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-popover",
            customColor ? ACCENT_SWATCH_SELECTED_CLASS_NAME : ACCENT_COLOR_WHEEL_CLASS_NAME,
          )}
          style={customColor ? { backgroundColor: customColor } : undefined}
        >
          <input
            type="color"
            value={draftColor ?? PROVIDER_ACCENT_SWATCHES[0]}
            onFocus={() => setIsEditing(true)}
            onInput={(event) => {
              setIsEditing(true);
              setDraft(event.currentTarget.value);
            }}
            onChange={(event) => {
              setIsEditing(true);
              setDraft(event.currentTarget.value);
            }}
            onBlur={commitDraft}
            aria-label={props.customColorLabel}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </label>
        {draftColor ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => {
              setIsEditing(false);
              setDraft("");
              props.onCommit("");
            }}
          >
            {uiText("Clear", undefined, undefined, uiLocale)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
}) {
  const uiLocale = useUiLocale();

  const [rows, setRows] = useState<ReadonlyArray<EnvironmentDraftRow>>(() =>
    props.environment.map(makeEnvironmentDraftRow),
  );
  const previousServerEnvironmentRef = useRef(props.environment);

  useEffect(() => {
    if (environmentListEquals(previousServerEnvironmentRef.current, props.environment)) {
      return;
    }
    previousServerEnvironmentRef.current = props.environment;
    setRows((currentRows) => reconcileEnvironmentRows(currentRows, props.environment));
  }, [props.environment]);

  const commitRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published = buildPublishedEnvironment(nextRows);
    if (!published) {
      setRows(nextRows);
      return;
    }
    setRows(
      nextRows.map((row) => {
        const trimmed = row.name.trim();
        return ENVIRONMENT_VARIABLE_NAME_PATTERN.test(trimmed)
          ? { ...row, name: trimmed, savedName: trimmed, dirty: false }
          : row;
      }),
    );
    props.onChange(published);
  };

  const updateVariable = (
    id: string,
    patch: Partial<Omit<EnvironmentDraftRow, "id" | "savedName" | "dirty">>,
  ) => {
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            dirty: true,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    commitRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    commitRows(nextRows);
  };

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-foreground">
          {uiText("Environment variables", undefined, undefined, uiLocale)}
        </span>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            setRows((currentRows) => [
              ...currentRows,
              {
                id: nextEnvironmentVariableDraftId(),
                dirty: true,
                name: "",
                value: "",
                sensitive: true,
              },
            ])
          }
        >
          <PlusIcon />
          {uiText("Add", undefined, undefined, uiLocale)}
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {uiText(
            "Pass API keys, base URLs or other CLI settings to this account.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      ) : (
        <div className="grid gap-2">
          {rows.map((variable, index) => (
            <div
              key={variable.id}
              className="grid gap-2 rounded-lg border border-border-subtle bg-muted/30 p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto_auto] sm:items-center"
            >
              <DraftInput
                value={variable.name}
                onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                placeholder={uiText("VARIABLE_NAME", undefined, undefined, uiLocale)}
                spellCheck={false}
                aria-label={uiText(
                  "Environment variable name {value0}",
                  { value0: index + 1 },
                  undefined,
                  uiLocale,
                )}
              />
              <DraftInput
                value={variable.valueRedacted ? "" : variable.value}
                onCommit={(value) => updateVariable(variable.id, { value })}
                type={variable.sensitive ? "password" : undefined}
                autoComplete="off"
                placeholder={
                  variable.valueRedacted
                    ? uiText(
                        "Saved. Type a new value to replace it.",
                        undefined,
                        undefined,
                        uiLocale,
                      )
                    : uiText("Value", undefined, undefined, uiLocale)
                }
                spellCheck={false}
                aria-label={uiText(
                  "Environment variable value {value0}",
                  { value0: index + 1 },
                  undefined,
                  uiLocale,
                )}
              />
              <div className="inline-flex h-8 items-center gap-1">
                <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                  <UiMessage
                    message={"<slot1></slot1>Sensitive"}
                    slots={{
                      slot1: (
                        <input
                          type="checkbox"
                          className="size-3.5 cursor-pointer accent-primary"
                          checked={variable.sensitive}
                          onChange={(event) => {
                            const sensitive = event.currentTarget.checked;
                            updateVariable(variable.id, {
                              sensitive,
                              ...(sensitive && variable.valueRedacted === undefined
                                ? {}
                                : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                            });
                          }}
                        />
                      ),
                    }}
                  />
                </label>
                {/* Outside the label so its button is not part of the checkbox name. */}
                <InfoTip label={uiText("About sensitive values", undefined, undefined, uiLocale)}>
                  {uiText(
                    "Sensitive values are stored separately and aren''t shown again after saving.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </InfoTip>
              </div>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-8 justify-self-start text-muted-foreground hover:text-destructive sm:justify-self-end"
                onClick={() => removeVariable(variable.id)}
                aria-label={uiText(
                  "Remove environment variable {value0}",
                  {
                    value0: variable.name || index + 1,
                  },
                  undefined,
                  uiLocale,
                )}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const NO_DEFAULT_SELECT_VALUE = "__no-default__";
const BOOLEAN_DEFAULT_ON_VALUE = "__on__";
const BOOLEAN_DEFAULT_OFF_VALUE = "__off__";

type DefaultsSelectItem = {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
};

function DefaultsSelectField(props: {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly value: string;
  readonly items: ReadonlyArray<DefaultsSelectItem>;
  readonly onValueChange: (next: string) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <span id={props.id} className="text-xs font-medium text-foreground">
        {props.label}
      </span>
      <Select
        modal={false}
        value={props.value}
        onValueChange={(next) => {
          if (typeof next === "string") {
            props.onValueChange(next);
          }
        }}
        items={props.items}
      >
        <SelectTrigger aria-labelledby={props.id}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {props.items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              <span className="grid min-w-0 gap-0.5">
                <span className="truncate">{item.label}</span>
                {item.description ? (
                  <span className="whitespace-normal text-xs text-muted-foreground">
                    {item.description}
                  </span>
                ) : null}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {props.description ? (
        <span className="text-xs text-muted-foreground">{props.description}</span>
      ) : null}
    </div>
  );
}

/**
 * "New chat defaults" editor for one provider instance: an explicit default
 * model plus explicit defaults for the option traits that model reports
 * (reasoning effort, fast mode, …). Anything left on "No default" falls back
 * to the composer's usual resolution, so this section only stores values the
 * user deliberately picked. The separately headed account subagent default
 * is a lifecycle-neutral preference: existing inherited chats use its current
 * value at a safe idle turn, without restarting or changing active work here.
 */
function ProviderInstanceDefaultsSection(props: {
  readonly instanceId: ProviderInstanceId;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly defaultModel: string | undefined;
  readonly defaultModelOptions: ReadonlyArray<ProviderInstanceDefaultOption>;
  readonly driver: ProviderDriverKind | null;
  readonly subagentLimit: AccountSubagentLimitField;
  readonly defaultCodexContextWindowOverride: number | undefined;
  readonly defaultCodexPostTurnPercent: number | undefined;
  readonly hasManualTokenLimit: boolean;
  readonly onContextDefaultChange: (value: number | undefined) => void;
  readonly onPostTurnDefaultChange: (value: number | undefined) => void;
  readonly onConcurrencyDefaultChange: (limit: number | undefined) => void;
  readonly onChange: (next: {
    readonly defaultModel: string | undefined;
    readonly defaultModelOptions: ReadonlyArray<ProviderInstanceDefaultOption> | undefined;
  }) => void;
}) {
  const uiLocale = useUiLocale();
  const [contextDefaultInvalid, setContextDefaultInvalid] = useState(false);
  const [postTurnInvalid, setPostTurnInvalid] = useState(false);

  const selectableModels = props.models.filter(
    (model) => !props.hiddenModels.includes(model.slug) || model.slug === props.defaultModel,
  );
  const selectedModel = props.defaultModel
    ? props.models.find((model) => model.slug === props.defaultModel)
    : undefined;
  const optionDescriptors = selectedModel?.capabilities?.optionDescriptors ?? [];

  const modelItems: DefaultsSelectItem[] = [
    {
      value: NO_DEFAULT_SELECT_VALUE,
      label: uiText("No default", undefined, undefined, uiLocale),
      description: uiText("New chats keep the last model used.", undefined, undefined, uiLocale),
    },
    ...selectableModels.map((model) => ({
      value: model.slug,
      label: model.name,
      description: model.name === model.slug ? undefined : model.slug,
    })),
  ];
  // Keep a stale stored slug selectable (e.g. the provider has not been
  // probed yet, or the model was retired) so the stored default stays
  // visible instead of silently rendering as "No default".
  if (props.defaultModel && !selectableModels.some((model) => model.slug === props.defaultModel)) {
    modelItems.push({
      value: props.defaultModel,
      label: props.defaultModel,
      description: uiText(
        "Not currently reported by this provider.",
        undefined,
        undefined,
        uiLocale,
      ),
    });
  }

  const handleModelChange = (value: string) => {
    if (value === NO_DEFAULT_SELECT_VALUE) {
      props.onChange({ defaultModel: undefined, defaultModelOptions: undefined });
      return;
    }
    const nextDescriptors = props.models.find((model) => model.slug === value)?.capabilities
      ?.optionDescriptors;
    // Carry option defaults over only when they still exist on the new
    // model; unknown capabilities keep them untouched.
    const prunedOptions = nextDescriptors
      ? props.defaultModelOptions.filter((option) =>
          nextDescriptors.some(
            (descriptor) =>
              descriptor.id === option.id &&
              (descriptor.type === "boolean"
                ? typeof option.value === "boolean"
                : typeof option.value === "string" &&
                  descriptor.options.some((choice) => choice.id === option.value)),
          ),
        )
      : props.defaultModelOptions;
    props.onChange({ defaultModel: value, defaultModelOptions: prunedOptions });
  };

  const setOptionDefault = (id: string, value: string | boolean | null) => {
    const without = props.defaultModelOptions.filter((option) => option.id !== id);
    props.onChange({
      defaultModel: props.defaultModel,
      defaultModelOptions: value === null ? without : [...without, { id, value }],
    });
  };

  const accountSubagentControl =
    props.driver && subagentLimitKey(props.driver) ? (
      <div className="grid gap-1.5 border-t border-border-subtle pt-3">
        <div className="flex min-w-0 items-center gap-1">
          <label
            className="text-xs font-medium text-foreground"
            htmlFor={`provider-instance-${props.instanceId}-default-subagent-limit`}
          >
            {uiText("Subagents at once", undefined, undefined, uiLocale)}
          </label>
          {/* Outside the label so its button is not part of the input name. */}
          <InfoTip label={uiText("About subagents at once", undefined, undefined, uiLocale)}>
            {uiText(
              "New and existing chats inherit this unless they have a per-chat override. Changing it doesn''t interrupt active work; inherited chats use the new setting at their next safe idle turn. The main agent isn''t counted.",
              undefined,
              undefined,
              uiLocale,
            )}{" "}
            {props.driver === "claudeAgent"
              ? uiText(
                  "Claude limits Agent-tool spawning, not all running work.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "Codex limits spawned agents that stay open.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
          </InfoTip>
        </div>
        <DraftInput
          id={`provider-instance-${props.instanceId}-default-subagent-limit`}
          aria-describedby={`provider-instance-${props.instanceId}-default-subagent-limit-description`}
          type="number"
          min={1}
          max={64}
          step={1}
          value={props.subagentLimit.value === undefined ? "" : String(props.subagentLimit.value)}
          placeholder={uiText("Provider default", undefined, undefined, uiLocale)}
          onCommit={(value) => {
            if (value.trim() === "") props.onConcurrencyDefaultChange(undefined);
            else if (validSubagentLimit(Number(value)))
              props.onConcurrencyDefaultChange(Number(value));
          }}
        />
        <span
          id={`provider-instance-${props.instanceId}-default-subagent-limit-description`}
          className="text-xs text-muted-foreground"
        >
          {props.subagentLimit.legacyPresent
            ? uiText(
                "1–64. Blank lets the provider decide. Saving moves this out of the runtime settings, which reloads the account.",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText("1–64. Blank lets the provider decide.", undefined, undefined, uiLocale)}
        </span>
      </div>
    ) : null;

  const accountContextControl =
    props.driver === "codex" ? (
      <div className="grid gap-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <label
            className="text-xs font-medium text-foreground"
            htmlFor={`provider-instance-${props.instanceId}-default-context-window`}
          >
            {uiText("Default context window (tokens)", undefined, undefined, uiLocale)}
          </label>
          <InfoTip
            label={uiText("About the default context window", undefined, undefined, uiLocale)}
          >
            {uiText(
              "New and existing Codex chats inherit this unless they have a chat override. Changes wait for a safe idle turn and never interrupt active work. Codex controls supported capacity and compaction; the usage meter keeps its reported capacity.",
              undefined,
              undefined,
              uiLocale,
            )}
          </InfoTip>
        </div>
        <DraftInput
          id={`provider-instance-${props.instanceId}-default-context-window`}
          type="number"
          min={1}
          max={Number.MAX_SAFE_INTEGER}
          step={1}
          aria-invalid={contextDefaultInvalid}
          value={
            props.defaultCodexContextWindowOverride === undefined
              ? ""
              : String(props.defaultCodexContextWindowOverride)
          }
          placeholder={uiText("Codex default", undefined, undefined, uiLocale)}
          onCommit={(value) => {
            const parsed = value.trim() === "" ? undefined : Number(value);
            const valid = parsed === undefined || validCodexContextWindowOverride(parsed);
            setContextDefaultInvalid(!valid);
            if (valid) props.onContextDefaultChange(parsed);
          }}
        />
        {contextDefaultInvalid ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {uiText(
              "Enter a positive whole token count within the supported numeric range.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        ) : null}
        <span className="text-xs text-muted-foreground">
          {uiText(
            "Blank follows your Codex settings and model defaults.",
            undefined,
            undefined,
            uiLocale,
          )}
        </span>
      </div>
    ) : null;

  return (
    <div className="grid gap-3">
      <div className="grid gap-0.5">
        <span className="text-xs font-medium text-foreground">
          {uiText("New chat defaults", undefined, undefined, uiLocale)}
        </span>
        <span className="text-xs text-muted-foreground">
          {uiText(
            "Used for new chats. “No default” uses the model''s default.",
            undefined,
            undefined,
            uiLocale,
          )}
        </span>
      </div>
      <DefaultsSelectField
        id={`provider-instance-${props.instanceId}-default-model`}
        label={uiText("Default model", undefined, undefined, uiLocale)}
        value={props.defaultModel ?? NO_DEFAULT_SELECT_VALUE}
        items={modelItems}
        onValueChange={handleModelChange}
      />
      {props.defaultModel && selectedModel && optionDescriptors.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {uiText(
            "This model does not report configurable options.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      ) : null}
      {props.defaultModel && !selectedModel ? (
        <p className="text-xs text-muted-foreground">
          {uiText(
            "Option defaults become editable once the provider reports this model.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      ) : null}
      {optionDescriptors.map((descriptor) => {
        const current = props.defaultModelOptions.find((option) => option.id === descriptor.id);
        if (descriptor.type === "boolean") {
          const value =
            typeof current?.value === "boolean"
              ? current.value
                ? BOOLEAN_DEFAULT_ON_VALUE
                : BOOLEAN_DEFAULT_OFF_VALUE
              : NO_DEFAULT_SELECT_VALUE;
          return (
            <DefaultsSelectField
              key={descriptor.id}
              id={`provider-instance-${props.instanceId}-default-option-${descriptor.id}`}
              label={descriptor.label}
              description={descriptor.description}
              value={value}
              items={[
                {
                  value: NO_DEFAULT_SELECT_VALUE,
                  label: uiText("No default", undefined, undefined, uiLocale),
                },
                {
                  value: BOOLEAN_DEFAULT_ON_VALUE,
                  label: uiText("On", undefined, undefined, uiLocale),
                },
                {
                  value: BOOLEAN_DEFAULT_OFF_VALUE,
                  label: uiText("Off", undefined, undefined, uiLocale),
                },
              ]}
              onValueChange={(next) =>
                setOptionDefault(
                  descriptor.id,
                  next === NO_DEFAULT_SELECT_VALUE ? null : next === BOOLEAN_DEFAULT_ON_VALUE,
                )
              }
            />
          );
        }
        const modelDefaultChoice = descriptor.options.find((choice) => choice.isDefault);
        const value =
          typeof current?.value === "string" &&
          descriptor.options.some((choice) => choice.id === current.value)
            ? current.value
            : NO_DEFAULT_SELECT_VALUE;
        return (
          <DefaultsSelectField
            key={descriptor.id}
            id={`provider-instance-${props.instanceId}-default-option-${descriptor.id}`}
            label={descriptor.label}
            description={descriptor.description}
            value={value}
            items={[
              {
                value: NO_DEFAULT_SELECT_VALUE,
                label: uiText("No default", undefined, undefined, uiLocale),
                ...(modelDefaultChoice
                  ? {
                      description: uiText(
                        "Model default: {value0}",
                        {
                          value0: modelDefaultChoice.label,
                        },
                        undefined,
                        uiLocale,
                      ),
                    }
                  : {}),
              },
              ...descriptor.options.map((choice) => ({
                value: choice.id,
                label: choice.label,
                description: choice.description,
              })),
            ]}
            onValueChange={(next) =>
              setOptionDefault(descriptor.id, next === NO_DEFAULT_SELECT_VALUE ? null : next)
            }
          />
        );
      })}
      {accountSubagentControl}
      {accountContextControl}
      {props.driver === "codex" ? (
        <CodexPostTurnControl
          scope="account"
          mode={postTurnMode(props.defaultCodexPostTurnPercent)}
          onModeChange={(mode) => {
            setPostTurnInvalid(false);
            props.onPostTurnDefaultChange(
              mode === "native"
                ? 0
                : mode === "inherit"
                  ? undefined
                  : DEFAULT_CODEX_POST_TURN_PERCENT,
            );
          }}
          description={
            props.hasManualTokenLimit
              ? uiText(
                  "Your manual token limit takes priority. A chat can still set a custom percentage.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : props.defaultCodexPostTurnPercent === 0
                ? uiText("Codex chooses when to compact.", undefined, undefined, uiLocale)
                : uiText(
                    "Request compaction at {percent}% context use for extended Astra 6.3 chats on Persistent. Requires Codex 0.177.4 or later.",
                    {
                      percent: props.defaultCodexPostTurnPercent ?? DEFAULT_CODEX_POST_TURN_PERCENT,
                    },
                    undefined,
                    uiLocale,
                  )
          }
        >
          <DraftInput
            aria-label={uiText("Context used (%)", undefined, undefined, uiLocale)}
            type="number"
            min={1}
            max={100}
            step={1}
            aria-invalid={postTurnInvalid}
            value={String(props.defaultCodexPostTurnPercent ?? "")}
            onChangeCapture={() => setPostTurnInvalid(false)}
            onCommit={(value) => {
              const next = Number(value);
              const valid = next > 0 && validCodexPostTurnPercent(next);
              setPostTurnInvalid(!valid);
              if (valid) props.onPostTurnDefaultChange(next);
            }}
          />
          {postTurnInvalid ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {uiText("Enter a whole number from 1 to 100.", undefined, undefined, uiLocale)}
            </p>
          ) : null}
        </CodexPostTurnControl>
      ) : null}
    </div>
  );
}

const ACCOUNT_SECTION_CLASS_NAME =
  "border-t border-border-subtle px-4 py-3 first:border-t-0 sm:px-5";
const ACCOUNT_TAB_CLASS_NAME =
  "focus-ring rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground hover:text-foreground data-active:bg-card data-active:text-foreground data-active:shadow-xs";
const LEGACY_SUBAGENT_LIMIT_FIELD_KEY = "maxConcurrentSubagents";

/**
 * Settings-form fields to hide for the current server. The bundled runtime is
 * Windows-only (see docs/windows.md), so other servers
 * hide the Runtime choice; an unknown platform keeps it. A stored "bundled"
 * value stays visible so it can be switched back. The legacy runtime
 * `maxConcurrentSubagents` key is always hidden: Defaults shows one merged
 * "Subagents at once" field that reads it and migrates it on edit
 * (providerAccountSubagentLimit.ts). Presentation only: hidden fields keep
 * their stored values.
 */
export function useHiddenProviderSettingsFieldKeys(
  config: unknown,
  hideHome = false,
): ReadonlySet<string> {
  const serverOs = useServerConfig()?.environment.platform.os;
  const showRuntimeSource =
    serverOs === "windows" ||
    serverOs === "unknown" ||
    readProviderConfigString(config, "runtimeSource") === "bundled";
  const hidden = new Set<string>([LEGACY_SUBAGENT_LIMIT_FIELD_KEY]);
  if (hideHome) hidden.add("homePath");
  if (!showRuntimeSource) hidden.add("runtimeSource");
  return hidden;
}

function renderLoginCommand(parts: ReactNode[]) {
  return <code className="font-mono text-foreground">{parts}</code>;
}

function MuseLoginDescription() {
  return (
    <p className="text-xs text-muted-foreground">
      <UiMessage
        message="Muse Code uses the server’s CLI login and requires an active subscription. Run <code>{command}</code> in a terminal on the server, then refresh provider status."
        values={{
          command: "muse login",
          code: renderLoginCommand,
        }}
      />
    </p>
  );
}

export function PrivateGeminiProfileDescription() {
  return (
    <UiMessage message="This profile has its own Google sign-in and Gemini history. Git and other shell tools use the server user’s home directory and can access saved credentials." />
  );
}

function ProviderHomeHelp(props: {
  readonly driver: ProviderDriverKind | null;
  readonly usesUserHome: boolean;
}) {
  const uiLocale = useUiLocale();
  switch (props.driver) {
    case "codex":
      return uiText(
        "For manual sign-in, set CODEX_HOME to this folder when running codex login. Cafe creates the private home only after you enable the provider.",
        undefined,
        undefined,
        uiLocale,
      );
    case "claudeAgent":
      return uiText(
        "For manual sign-in, set HOME to this folder and CLAUDE_CONFIG_DIR to its .claude subfolder. Cafe does not reuse your default terminal login. Enable the provider first to create its private home.",
        undefined,
        undefined,
        uiLocale,
      );
    case "gemini":
      return props.usesUserHome ? (
        <PrivateGeminiProfileDescription />
      ) : (
        uiText(
          "Use Log in on this provider to sign in to its private home.",
          undefined,
          undefined,
          uiLocale,
        )
      );
    case "muse":
      return uiText(
        "Muse and its shell tools use this profile’s home directory. Sign in from this account in Cafe.",
        undefined,
        undefined,
        uiLocale,
      );
    case "grok":
      return uiText(
        "Use Log in on this provider, or set GROK_HOME to this folder when running grok login. Enable the provider first to create its private home.",
        undefined,
        undefined,
        uiLocale,
      );
    default:
      return null;
  }
}

interface ProviderInstanceCardProps {
  readonly quotaContext?: ProviderQuotaContext | undefined;
  readonly geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: DriverOption | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly isSettingsOpen: boolean;
  readonly onSettingsOpenChange: (open: boolean) => void;
  /**
   * Whether this instance is the global default provider for new chats,
   * plus the toggle invoked from the header affordance (`true` sets this
   * instance as the default, `false` clears the default entirely).
   */
  readonly isDefaultProvider: boolean;
  readonly onSetDefaultProvider: (next: boolean) => void;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => void;
  /**
   * Pass `undefined` to hide the delete button entirely. Built-in default
   * instance slots use `undefined` — they can't be deleted without losing
   * the slot, and their "reset to defaults" affordance lives on an outer
   * reset button instead. Explicit `| undefined` in the type accommodates
   * `exactOptionalPropertyTypes: true`, where an absent key and
   * `{ onDelete: undefined }` are treated as distinct shapes.
   */
  readonly onDelete?: (() => void) | undefined;
  /**
   * Optional outer reset button rendered next to the driver icon. Built-in
   * default slots supply a reset-to-factory control here; custom instances
   * omit it.
   */
  readonly headerAction?: ReactNode | undefined;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly onRunInstall?: (() => void) | undefined;
  readonly isInstalling?: boolean | undefined;
  readonly onRunUpdate?: (() => void) | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly onLogIn?: (() => void) | undefined;
  readonly onSignOut?: (() => void) | undefined;
  readonly onLogInWithOptions?: (() => void) | undefined;
  readonly loginDisabledReason?: string | undefined;
  readonly isLoggingIn?: boolean | undefined;
  readonly onRestartRuntime?: (() => void) | undefined;
  readonly isRestartingRuntime?: boolean | undefined;
  readonly onAddAccount?: (() => void) | undefined;
}

/**
 * A single configured provider-instance row in the Providers settings
 * section. Used for every row — both the built-in default instance for a
 * driver (rendered with `onDelete` omitted) and user-authored custom
 * instances (`onDelete` supplied). The only UI difference between the two
 * is whether the trash button is visible; every other field (display
 * name, config fields, models) behaves identically.
 *
 * Behavior notes:
 *   - `liveProvider` is matched by the caller via `instanceId`; when no
 *     match is available (e.g. the server hasn't probed yet, or the
 *     driver is not shipped by the current build) the card still renders
 *     with a neutral "checking" summary.
 *   - Unknown drivers (`driverOption === undefined`) get a read-only
 *     notice instead of editable fields, so fork instances round-trip
 *     without accidentally destroying their config.
 *   - The enabled Switch writes to the envelope's `instance.enabled`
 *     field; the server's registry consults this at `entry.enabled ?? true`
 *     before materializing the instance, and the probe also checks its
 *     driver-specific `config.enabled`. We treat the envelope flag as the
 *     single source of truth from the UI — built-in cards used to write
 *     the inner flag, but on the promotion-to-instance path every edit
 *     flows through the envelope.
 */
export function ProviderInstanceCard({
  quotaContext,
  geminiQuotaTarget,
  instanceId,
  instance,
  driverOption,
  liveProvider,
  isSettingsOpen,
  onSettingsOpenChange,
  isDefaultProvider,
  onSetDefaultProvider,
  onUpdate,
  onDelete,
  headerAction,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onModelOrderChange,
  onRunInstall,
  isInstalling = false,
  onRunUpdate,
  isUpdating = false,
  onLogIn,
  onSignOut,
  onLogInWithOptions,
  loginDisabledReason,
  isLoggingIn = false,
  onRestartRuntime,
  isRestartingRuntime = false,
  onAddAccount,
}: ProviderInstanceCardProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const serverConfiguration = useServerConfig();
  const isDebugDataProfile = serverConfiguration?.dataProfile === "debug";
  const providerDataProfile = serverConfiguration?.providerDataProfiles?.[instanceId];
  const privateMuse = instance.driver === "muse" && instance.nativeHomeMode === "private";
  const privateGemini = instance.driver === "gemini" && instance.nativeHomeMode === "private";
  // A legacy server may still report a shared login for a private Gemini
  // card. Keep its opt-out available until it reports a private target.
  const showDebugSharing =
    isDebugDataProfile &&
    !privateMuse &&
    (!privateGemini || providerDataProfile?.scope === "shared");
  const sharesNativeState = showDebugSharing && instance.debugStateSharing === true;
  const nativeHome =
    !sharesNativeState && (isDebugDataProfile || instance.nativeHomeMode === "private")
      ? providerDataProfile?.nativeHome
      : undefined;

  const enabled = instance.enabled ?? true;
  // A signed-out account already has one actionable login row. Do not open a
  // quota stream for it or spend the native cache interval before sign-in.
  const showClaudeQuota =
    instance.driver === "claudeAgent" &&
    enabled &&
    liveProvider?.enabled !== false &&
    liveProvider?.auth.status !== "unauthenticated";
  const sessionQuota = useProviderQuota(
    showClaudeQuota ? quotaContext : undefined,
    showClaudeQuota,
    showClaudeQuota,
  );
  // The server-reported status wins when present; otherwise fall back to
  // "disabled"/"checking" based on the local `enabled` flag so the dot
  // reflects the persisted intent even before the first probe completes.
  // "Checking" is a neutral pulse: no probe has reported a problem yet.
  const statusKey: ProviderStatusKey =
    (liveProvider?.status as ProviderStatusKey | undefined) ?? (enabled ? "checking" : "disabled");
  const expiry = uiPresentation.getProviderCredentialExpiryPresentation(
    liveProvider,
    Date.now(),
    uiLocale,
  );
  const statusStyle =
    PROVIDER_STATUS_STYLES[statusKey === "ready" && expiry ? "warning" : statusKey];
  const summary =
    !liveProvider && !enabled
      ? { headline: "Disabled", detail: null }
      : uiPresentation.getProviderSummary(liveProvider, Date.now(), uiLocale);
  const authEmail = liveProvider?.auth.email;
  const hasSandboxFailure =
    instance.driver === "grok" && liveProvider?.sandbox?.status === "unavailable";
  const hasAuthenticatedEmail =
    !hasSandboxFailure &&
    liveProvider?.auth.status === "authenticated" &&
    Boolean(authEmail?.trim());
  const authenticatedDetail = hasAuthenticatedEmail
    ? (liveProvider?.auth.label ?? liveProvider?.auth.type ?? null)
    : null;
  const musePlan =
    liveProvider?.driver === "muse" && liveProvider.auth.status === "authenticated"
      ? liveProvider.accountRateLimits?.rateLimits.planType
      : undefined;
  const quotaStatus = accountQuotaStatus(liveProvider);
  const accountQuota = shouldSurfaceProviderAccountRateLimits(liveProvider)
    ? uiPresentation.formatCodexRateLimitPresentation(liveProvider?.accountRateLimits, {
        trackQuotaAge: quotaStatus !== undefined,
      })
    : null;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const versionAdvisory = uiPresentation.getProviderVersionAdvisoryPresentation(
    liveProvider?.versionAdvisory,
    { oneClickAvailable: !!onRunUpdate },
  );
  const updateCommand =
    liveProvider?.runtimeSource === "managed" ? null : (versionAdvisory?.updateCommand ?? null);
  const installState = liveProvider?.installState;
  const installActive = isInstalling || isProviderInstallActive(liveProvider);
  const installStepIndex = getProviderInstallStepIndex(installState);
  const FallbackIconComponent = driverOption?.icon;
  const displayName =
    instance.displayName?.trim() || driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  // A successful copy is confirmed inline by the button's check mark; only a
  // failure needs a toast.
  const { copyToClipboard, isCopied: isUpdateCommandCopied } = useCopyToClipboard<{
    providerName: string;
  }>({
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText(
            "Could not copy {value0} update command",
            { value0: providerName },
            undefined,
            uiLocale,
          ),
          description: error.message,
        }),
      );
    },
  });

  // Narrow `instance.driver` for callers that key on the closed
  // `ProviderDriverKind` union (e.g. `normalizeModelSlug`'s alias table). Custom
  // fork drivers pass through as `null` and those callers fall back to
  // verbatim behaviour.
  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;

  const customModels = supportsCustomModels(driverKind)
    ? readConfigStringArray(instance.config, "customModels")
    : [];
  // Server-returned models may lag behind settings writes. Treat probe
  // models as the source for built-ins only; custom rows come directly
  // from the current instance config so add/remove reflects immediately.
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
  });

  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    onUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnabled = (value: boolean) => {
    onUpdate({ ...instance, enabled: value });
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    onUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateCustomModels = (next: ReadonlyArray<string>) => {
    const nextConfig = nextConfigBlobWithValue(instance.config, "customModels", [...next]);
    const { config: _omit, ...rest } = instance;
    onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateNewChatDefaults = (next: {
    readonly defaultModel: string | undefined;
    readonly defaultModelOptions: ReadonlyArray<ProviderInstanceDefaultOption> | undefined;
  }) => {
    const { defaultModel: _model, defaultModelOptions: _options, ...rest } = instance;
    onUpdate({
      ...rest,
      ...(next.defaultModel !== undefined ? { defaultModel: next.defaultModel } : {}),
      ...(next.defaultModelOptions !== undefined && next.defaultModelOptions.length > 0
        ? { defaultModelOptions: next.defaultModelOptions }
        : {}),
    } as ProviderInstanceConfig);
  };

  const hiddenSettingsFieldKeys = useHiddenProviderSettingsFieldKeys(
    instance.config,
    instance.nativeHomeMode === "private" &&
      !sharesNativeState &&
      !readProviderConfigString(instance.config, "homePath"),
  );

  const titleIconNode = driverKind ? (
    <ProviderInstanceIcon
      driverKind={driverKind}
      displayName={displayName}
      accentColor={accentColor}
      showBadge={Boolean(accentColor)}
      statusDotClassName={statusStyle.dot}
      className="size-5"
      iconClassName="size-4 text-foreground"
      badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 text-[7px]"
    />
  ) : FallbackIconComponent ? (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      <FallbackIconComponent className="size-4 text-foreground" aria-hidden />
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
          statusStyle.dot,
        )}
        aria-hidden
      />
    </span>
  ) : (
    <span className={cn("size-2 shrink-0 rounded-full", statusStyle.dot)} />
  );

  const titleHeadNode = (
    <>
      {titleIconNode}
      {isSettingsOpen ? (
        <h1 className="min-w-0 break-words text-lg font-semibold text-foreground">
          <UiMessage message={"<slot0></slot0> settings"} slots={{ slot0: displayName }} />
        </h1>
      ) : (
        <h3 aria-label={displayName} className="min-w-0 text-ui font-semibold text-foreground">
          <button
            type="button"
            className="focus-ring inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm text-left hover:text-primary"
            aria-label={uiText(
              "Open {value0} settings",
              { value0: displayName },
              undefined,
              uiLocale,
            )}
            onClick={() => onSettingsOpenChange(true)}
          >
            <span className="min-w-0 truncate">{displayName}</span>
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </h3>
      )}
      {/* An unnamed extra instance shares its driver's label, so its ID is the
          only thing telling two cards apart. Named instances show it in their
          account page instead. */}
      {String(instanceId) !== String(instance.driver) && !instance.displayName?.trim() ? (
        <code className="max-w-full truncate rounded-sm bg-muted px-1 py-0.5 font-mono text-2xs text-muted-foreground">
          {instanceId}
        </code>
      ) : null}
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
    </>
  );

  const authRowNode = (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {hasAuthenticatedEmail ? (
        <>
          <span>{uiText("Authenticated as", undefined, undefined, uiLocale)}</span>
          <ProviderAuthEmail email={authEmail} />
          {authenticatedDetail ? <span>· {authenticatedDetail}</span> : null}
        </>
      ) : (
        <>
          <span>{summary.headline}</span>
          <ProviderAuthEmail email={authEmail} separator prefix="Email" />
        </>
      )}
      {musePlan && musePlan !== liveProvider?.auth.label ? <span>· {musePlan}</span> : null}
      {summary.detail ? <span>· {summary.detail}</span> : null}
    </p>
  );

  const versionCodeNode = versionLabel ? (
    <code className="max-w-full text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {versionLabel}
    </code>
  ) : null;

  return (
    <div
      className="@container/provider-card min-w-0 border-t border-border-subtle first:border-t-0"
      data-provider-card
      {...settingsSearchAnchorProps(settingsSearchProviderAnchorId(instanceId), "card")}
    >
      <div className="px-4 py-3.5 sm:px-5">
        {/* Actions belong to the identity header, never the variable-height
            quota body. Query the card's own width so a narrow settings column
            stacks controls even in a large desktop window. */}
        <div
          className="grid min-w-0 items-start gap-x-3 gap-y-2 @min-[32rem]/provider-card:grid-cols-[minmax(0,1fr)_auto]"
          data-provider-card-header
        >
          <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {titleHeadNode}
            {versionCodeNode}
            {liveProvider?.runtimeSource === "managed" && liveProvider.installed ? (
              <Badge variant="outline" size="sm">
                {uiText("Managed", undefined, undefined, uiLocale)}
              </Badge>
            ) : null}
            {versionAdvisory ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className={cn(
                        "size-5 rounded-sm p-0",
                        versionAdvisory.emphasis === "strong"
                          ? "text-warning hover:text-warning"
                          : versionAdvisory.canUpdate
                            ? "text-primary hover:text-primary"
                            : "text-muted-foreground hover:text-foreground",
                      )}
                      aria-label={uiText(
                        "Update available — view details",
                        undefined,
                        undefined,
                        uiLocale,
                      )}
                    >
                      <ArrowUpCircleIcon className="size-3.5" />
                    </Button>
                  }
                />
                <PopoverPopup
                  side="bottom"
                  align="start"
                  className="w-[min(21rem,calc(100vw-1.5rem))] [--popup-width:min(21rem,calc(100vw-1.5rem))]"
                >
                  <div className="grid min-w-0 gap-3">
                    <div className="grid gap-0.5">
                      <p className="text-ui font-semibold text-foreground">
                        {uiText("Update available", undefined, undefined, uiLocale)}
                      </p>
                      <p
                        className={cn(
                          "text-xs leading-snug",
                          versionAdvisory.emphasis === "strong"
                            ? "text-warning"
                            : "text-muted-foreground",
                        )}
                      >
                        {versionAdvisory.detail}
                      </p>
                    </div>
                    {onRunUpdate && versionAdvisory.canUpdate ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        className="w-full"
                        disabled={isUpdating}
                        onClick={onRunUpdate}
                      >
                        {isUpdating ? <Spinner aria-hidden="true" /> : <DownloadIcon />}
                        {isUpdating
                          ? uiText("Updating…", undefined, undefined, uiLocale)
                          : uiText("Update now", undefined, undefined, uiLocale)}
                      </Button>
                    ) : null}
                    {onRunUpdate && versionAdvisory.canUpdate && updateCommand ? (
                      <div className="flex items-center gap-2 text-2xs text-subtle-foreground">
                        <span aria-hidden className="h-px flex-1 bg-border-subtle" />
                        {uiText("or update manually", undefined, undefined, uiLocale)}
                        <span aria-hidden className="h-px flex-1 bg-border-subtle" />
                      </div>
                    ) : null}
                    {updateCommand ? (
                      <div className="flex min-w-0 items-center gap-1 rounded-lg border border-border-subtle bg-muted/40 py-0.5 pr-0.5 pl-2">
                        <ScrollArea scrollFade className="h-8 min-w-0 flex-1 rounded-none">
                          <code className="flex h-full w-max items-center whitespace-nowrap pr-3 font-mono text-2xs text-foreground">
                            {updateCommand}
                          </code>
                        </ScrollArea>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                className="size-6 shrink-0 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                                onClick={() =>
                                  copyToClipboard(updateCommand, {
                                    providerName: displayName,
                                  })
                                }
                                aria-label={uiText(
                                  "Copy update command",
                                  undefined,
                                  undefined,
                                  uiLocale,
                                )}
                              >
                                {isUpdateCommandCopied ? (
                                  <CheckIcon className="size-3 text-success" />
                                ) : (
                                  <CopyIcon className="size-3" />
                                )}
                              </Button>
                            }
                          />
                          <TooltipPopup side="top">
                            {isUpdateCommandCopied
                              ? uiText("Copied", undefined, undefined, uiLocale)
                              : uiText("Copy command", undefined, undefined, uiLocale)}
                          </TooltipPopup>
                        </Tooltip>
                      </div>
                    ) : null}
                  </div>
                </PopoverPopup>
              </Popover>
            ) : null}
            {isDefaultProvider ? (
              <Badge variant="secondary" size="sm">
                {uiText("Default", undefined, undefined, uiLocale)}
              </Badge>
            ) : null}
            {headerAction}
          </div>
          <div
            className="flex min-w-0 flex-wrap items-center justify-end gap-2"
            data-provider-card-actions
          >
            {onRunInstall ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 gap-1.5 px-2 text-xs"
                disabled={installActive}
                onClick={onRunInstall}
              >
                {installActive ? (
                  <Spinner aria-hidden="true" className="size-3.5" />
                ) : (
                  <DownloadIcon className="size-3.5" />
                )}
                {installActive
                  ? uiText("Installing…", undefined, undefined, uiLocale)
                  : installState?.status === "failed"
                    ? uiText("Retry install", undefined, undefined, uiLocale)
                    : uiText("Install", undefined, undefined, uiLocale)}
              </Button>
            ) : null}
            {onLogIn ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 gap-1.5 px-2 text-xs"
                disabled={isLoggingIn || loginDisabledReason !== undefined}
                title={loginDisabledReason}
                onClick={onLogIn}
              >
                {isLoggingIn ? (
                  <Spinner aria-hidden="true" className="size-3.5" />
                ) : (
                  <LogInIcon className="size-3.5" />
                )}
                {liveProvider?.authActions?.verificationRequired
                  ? uiText("Verify account", undefined, undefined, uiLocale)
                  : driverKind === "muse" && liveProvider?.auth.status === "authenticated"
                    ? uiText("Sign in again", undefined, undefined, uiLocale)
                    : uiText("Log in", undefined, undefined, uiLocale)}
              </Button>
            ) : null}
            {onLogIn && loginDisabledReason ? (
              <span className="text-xs text-muted-foreground">{loginDisabledReason}</span>
            ) : null}
            {/* Keep the optional reset alongside the existing controls. A
                standalone quota action row would push all usage facts down
                whenever a reset becomes available, leaving a blank strip. */}
            {accountQuota ? (
              <ProviderUsageResetButton
                provider={liveProvider}
                request={(input) => ensureWorkspaceApi().server.usageReset(input)}
              />
            ) : null}
            {isSettingsOpen && onRestartRuntime ? (
              <Button
                size="xs"
                variant="outline"
                disabled={isRestartingRuntime}
                onClick={onRestartRuntime}
                aria-label={uiText(
                  "Restart {value0} runtime",
                  { value0: displayName },
                  undefined,
                  uiLocale,
                )}
              >
                {isRestartingRuntime ? <Spinner aria-hidden /> : <RotateCcwIcon aria-hidden />}
                {uiText("Restart", undefined, undefined, uiLocale)}
              </Button>
            ) : null}
            {onLogInWithOptions ||
            onAddAccount ||
            onDelete ||
            (!isSettingsOpen && onRestartRuntime) ||
            isDefaultProvider ||
            enabled ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={uiText(
                        "More actions for {value0}",
                        { value0: displayName },
                        undefined,
                        uiLocale,
                      )}
                    />
                  }
                >
                  <MoreHorizontalIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  {isDefaultProvider || enabled ? (
                    <MenuItem onClick={() => onSetDefaultProvider(!isDefaultProvider)}>
                      <PinIcon aria-hidden />
                      {isDefaultProvider
                        ? uiText(
                            "Clear {value0} as default provider",
                            { value0: displayName },
                            undefined,
                            uiLocale,
                          )
                        : uiText(
                            "Set {value0} as default provider",
                            { value0: displayName },
                            undefined,
                            uiLocale,
                          )}
                    </MenuItem>
                  ) : null}
                  {!isSettingsOpen && onRestartRuntime ? (
                    <MenuItem disabled={isRestartingRuntime} onClick={onRestartRuntime}>
                      <RotateCcwIcon aria-hidden />
                      {uiText(
                        "Restart {value0} runtime",
                        { value0: displayName },
                        undefined,
                        uiLocale,
                      )}
                    </MenuItem>
                  ) : null}
                  {onLogInWithOptions ? (
                    <MenuItem onClick={onLogInWithOptions}>
                      <LogInIcon aria-hidden />
                      {uiText("Sign in with Console, SSO, or code", undefined, undefined, uiLocale)}
                    </MenuItem>
                  ) : null}
                  {onAddAccount ? (
                    <MenuItem onClick={onAddAccount}>
                      <UserPlusIcon aria-hidden />
                      {uiText(
                        "Add another {value0} account",
                        { value0: driverOption?.label ?? displayName },
                        undefined,
                        uiLocale,
                      )}
                    </MenuItem>
                  ) : null}
                  {onSignOut ? (
                    <MenuItem onClick={onSignOut}>
                      <LogOutIcon aria-hidden />
                      {uiText("Sign out", undefined, undefined, uiLocale)}
                    </MenuItem>
                  ) : null}
                  {onDelete ? (
                    <MenuItem
                      variant="destructive"
                      aria-label={
                        driverKind === "muse"
                          ? uiText("Remove account", undefined, undefined, uiLocale)
                          : uiText(
                              "Delete provider instance {value0}",
                              { value0: instanceId },
                              undefined,
                              uiLocale,
                            )
                      }
                      onClick={onDelete}
                    >
                      <Trash2Icon aria-hidden />
                      {driverKind === "muse"
                        ? uiText("Remove account", undefined, undefined, uiLocale)
                        : uiText("Delete account", undefined, undefined, uiLocale)}
                    </MenuItem>
                  ) : null}
                </MenuPopup>
              </Menu>
            ) : null}
            <Switch
              checked={enabled}
              onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
              aria-label={uiText("Enable {value0}", { value0: displayName }, undefined, uiLocale)}
            />
          </div>
        </div>
        {/* Details use the whole card independently of its header controls.
            Reserve the quota scrollbar's gutter so longer bucket lists do
            not change the available width and unexpectedly rewrap rows. */}
        <div className="mt-2 min-w-0 space-y-2" data-provider-card-details>
          {authRowNode}
          {installActive ? (
            <div className="grid gap-1.5">
              <p className="text-xs text-muted-foreground">
                {getProviderInstallStatusLabel(installState, uiLocale)}
              </p>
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
          ) : installState?.status === "failed" ? (
            <p className="text-xs text-destructive-foreground">
              {getProviderInstallStatusLabel(installState, uiLocale)}
            </p>
          ) : null}
          {driverKind === "muse" &&
          !privateMuse &&
          !onLogIn &&
          enabled &&
          (liveProvider?.auth.status === "unauthenticated" ||
            (isSettingsOpen && liveProvider?.auth.status === "unknown")) ? (
            <MuseLoginDescription />
          ) : null}
          {driverKind === "muse" &&
          isSettingsOpen &&
          !privateMuse &&
          !instance.accountGeneration &&
          liveProvider?.auth.status === "authenticated" ? (
            <p className="text-xs text-muted-foreground">
              {uiText(
                "This older account shares the server’s Muse CLI profile. Manage sign-in in the terminal or add a private account.",
                undefined,
                undefined,
                uiLocale,
              )}
            </p>
          ) : null}
          <ProviderUpdateFailureDetails
            instanceId={instanceId}
            driver={instance.driver}
            provider={liveProvider}
          />
          {accountQuota || sessionQuota || quotaStatus ? (
            <div className="w-full [&_[data-account-quota-scroll]]:[scrollbar-gutter:stable]">
              <ProviderAccountQuotaDetails
                presentation={accountQuota}
                quotaStatus={quotaStatus}
                sessionQuota={sessionQuota}
                geminiQuotaTarget={geminiQuotaTarget}
                selectedModel={quotaContext?.selectedModel}
                layout="settings"
              />
            </div>
          ) : null}
        </div>
      </div>

      {driverKind === "grok" && !isSettingsOpen ? (
        <GrokSandboxSettings
          placement="card"
          instance={instance}
          displayName={displayName}
          sandbox={liveProvider?.sandbox}
          onUpdate={onUpdate}
        />
      ) : null}

      {isSettingsOpen ? (
        <Tabs.Root defaultValue="defaults" className="border-t border-border-subtle">
          <Tabs.List
            aria-label={uiText("Account settings", undefined, undefined, uiLocale)}
            className="mx-4 mt-3 flex w-fit flex-wrap gap-0.5 rounded-xl bg-muted p-0.5 sm:mx-5"
          >
            <Tabs.Tab value="defaults" className={ACCOUNT_TAB_CLASS_NAME}>
              {uiText("Defaults", undefined, undefined, uiLocale)}
            </Tabs.Tab>
            <Tabs.Tab value="models" className={ACCOUNT_TAB_CLASS_NAME}>
              {uiText("Models", undefined, undefined, uiLocale)}
            </Tabs.Tab>
            <Tabs.Tab value="advanced" className={ACCOUNT_TAB_CLASS_NAME}>
              {uiText("Advanced", undefined, undefined, uiLocale)}
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="defaults" keepMounted className="pb-2 outline-none">
            <div className={ACCOUNT_SECTION_CLASS_NAME}>
              <div className="grid gap-4">
                <div className="grid gap-1.5">
                  <label
                    htmlFor={`provider-instance-${instanceId}-display-name`}
                    className="text-xs font-medium text-foreground"
                  >
                    {uiText("Display name", undefined, undefined, uiLocale)}
                  </label>
                  <DraftInput
                    id={`provider-instance-${instanceId}-display-name`}
                    value={instance.displayName ?? ""}
                    onCommit={updateDisplayName}
                    placeholder={
                      driverOption?.label ??
                      uiText("Instance label", undefined, undefined, uiLocale)
                    }
                    spellCheck={false}
                  />
                </div>
                <ProviderAccentColorPicker
                  label={uiText("Accent color", undefined, undefined, uiLocale)}
                  customColorLabel={`Custom accent color for ${displayName}`}
                  value={accentColor}
                  onCommit={updateAccentColor}
                />
              </div>
            </div>
            {driverOption !== undefined ? (
              <div className={ACCOUNT_SECTION_CLASS_NAME}>
                <ProviderInstanceDefaultsSection
                  instanceId={instanceId}
                  models={modelsForDisplay}
                  hiddenModels={hiddenModels}
                  defaultModel={instance.defaultModel}
                  defaultModelOptions={instance.defaultModelOptions ?? []}
                  driver={driverKind}
                  subagentLimit={resolveAccountSubagentLimitField(instance)}
                  defaultCodexContextWindowOverride={instance.defaultCodexContextWindowOverride}
                  defaultCodexPostTurnPercent={instance.defaultCodexPostTurnPercent}
                  hasManualTokenLimit={codexManualTokenLimit(instance.config) !== undefined}
                  onPostTurnDefaultChange={(value) => {
                    // This is live account intent, outside the runtime config.
                    // Clearing it must retain manual limits and the context pair.
                    const { defaultCodexPostTurnPercent: _previous, ...rest } = instance;
                    onUpdate({
                      ...rest,
                      ...(value !== undefined ? { defaultCodexPostTurnPercent: value } : {}),
                    });
                  }}
                  onContextDefaultChange={(value) => {
                    const { defaultCodexContextWindowOverride: _previous, ...rest } = instance;
                    onUpdate({
                      ...rest,
                      ...(value !== undefined ? { defaultCodexContextWindowOverride: value } : {}),
                    });
                  }}
                  onConcurrencyDefaultChange={(limit) => {
                    // Also migrates (removes) a legacy runtime value, so the
                    // two stored limits can no longer disagree.
                    onUpdate(buildAccountSubagentLimitUpdate(instance, limit));
                  }}
                  onChange={updateNewChatDefaults}
                />
              </div>
            ) : null}
          </Tabs.Panel>
          <Tabs.Panel value="models" keepMounted className="mt-3 pb-2 outline-none">
            {driverOption !== undefined ? (
              <ProviderModelsSection
                allowCustomModels={!driverOption.pluginId}
                instanceId={instanceId}
                driverKind={driverKind}
                models={modelsForDisplay}
                customModels={customModels}
                hiddenModels={hiddenModels}
                favoriteModels={favoriteModels}
                modelOrder={modelOrder}
                onChange={updateCustomModels}
                onHiddenModelsChange={onHiddenModelsChange}
                onFavoriteModelsChange={onFavoriteModelsChange}
                onModelOrderChange={onModelOrderChange}
              />
            ) : (
              <div className={ACCOUNT_SECTION_CLASS_NAME}>
                <p className="text-xs text-muted-foreground">
                  <UiMessage
                    message={
                      "This provider (<slot1></slot1>) isn''t in this version of Cafe Code. Its settings are kept but can''t be edited here."
                    }
                    slots={{
                      slot1: <code className="text-foreground">{String(instance.driver)}</code>,
                    }}
                  />
                </p>
              </div>
            )}
          </Tabs.Panel>
          <Tabs.Panel value="advanced" keepMounted className="pb-2 outline-none">
            {nativeHome || showDebugSharing ? (
              <div className={ACCOUNT_SECTION_CLASS_NAME}>
                {nativeHome ? (
                  <div className="mb-3 space-y-1 text-xs">
                    <p className="font-medium">
                      {privateGemini
                        ? uiText("Private Gemini profile", undefined, undefined, uiLocale)
                        : isDebugDataProfile
                          ? uiText("Private Debug native home", undefined, undefined, uiLocale)
                          : uiText("Private provider home", undefined, undefined, uiLocale)}
                    </p>
                    <code className="block break-all text-muted-foreground">{nativeHome}</code>
                    <p className="text-muted-foreground">
                      <ProviderHomeHelp
                        driver={driverKind}
                        usesUserHome={providerDataProfile?.toolHome === "user"}
                      />
                    </p>
                  </div>
                ) : null}
                {showDebugSharing ? (
                  <>
                    <div className="flex items-start justify-between gap-4">
                      <div className="space-y-1">
                        <label
                          htmlFor={`provider-instance-${instanceId}-debug-sharing`}
                          className="text-xs font-medium text-foreground"
                        >
                          {uiText(
                            "Allow shared native provider state",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {uiText(
                            "Debug-only opt-in: this provider may use external or Production sign-in, configuration and history. The same online account still shares quota. Changing this setting reloads the provider and can end its active sessions.",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                        </p>
                      </div>
                      <Switch
                        id={`provider-instance-${instanceId}-debug-sharing`}
                        aria-label={uiText(
                          "Allow shared native provider state",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                        checked={instance.debugStateSharing === true}
                        onCheckedChange={(checked) =>
                          onUpdate({ ...instance, debugStateSharing: Boolean(checked) })
                        }
                      />
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {driverKind === "muse"
                        ? uiText(
                            "Turn this off to block Debug from using this shared Muse profile. Add a new account for a private profile.",
                            undefined,
                            undefined,
                            uiLocale,
                          )
                        : uiText(
                            "Leave this off to use a private Debug home on supported providers. Provider executable updates can affect installations shared with Production.",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                    </p>
                  </>
                ) : null}
              </div>
            ) : null}
            <div className={cn(ACCOUNT_SECTION_CLASS_NAME, "grid gap-4")}>
              <div className="flex min-w-0 items-center gap-1">
                <p className="text-xs text-muted-foreground">
                  {uiText(
                    "Saving these reloads the account and can end active chats.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </p>
                {driverKind && subagentLimitKey(driverKind) ? (
                  <InfoTip label={uiText("About reloading", undefined, undefined, uiLocale)}>
                    {uiText(
                      "Change the subagent limit in Defaults or in the chat. It takes effect at the next safe idle turn.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </InfoTip>
                ) : null}
              </div>
              {String(instanceId) !== String(instance.driver) ? (
                <code className="break-all font-mono text-2xs text-subtle-foreground">
                  {instanceId}
                </code>
              ) : null}
              {driverOption && !driverOption.pluginId ? (
                <ProviderSettingsForm
                  definition={driverOption}
                  value={instance.config}
                  idPrefix={`provider-instance-${instanceId}`}
                  hiddenFieldKeys={hiddenSettingsFieldKeys}
                  onChange={updateConfig}
                />
              ) : null}
              {driverKind !== "muse" && !isPluginProviderAccount(instance.config) ? (
                <ProviderEnvironmentSection
                  key={instanceId}
                  environment={instance.environment ?? EMPTY_PROVIDER_ENVIRONMENT}
                  onChange={updateEnvironment}
                />
              ) : null}
              {driverKind === "grok" ? (
                <GrokSandboxSettings
                  placement="dialog"
                  instance={instance}
                  displayName={displayName}
                  sandbox={liveProvider?.sandbox}
                  onUpdate={onUpdate}
                />
              ) : null}
            </div>
          </Tabs.Panel>
        </Tabs.Root>
      ) : null}
    </div>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  formatCodexRateLimitPresentation,
  getProviderSummary,
  getProviderCredentialExpiryPresentation,
  getProviderVersionAdvisoryPresentation,
};
