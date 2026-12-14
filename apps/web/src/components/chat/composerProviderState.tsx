import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderModel,
} from "@cafecode/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  getProviderOptionStringSelectionValue,
  isClaudeUltrathinkPrompt,
  normalizeModelSlug,
} from "@cafecode/shared/model";
import type { ReactNode } from "react";

import type { DraftId } from "../../composerDraftStore";
import { getProviderModelCapabilities } from "../../providerModels";
import { withoutRetiredProviderOptions } from "../../providerOptionPresentation";
import {
  getTraitsTriggerEffortLabel,
  shouldRenderTraitsControls,
  TraitsMenuContent,
  type TraitsMenuContentProps,
  TraitsPicker,
} from "./TraitsPicker";

export type ComposerProviderStateInput = {
  provider: ProviderDriverKind;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  prompt: string;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
};

export type ComposerProviderState = {
  provider: ProviderDriverKind;
  promptEffort: string | null;
  traitsTriggerLabel: string | null;
  modelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
  composerFrameClassName?: string;
  composerSurfaceClassName?: string;
  modelPickerIconClassName?: string;
};

type TraitsRenderInput = {
  persistentCheck?: TraitsMenuContentProps["persistentCheck"];
  provider: ProviderDriverKind;
  providerInstanceId: ProviderInstanceId;
  threadRef?: ScopedThreadRef;
  draftId?: DraftId;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  section?: "model" | "daybreak";
  prompt: string;
  onPromptChange: (prompt: string) => void;
};

/**
 * The fallback Astra catalogue intentionally advertises only the common
 * efforts. A saved Persistent request can predate a reconnect, so treating
 * that list as a fresh model/list would erase it from the next send. Use
 * one composer-local view for dispatch and trait edits. The picker still
 * offers exactly the supplied choices, and the server snapshot stays intact.
 */
export function getComposerTraitModels(input: {
  provider: ProviderDriverKind;
  source: ServerProvider["codexModelCatalogSource"];
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
}): ReadonlyArray<ServerProviderModel> {
  const { provider, model, models, modelOptions, source } = input;
  if (
    provider !== "codex" ||
    source === "native" ||
    normalizeModelSlug(model, provider) !== "gpt-6.3-astra" ||
    getProviderOptionStringSelectionValue(modelOptions, "reasoningEffort") !== "persistent"
  ) {
    return models;
  }
  const modelIndex = models.findIndex((row) => row.slug === "gpt-6.3-astra");
  const row = models[modelIndex];
  const descriptors = row?.capabilities?.optionDescriptors;
  if (!row || !descriptors) return models;
  const index = descriptors.findIndex((entry) => entry.id === "reasoningEffort");
  const descriptor = descriptors[index];
  if (
    descriptor?.type !== "select" ||
    descriptor.options.some((choice) => choice.id === "persistent")
  )
    return models;
  // Clone only the selected descriptor and its parents. A refresh that
  // already lists Persistent keeps the original references throughout.
  const optionDescriptors = descriptors.slice();
  optionDescriptors[index] = { ...descriptor, currentValue: "persistent" };
  const result = models.slice();
  result[modelIndex] = { ...row, capabilities: { ...row.capabilities, optionDescriptors } };
  return result;
}

/** A model switch can turn Daybreak off, but never select a different enabled level. */
export function getModelOptionsForModelChange(
  input: Omit<ComposerProviderStateInput, "prompt">,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const options = input.modelOptions ?? undefined;
  const program = getProviderOptionStringSelectionValue(options, "cyberAccessProgram");
  if (input.provider !== "codex" || (program !== "daybreakBlue" && program !== "daybreakRed")) {
    return options;
  }
  const descriptor = getProviderModelCapabilities(
    input.models,
    input.model,
    input.provider,
  ).optionDescriptors?.find((entry) => entry.id === "cyberAccessProgram");
  if (descriptor !== undefined) {
    // A program-only model has no Off choice. Keep the saved level for
    // explicit correction rather than enabling a different program.
    if (
      descriptor.type !== "select" ||
      descriptor.options.some((option) => option.id === program) ||
      !descriptor.options.some((option) => option.id === "standard")
    ) {
      return options;
    }
  }
  return options?.map((option) =>
    option.id === "cyberAccessProgram" ? { ...option, value: "standard" } : option,
  );
}

export function getComposerProviderState(input: ComposerProviderStateInput): ComposerProviderState {
  const { provider, model, models, prompt, modelOptions } = input;
  const caps = getProviderModelCapabilities(models, model, provider);
  const descriptors = withoutRetiredProviderOptions(
    getProviderOptionDescriptors({ caps, selections: modelOptions }),
  );
  const primarySelectDescriptor = descriptors.find(
    (descriptor): descriptor is Extract<(typeof descriptors)[number], { type: "select" }> =>
      descriptor.type === "select",
  );
  const primaryValue = getProviderOptionCurrentValue(primarySelectDescriptor ?? null);
  const promptEffort = typeof primaryValue === "string" ? primaryValue : null;
  const ultrathinkActive =
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    isClaudeUltrathinkPrompt(prompt);
  const traitsTriggerLabel = getTraitsTriggerEffortLabel(descriptors, ultrathinkActive);
  const dispatchOptions = buildProviderOptionSelectionsFromDescriptors(descriptors);
  const slug = normalizeModelSlug(model, provider);
  const unlistedCodexOptions =
    provider === "codex" && !models.some((entry) => entry.slug === slug) ? modelOptions : undefined;
  const retainedDaybreak =
    provider === "codex"
      ? modelOptions?.find((option) => option.id === "cyberAccessProgram")
      : undefined;

  return {
    provider,
    promptEffort,
    traitsTriggerLabel: traitsTriggerLabel || null,
    // Keep explicit options with an unlisted saved Codex model. A missing
    // capability (including Daybreak) still goes through server validation.
    modelOptionsForDispatch:
      unlistedCodexOptions ??
      (retainedDaybreak && !descriptors.some((entry) => entry.id === "cyberAccessProgram")
        ? [...(dispatchOptions ?? []), retainedDaybreak]
        : dispatchOptions),
    ...(ultrathinkActive
      ? {
          composerFrameClassName: "ultrathink-frame",
          composerSurfaceClassName: "shadow-[0_0_0_1px_rgba(255,255,255,0.04)_inset]",
          modelPickerIconClassName: "ultrathink-chroma",
        }
      : {}),
  };
}

function renderTraitsControl(
  Component: typeof TraitsMenuContent | typeof TraitsPicker,
  input: TraitsRenderInput,
): ReactNode {
  const {
    provider,
    providerInstanceId,
    threadRef,
    draftId,
    model,
    models,
    modelOptions,
    prompt,
    onPromptChange,
    section = "all",
  } = input;
  const hasTarget = threadRef !== undefined || draftId !== undefined;
  if (
    !hasTarget ||
    !shouldRenderTraitsControls({ provider, models, model, modelOptions, prompt, section })
  ) {
    return null;
  }
  return (
    <Component
      provider={provider}
      providerInstanceId={providerInstanceId}
      models={models}
      {...(threadRef ? { threadRef } : {})}
      {...(draftId ? { draftId } : {})}
      model={model}
      modelOptions={modelOptions}
      section={section}
      persistentCheck={input.persistentCheck}
      prompt={prompt}
      onPromptChange={onPromptChange}
    />
  );
}

export function renderProviderTraitsMenuContent(input: TraitsRenderInput): ReactNode {
  return renderTraitsControl(TraitsMenuContent, input);
}

export function renderProviderTraitsPicker(input: TraitsRenderInput): ReactNode {
  return renderTraitsControl(TraitsPicker, input);
}
