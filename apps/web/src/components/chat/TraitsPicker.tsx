import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProviderModel,
} from "@cafecode/contracts";
import {
  applyClaudePromptEffortPrefix,
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  isClaudeUltrathinkPrompt,
} from "@cafecode/shared/model";
import { memo, useCallback, useState } from "react";
import type { VariantProps } from "class-variance-authority";
import { ChevronDownIcon } from "lucide-react";
import { Spinner } from "../ui/spinner";
import { Button, buttonVariants } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator as MenuDivider,
  MenuTrigger,
} from "../ui/menu";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { getProviderModelCapabilities } from "../../providerModels";
import { getLocalizedProviderOptionDescriptors } from "../../providerOptionPresentation";
import { cn } from "~/lib/utils";
import { celestialFastControl, type CelestialControls } from "./celestialPicker.logic";
import { claudePaperSunLevels } from "./claudePaperSun.logic";
import { geminiCelestialLevels } from "./geminiCelestial.logic";
import { grokEventHorizonLevels } from "./grokEventHorizon.logic";
import {
  orderThinkingLevels,
  type ThinkingLevel,
  type ThinkingLevelControl,
} from "./thinkingLevelDial.logic";

type ProviderOptions = ReadonlyArray<ProviderOptionSelection>;

type TraitsPersistence =
  | {
      threadRef?: ScopedThreadRef;
      draftId?: DraftId;
      onModelOptionsChange?: never;
    }
  | {
      threadRef?: undefined;
      onModelOptionsChange: (nextOptions: ProviderOptions | undefined) => void;
    };

const ULTRATHINK_PROMPT_PREFIX = "Ultrathink:\n";

function replaceDescriptorCurrentValue(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  descriptorId: string,
  currentValue: string | boolean | undefined,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.map((descriptor) => {
    if (descriptor.id !== descriptorId) return descriptor;
    if (descriptor.type === "boolean") {
      // Clear only a fresh descriptor copy. An omitted native workflow flag
      // delegates upstream; retaining the prior Boolean would silently keep
      // a paid orchestration request after choosing Native default.
      const next = { ...descriptor };
      delete next.currentValue;
      return { ...next, ...(typeof currentValue === "boolean" ? { currentValue } : {}) };
    }
    return { ...descriptor, ...(typeof currentValue === "string" ? { currentValue } : {}) };
  });
}

function getDescriptorStringValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> | null,
): string | null {
  if (!descriptor) {
    return null;
  }
  const value = getProviderOptionCurrentValue(descriptor);
  return typeof value === "string" ? value : null;
}

function getSelectedTraits(
  provider: ProviderDriverKind,
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  prompt: string,
  modelOptions: ProviderOptions | null | undefined,
  allowPromptInjectedEffort: boolean,
) {
  const caps = getProviderModelCapabilities(models, model, provider);
  const descriptors = getLocalizedProviderOptionDescriptors({
    caps,
    selections: modelOptions,
  });
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select",
  );
  const booleanDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean",
  );
  const primarySelectDescriptor = selectDescriptors[0] ?? null;

  // Prompt-controlled effort (e.g. ultrathink in prompt text)
  const ultrathinkPromptControlled =
    allowPromptInjectedEffort &&
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    isClaudeUltrathinkPrompt(prompt);

  // Check if "ultrathink" appears in the body text (not just our prefix)
  const ultrathinkInBodyText =
    ultrathinkPromptControlled && isClaudeUltrathinkPrompt(prompt.replace(/^Ultrathink:\s*/i, ""));

  return {
    descriptors,
    selectDescriptors,
    booleanDescriptors,
    primarySelectDescriptor,
    ultrathinkPromptControlled,
    ultrathinkInBodyText,
  };
}

function getTraitsSectionVisibility(input: {
  provider: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  prompt: string;
  modelOptions: ProviderOptions | null | undefined;
  allowPromptInjectedEffort?: boolean;
  section?: "all" | "model" | "daybreak";
}) {
  const selected = getSelectedTraits(
    input.provider,
    input.models,
    input.model,
    input.prompt,
    input.modelOptions,
    input.allowPromptInjectedEffort ?? true,
  );

  const includesDescriptor = (descriptor: ProviderOptionDescriptor) =>
    input.section === "daybreak"
      ? descriptor.id === "cyberAccessProgram"
      : input.section === "model"
        ? descriptor.id !== "cyberAccessProgram"
        : true;
  const hasUnavailableDaybreak =
    input.section !== "model" &&
    input.provider === "codex" &&
    input.modelOptions?.some(
      (option) =>
        option.id === "cyberAccessProgram" &&
        (option.value === "daybreakBlue" || option.value === "daybreakRed"),
    ) === true &&
    !selected.descriptors.some((descriptor) => descriptor.id === "cyberAccessProgram");

  // A context window with a single size offers nothing to choose.
  const offersChoice = (descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>) =>
    descriptor.id !== "contextWindow" || descriptor.options.length > 1;

  return {
    ...selected,
    selectDescriptors: selected.selectDescriptors.filter(
      (descriptor) => includesDescriptor(descriptor) && offersChoice(descriptor),
    ),
    booleanDescriptors: selected.booleanDescriptors.filter(includesDescriptor),
    hasUnavailableDaybreak,
    hasAnyControls: selected.descriptors.some(includesDescriptor) || hasUnavailableDaybreak,
  };
}

export function shouldRenderTraitsControls(input: {
  provider: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  prompt: string;
  modelOptions: ProviderOptions | null | undefined;
  allowPromptInjectedEffort?: boolean;
  section?: "all" | "model" | "daybreak";
}): boolean {
  return getTraitsSectionVisibility(input).hasAnyControls;
}

/** Select options that are never the thinking level, even when listed first. */
const NON_EFFORT_SELECT_DESCRIPTOR_IDS = new Set([
  "contextWindow",
  "agent",
  "outputStyle",
  "cyberAccessProgram",
  "serviceTier",
]);

function findEffortDescriptor(descriptors: ReadonlyArray<ProviderOptionDescriptor>) {
  return descriptors.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select" && !NON_EFFORT_SELECT_DESCRIPTOR_IDS.has(descriptor.id),
  );
}

function findThinkingToggle(descriptors: ReadonlyArray<ProviderOptionDescriptor>) {
  return descriptors.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean" && descriptor.id === "thinking",
  );
}

/**
 * The composer button names only the thinking level. Every other option
 * (context size, speed, Ultracode, Daybreak and so on) stays inside its menu.
 */
export function getTraitsTriggerEffortLabel(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  ultrathinkPromptControlled: boolean,
): string {
  if (ultrathinkPromptControlled) return uiText("Ultrathink");
  const effort = findEffortDescriptor(descriptors);
  if (effort) {
    const label = getProviderOptionCurrentLabel(effort);
    if (!label && effort.id === "reasoningEffort" && effort.currentValue === "persistent") {
      return uiText("Persistent (saved)");
    }
    return label ?? "";
  }
  const thinking = findThinkingToggle(descriptors);
  return thinking
    ? uiText("{label} {state, select, on {On} other {Off}}", {
        label: thinking.label,
        state: thinking.currentValue === true ? "on" : "off",
      })
    : "";
}

export interface TraitsMenuContentProps {
  persistentCheck?: { checking: boolean; retry: () => void } | undefined;
  provider: ProviderDriverKind;
  providerInstanceId?: ProviderInstanceId;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  modelOptions?: ProviderOptions | null | undefined;
  allowPromptInjectedEffort?: boolean;
  section?: "all" | "model" | "daybreak";
  triggerVariant?: VariantProps<typeof buttonVariants>["variant"];
  triggerClassName?: string;
}

/** Reads the selected options and saves changes, for both the menu and the dial. */
function useTraitsEditor({
  provider,
  providerInstanceId,
  models,
  model,
  prompt,
  onPromptChange,
  modelOptions,
  allowPromptInjectedEffort = true,
  section = "all",
  ...persistence
}: TraitsMenuContentProps & TraitsPersistence) {
  const setProviderModelOptions = useComposerDraftStore((store) => store.setProviderModelOptions);
  const updateModelOptions = useCallback(
    (nextOptions: ProviderOptions | undefined) => {
      if ("onModelOptionsChange" in persistence) {
        persistence.onModelOptionsChange(nextOptions);
        return;
      }
      const threadTarget = persistence.threadRef ?? persistence.draftId;
      if (!threadTarget) {
        return;
      }
      setProviderModelOptions(threadTarget, provider, nextOptions, {
        ...(providerInstanceId ? { instanceId: providerInstanceId } : {}),
        model,
        persistSticky: true,
      });
    },
    [model, persistence, provider, providerInstanceId, setProviderModelOptions],
  );
  const selected = getTraitsSectionVisibility({
    provider,
    models,
    model,
    prompt,
    modelOptions,
    allowPromptInjectedEffort,
    section,
  });
  const { descriptors, primarySelectDescriptor, ultrathinkPromptControlled, ultrathinkInBodyText } =
    selected;
  const updateDescriptors = (nextDescriptors: ReadonlyArray<ProviderOptionDescriptor>) => {
    const nextOptions = buildProviderOptionSelectionsFromDescriptors(nextDescriptors);
    const retained =
      provider === "codex"
        ? modelOptions?.find((option) => option.id === "cyberAccessProgram")
        : undefined;
    updateModelOptions(
      retained && !nextDescriptors.some((entry) => entry.id === "cyberAccessProgram")
        ? [...(nextOptions ?? []), retained]
        : nextOptions,
    );
  };

  const handleSelectChange = (
    descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
    value: string,
  ) => {
    if (!value) return;
    if (descriptor.promptInjectedValues?.includes(value)) {
      const nextPrompt =
        prompt.trim().length === 0
          ? ULTRATHINK_PROMPT_PREFIX
          : applyClaudePromptEffortPrefix(prompt, "ultrathink");
      onPromptChange(nextPrompt);
      return;
    }
    if (ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id) return;
    if (ultrathinkPromptControlled && descriptor.id === primarySelectDescriptor?.id) {
      const stripped = prompt.replace(/^Ultrathink:\s*/i, "");
      onPromptChange(stripped);
    }
    updateDescriptors(replaceDescriptorCurrentValue(descriptors, descriptor.id, value));
  };

  return { ...selected, updateModelOptions, updateDescriptors, handleSelectChange };
}

/**
 * The thinking level as an ordered dial, or null when there is nothing to
 * turn. Levels that work by editing the message (Ultrathink) stay in the menu:
 * scrolling past one must never rewrite what the user typed.
 */
export function useComposerTraitControls(
  input: TraitsMenuContentProps & TraitsPersistence,
  enableCelestial: boolean,
): { thinkingLevel: ThinkingLevelControl | null; celestial: CelestialControls | null } {
  const editor = useTraitsEditor(input);
  const thinkingLevel = useThinkingLevelControl(input, editor);
  const conventional = { thinkingLevel, celestial: null };
  const gemini = input.provider === "gemini";
  const grok = input.provider === "grok";
  const claude = input.provider === "claudeAgent";
  if (!enableCelestial || (!gemini && !claude && !grok && input.provider !== "codex"))
    return conventional;
  const { descriptors, handleSelectChange, updateDescriptors } = editor;
  const effort = findEffortDescriptor(descriptors);
  const value = getDescriptorStringValue(effort ?? null);
  // The native catalog can leave the initial effort inherited. Show that
  // honestly until the user selects a level. Stale explicit selections stay
  // in the ordinary menu with its existing recovery guidance.
  let levels: readonly ThinkingLevel[];
  let persistent: ThinkingLevel | undefined;
  if (gemini || claude || grok) {
    // Preserve the ordinary prompt-controlled menu when an older Claude
    // model is using Ultrathink. A slider must never edit the draft text.
    if (
      editor.ultrathinkPromptControlled ||
      (claude && effort?.promptInjectedValues?.length && isClaudeUltrathinkPrompt(input.prompt))
    )
      return conventional;
    const choices = grok
      ? grokEventHorizonLevels(descriptors)
      : claude
        ? claudePaperSunLevels(effort)
        : geminiCelestialLevels(effort);
    if (!choices || (value !== null && !choices.some((level) => level.id === value)))
      return conventional;
    levels = choices;
  } else {
    if (effort?.id !== "reasoningEffort" || (value !== null && !thinkingLevel)) return conventional;
    const native = effort.options.filter(
      (option) => !effort.promptInjectedValues?.includes(option.id),
    );
    levels = orderThinkingLevels(native.filter((option) => option.id !== "persistent"));
    if (levels.length === 0) return conventional;
    persistent = native.find((option) => option.id === "persistent");
  }
  const owner = "onModelOptionsChange" in input ? null : (input.draftId ?? input.threadRef);
  if (!owner) return conventional;
  // Older Haiku versions have only a native Thinking switch. Reuse its
  // existing boolean writer instead of sending an invented effort string.
  const toggle = claude && !effort ? thinkingLevel : null;
  return {
    thinkingLevel,
    celestial: {
      ownerKey:
        toggle?.ownerKey ??
        JSON.stringify([
          owner,
          input.providerInstanceId,
          input.model,
          levels.map((level) => [level.id, level.label]),
          persistent?.id,
        ]),
      levels: toggle?.levels ?? levels,
      value: toggle?.value ?? value,
      persistent,
      defaultLevel: effort?.options.find(
        (option) => option.isDefault && levels.some((level) => level.id === option.id),
      )?.id,
      fast:
        gemini || grok
          ? null
          : celestialFastControl(
              claude ? descriptors.filter((d) => d.id === "fastMode") : descriptors,
              (id, next) => updateDescriptors(replaceDescriptorCurrentValue(descriptors, id, next)),
            ),
      onChange:
        toggle?.onChange ??
        ((id) => {
          if (effort && (levels.some((level) => level.id === id) || persistent?.id === id))
            handleSelectChange(effort, id);
        }),
    },
  };
}

function useThinkingLevelControl(
  input: TraitsMenuContentProps & TraitsPersistence,
  {
    descriptors,
    ultrathinkPromptControlled,
    updateDescriptors,
    handleSelectChange,
  }: ReturnType<typeof useTraitsEditor>,
): ThinkingLevelControl | null {
  const uiLocale = useUiLocale();
  const target =
    "onModelOptionsChange" in input
      ? null
      : (input.draftId ??
        (input.threadRef ? [input.threadRef.environmentId, input.threadRef.threadId] : null));
  if (target === null || ultrathinkPromptControlled) return null;
  const createControl = (
    levels: ReadonlyArray<ThinkingLevel>,
    value: string,
    onChange: (id: string) => void,
  ): ThinkingLevelControl => ({
    levels,
    value,
    onChange,
    ownerKey: JSON.stringify([
      target,
      input.providerInstanceId,
      input.model,
      levels.map((level) => [level.id, level.label]),
    ]),
  });

  const effort = findEffortDescriptor(descriptors);
  if (effort) {
    const levels = effort.options.filter(
      (option) => !effort.promptInjectedValues?.includes(option.id),
    );
    const value = getDescriptorStringValue(effort);
    // A saved level the provider has not confirmed has no place on the dial.
    if (value === null || levels.length < 2 || !levels.some((level) => level.id === value)) {
      return null;
    }
    return createControl(orderThinkingLevels(levels), value, (id) =>
      handleSelectChange(effort, id),
    );
  }

  const thinking = findThinkingToggle(descriptors);
  if (!thinking) return null;
  return createControl(
    (["off", "on"] as const).map((state) => ({
      id: state,
      label: uiText(
        "{label} {state, select, on {On} other {Off}}",
        { label: thinking.label, state },
        undefined,
        uiLocale,
      ),
    })),
    thinking.currentValue === true ? "on" : "off",
    (id) => updateDescriptors(replaceDescriptorCurrentValue(descriptors, thinking.id, id === "on")),
  );
}

export const TraitsMenuContent = memo(function TraitsMenuContentImpl(
  props: TraitsMenuContentProps & TraitsPersistence,
) {
  const uiLocale = useUiLocale();
  const { provider, persistentCheck } = props;
  const {
    descriptors,
    selectDescriptors,
    booleanDescriptors,
    primarySelectDescriptor,
    ultrathinkPromptControlled,
    ultrathinkInBodyText,
    hasUnavailableDaybreak,
    hasAnyControls,
    updateModelOptions,
    updateDescriptors,
    handleSelectChange,
  } = useTraitsEditor(props);

  if (!hasAnyControls) {
    return null;
  }

  return (
    <>
      {selectDescriptors.map((descriptor, index) => (
        <div key={descriptor.id}>
          {index > 0 ? <MenuDivider /> : null}
          <MenuGroup>
            <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
              {descriptor.id === "cyberAccessProgram"
                ? uiText("Daybreak level", undefined, undefined, uiLocale)
                : descriptor.label}
            </div>
            {provider === "codex" &&
            descriptor.id === "reasoningEffort" &&
            descriptor.currentValue === "persistent" &&
            !descriptor.options.some((option) => option.id === "persistent") ? (
              <p role="status" className="px-2 pb-1.5 text-muted-foreground text-xs">
                {uiText(
                  "Persistent is saved. Codex has not confirmed the available efforts yet.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
            ) : null}
            {descriptor.id === "serviceTier" &&
            descriptor.currentValue &&
            !descriptor.options.some((option) => option.id === descriptor.currentValue) ? (
              <p role="status" className="px-2 pb-1.5 text-destructive-foreground text-xs">
                {uiText(
                  "This saved tier is unavailable. Choose an available tier before sending.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
            ) : null}
            {descriptor.id === "cyberAccessProgram" &&
            descriptor.currentValue &&
            !descriptor.options.some((option) => option.id === descriptor.currentValue) ? (
              <p role="status" className="px-2 pb-1.5 text-destructive-foreground text-xs">
                {uiText(
                  "This Daybreak setting is unavailable. Choose a supported setting before sending.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
            ) : null}
            {ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id ? (
              <div className="px-2 pb-1.5 text-muted-foreground text-xs">
                {uiText(
                  'Your prompt contains "ultrathink" in the text. Remove it to change this option.',
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </div>
            ) : null}
            <MenuRadioGroup
              value={
                ultrathinkPromptControlled && descriptor.id === primarySelectDescriptor?.id
                  ? "ultrathink"
                  : (getDescriptorStringValue(descriptor) ?? "")
              }
              onValueChange={(value) => handleSelectChange(descriptor, value)}
            >
              {descriptor.options.map((option) => (
                <MenuRadioItem
                  key={option.id}
                  value={option.id}
                  disabled={ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id}
                  title={
                    provider === "codex" &&
                    descriptor.id === "reasoningEffort" &&
                    option.id === "persistent"
                      ? uiText(
                          "Keeps working across multiple steps and can use substantially more tokens.",
                          undefined,
                          undefined,
                          uiLocale,
                        )
                      : descriptor.id === "cyberAccessProgram"
                        ? descriptor.description
                        : undefined
                  }
                >
                  {uiText(
                    "{label}{isDefault, select, yes { (default)} other {}}",
                    {
                      label: option.label,
                      isDefault: option.isDefault ? "yes" : "no",
                    },
                    undefined,
                    uiLocale,
                  )}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            {descriptor.id === "reasoningEffort" && persistentCheck ? (
              persistentCheck.checking ? (
                <div
                  role="status"
                  className="flex items-center gap-2 px-2 py-1.5 text-muted-foreground text-xs"
                >
                  <Spinner aria-hidden="true" className="size-3.5" />
                  {uiText("Checking Persistent…", undefined, undefined, uiLocale)}
                </div>
              ) : (
                <MenuItem inset closeOnClick={false} onClick={persistentCheck.retry}>
                  {uiText("Retry Persistent check", undefined, undefined, uiLocale)}
                </MenuItem>
              )
            ) : null}
          </MenuGroup>
        </div>
      ))}
      {booleanDescriptors.map((descriptor, index) => (
        <div key={descriptor.id}>
          {index > 0 || selectDescriptors.length > 0 ? <MenuDivider /> : null}
          <MenuGroup>
            {/* Just the option name; its explanation (for Ultracode, the
                extra token/agent cost) is the hover tooltip. */}
            <div
              className="px-2 py-1.5 font-medium text-muted-foreground text-xs"
              title={descriptor.description}
            >
              {descriptor.label}
            </div>
            <MenuRadioGroup
              value={
                descriptor.id === "ultracode" && descriptor.currentValue === undefined
                  ? "providerDefault"
                  : descriptor.currentValue === true
                    ? "on"
                    : "off"
              }
              onValueChange={(value) => {
                updateDescriptors(
                  replaceDescriptorCurrentValue(
                    descriptors,
                    descriptor.id,
                    value === "providerDefault" ? undefined : value === "on",
                  ),
                );
              }}
            >
              {descriptor.id === "ultracode" ? (
                <MenuRadioItem value="providerDefault">
                  {uiText("Native default", undefined, undefined, uiLocale)}
                </MenuRadioItem>
              ) : null}
              <MenuRadioItem value="on">
                {uiText("On", undefined, undefined, uiLocale)}
              </MenuRadioItem>
              <MenuRadioItem value="off">
                {uiText("Off", undefined, undefined, uiLocale)}
              </MenuRadioItem>
            </MenuRadioGroup>
          </MenuGroup>
        </div>
      ))}
      {hasUnavailableDaybreak ? (
        <>
          {descriptors.length > 0 ? <MenuDivider /> : null}
          <MenuItem
            title={uiText(
              "Daybreak is unavailable for this account and model. Turn the saved setting off to continue.",
              undefined,
              undefined,
              uiLocale,
            )}
            onClick={() =>
              updateModelOptions([
                ...(buildProviderOptionSelectionsFromDescriptors(descriptors) ?? []),
                { id: "cyberAccessProgram", value: "standard" },
              ])
            }
          >
            {uiText("Turn unavailable Daybreak off", undefined, undefined, uiLocale)}
          </MenuItem>
        </>
      ) : null}
    </>
  );
});

export const TraitsPicker = memo(function TraitsPicker({
  provider,
  models,
  model,
  prompt,
  onPromptChange,
  modelOptions,
  allowPromptInjectedEffort = true,
  triggerVariant,
  triggerClassName,
  ...persistence
}: TraitsMenuContentProps & TraitsPersistence) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const { descriptors, ultrathinkPromptControlled } = getTraitsSectionVisibility({
    provider,
    models,
    model,
    prompt,
    modelOptions,
    allowPromptInjectedEffort,
  });
  if (
    !shouldRenderTraitsControls({
      provider,
      models,
      model,
      prompt,
      modelOptions,
      allowPromptInjectedEffort,
    })
  ) {
    return null;
  }

  const triggerLabel =
    uiPresentation.getTraitsTriggerEffortLabel(descriptors, ultrathinkPromptControlled) ||
    uiText("Model settings", undefined, undefined, uiLocale);

  const isCodexStyle = provider === "codex";

  return (
    <Menu
      open={isMenuOpen}
      onOpenChange={(open) => {
        setIsMenuOpen(open);
      }}
    >
      <MenuTrigger
        render={
          <Button
            size="sm"
            variant={triggerVariant ?? "ghost"}
            className={cn(
              isCodexStyle
                ? "min-w-0 max-w-40 shrink justify-start overflow-hidden whitespace-nowrap px-2 text-muted-foreground hover:text-foreground sm:max-w-48 sm:px-3 [&_svg]:mx-0"
                : "shrink-0 whitespace-nowrap px-2 text-muted-foreground hover:text-foreground sm:px-3",
              triggerClassName,
            )}
          />
        }
      >
        {isCodexStyle ? (
          <span className="flex min-w-0 w-full items-center gap-2 overflow-hidden">
            {triggerLabel}
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
          </span>
        ) : (
          <>
            <span>{triggerLabel}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3 opacity-60" />
          </>
        )}
      </MenuTrigger>
      <MenuPopup align="start">
        <TraitsMenuContent
          provider={provider}
          models={models}
          model={model}
          prompt={prompt}
          onPromptChange={onPromptChange}
          modelOptions={modelOptions}
          allowPromptInjectedEffort={allowPromptInjectedEffort}
          {...persistence}
        />
      </MenuPopup>
    </Menu>
  );
});

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { getTraitsTriggerEffortLabel };
