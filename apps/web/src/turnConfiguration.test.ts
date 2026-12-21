import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderTurnConfiguration,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import {
  presentTurnConfiguration,
  presentTurnConfigurationSummary,
  readTurnConfiguration,
} from "./turnConfiguration";

const configuration: ProviderTurnConfiguration = {
  version: 1,
  provider: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex_personal"),
  providerDisplayName: "Codex Personal",
  model: "gpt-6.1-sol",
  modelDisplayName: "GPT-6.1 Sol",
  effort: "ultra",
  fastMode: true,
  runtimeMode: "full-access",
  interactionMode: "default",
  settingsSource: "submitted",
};

describe("accepted turn configuration presentation", () => {
  it("keeps explicit Fast off distinct from omitted provider defaults", () => {
    expect(presentTurnConfiguration({ ...configuration, fastMode: false }).settings).toBe(
      "GPT-6.1 Sol · Effort: Ultra · Fast off",
    );
    const { fastMode: _fast, effort: _effort, ...defaults } = configuration;
    expect(presentTurnConfiguration(defaults).settings).toBe(
      "GPT-6.1 Sol · Effort: provider default",
    );
    expect(presentTurnConfigurationSummary(configuration).summary).toBe(
      "GPT-6.1 Sol · Ultra · Fast on · Codex Personal · Full access",
    );
  });

  it("prefers resolved native routing over conflicting submitted options", () => {
    expect(
      presentTurnConfiguration({
        ...configuration,
        serviceTier: "ultrafast",
        resolvedServiceTier: "default",
      }).settings,
    ).toBe("GPT-6.1 Sol · Effort: Ultra · Fast off · Service tier: Standard");
  });

  it("preserves provider-owned future effort names without prototype property lookup", () => {
    expect(
      presentTurnConfiguration({ ...configuration, effort: "future effort" }).settings,
    ).toContain("Effort: future effort");
    expect(
      presentTurnConfiguration({ ...configuration, effort: "constructor" }).settings,
    ).toContain("Effort: constructor");
  });

  it("discards unrelated fields rather than exposing credential-like metadata", () => {
    expect(
      readTurnConfiguration({
        turnConfiguration: {
          ...configuration,
          authEmail: "private@example.invalid",
          apiKey: "synthetic-secret",
          options: { hidden: "unbounded provider options" },
        },
      }),
    ).toEqual(configuration);
  });

  it.each([
    null,
    undefined,
    [],
    { detail: "Legacy accepted turn/start" },
    { turnConfiguration: null },
    { turnConfiguration: { ...configuration, version: 2 } },
    { turnConfiguration: { ...configuration, fastMode: "false" } },
    { turnConfiguration: { ...configuration, resolvedServiceTier: "priority\nforged" } },
    { turnConfiguration: { ...configuration, resolvedServiceTier: "a".repeat(65) } },
    { turnConfiguration: { ...configuration, runtimeMode: "unsafe" } },
    { turnConfiguration: { ...configuration, providerDisplayName: "name\u0000forged" } },
    { turnConfiguration: { ...configuration, modelDisplayName: "model\u202Eforged" } },
    { turnConfiguration: { ...configuration, modelDisplayName: "model\u2028forged" } },
    { turnConfiguration: { ...configuration, providerDisplayName: "account\u2029forged" } },
    { turnConfiguration: { ...configuration, providerDisplayName: "a".repeat(201) } },
    { turnConfiguration: { ...configuration, model: "m".repeat(201) } },
    { turnConfiguration: { ...configuration, effort: "x".repeat(81) } },
  ])("rejects absent, legacy, or malformed snapshots: %j", (payload) => {
    expect(readTurnConfiguration(payload)).toBeUndefined();
  });
});
