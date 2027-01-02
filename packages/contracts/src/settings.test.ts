import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";

import {
  DevicePreferencesPatch,
  DevicePreferencesSchema,
  MAX_INLINE_RENDER_PLUGIN_BYTES,
} from "./devicePreferences.ts";
import {
  AxiomSettings,
  ClientSettingsPatch,
  ClientSettingsSchema,
  CLAUDE_MAX_CONCURRENT_SUBAGENTS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  CODEX_MAX_CONCURRENT_SUBAGENTS,
  CodexSettings,
  ClaudeSettings,
  GrokSettings,
  DEFAULT_CLIENT_SETTINGS,
  MAX_BRAND_WORDMARK_PREFIX_LENGTH,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEYS,
  MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH,
  MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES,
  MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH,
  MAX_TASK_ATRIUM_ERROR_DISMISSALS,
  MAX_SIDEBAR_STAR_SPEED,
  MIN_SIDEBAR_STAR_SPEED,
  ServerSettingsPatch,
  ServerSettings,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);

describe("default AstreaAI account", () => {
  it("distinguishes automatic discovery from an explicit CLI name or path", () => {
    const decode = Schema.decodeSync(AxiomSettings);
    expect(decode({}).binaryPath).toBe("");
    expect(decode({ binaryPath: "   " }).binaryPath).toBe("");
    for (const binaryPath of ["astreaai", "astrea", "axiomcli", "/custom/bin/astreaai"]) {
      expect(decode({ binaryPath }).binaryPath).toBe(binaryPath);
    }
  });
  it.each([{}, { providerInstances: {} }])(
    "supplies the account for missing or empty saved instances",
    (input) => {
      const settings = Schema.decodeSync(ServerSettings)(input);
      expect(settings.providerInstances).toEqual({ axiom: { driver: "axiom", enabled: true } });
      expect(Object.hasOwn(settings.providers, "axiom")).toBe(false);
    },
  );

  it("preserves complete saved envelopes, custom accounts, and encoding", () => {
    const instances = {
      axiom: {
        driver: "axiom",
        enabled: false,
        displayName: "My account",
        config: { binaryPath: "custom-axiom" },
      },
      personal_axiom: {
        driver: "axiom",
        enabled: true,
        environment: [{ name: "FIXTURE", value: "value", sensitive: false }],
      },
    };
    const settings = Schema.decodeSync(ServerSettings)({ providerInstances: instances });
    expect(settings.providerInstances).toEqual(instances);
    expect(Schema.encodeSync(ServerSettings)(settings).providerInstances).toEqual(instances);
    expect(
      Schema.decodeSync(ServerSettings)({
        providerInstances: { axiom: { driver: "custom_driver", enabled: false } },
      }).providerInstances,
    ).toEqual({
      axiom: { driver: "custom_driver", enabled: false },
    });
  });
});
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const decodeGrokSettings = Schema.decodeSync(GrokSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("client settings", () => {
  it("keeps picker preferences device-only and leaves new providers off during upgrades", () => {
    const read = Schema.decodeUnknownSync(DevicePreferencesSchema);
    const patch = Schema.decodeUnknownSync(DevicePreferencesPatch);
    const previous = { celestialMode: true, geminiCelestialMode: true };
    expect(read(previous)).toMatchObject({ ...previous, claudePaperSun: false });
    const withClaude = { ...previous, claudePaperSun: true };
    expect(read(withClaude)).toMatchObject({ ...withClaude, grokEventHorizon: false });
    const owners = { ...withClaude, grokEventHorizon: true };
    expect(read(owners)).toMatchObject(owners);
    expect(patch(owners)).toEqual(owners);
    expect(() => patch({ claudePaperSun: "true" })).toThrow();
    expect(() => patch({ grokEventHorizon: "true" })).toThrow();
    expect(decodeClientSettingsPatch(owners)).toEqual({});
  });

  it("keeps plugin files and selection device-only and bounded", () => {
    const read = Schema.decodeUnknownSync(DevicePreferencesSchema);
    const patch = Schema.decodeUnknownSync(DevicePreferencesPatch);
    expect(read({ interfaceScalePercent: 115 })).toMatchObject({
      enabledRenderPlugins: [],
      installedRenderPlugins: [],
    });
    const selection = {
      enabledRenderPlugins: ["slime", "future-effect"],
      installedRenderPlugins: ['{"format":2}'],
    };
    expect(read(selection)).toMatchObject(selection);
    expect(patch(selection)).toEqual(selection);
    expect(decodeClientSettingsPatch(selection)).toEqual({});
    const atLimit = "é".repeat(MAX_INLINE_RENDER_PLUGIN_BYTES / 2);
    expect(patch({ installedRenderPlugins: [atLimit] }).installedRenderPlugins).toEqual([atLimit]);
    for (const invalid of [[{}], [atLimit + "a"], Array<string>(17).fill("{}")]) {
      expect(() => patch({ installedRenderPlugins: invalid })).toThrow();
    }
    for (const invalid of [
      ["../module"],
      ["https://example.org"],
      ["a".repeat(65)],
      Array<string>(65).fill("slime"),
    ]) {
      expect(() => patch({ enabledRenderPlugins: invalid })).toThrow();
    }
  });

  it("keeps hidden sidebar projects bounded and preserves exact keys", () => {
    expect(decodeClientSettings({}).hiddenSidebarProjectKeys).toEqual([]);
    // A path key with surrounding whitespace must survive unchanged.
    const keys = ["env:/work/app", "env:/work/trailing "];
    expect(decodeClientSettingsPatch({ hiddenSidebarProjectKeys: keys })).toEqual({
      hiddenSidebarProjectKeys: keys,
    });
    expect(
      decodeClientSettings({ hiddenSidebarProjectKeys: keys }).hiddenSidebarProjectKeys,
    ).toEqual(keys);
    expect(() => decodeClientSettingsPatch({ hiddenSidebarProjectKeys: [""] })).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        hiddenSidebarProjectKeys: ["x".repeat(MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH + 1)],
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        hiddenSidebarProjectKeys: Array.from(
          { length: MAX_HIDDEN_SIDEBAR_PROJECT_KEYS + 1 },
          (_, index) => `env:/p${index}`,
        ),
      }),
    ).toThrow();
  });

  it("exposes every client setting through ClientSettingsPatch", () => {
    // A settings key that exists in ClientSettingsSchema but not in
    // ClientSettingsPatch can never be saved: the update RPC decodes the patch
    // against ClientSettingsPatch and silently drops unknown keys, so the
    // toggle flips and snaps back. Keys updated through their own dedicated
    // flow rather than the generic patch RPC are allowlisted here.
    const NON_PATCHABLE_KEYS = new Set(["dismissedProviderUpdateNotificationKeys"]);
    const patchKeys = new Set(Object.keys(ClientSettingsPatch.fields));
    const missing = Object.keys(ClientSettingsSchema.fields).filter(
      (key) => !patchKeys.has(key) && !NON_PATCHABLE_KEYS.has(key),
    );
    expect(missing).toEqual([]);
  });

  it("defaults Task Atrium error dismissals and validates persisted occurrence identities", () => {
    expect(DEFAULT_CLIENT_SETTINGS.dismissedTaskAtriumErrors).toEqual([]);

    const dismissal = {
      environmentId: "environment-1",
      threadId: "thread-1",
      turnId: "turn-1",
      observedAt: "2026-08-25T04:00:00.000Z",
    };
    expect(decodeClientSettingsPatch({ dismissedTaskAtriumErrors: [dismissal] })).toEqual({
      dismissedTaskAtriumErrors: [dismissal],
    });
    expect(() =>
      decodeClientSettingsPatch({
        dismissedTaskAtriumErrors: [{ ...dismissal, environmentId: "" }],
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        dismissedTaskAtriumErrors: Array.from(
          { length: MAX_TASK_ATRIUM_ERROR_DISMISSALS + 1 },
          () => dismissal,
        ),
      }),
    ).toThrow();
  });

  it("bounds runtime branding settings", () => {
    expect(MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES).toBe(1_000_000);
    expect(MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH).toBe(96);
    expect(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH).toBeGreaterThanOrEqual(
      Math.ceil((MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES * 4) / 3) + 128,
    );

    expect(
      decodeClientSettingsPatch({
        brandWordmarkPrefix: "x".repeat(MAX_BRAND_WORDMARK_PREFIX_LENGTH),
        sidebarBrandImage: {
          id: "sha256-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp",
          url: "/api/branding/sidebar-image/sha256-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp",
          mimeType: "image/webp",
          width: 4096,
          height: 4096,
          sizeBytes: MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES,
        },
        sidebarBrandImageDataUrl: "x".repeat(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH),
        sidebarStarSpeed: MIN_SIDEBAR_STAR_SPEED,
      }),
    ).toEqual({
      brandWordmarkPrefix: "x".repeat(MAX_BRAND_WORDMARK_PREFIX_LENGTH),
      sidebarBrandImage: {
        id: "sha256-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp",
        url: "/api/branding/sidebar-image/sha256-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp",
        mimeType: "image/webp",
        width: 4096,
        height: 4096,
        sizeBytes: MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES,
      },
      sidebarBrandImageDataUrl: "x".repeat(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH),
      sidebarStarSpeed: MIN_SIDEBAR_STAR_SPEED,
    });

    expect(decodeClientSettingsPatch({ sidebarStarSpeed: MAX_SIDEBAR_STAR_SPEED })).toEqual({
      sidebarStarSpeed: MAX_SIDEBAR_STAR_SPEED,
    });
    expect(() =>
      decodeClientSettingsPatch({ sidebarStarSpeed: MIN_SIDEBAR_STAR_SPEED / 2 }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({ sidebarStarSpeed: MAX_SIDEBAR_STAR_SPEED * 2 }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        brandWordmarkPrefix: "x".repeat(MAX_BRAND_WORDMARK_PREFIX_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        sidebarBrandImageDataUrl: "x".repeat(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        sidebarBrandImage: {
          id: "brand.png",
          url: "/api/branding/sidebar-image/brand.png",
          mimeType: "image/png",
          width: 128,
          height: 160,
          sizeBytes: 1024,
        },
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        sidebarBrandImage: {
          id: "sha256-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.png",
          url: "/api/branding/sidebar-image/sha256-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.png",
          mimeType: "image/svg+xml",
          width: 128,
          height: 160,
          sizeBytes: 1024,
        },
      }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({
        sidebarBrandImage: {
          id: "sha256-dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.png",
          url: "/api/branding/sidebar-image/sha256-dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.png",
          mimeType: "image/png",
          width: 4097,
          height: 160,
          sizeBytes: 1024,
        },
      }),
    ).toThrow();
  });
});

describe("provider settings", () => {
  it("requires independent, explicit consent for Codex Computer Use", () => {
    expect(Schema.decodeSync(ServerSettings)({ mcpEnabled: true }).codexComputerUseEnabled).toBe(
      false,
    );
    for (const codexComputerUseEnabled of [true, false]) {
      expect(decodeServerSettingsPatch({ codexComputerUseEnabled })).toEqual({
        codexComputerUseEnabled,
      });
    }
    expect(() => decodeServerSettingsPatch({ codexComputerUseEnabled: "true" })).toThrow();
  });

  it("requires explicit Boolean consent for unsandboxed Grok qualification and accepts revocation", () => {
    expect(decodeGrokSettings({}).allowUnsandboxedProbe).toBeUndefined();
    for (const allowUnsandboxedProbe of [true, false]) {
      expect(decodeGrokSettings({ allowUnsandboxedProbe }).allowUnsandboxedProbe).toBe(
        allowUnsandboxedProbe,
      );
      expect(decodeServerSettingsPatch({ providers: { grok: { allowUnsandboxedProbe } } })).toEqual(
        { providers: { grok: { allowUnsandboxedProbe } } },
      );
    }
    for (const allowUnsandboxedProbe of ["true", 1, null]) {
      expect(() => Schema.decodeUnknownSync(GrokSettings)({ allowUnsandboxedProbe })).toThrow();
      expect(() =>
        decodeServerSettingsPatch({ providers: { grok: { allowUnsandboxedProbe } } }),
      ).toThrow();
    }
  });

  it("accepts bundled and managed provider runtime sources in server settings patches", () => {
    expect(
      decodeServerSettingsPatch({
        providers: {
          codex: { runtimeSource: "bundled" },
          claudeAgent: { runtimeSource: "managed" },
          opencode: { runtimeSource: "managed" },
        },
      }),
    ).toEqual({
      providers: {
        codex: { runtimeSource: "bundled" },
        claudeAgent: { runtimeSource: "managed" },
        opencode: { runtimeSource: "managed" },
      },
    });

    expect(() =>
      decodeServerSettingsPatch({
        providers: {
          codex: { runtimeSource: "global" },
        },
      }),
    ).toThrow();
  });

  it("enforces numeric boundaries and inherited defaults for Codex and Claude limits", () => {
    expect(decodeCodexSettings({}).maxConcurrentSubagents).toBeUndefined();
    expect(decodeCodexSettings({}).autoCompactTokenLimit).toBeUndefined();
    expect(decodeClaudeSettings({}).maxConcurrentSubagents).toBeUndefined();
    expect(Object.hasOwn(decodeClaudeSettings({}), "maxOutputTokens")).toBe(false);

    for (const maxConcurrentSubagents of [1, CODEX_MAX_CONCURRENT_SUBAGENTS]) {
      expect(decodeCodexSettings({ maxConcurrentSubagents }).maxConcurrentSubagents).toBe(
        maxConcurrentSubagents,
      );
    }
    expect(
      decodeServerSettingsPatch({ providers: { codex: { maxConcurrentSubagents: 12 } } }),
    ).toEqual({ providers: { codex: { maxConcurrentSubagents: 12 } } });
    for (const bad of [0, -1, 1.5, CODEX_MAX_CONCURRENT_SUBAGENTS + 1, Number.NaN]) {
      expect(() => decodeCodexSettings({ maxConcurrentSubagents: bad })).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        providers: { codex: { maxConcurrentSubagents: CODEX_MAX_CONCURRENT_SUBAGENTS + 1 } },
      }),
    ).toThrow();

    for (const maxOutputTokens of [1, CLAUDE_MAX_OUTPUT_TOKENS]) {
      expect(decodeClaudeSettings({ maxOutputTokens }).maxOutputTokens).toBe(maxOutputTokens);
      expect(
        decodeServerSettingsPatch({ providers: { claudeAgent: { maxOutputTokens } } }),
      ).toEqual({ providers: { claudeAgent: { maxOutputTokens } } });
    }
    for (const bad of [
      0,
      -1,
      1.5,
      CLAUDE_MAX_OUTPUT_TOKENS + 1,
      Number.MAX_SAFE_INTEGER + 1,
      "64000",
      null,
    ]) {
      expect(() => decodeClaudeSettings({ maxOutputTokens: bad })).toThrow();
      expect(() =>
        decodeServerSettingsPatch({ providers: { claudeAgent: { maxOutputTokens: bad } } }),
      ).toThrow();
    }

    for (const maxConcurrentSubagents of [1, CLAUDE_MAX_CONCURRENT_SUBAGENTS]) {
      expect(decodeClaudeSettings({ maxConcurrentSubagents }).maxConcurrentSubagents).toBe(
        maxConcurrentSubagents,
      );
    }
    for (const bad of [0, 1.5, CLAUDE_MAX_CONCURRENT_SUBAGENTS + 1, "20", null]) {
      expect(() => decodeClaudeSettings({ maxConcurrentSubagents: bad })).toThrow();
      expect(() =>
        decodeServerSettingsPatch({ providers: { claudeAgent: { maxConcurrentSubagents: bad } } }),
      ).toThrow();
    }

    expect(decodeCodexSettings({ autoCompactTokenLimit: 150_000 }).autoCompactTokenLimit).toBe(
      150_000,
    );
    expect(
      decodeServerSettingsPatch({ providers: { codex: { autoCompactTokenLimit: 150_000 } } }),
    ).toEqual({ providers: { codex: { autoCompactTokenLimit: 150_000 } } });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => decodeCodexSettings({ autoCompactTokenLimit: bad })).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({ providers: { codex: { autoCompactTokenLimit: 0 } } }),
    ).toThrow();
  });
});
