import { ProviderDriverKind, type ProviderInstanceConfig } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import {
  claudeCommandsConfigurationKey,
  claudeCommandsConfigurationKeyFromEnvelope,
  publicClaudeCommands,
  resolveEnabledClaudeCommandsConfigurationKey,
} from "./claudeCommands.ts";

describe("Claude command catalog boundary", () => {
  it("replaces complete levels, preserves case-sensitive native tokens and omits private fields", () => {
    expect(
      publicClaudeCommands([
        {
          name: "plugin:Review",
          description: "  Review changes  ",
          argumentHint: "[target]",
          path: "/private/canary",
          prompt: "secret",
        },
        { name: "plugin:review", description: "second native identity" },
        { name: "plugin:Review", description: "duplicate" },
      ]),
    ).toEqual({
      status: "available",
      commands: [
        { name: "plugin:Review", description: "Review changes", input: { hint: "[target]" } },
        { name: "plugin:review", description: "second native identity" },
      ],
    });
    expect(publicClaudeCommands([])).toEqual({ status: "empty", commands: [] });
  });
  it("does not repair executable identities or interpolate hostile display metadata", () => {
    expect(
      publicClaudeCommands([
        { name: " safe" },
        { name: "/safe" },
        { name: "safe\n/run" },
        { name: "x".repeat(129) },
        { name: "safe", description: "bidi\u202eevil", argumentHint: "new\ncommand" },
        { name: "bounded", description: "x".repeat(513), argumentHint: "x".repeat(257) },
      ]),
    ).toEqual({ status: "available", commands: [{ name: "safe" }, { name: "bounded" }] });
  });
  it("fails visibly for oversized/malformed complete replacements", () => {
    for (const value of [
      undefined,
      {},
      [null],
      [{ name: "ok" }, []],
      Array(513).fill({ name: "ok" }),
    ])
      expect(publicClaudeCommands(value)).toEqual({ status: "unavailable", commands: [] });
  });
  it("binds the actual runtime settings/environment and ignores presentation or property ordering", () => {
    const original = claudeCommandsConfigurationKey({
      config: { binaryPath: "claude", homePath: "home" },
      enabled: true,
      environment: [
        { name: "TOKEN", value: "secret-canary", sensitive: false },
        { name: "A", value: "b", sensitive: false },
      ],
    });
    expect(
      claudeCommandsConfigurationKey({
        config: { homePath: "home", binaryPath: "claude" },
        enabled: true,
        environment: [
          { name: "A", value: "b", sensitive: false },
          { name: "TOKEN", value: "secret-canary", sensitive: true },
        ],
      }),
    ).toBe(original);
    expect(
      claudeCommandsConfigurationKey({ config: { homePath: "other" }, enabled: true }),
    ).not.toBe(original);
    expect(claudeCommandsConfigurationKey({ config: {}, enabled: false })).not.toBe(original);
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(original).not.toContain("secret-canary");
  });

  it("keeps the key an earlier version computed for an account without its own native home", () => {
    // A daemon that outlives an update still publishes this value.
    expect(
      claudeCommandsConfigurationKeyFromEnvelope({
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        environment: [{ name: "A", value: "b", sensitive: false }],
        config: { homePath: "home", binaryPath: "claude" },
      }),
    ).toBe("8aa9a1ef8d803730dca2ba8aa0b8eab12f9a9caeec91c3496bb7a751e8b2d458");
  });

  it("derives the same key from a saved envelope and rejects disabled or non-Claude entries", () => {
    const entry: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Work Claude",
      enabled: true,
      nativeHomeMode: "private",
      accountGeneration: "6d846290-0ad8-43b3-b761-208b4506d261",
      environment: [{ name: "TOKEN", value: "secret-canary", sensitive: true }],
      config: { binaryPath: "claude", homePath: "" },
    };
    const key = claudeCommandsConfigurationKeyFromEnvelope(entry);
    expect(resolveEnabledClaudeCommandsConfigurationKey(entry)).toBe(key);
    expect(
      resolveEnabledClaudeCommandsConfigurationKey({
        ...entry,
        displayName: "Renamed",
        accentColor: "#123456",
      }),
    ).toBe(key);
    expect(
      resolveEnabledClaudeCommandsConfigurationKey({ ...entry, debugStateSharing: true }),
    ).not.toBe(key);
    expect(
      resolveEnabledClaudeCommandsConfigurationKey({ ...entry, enabled: false }),
    ).toBeUndefined();
    expect(
      resolveEnabledClaudeCommandsConfigurationKey({
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { enabled: false },
      }),
    ).toBeUndefined();
    expect(
      resolveEnabledClaudeCommandsConfigurationKey({
        ...entry,
        driver: ProviderDriverKind.make("codex"),
      }),
    ).toBeUndefined();
    expect(resolveEnabledClaudeCommandsConfigurationKey(undefined)).toBeUndefined();
  });
});
