import { ProviderDriverKind, type ServerProviderModel } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";
import { deriveProviderModelsForDisplay } from "./ProviderInstanceCard";
import {
  deriveProviderSettingsFields,
  isProviderSettingCustomized,
  nextProviderConfigWithFieldValue,
  readProviderConfigBoolean,
  readProviderConfigNumber,
  readProviderConfigString,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it("allows Gemini to select a managed CLI or a system binary", () => {
    const gemini = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("gemini")]!;
    const fields = deriveProviderSettingsFields(gemini);
    expect(fields.map((field) => field.key)).toEqual(["runtimeSource", "binaryPath"]);
    expect(fields.find((field) => field.key === "runtimeSource")?.options).toContainEqual(
      expect.objectContaining({ value: "managed" }),
    );
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();

    const launchArgs = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "launchArgs",
    );
    expect(launchArgs).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, launchArgs: "--verbose" },
      launchArgs!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("omits select fields when they are reset to their default value", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const runtimeSource = deriveProviderSettingsFields(codex!).find(
      (field) => field.key === "runtimeSource",
    );
    expect(runtimeSource).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, runtimeSource: "bundled" },
      runtimeSource!,
      "system",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("handles boolean clearWhenEmpty omit/persist defaults and malformed fallbacks", () => {
    const omitDefaultFalse = {
      key: "experimental",
      control: "switch",
      label: "Experimental",
      clearWhenEmpty: "omit",
      defaultBooleanValue: false,
    } as const;
    const omitDefaultTrue = {
      ...omitDefaultFalse,
      defaultBooleanValue: true,
    } as const;
    const persistField = {
      key: "experimental",
      control: "switch",
      label: "Experimental",
      clearWhenEmpty: "persist",
    } as const;

    expect(
      nextProviderConfigWithFieldValue(
        { forkOwned: 1, experimental: true },
        omitDefaultFalse,
        false,
      ),
    ).toEqual({ forkOwned: 1 });
    expect(
      nextProviderConfigWithFieldValue(
        { forkOwned: 1, experimental: false },
        omitDefaultTrue,
        true,
      ),
    ).toEqual({ forkOwned: 1 });
    expect(nextProviderConfigWithFieldValue(undefined, omitDefaultTrue, false)).toEqual({
      experimental: false,
    });
    expect(nextProviderConfigWithFieldValue(undefined, persistField, false)).toEqual({
      experimental: false,
    });

    expect(readProviderConfigString({ binaryPath: 123 }, "binaryPath")).toBe("");
    expect(readProviderConfigBoolean({ experimental: "true" }, "experimental")).toBe(false);
    expect(readProviderConfigBoolean({}, "experimental", true)).toBe(true);
  });

  it("validates, bounds, and clears numeric fields while falling back on malformed reads", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(claude).toBeDefined();
    expect(codex).toBeDefined();

    const claudeFields = deriveProviderSettingsFields(claude!);
    const codexFields = deriveProviderSettingsFields(codex!);
    const maxOutputTokens = claudeFields.find((field) => field.key === "maxOutputTokens")!;
    const maxConcurrentSubagents = codexFields.find(
      (field) => field.key === "maxConcurrentSubagents",
    )!;
    const autoCompact = codexFields.find((field) => field.key === "autoCompactTokenLimit")!;

    expect(codexFields.some((field) => field.key === "maxOutputTokens")).toBe(false);
    expect(nextProviderConfigWithFieldValue({ forkOwned: 1 }, autoCompact, "150000")).toEqual({
      forkOwned: 1,
      autoCompactTokenLimit: 150_000,
    });
    expect(
      nextProviderConfigWithFieldValue(
        { forkOwned: 1, autoCompactTokenLimit: 150_000 },
        autoCompact,
        "",
      ),
    ).toEqual({ forkOwned: 1 });

    expect(nextProviderConfigWithFieldValue({}, maxOutputTokens, "128000")).toEqual({
      maxOutputTokens: 128_000,
    });
    expect(
      nextProviderConfigWithFieldValue(
        { homePath: "/cap-test-home", maxOutputTokens: 64000 },
        maxOutputTokens,
        "",
      ),
    ).toEqual({ homePath: "/cap-test-home" });
    expect(
      nextProviderConfigWithFieldValue({ maxOutputTokens: 96000 }, maxOutputTokens, "128001"),
    ).toEqual({
      maxOutputTokens: 96_000,
    });

    expect(
      nextProviderConfigWithFieldValue(
        { maxConcurrentSubagents: 12 },
        maxConcurrentSubagents,
        "65",
      ),
    ).toEqual({
      maxConcurrentSubagents: 12,
    });

    for (const rawValue of [
      "NaN",
      "Infinity",
      "-Infinity",
      "1.5",
      "0",
      "-5",
      "abc",
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      expect(
        nextProviderConfigWithFieldValue(
          { forkOwned: 1, autoCompactTokenLimit: 150_000 },
          autoCompact,
          rawValue,
        ),
      ).toEqual({ forkOwned: 1, autoCompactTokenLimit: 150_000 });
    }

    expect(
      nextProviderConfigWithFieldValue(
        {},
        { key: "offset", control: "number", label: "Offset", clearWhenEmpty: "omit" },
        "-1.5",
      ),
    ).toEqual({ offset: -1.5 });

    expect(
      readProviderConfigNumber(
        { autoCompactTokenLimit: 150_000 },
        "autoCompactTokenLimit",
        200_000,
      ),
    ).toBe(150_000);
    expect(readProviderConfigNumber({}, "autoCompactTokenLimit", 200_000)).toBe(200_000);
    expect(
      readProviderConfigNumber(
        { autoCompactTokenLimit: "not-a-number" },
        "autoCompactTokenLimit",
        200_000,
      ),
    ).toBe(200_000);
  });

  it("counts only values that differ from their decoded defaults as customized", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")]!;
    const fields = deriveProviderSettingsFields(codex);
    const customized = (config: unknown) =>
      fields.filter((field) => isProviderSettingCustomized(config, field)).map((f) => f.key);
    expect(customized({ binaryPath: "codex", runtimeSource: "system", homePath: "" })).toEqual([]);
    expect(
      customized({ binaryPath: "/opt/codex", homePath: "/tmp/home", maxConcurrentSubagents: 6 }),
    ).toEqual(["binaryPath", "homePath", "maxConcurrentSubagents"]);
  });
});

describe("deriveProviderModelsForDisplay", () => {
  it("uses current config custom models instead of stale live custom rows", () => {
    const liveModels: ReadonlyArray<ServerProviderModel> = [
      {
        slug: "server-model",
        name: "Server Model",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "removed-custom",
        name: "Removed Custom",
        isCustom: true,
        capabilities: null,
      },
      {
        slug: "kept-custom",
        name: "Kept Custom",
        isCustom: true,
        capabilities: null,
      },
    ];

    expect(
      deriveProviderModelsForDisplay({
        liveModels,
        customModels: ["kept-custom"],
      }).map((model) => model.slug),
    ).toEqual(["server-model", "kept-custom"]);
  });
});
