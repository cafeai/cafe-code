import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";

import {
  DevicePreferencesPatch,
  DevicePreferencesSchema,
  extractDevicePreferences,
  MAX_INLINE_RENDER_PLUGIN_BYTES,
} from "./devicePreferences.ts";
import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  CLAUDE_MAX_CONCURRENT_SUBAGENTS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  CODEX_MAX_CONCURRENT_SUBAGENTS,
  CodexSettings,
  ClaudeSettings,
  GrokSettings,
  DEFAULT_AMBIANCE_COLOR,
  DEFAULT_AMBIANCE_EFFECT,
  DEFAULT_AMBIANCE_ENABLED,
  DEFAULT_AMBIANCE_INTENSITY,
  DEFAULT_AMBIANCE_REACT_MODE,
  DEFAULT_AMBIANCE_SURFACE_COMPOSER,
  DEFAULT_AMBIANCE_SURFACE_SIDEBAR,
  DEFAULT_AMBIANCE_SURFACE_THREAD,
  DEFAULT_APP_ACCENT_COLOR,
  DEFAULT_BRAND_WORDMARK_PREFIX,
  DEFAULT_CHAT_COPY_FORMAT,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS,
  DEFAULT_INTERFACE_SCALE_PERCENT,
  DEFAULT_POWER_SAVE_BLOCKER_MODE,
  DEFAULT_SHOW_SIDEBAR_ATTRIBUTION,
  DEFAULT_SHOW_SIDEBAR_DEV_BADGE,
  DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL,
  DEFAULT_SIDEBAR_BRAND_IMAGE,
  DEFAULT_SIDEBAR_STAR_SPEED,
  DEFAULT_SHOW_SIDEBAR_MASCOT,
  DEFAULT_SHOW_SIDEBAR_SEARCH,
  DEFAULT_THEME_ACCENT_COLOR,
  MAX_BRAND_WORDMARK_PREFIX_LENGTH,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH,
  MAX_HIDDEN_SIDEBAR_PROJECT_KEYS,
  MAX_INTERFACE_SCALE_PERCENT,
  MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH,
  MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES,
  MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH,
  MAX_AMBIANCE_INTENSITY,
  MAX_SIDEBAR_STAR_SPEED,
  MAX_TASK_ATRIUM_ERROR_DISMISSALS,
  MIN_AMBIANCE_INTENSITY,
  MIN_INTERFACE_SCALE_PERCENT,
  MIN_SIDEBAR_STAR_SPEED,
  ServerSettingsPatch,
  ServerSettings,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);
const decodeDevicePreferences = Schema.decodeSync(DevicePreferencesSchema);
const decodeDevicePreferencesPatch = Schema.decodeSync(DevicePreferencesPatch);

describe("default Axiom account", () => {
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

  it("preserves explicit language choices and defaults legacy documents to system", () => {
    expect(DEFAULT_CLIENT_SETTINGS.languagePreference).toBe("system");
    expect(decodeClientSettings({}).languagePreference).toBe("system");
    for (const languagePreference of ["system", "en", "ja", "ko"] as const) {
      const settings = decodeClientSettings({ languagePreference });
      expect(settings.languagePreference).toBe(languagePreference);
      expect(decodeClientSettings(JSON.parse(JSON.stringify(settings))).languagePreference).toBe(
        languagePreference,
      );
      expect(decodeClientSettingsPatch({ languagePreference })).toEqual({ languagePreference });
    }
    for (const languagePreference of ["fr", "ja-JP", "", "__proto__", null, 1]) {
      expect(() => decodeClientSettingsPatch({ languagePreference })).toThrow();
    }
  });
  it("defaults chat clicks to preview and accepts only preview or open", () => {
    expect(decodeClientSettings({}).chatClickBehavior).toBe("preview");
    expect(DEFAULT_CLIENT_SETTINGS.chatClickBehavior).toBe("preview");
    for (const chatClickBehavior of ["preview", "open"] as const) {
      expect(decodeClientSettingsPatch({ chatClickBehavior })).toEqual({ chatClickBehavior });
      expect(decodeClientSettings({ chatClickBehavior }).chatClickBehavior).toBe(chatClickBehavior);
    }
    expect(() => decodeClientSettingsPatch({ chatClickBehavior: "closed" })).toThrow();
  });
  it("shows Desk tabs by default and accepts only booleans", () => {
    expect(decodeClientSettings({}).showDeskTabs).toBe(true);
    expect(DEFAULT_CLIENT_SETTINGS.showDeskTabs).toBe(true);
    for (const showDeskTabs of [true, false]) {
      expect(decodeClientSettingsPatch({ showDeskTabs })).toEqual({ showDeskTabs });
      expect(decodeClientSettings({ showDeskTabs }).showDeskTabs).toBe(showDeskTabs);
    }
    expect(() => decodeClientSettingsPatch({ showDeskTabs: "hidden" })).toThrow();
  });
  it("enables Desk by default and accepts only booleans", () => {
    expect(decodeClientSettings({}).deskEnabled).toBe(true);
    expect(DEFAULT_CLIENT_SETTINGS.deskEnabled).toBe(true);
    for (const deskEnabled of [true, false]) {
      expect(decodeClientSettingsPatch({ deskEnabled })).toEqual({ deskEnabled });
      expect(decodeClientSettings({ deskEnabled }).deskEnabled).toBe(deskEnabled);
    }
    expect(() => decodeClientSettingsPatch({ deskEnabled: "off" })).toThrow();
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

  it("keeps input notifications opt-in and independent of completion notifications", () => {
    expect(decodeClientSettings({ notificationsEnabled: true }).userInputNotificationsEnabled).toBe(
      false,
    );
    expect(decodeClientSettings({ userInputNotificationsEnabled: true }).notificationsEnabled).toBe(
      false,
    );
    expect(decodeClientSettingsPatch({ userInputNotificationsEnabled: true })).toEqual({
      userInputNotificationsEnabled: true,
    });
    expect(() => decodeClientSettingsPatch({ userInputNotificationsEnabled: "true" })).toThrow();
  });

  it("defaults power-save blocking to off", () => {
    expect(DEFAULT_CLIENT_SETTINGS.powerSaveBlockerMode).toBe(DEFAULT_POWER_SAVE_BLOCKER_MODE);
    expect(decodeClientSettings({}).powerSaveBlockerMode).toBe("off");
  });
  it("keeps closed-lid work opt-in and accepts only boolean preference patches", () => {
    expect(DEFAULT_CLIENT_SETTINGS.keepAwakeWithLidClosed).toBe(false);
    expect(decodeClientSettings({}).keepAwakeWithLidClosed).toBe(false);
    expect(decodeClientSettingsPatch({ keepAwakeWithLidClosed: true })).toEqual({
      keepAwakeWithLidClosed: true,
    });
    expect(() => decodeClientSettingsPatch({ keepAwakeWithLidClosed: "true" })).toThrow();
  });

  it("defaults chat selection copy to Markdown", () => {
    expect(DEFAULT_CLIENT_SETTINGS.chatCopyFormat).toBe(DEFAULT_CHAT_COPY_FORMAT);
    expect(decodeClientSettings({}).chatCopyFormat).toBe("markdown");
  });

  it("accepts only supported chat copy formats in patches", () => {
    expect(decodeClientSettingsPatch({ chatCopyFormat: "plainText" })).toEqual({
      chatCopyFormat: "plainText",
    });
    expect(() => decodeClientSettingsPatch({ chatCopyFormat: "html" })).toThrow();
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

  it("defaults appearance preferences", () => {
    expect(DEFAULT_CLIENT_SETTINGS.interfaceScalePercent).toBe(DEFAULT_INTERFACE_SCALE_PERCENT);
    expect(DEFAULT_CLIENT_SETTINGS.continueBackgroundAnimations).toBe(
      DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS,
    );
    expect(DEFAULT_CLIENT_SETTINGS.showSidebarSearch).toBe(DEFAULT_SHOW_SIDEBAR_SEARCH);
    expect(DEFAULT_CLIENT_SETTINGS.showSidebarDevBadge).toBe(DEFAULT_SHOW_SIDEBAR_DEV_BADGE);
    expect(DEFAULT_CLIENT_SETTINGS.showSidebarMascot).toBe(DEFAULT_SHOW_SIDEBAR_MASCOT);
    expect(DEFAULT_CLIENT_SETTINGS.showSidebarAttribution).toBe(DEFAULT_SHOW_SIDEBAR_ATTRIBUTION);
    expect(DEFAULT_CLIENT_SETTINGS.brandWordmarkPrefix).toBe(DEFAULT_BRAND_WORDMARK_PREFIX);
    expect(DEFAULT_CLIENT_SETTINGS.sidebarBrandImage).toBe(DEFAULT_SIDEBAR_BRAND_IMAGE);
    expect(DEFAULT_CLIENT_SETTINGS.sidebarBrandImageDataUrl).toBe(
      DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL,
    );
    expect(DEFAULT_CLIENT_SETTINGS.sidebarStarSpeed).toBe(DEFAULT_SIDEBAR_STAR_SPEED);
    expect(DEFAULT_CLIENT_SETTINGS.sidebarStarMotion).toBe("plugged-in");
    expect(decodeClientSettings({ sidebarStarMotion: "still" }).sidebarStarMotion).toBe("still");
    expect(() => decodeClientSettings({ sidebarStarMotion: "sometimes" } as never)).toThrow();
    expect(DEFAULT_CLIENT_SETTINGS.themeAccentColor).toBe(DEFAULT_THEME_ACCENT_COLOR);
    expect(DEFAULT_CLIENT_SETTINGS.appAccentColor).toBe(DEFAULT_APP_ACCENT_COLOR);
    expect(decodeClientSettings({}).continueBackgroundAnimations).toBe(false);
    expect(decodeClientSettings({}).interfaceScalePercent).toBe(100);
    expect(decodeClientSettings({}).showSidebarSearch).toBe(true);
    expect(decodeClientSettings({}).showSidebarDevBadge).toBe(true);
    expect(decodeDevicePreferences({}).showSidebarDevBadge).toBe(true);
    expect(decodeDevicePreferencesPatch({ showSidebarDevBadge: false })).toEqual({
      showSidebarDevBadge: false,
    });
    expect(
      extractDevicePreferences(decodeClientSettings({ showSidebarDevBadge: false }))
        .showSidebarDevBadge,
    ).toBe(false);
    expect(decodeClientSettings({}).showSidebarMascot).toBe(false);
    expect(decodeClientSettings({ showSidebarMascot: true }).showSidebarMascot).toBe(true);
    expect(decodeClientSettings({}).showSidebarAttribution).toBe(true);
    expect(decodeClientSettings({}).brandWordmarkPrefix).toBe("Cafe");
    expect(decodeClientSettings({}).sidebarBrandImage).toBeNull();
    expect(decodeClientSettings({}).sidebarBrandImageDataUrl).toBe("");
    expect(decodeClientSettings({}).sidebarStarSpeed).toBe(1);
    expect(decodeClientSettings({}).themeAccentColor).toBe("");
    expect(decodeClientSettings({}).appAccentColor).toBe("");
  });

  it("bounds interface scale patches", () => {
    expect(
      decodeClientSettingsPatch({ interfaceScalePercent: MIN_INTERFACE_SCALE_PERCENT }),
    ).toEqual({ interfaceScalePercent: MIN_INTERFACE_SCALE_PERCENT });
    expect(
      decodeClientSettingsPatch({ interfaceScalePercent: MAX_INTERFACE_SCALE_PERCENT }),
    ).toEqual({ interfaceScalePercent: MAX_INTERFACE_SCALE_PERCENT });
    expect(() =>
      decodeClientSettingsPatch({ interfaceScalePercent: MIN_INTERFACE_SCALE_PERCENT - 1 }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({ interfaceScalePercent: MAX_INTERFACE_SCALE_PERCENT + 1 }),
    ).toThrow();
    expect(() => decodeClientSettingsPatch({ interfaceScalePercent: 100.5 })).toThrow();
  });

  it("defaults ambiance to off with rain, live reaction, and accent-following color", () => {
    expect(DEFAULT_CLIENT_SETTINGS.ambianceEnabled).toBe(DEFAULT_AMBIANCE_ENABLED);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceEffect).toBe(DEFAULT_AMBIANCE_EFFECT);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceIntensity).toBe(DEFAULT_AMBIANCE_INTENSITY);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceReactMode).toBe(DEFAULT_AMBIANCE_REACT_MODE);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceSurfaceSidebar).toBe(DEFAULT_AMBIANCE_SURFACE_SIDEBAR);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceSurfaceThread).toBe(DEFAULT_AMBIANCE_SURFACE_THREAD);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceSurfaceComposer).toBe(DEFAULT_AMBIANCE_SURFACE_COMPOSER);
    expect(DEFAULT_CLIENT_SETTINGS.ambianceColor).toBe(DEFAULT_AMBIANCE_COLOR);
    expect(decodeClientSettings({}).ambianceEnabled).toBe(false);
    expect(decodeClientSettings({}).ambianceEffect).toBe("rain");
    expect(decodeClientSettings({}).ambianceIntensity).toBe(0.55);
    expect(decodeClientSettings({}).ambianceReactMode).toBe("live");
    expect(decodeClientSettings({}).ambianceColor).toBe("");
  });

  it("bounds ambiance patches to supported effects, modes, and intensity range", () => {
    expect(
      decodeClientSettingsPatch({
        ambianceEnabled: true,
        ambianceEffect: "snow",
        ambianceIntensity: MAX_AMBIANCE_INTENSITY,
        ambianceReactMode: "session",
        ambianceSurfaceSidebar: false,
        ambianceSurfaceThread: false,
        ambianceSurfaceComposer: false,
        ambianceColor: "  #48cfff  ",
      }),
    ).toEqual({
      ambianceEnabled: true,
      ambianceEffect: "snow",
      ambianceIntensity: MAX_AMBIANCE_INTENSITY,
      ambianceReactMode: "session",
      ambianceSurfaceSidebar: false,
      ambianceSurfaceThread: false,
      ambianceSurfaceComposer: false,
      ambianceColor: "#48cfff",
    });
    expect(decodeClientSettingsPatch({ ambianceIntensity: MIN_AMBIANCE_INTENSITY })).toEqual({
      ambianceIntensity: MIN_AMBIANCE_INTENSITY,
    });
    expect(() => decodeClientSettingsPatch({ ambianceEffect: "hail" })).toThrow();
    expect(() => decodeClientSettingsPatch({ ambianceReactMode: "sometimes" })).toThrow();
    expect(() =>
      decodeClientSettingsPatch({ ambianceIntensity: MAX_AMBIANCE_INTENSITY + 0.5 }),
    ).toThrow();
    expect(() =>
      decodeClientSettingsPatch({ ambianceIntensity: MIN_AMBIANCE_INTENSITY - 0.5 }),
    ).toThrow();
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

  it("accepts only supported power-save blocker modes in patches", () => {
    expect(decodeClientSettingsPatch({ powerSaveBlockerMode: "during-chats" })).toEqual({
      powerSaveBlockerMode: "during-chats",
    });
    expect(() => decodeClientSettingsPatch({ powerSaveBlockerMode: "caffeinate" })).toThrow();
  });

  it("trims appearance color patches", () => {
    expect(
      decodeClientSettingsPatch({
        continueBackgroundAnimations: true,
        showSidebarSearch: false,
        showSidebarDevBadge: false,
        showSidebarMascot: false,
        showSidebarAttribution: false,
        brandWordmarkPrefix: "  Acme  ",
        sidebarBrandImage: {
          id: "sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
          url: "/api/branding/sidebar-image/sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
          mimeType: "image/png",
          width: 128,
          height: 160,
          sizeBytes: 12345,
        },
        sidebarBrandImageDataUrl: "  data:image/png;base64,abc123  ",
        sidebarStarSpeed: 1.5,
        themeAccentColor: "  #16a34a  ",
        appAccentColor: "  #dc2626  ",
      }),
    ).toEqual({
      continueBackgroundAnimations: true,
      showSidebarSearch: false,
      showSidebarDevBadge: false,
      showSidebarMascot: false,
      showSidebarAttribution: false,
      brandWordmarkPrefix: "Acme",
      sidebarBrandImage: {
        id: "sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
        url: "/api/branding/sidebar-image/sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
        mimeType: "image/png",
        width: 128,
        height: 160,
        sizeBytes: 12345,
      },
      sidebarBrandImageDataUrl: "data:image/png;base64,abc123",
      sidebarStarSpeed: 1.5,
      themeAccentColor: "#16a34a",
      appAccentColor: "#dc2626",
    });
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

  it("decodes legacy data URL settings alongside compact branding metadata", () => {
    expect(
      decodeClientSettings({
        sidebarBrandImageDataUrl: "data:image/png;base64,abc123",
      }).sidebarBrandImageDataUrl,
    ).toBe("data:image/png;base64,abc123");

    expect(
      decodeClientSettings({
        sidebarBrandImage: {
          id: "sha256-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.jpg",
          url: "/api/branding/sidebar-image/sha256-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.jpg",
          mimeType: "image/jpeg",
          width: 320,
          height: 400,
          sizeBytes: 2048,
        },
      }).sidebarBrandImageDataUrl,
    ).toBe("");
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

  it("decodes Grok defaults and its legacy settings patch", () => {
    expect(decodeGrokSettings({})).toEqual({
      enabled: true,
      binaryPath: "grok",
      homePath: "",
      customModels: [],
    });
    expect(
      decodeServerSettingsPatch({
        providers: { grok: { binaryPath: "/opt/grok", homePath: "/srv/grok-home" } },
      }),
    ).toEqual({
      providers: { grok: { binaryPath: "/opt/grok", homePath: "/srv/grok-home" } },
    });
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

  it("defaults Codex and Claude provider runtime source to system", () => {
    expect(decodeCodexSettings({}).runtimeSource).toBe("system");
    expect(decodeClaudeSettings({}).runtimeSource).toBe("system");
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

  it("leaves the Codex concurrent subagent limit unset for provider resolution", () => {
    expect(decodeCodexSettings({}).maxConcurrentSubagents).toBeUndefined();
  });

  it.each([1, 6, CODEX_MAX_CONCURRENT_SUBAGENTS])(
    "decodes a valid Codex concurrent subagent limit of %i",
    (maxConcurrentSubagents) => {
      expect(decodeCodexSettings({ maxConcurrentSubagents }).maxConcurrentSubagents).toBe(
        maxConcurrentSubagents,
      );
    },
  );

  it.each([0, -1, 1.5, CODEX_MAX_CONCURRENT_SUBAGENTS + 1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects an invalid Codex concurrent subagent limit of %s",
    (maxConcurrentSubagents) => {
      expect(() => decodeCodexSettings({ maxConcurrentSubagents })).toThrow();
    },
  );

  it("saves the Codex concurrent subagent limit through legacy settings patches", () => {
    expect(
      decodeServerSettingsPatch({
        providers: {
          codex: { maxConcurrentSubagents: 12 },
        },
      }),
    ).toEqual({
      providers: {
        codex: { maxConcurrentSubagents: 12 },
      },
    });

    expect(() =>
      decodeServerSettingsPatch({
        providers: {
          codex: { maxConcurrentSubagents: CODEX_MAX_CONCURRENT_SUBAGENTS + 1 },
        },
      }),
    ).toThrow();
  });

  it("leaves the Codex auto-compact limit unset for upstream resolution", () => {
    expect(decodeCodexSettings({}).autoCompactTokenLimit).toBeUndefined();
  });

  it("leaves the Claude Agent-tool limit unset for inherited provider resolution", () => {
    expect(decodeClaudeSettings({}).maxConcurrentSubagents).toBeUndefined();
  });

  it("leaves the Claude response cap unset for inherited model resolution", () => {
    expect(Object.hasOwn(decodeClaudeSettings({}), "maxOutputTokens")).toBe(false);
    expect(decodeServerSettingsPatch({ providers: { claudeAgent: {} } })).toEqual({
      providers: { claudeAgent: {} },
    });
  });

  it.each([1, 32_000, 64_000, CLAUDE_MAX_OUTPUT_TOKENS])(
    "decodes explicit Claude response budget %i at full and legacy-patch boundaries",
    (maxOutputTokens) => {
      expect(decodeClaudeSettings({ maxOutputTokens }).maxOutputTokens).toBe(maxOutputTokens);
      expect(
        Schema.decodeUnknownSync(ServerSettings)({
          providers: { claudeAgent: { maxOutputTokens } },
        }).providers.claudeAgent.maxOutputTokens,
      ).toBe(maxOutputTokens);
      expect(
        decodeServerSettingsPatch({ providers: { claudeAgent: { maxOutputTokens } } }),
      ).toEqual({ providers: { claudeAgent: { maxOutputTokens } } });
    },
  );

  it.each([
    0,
    -1,
    1.5,
    CLAUDE_MAX_OUTPUT_TOKENS + 1,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "64000",
    "64_000",
    "1; ignored",
    null,
  ])("rejects malformed explicit Claude response budget %s", (maxOutputTokens) => {
    expect(() => decodeClaudeSettings({ maxOutputTokens })).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(ServerSettings)({ providers: { claudeAgent: { maxOutputTokens } } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ providers: { claudeAgent: { maxOutputTokens } } }),
    ).toThrow();
  });

  it.each([1, 20, CLAUDE_MAX_CONCURRENT_SUBAGENTS])(
    "decodes a valid Claude Agent-tool concurrency limit of %i",
    (maxConcurrentSubagents) => {
      expect(decodeClaudeSettings({ maxConcurrentSubagents }).maxConcurrentSubagents).toBe(
        maxConcurrentSubagents,
      );
      expect(
        decodeServerSettingsPatch({ providers: { claudeAgent: { maxConcurrentSubagents } } }),
      ).toEqual({ providers: { claudeAgent: { maxConcurrentSubagents } } });
    },
  );

  it.each([
    0,
    -1,
    1.5,
    CLAUDE_MAX_CONCURRENT_SUBAGENTS + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "20",
    null,
  ])("rejects an invalid Claude Agent-tool concurrency limit of %s", (maxConcurrentSubagents) => {
    expect(() => decodeClaudeSettings({ maxConcurrentSubagents })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ providers: { claudeAgent: { maxConcurrentSubagents } } }),
    ).toThrow();
  });

  it("decodes a configured Codex auto-compact token limit", () => {
    expect(decodeCodexSettings({ autoCompactTokenLimit: 150_000 }).autoCompactTokenLimit).toBe(
      150_000,
    );
  });

  it("rejects non-positive or non-integer Codex auto-compact token limits", () => {
    expect(() => decodeCodexSettings({ autoCompactTokenLimit: 0 })).toThrow();
    expect(() => decodeCodexSettings({ autoCompactTokenLimit: -1 })).toThrow();
    expect(() => decodeCodexSettings({ autoCompactTokenLimit: 1.5 })).toThrow();
    expect(() => decodeCodexSettings({ autoCompactTokenLimit: Number.NaN })).toThrow();
    expect(() =>
      decodeCodexSettings({ autoCompactTokenLimit: Number.POSITIVE_INFINITY }),
    ).toThrow();
  });

  it("saves the Codex auto-compact token limit through legacy and per-instance patches", () => {
    expect(
      decodeServerSettingsPatch({
        providers: {
          codex: { autoCompactTokenLimit: 150_000 },
        },
      }),
    ).toEqual({
      providers: {
        codex: { autoCompactTokenLimit: 150_000 },
      },
    });

    expect(() =>
      decodeServerSettingsPatch({
        providers: {
          codex: { autoCompactTokenLimit: 0 },
        },
      }),
    ).toThrow();
  });
});
