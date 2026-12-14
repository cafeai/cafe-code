import { describe, expect, it } from "vitest";
import { persistentPostTurnThreshold } from "@cafecode/shared/codexCompaction";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@cafecode/contracts";
import {
  getComposerProviderState,
  getComposerTraitModels,
  getModelOptionsForModelChange,
  renderProviderTraitsMenuContent,
  renderProviderTraitsPicker,
} from "./composerProviderState";

// Everything in composerProviderState is now data-driven by the model's
// optionDescriptors, so these tests use a single synthetic provider/model and
// vary only the descriptor shape per scenario.

const PROVIDER: ProviderDriverKind = ProviderDriverKind.make("codex");
const PROVIDER_INSTANCE = ProviderInstanceId.make("codex");
const MODEL = "test-model";

function selectDescriptor(
  id: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
  promptInjectedValues?: ReadonlyArray<string>,
): Extract<ProviderOptionDescriptor, { type: "select" }> {
  const defaultId = options.find((option) => option.isDefault)?.id;
  return {
    id,
    label: id,
    type: "select",
    options: [...options],
    ...(defaultId ? { currentValue: defaultId } : {}),
    ...(promptInjectedValues && promptInjectedValues.length > 0
      ? { promptInjectedValues: [...promptInjectedValues] }
      : {}),
  };
}

function booleanDescriptor(id: string): Extract<ProviderOptionDescriptor, { type: "boolean" }> {
  return { id, label: id, type: "boolean" };
}

function modelWith(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ServerProviderModel> {
  return [
    { slug: MODEL, name: MODEL, isCustom: false, capabilities: { optionDescriptors: descriptors } },
  ];
}

function selections(
  ...entries: Array<[string, string | boolean]>
): ReadonlyArray<ProviderOptionSelection> {
  return entries.map(([id, value]) => ({ id, value }));
}

const ULTRATHINK_FRAME_CLASSES = {
  composerFrameClassName: "ultrathink-frame",
  composerSurfaceClassName: "shadow-[0_0_0_1px_rgba(255,255,255,0.04)_inset]",
  modelPickerIconClassName: "ultrathink-chroma",
} as const;

describe("saved Codex Persistent requests", () => {
  const model = "gpt-6.3-astra";
  const effort = selectDescriptor("reasoningEffort", [{ id: "high", label: "High" }]);
  const models = [
    {
      slug: model,
      name: model,
      isCustom: false,
      capabilities: { optionDescriptors: [effort, booleanDescriptor("fastMode")] },
    },
  ];
  const input = {
    provider: PROVIDER,
    model,
    models,
    modelOptions: selections(["reasoningEffort", "persistent"], ["fastMode", false]),
    prompt: "",
  };

  it.each(["fallback", undefined] as const)(
    "keeps the saved effort on a %s catalogue without adding a picker choice",
    (source) => {
      const traits = getComposerTraitModels({ ...input, source });
      const result = getComposerProviderState({ ...input, models: traits });
      expect(result.promptEffort).toBe("persistent");
      expect(result.traitsTriggerLabel).toBe("Persistent (saved)");
      expect(result.modelOptionsForDispatch).toEqual(input.modelOptions);
      expect(
        persistentPostTurnThreshold({
          model,
          context: 1_000_000,
          options: result.modelOptionsForDispatch,
        }),
      ).toBe(50);
      expect(traits[0]?.capabilities?.optionDescriptors?.[0]).toEqual({
        ...effort,
        currentValue: "persistent",
      });
      expect(effort.currentValue).toBeUndefined();
    },
  );

  it("defers to a fresh native list and never promotes an absent or unrelated selection", () => {
    const confirmed = getComposerTraitModels({ ...input, source: "native" });
    expect(confirmed).toBe(models);
    const options = getComposerProviderState({
      ...input,
      models: confirmed,
    }).modelOptionsForDispatch;
    expect(options).toEqual(selections(["fastMode", false]));
    expect(persistentPostTurnThreshold({ model, context: 1_000_000, options })).toBeUndefined();
    for (const change of [
      { modelOptions: undefined },
      { model: "gpt-6.2-sol" },
      { provider: ProviderDriverKind.make("gemini") },
    ]) {
      expect(getComposerTraitModels({ ...input, ...change, source: "fallback" })).toBe(models);
    }
  });
});

describe("Daybreak model changes", () => {
  it.each([
    ["daybreakBlue", ["standard", "daybreakBlue"], "daybreakBlue"],
    ["daybreakRed", ["standard", "daybreakBlue", "daybreakRed"], "daybreakRed"],
    ["daybreakBlue", ["standard", "daybreakRed"], "standard"],
    ["daybreakRed", ["standard", "daybreakBlue"], "standard"],
    ["daybreakBlue", ["standard"], "standard"],
    ["daybreakRed", [], "standard"],
    ["standard", ["standard", "daybreakBlue"], "standard"],
    ["daybreakBlue", ["daybreakRed"], "daybreakBlue"],
  ] as const)(
    "resolves saved %s against %j to %s without changing other options",
    (saved, advertised, expected) => {
      const modelOptions = selections(["reasoningEffort", "high"], ["cyberAccessProgram", saved]);
      const result = getModelOptionsForModelChange({
        provider: PROVIDER,
        model: MODEL,
        models: modelWith(
          advertised.length > 0
            ? [
                selectDescriptor(
                  "cyberAccessProgram",
                  advertised.map((id) => ({ id, label: id })),
                ),
              ]
            : [],
        ),
        modelOptions,
      });
      expect(result).toEqual(
        selections(["reasoningEffort", "high"], ["cyberAccessProgram", expected]),
      );
      expect(modelOptions[1]?.value).toBe(saved);
      if (saved === expected) expect(result).toBe(modelOptions);
    },
  );

  it("leaves omitted, malformed and other-provider choices unchanged without enabling Daybreak", () => {
    for (const modelOptions of [
      undefined,
      selections(["reasoningEffort", "high"]),
      selections(["cyberAccessProgram", true]),
      selections(["cyberAccessProgram", "future-program"]),
    ]) {
      expect(
        getModelOptionsForModelChange({
          provider: PROVIDER,
          model: MODEL,
          models: modelWith([
            selectDescriptor("cyberAccessProgram", [{ id: "daybreakRed", label: "Red" }]),
          ]),
          modelOptions,
        }),
      ).toBe(modelOptions);
    }
    const modelOptions = selections(["cyberAccessProgram", "daybreakBlue"]);
    expect(
      getModelOptionsForModelChange({
        provider: ProviderDriverKind.make("claudeAgent"),
        model: MODEL,
        models: modelWith([]),
        modelOptions,
      }),
    ).toBe(modelOptions);
  });
});

describe("getComposerProviderState", () => {
  it("dispatches Standard for an unset cached tier without borrowing a paid catalogue default", () => {
    const models = modelWith([
      {
        ...selectDescriptor("serviceTier", [
          { id: "priority", label: "Fast", isDefault: true },
          { id: "default", label: "Standard" },
        ]),
        currentValue: "priority",
      },
    ]);
    for (const modelOptions of [undefined, null, []]) {
      const state = getComposerProviderState({
        provider: PROVIDER,
        model: MODEL,
        models,
        prompt: "",
        modelOptions,
      });
      expect(state.traitsTriggerLabel).toBeNull();
      expect(state.modelOptionsForDispatch).toEqual(selections(["serviceTier", "default"]));
    }
    // A saved choice, rather than the catalogue's order/current value, grants
    // routing intent. Rendering must neither erase it nor mutate the catalogue.
    expect(
      getComposerProviderState({
        provider: PROVIDER,
        model: MODEL,
        models,
        prompt: "",
        modelOptions: selections(["serviceTier", "priority"]),
      }).modelOptionsForDispatch,
    ).toEqual(selections(["serviceTier", "priority"]));
    expect(models[0]?.capabilities?.optionDescriptors?.[0]?.currentValue).toBe("priority");
  });
  it("dispatches the persisted Daybreak choice and retains it for validation after capability loss", () => {
    const input = {
      provider: PROVIDER,
      model: MODEL,
      prompt: "",
      modelOptions: selections(["cyberAccessProgram", "daybreakBlue"]),
    };
    const descriptor = selectDescriptor("cyberAccessProgram", [
      { id: "standard", label: "Off" },
      { id: "daybreakBlue", label: "On" },
    ]);
    const enabled = getComposerProviderState({ ...input, models: modelWith([descriptor]) });
    expect(enabled.modelOptionsForDispatch).toEqual(input.modelOptions);
    expect(enabled.traitsTriggerLabel).toBeNull();
    const lost = getComposerProviderState({ ...input, models: modelWith([]) });
    expect(lost.modelOptionsForDispatch).toEqual(input.modelOptions);
    expect(lost.traitsTriggerLabel).toBeNull();
    const off = getComposerProviderState({
      ...input,
      models: modelWith([descriptor]),
      modelOptions: selections(["cyberAccessProgram", "standard"]),
    });
    expect(off.modelOptionsForDispatch).toEqual(selections(["cyberAccessProgram", "standard"]));
    expect(off.traitsTriggerLabel).toBeNull();
  });
  it("returns descriptor defaults when no selections are provided", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ]),
      ]),
      prompt: "",
      modelOptions: undefined,
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: "high",
      traitsTriggerLabel: "High",
      modelOptionsForDispatch: selections(["effort", "high"]),
    });
  });

  it("lets selections override defaults and propagates them through dispatch", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ]),
        booleanDescriptor("fastMode"),
      ]),
      prompt: "",
      modelOptions: selections(["effort", "low"], ["fastMode", true]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: "low",
      traitsTriggerLabel: "Low",
      modelOptionsForDispatch: selections(["effort", "low"], ["fastMode", true]),
    });
  });

  it("preserves selections that match defaults so deepMerge can overwrite prior state", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
        booleanDescriptor("fastMode"),
      ]),
      prompt: "",
      modelOptions: selections(["effort", "high"], ["fastMode", false]),
    });

    expect(state.modelOptionsForDispatch).toEqual(
      selections(["effort", "high"], ["fastMode", false]),
    );
  });

  it("drops selections for descriptors the model does not declare", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([booleanDescriptor("thinking")]),
      prompt: "",
      modelOptions: selections(["effort", "max"], ["thinking", false]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: null,
      traitsTriggerLabel: "thinking Off",
      modelOptionsForDispatch: selections(["thinking", false]),
    });
  });

  it("derives promptEffort from the first select descriptor and preserves all others for dispatch", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
        selectDescriptor("contextWindow", [
          { id: "200k", label: "200k", isDefault: true },
          { id: "1m", label: "1M" },
        ]),
        selectDescriptor("agent", [
          { id: "build", label: "Build", isDefault: true },
          { id: "plan", label: "Plan" },
        ]),
      ]),
      prompt: "",
      modelOptions: selections(["agent", "plan"]),
    });

    expect(state.promptEffort).toBe("high");
    expect(state.traitsTriggerLabel).toBe("High");
    expect(state.modelOptionsForDispatch).toEqual(
      selections(["effort", "high"], ["contextWindow", "200k"], ["agent", "plan"]),
    );
  });

  it("returns undefined dispatch options when the model declares no descriptors", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([]),
      prompt: "",
      modelOptions: selections(["anything", "value"]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: null,
      traitsTriggerLabel: null,
      modelOptionsForDispatch: undefined,
    });
  });

  it("adds ultrathink class names when the prompt triggers a promptInjectedValues descriptor", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor(
          "effort",
          [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "ultrathink", label: "Ultrathink" },
          ],
          ["ultrathink"],
        ),
      ]),
      prompt: "Ultrathink:\nInvestigate this failure",
      modelOptions: selections(["effort", "medium"]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: "medium",
      traitsTriggerLabel: "Ultrathink",
      modelOptionsForDispatch: selections(["effort", "medium"]),
      ...ULTRATHINK_FRAME_CLASSES,
    });
  });

  it("does not add ultrathink class names when the descriptor has no promptInjectedValues", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
      ]),
      prompt: "Ultrathink:\nInvestigate this failure",
      modelOptions: undefined,
    });

    expect(state).not.toHaveProperty("composerFrameClassName");
    expect(state).not.toHaveProperty("composerSurfaceClassName");
    expect(state).not.toHaveProperty("modelPickerIconClassName");
  });
});

describe("provider traits render guards", () => {
  it("returns null when no thread target is provided", () => {
    const models = modelWith([
      selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
    ]);
    const args = {
      provider: PROVIDER,
      providerInstanceId: PROVIDER_INSTANCE,
      model: MODEL,
      models,
      modelOptions: undefined,
      prompt: "",
      onPromptChange: () => {},
    };

    expect(renderProviderTraitsPicker(args)).toBeNull();
    expect(renderProviderTraitsMenuContent(args)).toBeNull();
  });
});
