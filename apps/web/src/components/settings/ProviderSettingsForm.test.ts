import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProviderDriverKind } from "@cafecode/contracts";

import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";
import {
  ProviderSettingsForm,
  deriveProviderSettingsFields,
  isProviderSettingCustomized,
  nextProviderConfigWithFieldValue,
  readProviderConfigBoolean,
  readProviderConfigNumber,
  readProviderConfigString,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it("lets a Gemini account inherit agy or select an installed CLI binary", () => {
    const gemini = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("gemini")]!;
    const [binaryPath] = deriveProviderSettingsFields(gemini);
    const markup = renderToStaticMarkup(
      createElement(ProviderSettingsForm, {
        definition: gemini,
        value: undefined,
        idPrefix: "provider-instance-gemini",
        variant: "dialog",
        onChange: () => undefined,
      }),
    );

    expect(markup).toContain('id="provider-instance-gemini-binaryPath"');
    expect(markup).toContain('placeholder="agy"');
    expect(nextProviderConfigWithFieldValue({}, binaryPath!, "/test-bin/agy")).toEqual({
      binaryPath: "/test-bin/agy",
    });
    expect(
      nextProviderConfigWithFieldValue({ binaryPath: "/test-bin/agy" }, binaryPath!, ""),
    ).toBeUndefined();
  });

  it("derives visible provider config fields from the client definition schema", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];

    expect(codex).toBeDefined();
    expect(deriveProviderSettingsFields(codex!).map((field) => field.key)).toEqual([
      "runtimeSource",
      "binaryPath",
      "homePath",
      "shadowHomePath",
      "maxConcurrentSubagents",
      "autoCompactTokenLimit",
      "compactPersistentEarlier",
    ]);
  });

  it("derives the bounded Codex subagent concurrency field as an optional override", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const field = deriveProviderSettingsFields(codex!).find(
      (candidate) => candidate.key === "maxConcurrentSubagents",
    );

    expect(field).toMatchObject({
      key: "maxConcurrentSubagents",
      control: "number",
      placeholder: "Provider default",
      step: 1,
      minimum: 1,
      maximum: 64,
      integerOnly: true,
    });
    expect(field?.defaultNumberValue).toBeUndefined();
  });

  it("renders numeric maximum constraints and associates descriptive help with the input", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const markup = renderToStaticMarkup(
      createElement(ProviderSettingsForm, {
        definition: codex!,
        value: undefined,
        idPrefix: "provider-instance-codex",
        variant: "dialog",
        onChange: () => undefined,
      }),
    );

    expect(markup).toMatch(
      /<input[^>]*id="provider-instance-codex-maxConcurrentSubagents"[^>]*type="number"[^>]*step="1"[^>]*min="1"[^>]*max="64"[^>]*aria-describedby="provider-instance-codex-maxConcurrentSubagents-description"[^>]*>/,
    );
    expect(markup).toContain('placeholder="Provider default"');
    expect(markup).toContain('id="provider-instance-codex-maxConcurrentSubagents-description"');
  });

  it("derives, renders and clears the optional Claude Agent-tool concurrency override", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();
    const field = deriveProviderSettingsFields(claude!).find(
      (candidate) => candidate.key === "maxConcurrentSubagents",
    );
    expect(field).toMatchObject({
      control: "number",
      step: 1,
      minimum: 1,
      maximum: 64,
      integerOnly: true,
      clearWhenEmpty: "omit",
    });
    expect(field?.defaultNumberValue).toBeUndefined();
    const markup = renderToStaticMarkup(
      createElement(ProviderSettingsForm, {
        definition: claude!,
        value: undefined,
        idPrefix: "provider-instance-claude",
        variant: "dialog",
        onChange: () => undefined,
      }),
    );
    expect(markup).toMatch(
      /<input[^>]*id="provider-instance-claude-maxConcurrentSubagents"[^>]*type="number"[^>]*step="1"[^>]*min="1"[^>]*max="64"[^>]*aria-describedby="provider-instance-claude-maxConcurrentSubagents-description"[^>]*>/,
    );
    // The visible line keeps the required "change between sessions" warning;
    // the env var, version gate and Agent-tool caveats live in its InfoTip.
    expect(markup).toContain("Change between sessions.");
    expect(markup).toContain('aria-label="About Agent-tool concurrency limit"');
    expect(markup).not.toContain("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS");
    expect(field?.detail).toContain("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS");
    expect(field?.detail).toContain("Saving reloads this account");
    expect(field?.detail).toContain("not all running work");
    expect(
      nextProviderConfigWithFieldValue(
        { homePath: "/test-home", maxConcurrentSubagents: 12 },
        field!,
        "",
      ),
    ).toEqual({ homePath: "/test-home" });
    expect(nextProviderConfigWithFieldValue({}, field!, "64")).toEqual({
      maxConcurrentSubagents: 64,
    });
    for (const invalid of ["0", "65", "1.5", "not-a-number"]) {
      expect(
        nextProviderConfigWithFieldValue({ maxConcurrentSubagents: 12 }, field!, invalid),
      ).toEqual({
        maxConcurrentSubagents: 12,
      });
    }
  });

  it("sources labels and descriptions from schema annotations", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();

    const fields = deriveProviderSettingsFields(claude!);
    const runtimeSource = fields.find((field) => field.key === "runtimeSource");
    const launchArgs = fields.find((field) => field.key === "launchArgs");

    // The label already names the control, so Runtime has no description.
    expect(runtimeSource?.description).toBeUndefined();
    expect(runtimeSource).toMatchObject({
      label: "Runtime",
      control: "select",
      defaultStringValue: "system",
      options: [
        {
          value: "system",
          label: "System CLI",
          description: "Use the provider CLI from PATH or the configured binary path.",
        },
        {
          value: "bundled",
          label: "Bundled runtime",
          description: "Use Cafe Code's managed Windows runtime and provider install.",
        },
      ],
    });
    expect(launchArgs).toMatchObject({
      label: "Launch arguments",
      description: "Additional CLI arguments passed on session start.",
      control: "text",
    });
  });

  it("derives, renders, bounds and clears the per-account Claude response cap", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();
    const field = deriveProviderSettingsFields(claude!).find(
      (candidate) => candidate.key === "maxOutputTokens",
    );
    expect(field).toMatchObject({
      label: "Maximum response tokens",
      control: "number",
      step: 1,
      minimum: 1,
      maximum: 128000,
      integerOnly: true,
      placeholder: "Inherited / model default",
      clearWhenEmpty: "omit",
    });
    expect(field?.defaultNumberValue).toBeUndefined();
    expect(field?.description).toContain("Cafe supports 1–128,000");
    expect(field?.detail).toContain("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
    expect(field?.detail).toContain("model's ceiling");
    expect(field?.detail).toContain("Saving reloads this account");
    expect(field?.detail).toContain("Metadata helpers and login/health checks");
    const markup = renderToStaticMarkup(
      createElement(ProviderSettingsForm, {
        definition: claude!,
        value: undefined,
        idPrefix: "claude-cap-account",
        variant: "dialog",
        onChange: () => undefined,
      }),
    );
    expect(markup).toMatch(
      /<input[^>]*id="claude-cap-account-maxOutputTokens"[^>]*type="number"[^>]*step="1"[^>]*min="1"[^>]*max="128000"[^>]*aria-describedby="claude-cap-account-maxOutputTokens-description"[^>]*>/,
    );
    expect(markup).toContain('placeholder="Inherited / model default"');
    expect(
      nextProviderConfigWithFieldValue(
        { homePath: "/cap-test-home", maxOutputTokens: 64000 },
        field!,
        "",
      ),
    ).toEqual({ homePath: "/cap-test-home" });
    for (const valid of ["1", "64001", "128000"]) {
      expect(nextProviderConfigWithFieldValue({}, field!, valid)).toEqual({
        maxOutputTokens: Number(valid),
      });
    }
    for (const invalid of [
      "0",
      "-1",
      "128001",
      "64000.5",
      "Infinity",
      "9007199254740993",
      "invalid",
    ]) {
      expect(nextProviderConfigWithFieldValue({ maxOutputTokens: 96000 }, field!, invalid)).toEqual(
        { maxOutputTokens: 96000 },
      );
    }
    expect(
      deriveProviderSettingsFields(DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")]!).some(
        (candidate) => candidate.key === "maxOutputTokens",
      ),
    ).toBe(false);
  });

  it("exposes Grok Build with only structured launch settings", () => {
    const grok = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("grok")];
    expect(grok).toMatchObject({ label: "Grok Build" });
    expect(grok?.badgeLabel).toBeUndefined();
    expect(deriveProviderSettingsFields(grok!).map((field) => field.key)).toEqual([
      "binaryPath",
      "homePath",
    ]);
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

  it("reads non-string config values as blank strings", () => {
    expect(readProviderConfigString({ binaryPath: 123 }, "binaryPath")).toBe("");
  });

  it("omits false boolean fields when clearWhenEmpty is omit", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: true },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: false,
      },
      false,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("omits true boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: false },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      true,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("preserves false boolean fields when clearWhenEmpty is persist", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "persist",
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("reads non-boolean config values as false booleans", () => {
    expect(readProviderConfigBoolean({ experimental: "true" }, "experimental")).toBe(false);
  });

  it("reads missing boolean config values from the supplied default", () => {
    expect(readProviderConfigBoolean({}, "experimental", true)).toBe(true);
  });

  it("opts into earlier Persistent compaction without overwriting a manual threshold", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")]!;
    const field = deriveProviderSettingsFields(codex).find(
      (candidate) => candidate.key === "compactPersistentEarlier",
    )!;
    expect(field.control).toBe("switch");
    const original = { autoCompactTokenLimit: 150_000, homePath: "/test" };
    expect(readProviderConfigBoolean(original, field.key, field.defaultBooleanValue)).toBe(false);
    const enabled = nextProviderConfigWithFieldValue(original, field, true);
    expect(enabled).toEqual({ ...original, compactPersistentEarlier: true });
    expect(nextProviderConfigWithFieldValue(enabled, field, false)).toEqual(original);
  });

  it("sources the optional Codex auto-compact override as a labeled numeric field", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const field = deriveProviderSettingsFields(codex!).find(
      (candidate) => candidate.key === "autoCompactTokenLimit",
    );

    expect(field).toMatchObject({
      label: "Auto-compact override",
      description: "Requested compaction threshold. An explicit value takes precedence.",
      detail:
        "Blank follows an active context-window override; otherwise Codex configuration and model defaults apply. Native limits still apply.",
      control: "number",
      step: 1_000,
      minimum: 1,
      integerOnly: true,
    });
    expect(field?.defaultNumberValue).toBeUndefined();
  });

  it("stores valid numeric field input as a number", () => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(nextProviderConfigWithFieldValue({ forkOwned: 1 }, field, "150000")).toEqual({
      forkOwned: 1,
      autoCompactTokenLimit: 150_000,
    });
  });

  it("stores a valid bounded Codex subagent concurrency override", () => {
    const field = {
      key: "maxConcurrentSubagents",
      control: "number",
      label: "Maximum concurrent subagents",
      clearWhenEmpty: "omit",
      step: 1,
      minimum: 1,
      maximum: 64,
      integerOnly: true,
    } as const;

    expect(nextProviderConfigWithFieldValue({ forkOwned: 1 }, field, "12")).toEqual({
      forkOwned: 1,
      maxConcurrentSubagents: 12,
    });
  });

  it("omits the Codex subagent concurrency override when the input is cleared", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const field = deriveProviderSettingsFields(codex!).find(
      (candidate) => candidate.key === "maxConcurrentSubagents",
    );
    expect(field).toBeDefined();

    expect(
      nextProviderConfigWithFieldValue({ forkOwned: 1, maxConcurrentSubagents: 12 }, field!, ""),
    ).toEqual({ forkOwned: 1 });
  });

  it("clears numeric fields when the input is emptied", () => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(
      nextProviderConfigWithFieldValue({ forkOwned: 1, autoCompactTokenLimit: 150_000 }, field, ""),
    ).toEqual({ forkOwned: 1 });
  });

  it.each([
    "NaN",
    "Infinity",
    "-Infinity",
    "1.5",
    "0",
    "-5",
    "abc",
    String(Number.MAX_SAFE_INTEGER + 1),
  ])("rejects invalid numeric field input %s without persisting it", (rawValue) => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(
      nextProviderConfigWithFieldValue(
        { forkOwned: 1, autoCompactTokenLimit: 150_000 },
        field,
        rawValue,
      ),
    ).toEqual({ forkOwned: 1, autoCompactTokenLimit: 150_000 });
  });

  it("rejects numeric field input above its declared maximum", () => {
    const field = {
      key: "maxConcurrentSubagents",
      control: "number",
      label: "Maximum concurrent subagents",
      clearWhenEmpty: "omit",
      minimum: 1,
      maximum: 64,
      integerOnly: true,
    } as const;

    expect(nextProviderConfigWithFieldValue({ maxConcurrentSubagents: 12 }, field, "65")).toEqual({
      maxConcurrentSubagents: 12,
    });
  });

  it("allows finite fractional and negative values when a numeric field declares no constraints", () => {
    const field = {
      key: "offset",
      control: "number",
      label: "Offset",
      clearWhenEmpty: "omit",
    } as const;

    expect(nextProviderConfigWithFieldValue({}, field, "-1.5")).toEqual({ offset: -1.5 });
  });

  it("reads numeric config values with a fallback default", () => {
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
});

describe("ProviderSettingsForm presentation", () => {
  it("names home folders without env var labels and keeps the variable in the detail", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")]!;
    const fields = deriveProviderSettingsFields(codex);
    expect(fields.find((field) => field.key === "homePath")).toMatchObject({
      label: "Codex home folder",
      detail: expect.stringContaining("CODEX_HOME"),
    });
    expect(fields.find((field) => field.key === "shadowHomePath")).toMatchObject({
      description: "Separate sign-in that shares this home's history and config.",
    });
    const grok = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("grok")]!;
    expect(
      deriveProviderSettingsFields(grok).find((field) => field.key === "homePath"),
    ).toMatchObject({ label: "Grok home folder", detail: expect.stringContaining("GROK_HOME") });
  });

  it("hides requested fields without changing the stored config", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")]!;
    const markup = renderToStaticMarkup(
      createElement(ProviderSettingsForm, {
        definition: codex,
        value: { runtimeSource: "system" },
        idPrefix: "provider-instance-codex",
        variant: "card",
        hiddenFieldKeys: new Set(["runtimeSource"]),
        onChange: () => undefined,
      }),
    );
    expect(markup).not.toContain('id="provider-instance-codex-runtimeSource"');
    expect(markup).toContain('id="provider-instance-codex-binaryPath"');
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
