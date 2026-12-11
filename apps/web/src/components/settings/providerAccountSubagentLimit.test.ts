import { ProviderDriverKind, type ProviderInstanceConfig } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  buildAccountSubagentLimitUpdate,
  resolveAccountSubagentLimitField,
  stepAccountSubagentLimit,
} from "./providerAccountSubagentLimit";

const codex = ProviderDriverKind.make("codex");

function account(overrides: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig {
  return { driver: codex, enabled: true, ...overrides };
}

describe("resolveAccountSubagentLimitField", () => {
  it("prefers the live account default over a legacy runtime value", () => {
    expect(
      resolveAccountSubagentLimitField(
        account({ defaultMaxConcurrentSubagents: 4, config: { maxConcurrentSubagents: 9 } }),
      ),
    ).toEqual({ value: 4, source: "account", legacyPresent: true });
  });

  it("falls back to the legacy runtime value, then to Auto", () => {
    expect(
      resolveAccountSubagentLimitField(account({ config: { maxConcurrentSubagents: 9 } })),
    ).toEqual({ value: 9, source: "legacy", legacyPresent: true });
    expect(resolveAccountSubagentLimitField(account({ config: { binaryPath: "codex" } }))).toEqual({
      value: undefined,
      source: "auto",
      legacyPresent: false,
    });
    expect(resolveAccountSubagentLimitField(account())).toEqual({
      value: undefined,
      source: "auto",
      legacyPresent: false,
    });
  });

  it("never shows an invalid stored number but still reports the legacy key", () => {
    expect(
      resolveAccountSubagentLimitField(account({ config: { maxConcurrentSubagents: 500 } })),
    ).toEqual({ value: undefined, source: "auto", legacyPresent: true });
  });
});

describe("buildAccountSubagentLimitUpdate", () => {
  it("writes only the account default when no legacy value exists", () => {
    const before = account({ config: { binaryPath: "codex" }, displayName: "Work" });
    const next = buildAccountSubagentLimitUpdate(before, 6);
    expect(next).toEqual({ ...before, defaultMaxConcurrentSubagents: 6 });
    // The runtime config object is untouched, so the account does not reload.
    expect(next.config).toBe(before.config);
  });

  it("moves a legacy value into the account default in one update", () => {
    const next = buildAccountSubagentLimitUpdate(
      account({ config: { binaryPath: "codex", maxConcurrentSubagents: 9 } }),
      9,
    );
    expect(next).toEqual(
      account({ config: { binaryPath: "codex" }, defaultMaxConcurrentSubagents: 9 }),
    );
  });

  it("Auto removes both the account default and the legacy value", () => {
    const next = buildAccountSubagentLimitUpdate(
      account({ defaultMaxConcurrentSubagents: 3, config: { maxConcurrentSubagents: 9 } }),
      undefined,
    );
    expect(next).toEqual(account({ config: {} }));
    expect(resolveAccountSubagentLimitField(next)).toEqual({
      value: undefined,
      source: "auto",
      legacyPresent: false,
    });
  });

  it("Auto without any stored value keeps the envelope's other fields", () => {
    const before = account({ defaultMaxConcurrentSubagents: 3, defaultModel: "gpt-6.1-sol" });
    expect(buildAccountSubagentLimitUpdate(before, undefined)).toEqual(
      account({ defaultModel: "gpt-6.1-sol" }),
    );
  });

  it("refuses numbers outside 1–64 instead of saving them", () => {
    expect(() => buildAccountSubagentLimitUpdate(account(), 0)).toThrow(RangeError);
    expect(() => buildAccountSubagentLimitUpdate(account(), 65)).toThrow(RangeError);
    expect(() => buildAccountSubagentLimitUpdate(account(), 2.5)).toThrow(RangeError);
  });
});

describe("stepAccountSubagentLimit", () => {
  it("steps between Auto and the 1–64 range", () => {
    expect(stepAccountSubagentLimit(undefined, 1)).toBe(1);
    expect(stepAccountSubagentLimit(undefined, -1)).toBeUndefined();
    expect(stepAccountSubagentLimit(1, -1)).toBeUndefined();
    expect(stepAccountSubagentLimit(4, 1)).toBe(5);
    expect(stepAccountSubagentLimit(64, 1)).toBe(64);
  });
});
