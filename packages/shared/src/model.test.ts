import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
} from "@cafecode/contracts";

import {
  applyClaudePromptEffortPrefix,
  buildProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
  getProviderOptionCurrentValue,
  getProviderOptionBooleanSelectionValue,
  getProviderOptionStringSelectionValue,
  isClaudeUltrathinkPrompt,
  modelAcceptsImages,
  normalizeModelSlug,
  resolveModelSlugForProvider,
  resolveSelectableModel,
  trimOrNull,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("native input capabilities", () => {
  it("preserves exact Daybreak levels across model changes, including unavailable choices", () => {
    for (const [saved, advertised, expected] of [
      ["daybreakBlue", ["standard", "daybreakRed"], "daybreakBlue"],
      ["daybreakRed", ["standard", "daybreakBlue"], "daybreakRed"],
      ["daybreakBlue", ["standard", "daybreakBlue", "daybreakRed"], "daybreakBlue"],
      ["daybreakRed", ["standard", "daybreakBlue", "daybreakRed"], "daybreakRed"],
      ["daybreakRed", ["standard"], "daybreakRed"],
      ["standard", ["daybreakRed"], "standard"],
    ] as const) {
      const descriptors = getProviderOptionDescriptors({
        caps: {
          optionDescriptors: [
            {
              id: "cyberAccessProgram",
              label: "Daybreak",
              type: "select",
              options: advertised.map((id) => ({ id, label: id })),
              currentValue: "standard",
            },
          ],
        },
        selections: [{ id: "cyberAccessProgram", value: saved }],
      });
      expect(buildProviderOptionSelectionsFromDescriptors(descriptors)).toEqual([
        { id: "cyberAccessProgram", value: expected },
      ]);
    }
  });
  it("maps legacy Fast into exact service tiers and never auto-selects paid routing", () => {
    const caps: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "serviceTier",
          label: "Tier",
          type: "select",
          options: [
            { id: "priority", label: "Fast" },
            { id: "default", label: "Standard" },
          ],
        },
      ],
    };
    expect(
      buildProviderOptionSelectionsFromDescriptors(getProviderOptionDescriptors({ caps })),
    ).toEqual([{ id: "serviceTier", value: "default" }]);
    for (const [value, tier] of [
      [true, "priority"],
      [false, "default"],
    ] as const) {
      expect(
        buildProviderOptionSelectionsFromDescriptors(
          getProviderOptionDescriptors({ caps, selections: [{ id: "fastMode", value }] }),
        ),
      ).toEqual([{ id: "serviceTier", value: tier }]);
    }
    const removed = getProviderOptionDescriptors({
      caps,
      selections: [{ id: "serviceTier", value: "ultrafast" }],
    });
    expect(buildProviderOptionSelectionsFromDescriptors(removed)).toEqual([
      { id: "serviceTier", value: "ultrafast" },
    ]);
    expect(
      buildProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps: { optionDescriptors: [] },
          selections: [{ id: "serviceTier", value: "ultrafast" }],
        }),
      ),
    ).toEqual([{ id: "serviceTier", value: "ultrafast" }]);
  });
  it("never remaps exact service tiers through cached prompt-injected effort metadata", () => {
    const caps: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "serviceTier",
          label: "Tier",
          type: "select",
          currentValue: "ultrafast",
          options: [
            { id: "ultrafast", label: "Ultra fast", isDefault: true },
            { id: "default", label: "Standard" },
            { id: "priority", label: "Fast" },
          ],
          promptInjectedValues: ["default", "priority"],
        },
      ],
    };
    for (const [selections, tier] of [
      [undefined, "default"],
      [[{ id: "serviceTier", value: "default" }], "default"],
      [[{ id: "fastMode", value: false }], "default"],
      [[{ id: "serviceTier", value: "priority" }], "priority"],
      [[{ id: "serviceTier", value: "removed" }], "removed"],
    ] as const) {
      const descriptors = getProviderOptionDescriptors({ caps, selections });
      expect(buildProviderOptionSelectionsFromDescriptors(descriptors)).toEqual([
        { id: "serviceTier", value: tier },
      ]);
      expect(descriptors[0]).not.toHaveProperty("promptInjectedValues");
    }
    expect(caps.optionDescriptors?.[0]?.currentValue).toBe("ultrafast");
    expect(caps.optionDescriptors?.[0]).toHaveProperty("promptInjectedValues", [
      "default",
      "priority",
    ]);
  });
  it("retains canonical Fast across legacy catalogue presentation without selecting a paid default", () => {
    const caps: ModelCapabilities = {
      optionDescriptors: [{ id: "fastMode", label: "Fast Mode", type: "boolean" }],
    };
    expect(
      buildProviderOptionSelectionsFromDescriptors(getProviderOptionDescriptors({ caps })),
    ).toBeUndefined();
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: [
        { id: "serviceTier", value: "priority" },
        { id: "fastMode", value: false },
      ],
    });
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({
      id: "serviceTier",
      type: "select",
      currentValue: "priority",
      options: [
        { id: "default", label: "Standard" },
        { id: "priority", label: "Fast" },
      ],
    });
    expect(buildProviderOptionSelectionsFromDescriptors(descriptors)).toEqual([
      { id: "serviceTier", value: "priority" },
    ]);
    const unavailable = getProviderOptionDescriptors({
      caps,
      selections: [{ id: "serviceTier", value: "ultrafast" }],
    });
    expect(getProviderOptionCurrentValue(unavailable[0])).toBe("ultrafast");
    expect(
      unavailable[0]?.type === "select" &&
        unavailable[0].options.some((option) => option.id === "ultrafast"),
    ).toBe(false);
    for (const modern of [[], [{ id: "default", label: "Standard" }]]) {
      const revoked = getProviderOptionDescriptors({
        caps: {
          optionDescriptors: [
            ...caps.optionDescriptors!,
            { id: "serviceTier", label: "Tier", type: "select", options: modern },
          ],
        },
        selections: [{ id: "serviceTier", value: "priority" }],
      });
      expect(
        revoked[0]?.type === "select" &&
          revoked[0].options.some((option) => option.id === "priority"),
      ).toBe(false);
      expect(buildProviderOptionSelectionsFromDescriptors(revoked)).toEqual([
        { id: "serviceTier", value: "priority" },
      ]);
    }
    const noCapability = getProviderOptionDescriptors({
      caps: { optionDescriptors: [] },
      selections: [{ id: "serviceTier", value: "priority" }],
    });
    expect(
      noCapability[0]?.type === "select" && noCapability[0].options.map((option) => option.id),
    ).toEqual(["default"]);
  });
  it("respects explicit modalities, including an empty or audio-only supported subset", () => {
    expect(modelAcceptsImages({ inputModalities: ["text"] }, "future-model")).toBe(false);
    expect(modelAcceptsImages({ inputModalities: [] }, "future-model")).toBe(false);
    expect(modelAcceptsImages({ inputModalities: ["image"] }, "future-model")).toBe(true);
    expect(modelAcceptsImages(undefined, "legacy-model")).toBe(true);
    expect(modelAcceptsImages(undefined, "openai/gpt-5.3-codex-spark")).toBe(false);
    expect(modelAcceptsImages({ inputModalities: ["image"] }, "gpt-5.3-codex-spark")).toBe(true);
  });

  it("copies native metadata without inventing capabilities for older catalogs", () => {
    const modalities: ("text" | "image")[] = ["text", "image", "image"];
    const capabilities = createModelCapabilities({
      optionDescriptors: [],
      inputModalities: modalities,
      supportsAutoMode: false,
    });
    modalities.length = 0;
    expect(capabilities.inputModalities).toEqual(["text", "image"]);
    expect(capabilities.supportsAutoMode).toBe(false);
    expect(createModelCapabilities({ optionDescriptors: [] }).inputModalities).toBeUndefined();
  });
});

const claudeCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "ultrathink", label: "Ultrathink" },
      ],
      currentValue: "high",
      promptInjectedValues: ["ultrathink"],
    },
    {
      id: "contextWindow",
      label: "Context Window",
      type: "select",
      options: [
        { id: "200k", label: "200k" },
        { id: "1m", label: "1M", isDefault: true },
      ],
      currentValue: "1m",
    },
  ],
});

describe("normalizeModelSlug", () => {
  it("maps known aliases to canonical slugs", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(normalizeModelSlug("6.3-astra")).toBe("gpt-6.3-astra");
    expect(normalizeModelSlug("6.2-astra")).toBe("gpt-6.2-astra");
    expect(normalizeModelSlug("6.2-sol")).toBe("gpt-6.2-sol");
    expect(normalizeModelSlug("gpt-6-astra")).toBe("gpt-6-astra");
    expect(normalizeModelSlug("gpt-6.1-sol")).toBe("gpt-6.1-sol");
    expect(normalizeModelSlug("gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("5.6-terra")).toBe("gpt-5.6-terra");
    expect(normalizeModelSlug("5.6-luna")).toBe("gpt-5.6-luna");
    expect(normalizeModelSlug("gpt-5-codex")).toBe("gpt-5.4");
    expect(normalizeModelSlug("5.3")).toBe("gpt-5.3-codex");
    for (const alias of [
      "fable-5.2",
      "claude-fable-5.2",
      "fable-5-2",
      "fable5.2",
      "fable52",
      "fable_5_2",
      "claude-fable-5-2[1m]",
      "fable-5-2[1m]",
    ])
      expect(normalizeModelSlug(alias, claude)).toBe("claude-fable-5-2");
    expect(normalizeModelSlug("fable-5.1", claude)).toBe("claude-fable-5-1");
    expect(normalizeModelSlug("fable-5-1", claude)).toBe("claude-fable-5-1");
    expect(normalizeModelSlug("fable51", claude)).toBe("claude-fable-5-1");
    expect(normalizeModelSlug("fable-5-1[1m]", claude)).toBe("claude-fable-5-1");
    // Claude Code and third-party gateways may resolve their bare `fable`
    // alias differently. Preserve Cafe's existing canonicalization unless the
    // persisted value names its newer version explicitly.
    expect(normalizeModelSlug("fable", claude)).toBe("claude-fable-5");
    expect(normalizeModelSlug("fable[1m]", claude)).toBe("claude-fable-5");
    expect(normalizeModelSlug("default", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus-5.5", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus55", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("claude-opus-5-5[1m]", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus-5", claude)).toBe("claude-opus-5");
    expect(normalizeModelSlug("opus5", claude)).toBe("claude-opus-5");
    expect(normalizeModelSlug("claude-opus-5", claude)).toBe("claude-opus-5");
    expect(normalizeModelSlug("opus[1m]", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus-4.7", claude)).toBe("claude-opus-4-7");
    expect(normalizeModelSlug("sonnet", claude)).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("sonnet[1m]", claude)).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("sonnet-5.5", claude)).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("sonnet55", claude)).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("claude-sonnet-5-5[1m]", claude)).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("sonnet-5", claude)).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("sonnet5", claude)).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("claude-sonnet-5", claude)).toBe("claude-sonnet-5");
    for (const alias of [
      "haiku-5.5",
      "claude-haiku-5.5",
      "haiku-5-5",
      "haiku5.5",
      "haiku55",
      "haiku_5_5",
      "claude-haiku-5-5",
    ]) {
      expect(normalizeModelSlug(alias, claude)).toBe("claude-haiku-5-5");
    }
    expect(normalizeModelSlug("haiku", claude)).toBe("claude-haiku-4-5");
    expect(normalizeModelSlug("haiku-4.5", claude)).toBe("claude-haiku-4-5");
  });

  it("returns null for empty or missing values", () => {
    expect(normalizeModelSlug("")).toBeNull();
    expect(normalizeModelSlug("   ")).toBeNull();
    expect(normalizeModelSlug(null)).toBeNull();
    expect(normalizeModelSlug(undefined)).toBeNull();
  });
});

describe("resolveModelSlugForProvider", () => {
  it("preserves the Cafe Sonnet 5 default and legacy aliases alongside explicit Sonnet 5.5", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(resolveModelSlugForProvider(claude, undefined)).toBe("claude-sonnet-5");
    expect(resolveModelSlugForProvider(claude, "claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(resolveModelSlugForProvider(claude, "sonnet")).toBe("claude-sonnet-5");
    expect(resolveModelSlugForProvider(claude, "sonnet[1m]")).toBe("claude-sonnet-5");
    expect(resolveModelSlugForProvider(claude, "sonnet-5.5")).toBe("claude-sonnet-5-5");
    expect(resolveModelSlugForProvider(claude, "haiku")).toBe("claude-haiku-4-5");
    expect(resolveModelSlugForProvider(claude, "haiku-5.5")).toBe("claude-haiku-5-5");
  });
  it("defaults new Codex selections to GPT-6.2-Sol while preserving explicit Sol selections", () => {
    const codex = ProviderDriverKind.make("codex");
    expect(resolveModelSlugForProvider(codex, undefined)).toBe("gpt-6.2-sol");
    expect(resolveModelSlugForProvider(codex, "gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(resolveModelSlugForProvider(codex, "gpt-5.6")).toBe("gpt-5.6-sol");
  });

  it("returns defaults when the model is missing", () => {
    expect(resolveModelSlugForProvider(ProviderDriverKind.make("codex"), undefined)).toBe(
      DEFAULT_MODEL,
    );
    expect(resolveModelSlugForProvider(ProviderDriverKind.make("ollama"), undefined)).toBe(
      DEFAULT_MODEL,
    );
  });

  it("preserves normalized unknown models", () => {
    expect(
      resolveModelSlugForProvider(ProviderDriverKind.make("codex"), "custom/internal-model"),
    ).toBe("custom/internal-model");
  });
});

describe("resolveSelectableModel", () => {
  it("resolves exact slugs, labels, and aliases", () => {
    const options = [
      { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
      { slug: "claude-sonnet-5", name: "Claude Sonnet 5" },
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    ];
    expect(resolveSelectableModel(ProviderDriverKind.make("codex"), "gpt-5.3-codex", options)).toBe(
      "gpt-5.3-codex",
    );
    expect(resolveSelectableModel(ProviderDriverKind.make("codex"), "gpt-5.3 codex", options)).toBe(
      "gpt-5.3-codex",
    );
    expect(resolveSelectableModel(ProviderDriverKind.make("claudeAgent"), "sonnet", options)).toBe(
      "claude-sonnet-5",
    );
    expect(
      resolveSelectableModel(ProviderDriverKind.make("claudeAgent"), "sonnet-5.5", options),
    ).toBe("claude-sonnet-5-5");
  });
});

describe("misc helpers", () => {
  it("detects ultrathink prompts", () => {
    expect(isClaudeUltrathinkPrompt("Please ultrathink about this")).toBe(true);
    expect(isClaudeUltrathinkPrompt("Ultrathink:\nInvestigate")).toBe(true);
    expect(isClaudeUltrathinkPrompt("Investigate")).toBe(false);
  });

  it("prefixes ultrathink prompts once", () => {
    expect(applyClaudePromptEffortPrefix("Investigate", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate",
    );
    expect(applyClaudePromptEffortPrefix("Ultrathink:\nInvestigate", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate",
    );
  });

  it("trims strings to null", () => {
    expect(trimOrNull("  hi  ")).toBe("hi");
    expect(trimOrNull("   ")).toBeNull();
  });
});

describe("descriptor helpers", () => {
  it("applies selection values to capability descriptors", () => {
    expect(
      getProviderOptionDescriptors({
        caps: claudeCaps,
        selections: [
          { id: "effort", value: "medium" },
          { id: "contextWindow", value: "200k" },
        ],
      }),
    ).toEqual([
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "ultrathink", label: "Ultrathink" },
        ],
        currentValue: "medium",
        promptInjectedValues: ["ultrathink"],
      },
      {
        id: "contextWindow",
        label: "Context Window",
        type: "select",
        options: [
          { id: "200k", label: "200k" },
          { id: "1m", label: "1M", isDefault: true },
        ],
        currentValue: "200k",
      },
    ]);
  });

  it("builds wire-format option selections from descriptors", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    expect(buildProviderOptionSelectionsFromDescriptors(descriptors)).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
  });

  it("stores option selection arrays in model selections", () => {
    expect(
      createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });
  });

  it("reads typed option selection values", () => {
    const selection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);

    expect(getProviderOptionStringSelectionValue(selection.options, "reasoningEffort")).toBe(
      "high",
    );
    expect(getProviderOptionStringSelectionValue(selection.options, "fastMode")).toBeUndefined();
    expect(getProviderOptionBooleanSelectionValue(selection.options, "fastMode")).toBe(true);
    expect(
      getProviderOptionBooleanSelectionValue(selection.options, "reasoningEffort"),
    ).toBeUndefined();
    expect(getModelSelectionStringOptionValue(selection, "reasoningEffort")).toBe("high");
    expect(getModelSelectionBooleanOptionValue(selection, "fastMode")).toBe(true);
  });
});
