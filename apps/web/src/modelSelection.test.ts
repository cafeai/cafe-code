import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@cafecode/contracts/settings";
import { describe, expect, it } from "vitest";
import {
  providerModelKey,
  sortModelsForProviderInstance,
  sortProviderModelItems,
} from "./modelOrdering";
import { deriveProviderInstanceEntries } from "./providerInstances";
import {
  getAppModelOptionsForInstance,
  resolveAppModelSelection,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
} from "./modelSelection";

function provider(input: {
  provider?: ProviderDriverKind;
  instanceId: string;
  models?: ReadonlyArray<string>;
}): ServerProvider {
  const driver =
    input.provider ??
    (input.instanceId.startsWith("claude_")
      ? ProviderDriverKind.make("claudeAgent")
      : ProviderDriverKind.make("codex"));
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

function settingsWithProviderInstances(): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: [] },
      },
      [ProviderInstanceId.make("claude_openrouter")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: ["openai/gpt-5.5"] },
      },
    },
  };
}

describe("model selection before provider hydration", () => {
  it("keeps an exact plugin model when a revision no longer offers it, including during hydration", () => {
    const instanceId = ProviderInstanceId.make("lantern");
    const driver = ProviderDriverKind.make(instanceId);
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver, config: { pluginId: instanceId, protocol: "acp" } },
      },
    };
    const live: ServerProvider = {
      ...provider({ instanceId, provider: driver, models: ["new"] }),
      pluginDriver: {
        pluginId: instanceId,
        name: "Lantern",
        digest: "f".repeat(64),
        protocol: "acp",
      },
    };
    for (const catalog of [[], [live]]) {
      expect(resolveAppModelSelectionForInstance(instanceId, settings, catalog, "old")).toBe("old");
    }
    expect(resolveAppModelSelectionForInstance(instanceId, settings, [live], null)).toBe("new");
  });
  it.each([
    ["codex", "gpt-5.6-sol", "gpt-5.6-sol"],
    ["codex", "gpt-5.6", "gpt-5.6-sol"],
    ["claudeAgent", "claude-fable-5-1", "claude-fable-5-1"],
    ["codex", null, "gpt-6.2-sol"],
  ])("preserves %s selection %s without a catalog", (driver, selected, expected) => {
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make(driver),
        DEFAULT_UNIFIED_SETTINGS,
        [],
        selected,
      ),
    ).toBe(expected);
  });

  it("still validates against an available catalog", () => {
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make("codex"),
        DEFAULT_UNIFIED_SETTINGS,
        [provider({ instanceId: "codex", models: ["gpt-6-astra"] })],
        "unavailable-model",
      ),
    ).toBe("gpt-6-astra");
  });
});

describe("instance-scoped model selection", () => {
  it("uses only the live Muse catalog, preferring its default while respecting explicit choices", () => {
    const instanceId = ProviderInstanceId.make("muse_studio");
    const driver = ProviderDriverKind.make("muse");
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver, config: { customModels: ["undeclared"] } },
      },
    };
    const snapshot = provider({
      provider: driver,
      instanceId,
      models: ["another", "muse-ember-1.1"],
    });
    const providers = [
      {
        ...snapshot,
        models: [snapshot.models[0]!, { ...snapshot.models[1]!, isDefault: true }],
      },
    ];
    const [entry] = deriveProviderInstanceEntries(providers);
    expect(getAppModelOptionsForInstance(settings, entry!).map((option) => option.slug)).toEqual([
      "muse-ember-1.1",
      "another",
    ]);
    expect(resolveAppModelSelectionForInstance(instanceId, settings, providers, null)).toBe(
      "muse-ember-1.1",
    );
    expect(resolveAppModelSelectionForInstance(instanceId, settings, providers, "another")).toBe(
      "another",
    );
  });

  it("keeps an unlisted saved Codex model until native discovery for that account", () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    const startup = provider({ instanceId, models: ["gpt-6-astra"] });
    const otherAccount = {
      ...provider({ instanceId: "codex", models: ["gpt-6-astra"] }),
      codexModelCatalogSource: "native",
    } as const;
    const resolve = (snapshots: ReadonlyArray<ServerProvider>) =>
      resolveAppModelSelectionForInstance(
        instanceId,
        DEFAULT_UNIFIED_SETTINGS,
        [otherAccount, ...snapshots],
        "gpt-6.2-sol",
        { retainUnconfirmedCodexModel: true },
      );

    expect(resolve([startup])).toBe("gpt-6.2-sol");
    expect(resolve([{ ...startup, codexModelCatalogSource: "fallback" }])).toBe("gpt-6.2-sol");
    expect(resolve([{ ...startup, codexModelCatalogSource: "native" }])).toBe("gpt-6-astra");
  });

  it("lists GPT-6.2 Sol first for Codex with default ordering and respects model preferences", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const [entry] = deriveProviderInstanceEntries([
      provider({ instanceId, models: ["gpt-6-astra", "gpt-6.2-sol", "gpt-6-sol"] }),
    ]);
    const models = (overrides?: { hiddenModels: string[]; modelOrder: string[] }) =>
      getAppModelOptionsForInstance(
        overrides
          ? { ...DEFAULT_UNIFIED_SETTINGS, providerModelPreferences: { [instanceId]: overrides } }
          : DEFAULT_UNIFIED_SETTINGS,
        entry!,
      ).map((model) => model.slug);

    expect(models()).toEqual(["gpt-6.2-sol", "gpt-6-astra", "gpt-6-sol"]);
    expect(models({ hiddenModels: [], modelOrder: ["gpt-6-sol"] })).toEqual([
      "gpt-6-sol",
      "gpt-6-astra",
      "gpt-6.2-sol",
    ]);
    expect(models({ hiddenModels: ["gpt-6.2-sol"], modelOrder: [] })).toEqual([
      "gpt-6-astra",
      "gpt-6-sol",
    ]);
  });

  it("floats a provider-advertised isDefault model to the top unless user modelOrder overrides it", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const nativeCatalog = {
      ...provider({ instanceId, models: ["gpt-6-astra", "gpt-6.2-sol", "gpt-6.3-nova"] }),
      models: [
        { slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, capabilities: {} },
        { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: {} },
        {
          slug: "gpt-6.3-nova",
          name: "GPT-6.3-Nova",
          isCustom: false,
          isDefault: true,
          capabilities: {},
        },
      ],
    } satisfies ServerProvider;
    const [entry] = deriveProviderInstanceEntries([nativeCatalog]);

    expect(
      getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entry!).map((model) => model.slug),
    ).toEqual(["gpt-6.3-nova", "gpt-6-astra", "gpt-6.2-sol"]);
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make("codex"),
        DEFAULT_UNIFIED_SETTINGS,
        [nativeCatalog],
        null,
      ),
    ).toBe("gpt-6.3-nova");
    expect(
      getAppModelOptionsForInstance(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          providerModelPreferences: {
            [instanceId]: { hiddenModels: [], modelOrder: ["gpt-6.2-sol"] },
          },
        },
        entry!,
      ).map((model) => model.slug),
    ).toEqual(["gpt-6.2-sol", "gpt-6-astra", "gpt-6.3-nova"]);
  });

  it("only offers Gemini models advertised by the configured CLI", () => {
    const driver = ProviderDriverKind.make("gemini");
    const instanceId = ProviderInstanceId.make("gemini_test");
    const [entry] = deriveProviderInstanceEntries([
      provider({ provider: driver, instanceId, models: ["fixture-native-model"] }),
    ]);
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: { driver, config: { customModels: ["unadvertised-model"] } },
      },
    };

    expect(getAppModelOptionsForInstance(settings, entry!).map((option) => option.slug)).toEqual([
      "fixture-native-model",
    ]);
  });

  it("removes Daybreak aliases from live and custom Codex choices without changing other providers", () => {
    const aliases = ["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest"];
    const providers = [
      provider({ instanceId: "codex", models: ["gpt-6-sol", ...aliases] }),
      provider({ instanceId: "claude_other", models: aliases }),
    ];
    const entries = deriveProviderInstanceEntries(providers);
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { customModels: aliases },
        },
      },
    };
    expect(
      getAppModelOptionsForInstance(
        settings,
        entries.find((entry) => entry.instanceId === "codex")!,
      ).map((option) => option.slug),
    ).toEqual(["gpt-6-sol"]);
    expect(
      getAppModelOptionsForInstance(
        settings,
        entries.find((entry) => entry.instanceId === "claude_other")!,
      ).map((option) => option.slug),
    ).toEqual(aliases);
  });
  it("keeps custom models on the provider instance that declared them", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const entries = deriveProviderInstanceEntries(providers);
    const stock = entries.find((entry) => entry.instanceId === "claudeAgent")!;
    const openrouter = entries.find((entry) => entry.instanceId === "claude_openrouter")!;

    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), stock).map(
        (option) => option.slug,
      ),
    ).not.toContain("openai/gpt-5.5");
    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), openrouter).map(
        (option) => option.slug,
      ),
    ).toContain("openai/gpt-5.5");
  });

  it("resolves a custom slug against the selected custom instance", () => {
    const providers = [
      provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claude_openrouter"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("openai/gpt-5.5");
  });

  it("hides server models from the instance option list", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };
    const stock = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === "claudeAgent",
    )!;

    expect(getAppModelOptionsForInstance(settings, stock).map((option) => option.slug)).toEqual([
      "claude-sonnet-4-6",
    ]);
  });

  it("applies persisted per-instance model ordering", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: [],
          modelOrder: ["claude-haiku-4-5", "claude-opus-4-6"],
        },
      },
    };
    const stock = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === "claudeAgent",
    )!;

    expect(getAppModelOptionsForInstance(settings, stock).map((option) => option.slug)).toEqual([
      "claude-haiku-4-5",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);
  });

  it("falls back when the selected model is hidden", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settings,
        providers,
        "claude-opus-4-6",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("falls back instead of resolving a custom slug against the wrong instance", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("preserves custom provider instances in settings model selection", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      textGenerationModelSelection: {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      },
    };

    expect(resolveAppModelSelectionState(settings, providers)).toEqual({
      instanceId: ProviderInstanceId.make("claude_openrouter"),
      model: "openai/gpt-5.5",
    });
  });
});

function codexProvider(instanceId = "codex"): ServerProvider {
  const snapshot = provider({
    instanceId,
    // Deliberately advertise the chat default first. The helper fallback
    // must select its own default without changing the conversation picker.
    models: ["gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-luna"],
  });
  return {
    ...snapshot,
    models: snapshot.models.map(({ slug, name, isCustom }) => ({
      slug,
      name,
      isCustom,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low", isDefault: true },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "ultra", label: "Ultra" },
            ],
            currentValue: "low",
          },
          { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
        ],
      },
    })),
  };
}

describe("text-generation helper selection", () => {
  it("omits the turn-only Daybreak option from Codex helpers while preserving other providers", () => {
    for (const driver of ["codex", "claudeAgent"] as const) {
      const instanceId = ProviderInstanceId.make("custom_account");
      const selection = {
        instanceId,
        model: "helper-model",
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "cyberAccessProgram", value: "daybreakBlue" },
        ],
      };
      const snapshot = provider({
        provider: ProviderDriverKind.make(driver),
        instanceId,
        models: ["helper-model"],
      });
      const result = resolveAppModelSelectionState(
        { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection },
        [
          {
            ...snapshot,
            models: snapshot.models.map((model) => ({
              ...model,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "cyberAccessProgram",
                    label: "Daybreak",
                    type: "select" as const,
                    currentValue: "standard",
                    options: [
                      { id: "standard", label: "Off" },
                      { id: "daybreakBlue", label: "On" },
                    ],
                  },
                ],
              },
            })),
          },
        ],
      );
      expect(result.options?.some((option) => option.id === "cyberAccessProgram")).toBe(
        driver !== "codex",
      );
    }
  });
  it("uses Sol 6.1 Medium instead of the native chat model and Low effort defaults", () => {
    expect(resolveAppModelSelectionState(DEFAULT_UNIFIED_SETTINGS, [codexProvider()])).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: false },
      ],
    });
    expect(
      resolveAppModelSelection(
        ProviderDriverKind.make("codex"),
        DEFAULT_UNIFIED_SETTINGS,
        [codexProvider()],
        null,
      ),
    ).toBe("gpt-6-astra");
  });

  it("fills a genuinely absent helper selection with the same model and effort", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS };
    // Exercise the bootstrap/legacy absence branch even though decoded modern
    // settings always materialize the contracts-level default.
    Reflect.deleteProperty(settings, "textGenerationModelSelection");
    const result = resolveAppModelSelectionState(settings, [codexProvider()]);
    expect(result.model).toBe("gpt-6.1-sol");
    expect(result.options).toContainEqual({ id: "reasoningEffort", value: "medium" });
  });

  it("preserves an explicitly saved model, effort, and Fast setting on its exact account", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "gpt-5.6-luna",
      options: [
        { id: "reasoningEffort", value: "ultra" },
        { id: "fastMode", value: true },
      ],
    };
    expect(
      resolveAppModelSelectionState(
        { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection },
        [codexProvider(), codexProvider("codex_work")],
      ),
    ).toEqual(selection);
  });

  it("defaults only omitted helper effort without replacing a saved model or Fast choice", () => {
    const result = resolveAppModelSelectionState(
      {
        ...DEFAULT_UNIFIED_SETTINGS,
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.6-luna",
          options: [{ id: "fastMode", value: true }],
        },
      },
      [codexProvider()],
    );
    expect(result.model).toBe("gpt-5.6-luna");
    expect(result.options).toEqual([
      { id: "reasoningEffort", value: "medium" },
      { id: "fastMode", value: true },
    ]);
  });

  it("prefers the helper default when a disabled account falls back to available Codex", () => {
    const result = resolveAppModelSelectionState(
      {
        ...DEFAULT_UNIFIED_SETTINGS,
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex_disabled"),
          model: "gpt-5.6-luna",
          options: [{ id: "reasoningEffort", value: "ultra" }],
        },
      },
      [{ ...codexProvider("codex_disabled"), enabled: false }, codexProvider()],
    );
    expect(result.instanceId).toBe("codex");
    expect(result.model).toBe("gpt-6.1-sol");
    expect(result.options).toContainEqual({ id: "reasoningEffort", value: "medium" });
  });

  it("displays the requested helper default even when the catalog does not list it", () => {
    const snapshot = codexProvider();
    const result = resolveAppModelSelectionState(DEFAULT_UNIFIED_SETTINGS, [
      { ...snapshot, models: snapshot.models.filter((model) => model.slug !== "gpt-6.1-sol") },
    ]);
    expect(result).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });
  });

  it.each(["codex", "claudeAgent"])(
    "preserves a saved uncatalogued %s helper model and options on its exact account",
    (driver) => {
      const selection = {
        instanceId: ProviderInstanceId.make("custom_account"),
        model: "gateway/private-helper-model",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "customOption", value: "saved-choice" },
        ],
      };
      expect(
        resolveAppModelSelectionState(
          { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection },
          [
            codexProvider(),
            provider({
              provider: ProviderDriverKind.make(driver),
              instanceId: selection.instanceId,
              models: ["different-catalog-model"],
            }),
          ],
        ),
      ).toEqual(selection);
    },
  );

  it.each([{}, null])("preserves explicit helper options with capabilities %j", (capabilities) => {
    const selection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    expect(
      resolveAppModelSelectionState(
        { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection },
        [
          {
            ...provider({ instanceId: "codex" }),
            models: [
              {
                slug: selection.model,
                name: selection.model,
                isCustom: false,
                capabilities,
              },
            ],
          },
        ],
      ),
    ).toEqual(selection);
  });

  it("keeps the existing non-Codex fallback without injecting Codex effort", () => {
    expect(
      resolveAppModelSelectionState(DEFAULT_UNIFIED_SETTINGS, [
        provider({
          provider: ProviderDriverKind.make("claudeAgent"),
          instanceId: "claudeAgent",
          models: ["claude-sonnet-4-6", "claude-haiku-4-5"],
        }),
      ]),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-4-6" });
  });

  it("retains the helper default while the provider catalog has not hydrated", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS };
    Reflect.deleteProperty(settings, "textGenerationModelSelection");
    expect(resolveAppModelSelectionState(settings, [])).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });
  });

  it.each(["codex", "claudeAgent", "custom_unknown"])(
    "preserves all saved %s helper choices before catalog hydration",
    (instanceId) => {
      const selection = {
        instanceId: ProviderInstanceId.make(instanceId),
        model: "saved-model",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "customOption", value: "saved-choice" },
        ],
      };
      expect(
        resolveAppModelSelectionState(
          { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection },
          [],
        ),
      ).toEqual(selection);
    },
  );

  it("seeds missing effort only for an exactly configured custom Codex account during hydration", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("custom_account"),
      model: "saved-model",
    };
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, textGenerationModelSelection: selection };
    expect(resolveAppModelSelectionState(settings, [])).toEqual(selection);
    expect(
      resolveAppModelSelectionState(
        {
          ...settings,
          providerInstances: {
            [selection.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
          },
        },
        [],
      ),
    ).toEqual({ ...selection, options: [{ id: "reasoningEffort", value: "medium" }] });
  });
});

describe("model ordering", () => {
  const codexWorkId = ProviderInstanceId.make("codex_work");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  it("groups favorites first while preserving provider model order inside each group", () => {
    const models = [
      { slug: "gpt-5.5" },
      { slug: "gpt-5.4-mini" },
      { slug: "crest-alpha" },
      { slug: "gpt-5.3-codex" },
    ];

    expect(
      sortModelsForProviderInstance(models, {
        favoriteModels: ["gpt-5.5", "gpt-5.4-mini", "crest-alpha"],
        groupFavorites: true,
        modelOrder: ["gpt-5.4-mini", "gpt-5.5", "crest-alpha", "gpt-5.3-codex"],
      }).map((model) => model.slug),
    ).toEqual(["gpt-5.4-mini", "gpt-5.5", "crest-alpha", "gpt-5.3-codex"]);
  });

  it("sorts the favorites view by provider order, then provider model order", () => {
    const items = [
      { instanceId: codexWorkId, slug: "gpt-5.4-mini" },
      { instanceId: codexWorkId, slug: "gpt-5.5" },
      { instanceId: codexWorkId, slug: "crest-alpha" },
      { instanceId: claudeId, slug: "claude-opus-4-6" },
    ];
    const favoriteKeys = [
      providerModelKey(codexWorkId, "gpt-5.5"),
      providerModelKey(claudeId, "claude-opus-4-6"),
      providerModelKey(codexWorkId, "gpt-5.4-mini"),
      providerModelKey(codexWorkId, "crest-alpha"),
    ];

    expect(
      sortProviderModelItems(items, {
        favoriteModelKeys: favoriteKeys,
        instanceOrder: [codexWorkId, claudeId],
      }).map((item) => item.slug),
    ).toEqual(["gpt-5.4-mini", "gpt-5.5", "crest-alpha", "claude-opus-4-6"]);
  });
});
