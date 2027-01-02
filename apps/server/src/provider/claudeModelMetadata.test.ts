import { describe, expect, it } from "vitest";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionDescriptors,
} from "@cafecode/shared/model";
import {
  formatClaudeModelUpgradeMessage,
  getBuiltInClaudeModelsForVersion,
  getClaudeModelCapabilities,
  resolveClaudeEffort,
} from "./Layers/ClaudeProvider.ts";
import {
  findClaudeNativeModel,
  gateClaudeUltracodeCapabilities,
  normalizeClaudeNativeModels,
  reconcileClaudeModelCapabilities,
  reconcileClaudeModels,
  supportsClaudeUltracode,
} from "./claudeModelMetadata.ts";
import { resolveClaudeModelSessionOptions } from "./Layers/ClaudeAdapter.ts";
import { ProviderInstanceId } from "@cafecode/contracts";

describe("Claude native model metadata", () => {
  it("gates Haiku 5.5 on its native CLI release and preserves Haiku 4.5", () => {
    for (const version of [
      undefined,
      null,
      "unknown",
      "2.1.292",
      "2.1.293-beta.1",
      "2.2.0-beta.1",
      "2.1.293+build",
      "v2.1.293",
      "02.1.293",
      "2.1",
      "2.1.293 ",
      "2.1.293" + " ".repeat(64),
      "9007199254740992.1.293",
    ]) {
      const models = getBuiltInClaudeModelsForVersion(version);
      expect(models.some((model) => model.slug === "claude-haiku-5-5")).toBe(false);
      expect(models.some((model) => model.slug === "claude-haiku-4-5")).toBe(true);
    }
    for (const version of ["2.1.293", "2.1.294", "2.2.0"]) {
      const models = getBuiltInClaudeModelsForVersion(version);
      expect(models.filter((model) => model.slug === "claude-haiku-5-5")).toHaveLength(1);
      expect(models.some((model) => model.slug === "claude-haiku-4-5")).toBe(true);
    }
  });

  it("gates Fable 5.2 on its stable native CLI release without advancing older Fable models", () => {
    for (const version of [undefined, null, "unknown", "2.1.320", "2.1.321-beta.1", "2.2.0-beta.1"])
      expect(
        getBuiltInClaudeModelsForVersion(version).some(
          (model) => model.slug === "claude-fable-5-2",
        ),
      ).toBe(false);
    for (const version of ["2.1.320", "2.1.321", "2.1.322", "2.2.0"]) {
      const models = getBuiltInClaudeModelsForVersion(version);
      expect(models.some((model) => model.slug === "claude-fable-5")).toBe(true);
      expect(models.some((model) => model.slug === "claude-fable-5-1")).toBe(true);
      expect(models.filter((model) => model.slug === "claude-fable-5-2")).toHaveLength(
        version === "2.1.320" ? 0 : 1,
      );
      // A new optional model must not silently change the first built-in
      // fallback used when a provider has no saved selection.
      expect(models[0]?.slug).toBe("claude-opus-5-5");
    }
    // The upgrade notice names the first gated row in catalog order, which is
    // now Opus 5.6; the 5.6 gate test below covers the message.
  });

  it("dispatches Fable 5.2's Medium, fixed 1M and explicit Fast-off defaults through the real option pipeline", () => {
    const caps = getClaudeModelCapabilities("claude-fable-5-2");
    const descriptors = caps.optionDescriptors ?? [];
    const effort = descriptors.find((option) => option.id === "effort");
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(
      effort?.type === "select" ? effort.options.filter((option) => option.isDefault) : [],
    ).toEqual([{ id: "medium", label: "Medium", isDefault: true }]);
    expect(descriptors.some((option) => option.id === "thinking")).toBe(false);
    const context = descriptors.find((option) => option.id === "contextWindow");
    expect(context?.type === "select" ? context.options : []).toEqual([
      { id: "1m", label: "1M", isDefault: true },
    ]);

    const instance = ProviderInstanceId.make("claudeAgent");
    // Ordinary composer submission materializes defaults from the actual
    // descriptors; a bare SDK selection intentionally still means omission.
    const defaults = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({ caps }),
    );
    expect(
      resolveClaudeModelSessionOptions(
        createModelSelection(instance, "claude-fable-5-2", defaults),
        caps,
        "2.1.321",
      ),
    ).toEqual({
      apiModelId: "claude-fable-5-2[1m]",
      selectedContextWindowTokens: 1_000_000,
      effectiveEffort: "medium",
      agentProgressSummaries: false,
      settings: { fastMode: false },
    });
    for (const fastMode of [false, true]) {
      const selections = buildProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps,
          selections: [
            { id: "fastMode", value: fastMode },
            { id: "effort", value: "max" },
            { id: "thinking", value: false },
          ],
        }),
      );
      const resolved = resolveClaudeModelSessionOptions(
        createModelSelection(instance, "claude-fable-5-2", selections),
        caps,
        "2.1.321",
      );
      expect(resolved.effectiveEffort).toBe("max");
      expect(resolved.settings).toEqual({ fastMode });
    }
  });

  it("gates Opus 5.6 and Sonnet 5.6 on CLI 2.1.354 without changing the first fallback", () => {
    const added = ["claude-opus-5-6", "claude-sonnet-5-6"];
    for (const version of [
      undefined,
      null,
      "unknown",
      "2.1.353",
      "2.1.354-beta.1",
      "2.2.0-beta.1",
    ]) {
      const models = getBuiltInClaudeModelsForVersion(version);
      expect(models.some((model) => added.includes(model.slug))).toBe(false);
    }
    for (const version of ["2.1.354", "2.1.355", "2.2.0"]) {
      const models = getBuiltInClaudeModelsForVersion(version);
      for (const slug of added)
        expect(models.filter((model) => model.slug === slug)).toHaveLength(1);
      expect(models.some((model) => model.slug === "claude-opus-5-5")).toBe(true);
      expect(models.some((model) => model.slug === "claude-sonnet-5-5")).toBe(true);
      // Opus 5.6 requires 30-day retention and is not every account's native
      // default, so it must not become the no-selection fallback.
      expect(models[0]?.slug).toBe("claude-opus-5-5");
    }
    expect(formatClaudeModelUpgradeMessage("2.1.320")).toContain("v2.1.354");
    expect(formatClaudeModelUpgradeMessage("2.1.353")).toBe(
      "Claude Code v2.1.353 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(formatClaudeModelUpgradeMessage("2.1.354")).toBeUndefined();
  });

  it("dispatches Opus 5.6's Medium, fixed 1M and explicit Fast-off defaults", () => {
    const caps = getClaudeModelCapabilities("claude-opus-5-6");
    const descriptors = caps.optionDescriptors ?? [];
    const effort = descriptors.find((option) => option.id === "effort");
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(
      effort?.type === "select" ? effort.options.filter((option) => option.isDefault) : [],
    ).toEqual([{ id: "medium", label: "Medium", isDefault: true }]);
    expect(descriptors.some((option) => option.id === "thinking")).toBe(false);

    const instance = ProviderInstanceId.make("claudeAgent");
    const defaults = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({ caps }),
    );
    // An explicit Standard keeps a persisted native Fast setting from making
    // Claude Code run Opus 5.5 in place of the selected model.
    expect(
      resolveClaudeModelSessionOptions(
        createModelSelection(instance, "claude-opus-5-6", defaults),
        caps,
        "2.1.354",
      ),
    ).toEqual({
      apiModelId: "claude-opus-5-6[1m]",
      selectedContextWindowTokens: 1_000_000,
      effectiveEffort: "medium",
      agentProgressSummaries: false,
      settings: { fastMode: false },
    });
  });

  it("dispatches Sonnet 5.6's Medium default with no Fast or context selector", () => {
    const caps = getClaudeModelCapabilities("claude-sonnet-5-6");
    const ids = (caps.optionDescriptors ?? []).map((option) => option.id);
    expect(ids).toContain("effort");
    expect(ids).not.toContain("fastMode");
    expect(ids).not.toContain("contextWindow");
    expect(resolveClaudeEffort(caps, undefined)).toBe("medium");

    const instance = ProviderInstanceId.make("claudeAgent");
    const defaults = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({ caps }),
    );
    const resolved = resolveClaudeModelSessionOptions(
      createModelSelection(instance, "claude-sonnet-5-6", defaults),
      caps,
      "2.1.354",
    );
    expect(resolved.apiModelId).toBe("claude-sonnet-5-6");
    expect(resolved.effectiveEffort).toBe("medium");
    expect(resolved.settings.fastMode).toBeUndefined();
  });

  it("merges native 5.6 aliases into the catalog rows and keeps native Fast authoritative", () => {
    const fallback = createModelCapabilities({ optionDescriptors: [] });
    // Lookup takes the first native entry resolving to a row, so both Opus
    // aliases carry the same capability report, as one native model does.
    const native = normalizeClaudeNativeModels([
      {
        value: "default",
        resolvedModel: "claude-opus-5-6[1m]",
        displayName: "Default",
        supportsFastMode: false,
      },
      {
        value: "opus",
        resolvedModel: "claude-opus-5-6",
        displayName: "Opus 5.6",
        supportsFastMode: false,
      },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet 5.6" },
    ]);
    const reconciled = reconcileClaudeModels(
      getBuiltInClaudeModelsForVersion("2.1.354"),
      native,
      fallback,
    );
    // The native aliases resolve to explicit rows, so no generic alias rows.
    for (const alias of ["default", "opus", "sonnet"])
      expect(reconciled.some((model) => model.slug === alias)).toBe(false);
    const opus = reconciled.find((model) => model.slug === "claude-opus-5-6");
    expect(opus?.capabilities?.optionDescriptors?.some((option) => option.id === "fastMode")).toBe(
      false,
    );
    expect(resolveClaudeEffort(opus!.capabilities!, undefined)).toBe("medium");

    const fastCapable = reconcileClaudeModelCapabilities(
      getClaudeModelCapabilities("claude-opus-5-6"),
      { value: "opus", displayName: "Opus 5.6", supportsFastMode: true },
    );
    const fast = fastCapable.optionDescriptors?.find((option) => option.id === "fastMode");
    expect(fast?.type === "boolean" ? fast.currentValue : undefined).toBe(false);
  });

  it("keeps live Haiku metadata authoritative over the new static fallback", () => {
    const caps = getClaudeModelCapabilities("claude-haiku-5-5");
    const native = normalizeClaudeNativeModels([
      {
        value: "haiku",
        resolvedModel: "claude-haiku-5-5",
        displayName: "Account Haiku",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
        supportsFastMode: false,
      },
    ]);
    const narrowed = reconcileClaudeModelCapabilities(
      caps,
      findClaudeNativeModel(native, "claude-haiku-5-5"),
    );
    const effort = narrowed.optionDescriptors?.find((option) => option.id === "effort");
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "low",
      "high",
    ]);
    expect(resolveClaudeEffort(narrowed, undefined)).toBe("high");
    expect(narrowed.optionDescriptors?.some((option) => option.id === "ultracode")).toBe(false);
    expect(narrowed.optionDescriptors?.some((option) => option.id === "fastMode")).toBe(false);
    const allLevels = reconcileClaudeModelCapabilities(caps, {
      value: "haiku",
      displayName: "Account Haiku",
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(resolveClaudeEffort(allLevels, undefined)).toBe("medium");
  });

  it("qualifies independent Ultracode against the actual CLI version", () => {
    for (const version of [
      undefined,
      null,
      "unknown",
      "2.1.283",
      "2.1.284-beta.1",
      "2.1.288-rc.1",
      "2.2.0-beta.1",
      "2.1.288" + " ".repeat(64),
    ]) {
      expect(supportsClaudeUltracode(version)).toBe(false);
      expect(
        gateClaudeUltracodeCapabilities(
          getClaudeModelCapabilities("claude-opus-5"),
          version,
        ).optionDescriptors?.some((descriptor) => descriptor.id === "ultracode"),
      ).toBe(false);
    }
    for (const version of ["2.1.284", "2.1.288", "2.2.0"]) {
      expect(supportsClaudeUltracode(version)).toBe(true);
      expect(
        gateClaudeUltracodeCapabilities(
          getClaudeModelCapabilities("claude-opus-5"),
          version,
        ).optionDescriptors?.some((descriptor) => descriptor.id === "ultracode"),
      ).toBe(true);
    }
  });

  it("adds a distinct workflow Boolean only for affirmative native xhigh support", () => {
    const fallback = createModelCapabilities({ optionDescriptors: [] });
    const discovered = reconcileClaudeModelCapabilities(fallback, {
      value: "custom-native",
      displayName: "Custom",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high", "xhigh", "max"],
    });
    expect(
      discovered.optionDescriptors?.find((descriptor) => descriptor.id === "ultracode"),
    ).toMatchObject({ id: "ultracode", type: "boolean" });
    const effort = discovered.optionDescriptors?.find((descriptor) => descriptor.id === "effort");
    expect(effort?.type === "select" ? effort.options.map((entry) => entry.id) : []).toEqual([
      "low",
      "high",
      "xhigh",
      "max",
    ]);
    expect(
      reconcileClaudeModelCapabilities(fallback, {
        value: "custom-native",
        displayName: "Custom",
        supportsEffort: true,
      }).optionDescriptors?.some((descriptor) => descriptor.id === "ultracode"),
    ).toBe(false);
    expect(
      getClaudeModelCapabilities("claude-haiku-4-5").optionDescriptors?.some(
        (descriptor) => descriptor.id === "ultracode",
      ),
    ).toBe(false);
  });
  it("bounds metadata and ignores malformed rows/options", () => {
    expect(normalizeClaudeNativeModels(Array.from({ length: 129 }, () => ({})))).toBeUndefined();
    expect(
      normalizeClaudeNativeModels([{ value: "private\nvalue", displayName: "bad" }]),
    ).toBeUndefined();
    expect(
      normalizeClaudeNativeModels([
        { value: "opus", displayName: "Opus", supportedEffortLevels: ["high", "injected", "max"] },
      ])?.[0]?.supportedEffortLevels,
    ).toEqual(["high", "max"]);
  });
  it("respects the selected native row's effort and Fast limits in either context order", () => {
    // This model offers two contexts and defaults to the unsuffixed one.
    const slug = "claude-opus-4-8";
    const base = {
      value: slug,
      displayName: "Base",
      supportsFastMode: false,
      supportedEffortLevels: ["medium"],
    };
    const extended = {
      value: slug + "[1m]",
      displayName: "Extended",
      supportsFastMode: true,
      supportedEffortLevels: ["medium", "xhigh", "max"],
    };
    const caps = getClaudeModelCapabilities(slug);
    for (const rows of [
      [base, extended],
      [extended, base],
    ]) {
      const native = normalizeClaudeNativeModels(rows);
      const picker = reconcileClaudeModels(
        [{ slug, name: "Opus", isCustom: false, capabilities: caps }],
        native,
        createModelCapabilities({ optionDescriptors: [] }),
      );
      const selected = picker.find((row) => row.slug === slug);
      expect(selected?.name).toBe(base.displayName);
      const available = reconcileClaudeModelCapabilities(caps, findClaudeNativeModel(native, slug));
      expect(selected?.capabilities).toEqual(available);
      const session = resolveClaudeModelSessionOptions(
        createModelSelection(ProviderInstanceId.make("claudeAgent"), slug, [
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
          { id: "ultracode", value: true },
        ]),
        available,
        "2.1.358",
      );
      expect(session.apiModelId).toBe(slug);
      expect(session.effectiveEffort).toBe("medium");
      expect(session.settings.fastMode).toBeUndefined();
      expect(session.settings.ultracode).toBeUndefined();
      expect(findClaudeNativeModel(native, extended.value)?.value).toBe(extended.value);
    }
    // A single context row still supplies capabilities for its sibling.
    expect(findClaudeNativeModel([extended], slug)).toBe(extended);
    expect(findClaudeNativeModel([base], extended.value)).toBe(base);
  });

  it("matches explicit persisted IDs through native aliases", () => {
    const models = normalizeClaudeNativeModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-5",
        displayName: "Opus",
        supportsFastMode: false,
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
      },
    ]);
    const caps = reconcileClaudeModelCapabilities(
      getClaudeModelCapabilities("claude-opus-5"),
      findClaudeNativeModel(models, "claude-opus-5[1m]"),
    );
    expect(caps.optionDescriptors?.some((option) => option.id === "fastMode")).toBe(false);
    expect(caps.optionDescriptors?.some((option) => option.id === "ultracode")).toBe(false);
    const effort = caps.optionDescriptors?.find((option) => option.id === "effort");
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "low",
      "high",
      "ultrathink",
    ]);
    const actual = resolveClaudeModelSessionOptions(
      createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5", [
        { id: "fastMode", value: true },
        { id: "effort", value: "max" },
      ]),
      caps,
    );
    expect(actual.settings.fastMode).toBeUndefined();
    expect(actual.effectiveEffort).toBe("high");
  });
  it("removes unsupported effort and retains unrelated settings", () => {
    const caps = reconcileClaudeModelCapabilities(getClaudeModelCapabilities("claude-opus-5"), {
      value: "opus",
      displayName: "Opus",
      supportsEffort: false,
    });
    expect(caps.optionDescriptors?.some((option) => option.id === "effort")).toBe(false);
    expect(caps.optionDescriptors?.some((option) => option.id === "ultracode")).toBe(false);
    expect(caps.optionDescriptors?.some((option) => option.id === "outputStyle")).toBe(true);
  });
  it("retains an explicit empty native effort cap through discovery and session dispatch", () => {
    const native = normalizeClaudeNativeModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        displayName: "Account Opus",
        supportsEffort: true,
        supportedEffortLevels: [],
      },
    ]);
    const caps = reconcileClaudeModelCapabilities(
      getClaudeModelCapabilities("claude-opus-5-5"),
      findClaudeNativeModel(native, "claude-opus-5-5"),
    );
    // Neither the static catalog nor a previously saved selection may restore
    // a control excluded by the exact account's native discovery result.
    expect(caps.optionDescriptors?.some((option) => option.id === "effort")).toBe(false);
    expect(caps.optionDescriptors?.some((option) => option.id === "ultracode")).toBe(false);
    expect(caps.optionDescriptors?.some((option) => option.id === "outputStyle")).toBe(true);
    const session = resolveClaudeModelSessionOptions(
      createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5", [
        { id: "effort", value: "max" },
        { id: "ultracode", value: true },
      ]),
      caps,
      "2.1.326",
    );
    expect(session.effectiveEffort).toBeNull();
    expect(session.settings.ultracode).toBeUndefined();
  });
  it("refreshes an exact native name without relabeling pinned versions from aliases or custom rows", () => {
    const fallback = createModelCapabilities({ optionDescriptors: [] });
    const original = [
      { slug: "claude-opus-5", name: "Old name", isCustom: false, capabilities: fallback },
      { slug: "claude-sonnet-5", name: "Sonnet 5", isCustom: false, capabilities: fallback },
      { slug: "custom", name: "My model", isCustom: true, capabilities: fallback },
    ];
    const native = normalizeClaudeNativeModels([
      { value: "claude-opus-5[1m]", resolvedModel: "claude-opus-5", displayName: "Opus 5 (1M)" },
      { value: "claude-opus-5", displayName: "Opus 5 (updated)" },
      { value: "default", resolvedModel: "claude-sonnet-5", displayName: "Default" },
      { value: "custom", displayName: "Another label" },
    ]);
    const result = reconcileClaudeModels(original, native, fallback);
    expect(result.map(({ slug, name }) => [slug, name])).toEqual([
      ["claude-opus-5", "Opus 5 (updated)"],
      ["claude-sonnet-5", "Sonnet 5"],
      ["custom", "My model"],
    ]);
    expect(original[0]?.name).toBe("Old name");
  });

  it("preserves historical/custom entries and adds a newly discovered model once", () => {
    const fallback = createModelCapabilities({ optionDescriptors: [] });
    const original = [
      { slug: "claude-opus-5", name: "Opus", isCustom: false, capabilities: fallback },
      { slug: "custom", name: "Custom", isCustom: true, capabilities: fallback },
    ];
    const native = normalizeClaudeNativeModels([
      { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus" },
      { value: "new-model", displayName: "New", supportsFastMode: true },
    ]);
    const result = reconcileClaudeModels(original, native, fallback);
    expect(result.map((row) => row.slug)).toEqual(["claude-opus-5", "custom", "new-model"]);
    expect(
      result[2]?.capabilities?.optionDescriptors?.some((option) => option.id === "fastMode"),
    ).toBe(true);
    expect(reconcileClaudeModels(original, undefined, fallback)).toBe(original);
  });
  it("preserves an authoritative Auto-mode exclusion without inventing one", () => {
    const fallback = createModelCapabilities({ optionDescriptors: [] });
    const models = normalizeClaudeNativeModels([
      { value: "native", displayName: "Native", supportsAutoMode: false },
    ]);
    expect(reconcileClaudeModelCapabilities(fallback, models?.[0]).supportsAutoMode).toBe(false);
    expect(reconcileClaudeModelCapabilities(fallback, undefined).supportsAutoMode).toBeUndefined();
  });
});
