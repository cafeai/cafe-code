import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { describe, expect, it } from "vitest";
import { getSettingsPageReset } from "./settingsReset";
const changed = {
  ...DEFAULT_UNIFIED_SETTINGS,
  ambianceOpacity: 0.55,
  ambianceAtriumEnabled: true,
  ambianceAtriumColor: "#abcdef",
  powerSaveBlockerMode: "always" as const,
  chatCopyFormat: "plainText" as const,
  addProjectBaseDirectory: "~/work",
  mcpEnabled: false,
};
describe("page-owned settings reset", () => {
  it("includes only the opted-in celestial picker in an Appearance reset", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, geminiCelestialMode: true };
    expect(getSettingsPageReset("/settings/appearance", settings, { desktop: true })).toEqual({
      patch: { geminiCelestialMode: false },
      labels: ["Twin Suns for Gemini"],
    });
  });
  it("keeps Claude's Paper Sun reset scoped to Appearance", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, claudePaperSun: true };
    expect(getSettingsPageReset("/settings/appearance", settings, { desktop: true })).toEqual({
      patch: { claudePaperSun: false },
      labels: ["Paper Sun for Claude"],
    });
    expect(
      getSettingsPageReset("/settings/chat-threads", settings, { desktop: true }).patch,
    ).toEqual({});
  });
  it("includes Event Horizon only in an Appearance reset", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, grokEventHorizon: true };
    expect(getSettingsPageReset("/settings/appearance", settings, { desktop: false })).toEqual({
      patch: { grokEventHorizon: false },
      labels: ["Event Horizon for Grok Build"],
    });
    expect(getSettingsPageReset("/settings/general", settings, { desktop: false }).patch).toEqual(
      {},
    );
  });
  it("turns off visual plugins only on Plugins reset", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, enabledRenderPlugins: ["slime"] };
    expect(getSettingsPageReset("/settings/plugins", settings, { desktop: false })).toEqual({
      patch: { enabledRenderPlugins: [] },
      labels: ["Enabled plugins"],
    });
    expect(getSettingsPageReset("/settings/appearance", settings, { desktop: true }).patch).toEqual(
      {},
    );
    expect(getSettingsPageReset("/settings/general", settings, { desktop: true }).patch).toEqual(
      {},
    );
  });
  it("resets closed-lid work only when the native macOS capability is present", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, keepAwakeWithLidClosed: true };
    expect(getSettingsPageReset("/settings/general", settings, { desktop: true }).patch).toEqual(
      {},
    );
    expect(
      getSettingsPageReset("/settings/general", settings, { desktop: true, macKeepAwake: true })
        .patch,
    ).toEqual({ keepAwakeWithLidClosed: false });
  });
  it("resets the Dev badge preference only when the Dev badge is available", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, showSidebarDevBadge: false };
    expect(getSettingsPageReset("/settings/appearance", settings, { desktop: true }).patch).toEqual(
      {},
    );
    expect(
      getSettingsPageReset("/settings/appearance", settings, { desktop: true, devBadge: true }),
    ).toEqual({
      patch: { showSidebarDevBadge: true },
      labels: ["Dev badge"],
    });
    expect(
      getSettingsPageReset("/settings/general", settings, { desktop: true, devBadge: true }).patch,
    ).toEqual({});
  });
  it("resets every visual control without resetting the Atrium feature or other pages", () => {
    // Retired color pickers no longer apply, so their saved values are not
    // offered for reset; the hidden star speed resets with the stars.
    expect(getSettingsPageReset("/settings/appearance", changed, { desktop: true }).patch).toEqual({
      ambianceOpacity: DEFAULT_UNIFIED_SETTINGS.ambianceOpacity,
    });
    expect(
      getSettingsPageReset(
        "/settings/appearance",
        { ...DEFAULT_UNIFIED_SETTINGS, sidebarStarSpeed: 2 },
        { desktop: true },
      ),
    ).toEqual({
      patch: { sidebarStarSpeed: DEFAULT_UNIFIED_SETTINGS.sidebarStarSpeed },
      labels: ["Sidebar stars"],
    });
  });
  it("restores sidebar-only subagents on Chats reset without changing ordinary chat clicks", () => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, subagentTabBehavior: "open" as const };
    expect(getSettingsPageReset("/settings/chat-threads", settings, { desktop: true })).toEqual({
      patch: { subagentTabBehavior: "sidebar" },
      labels: ["Subagent tab behavior"],
    });
  });
  it("includes Desk, the Atrium button and copy preference in Chats", () => {
    expect(
      getSettingsPageReset("/settings/chat-threads", changed, { desktop: true }).patch,
    ).toEqual({ ambianceAtriumEnabled: false, chatCopyFormat: "markdown" });
    expect(
      getSettingsPageReset(
        "/settings/chat-threads",
        { ...DEFAULT_UNIFIED_SETTINGS, deskEnabled: !DEFAULT_UNIFIED_SETTINGS.deskEnabled },
        { desktop: true },
      ).patch,
    ).toEqual({ deskEnabled: DEFAULT_UNIFIED_SETTINGS.deskEnabled });
    expect(
      getSettingsPageReset(
        "/settings/appearance",
        { ...DEFAULT_UNIFIED_SETTINGS, deskEnabled: !DEFAULT_UNIFIED_SETTINGS.deskEnabled },
        { desktop: true },
      ).patch,
    ).toEqual({});
  });
  it("resets General project defaults and keeps desktop-only preferences out of web resets", () => {
    expect(getSettingsPageReset("/settings/general", changed, { desktop: false }).patch).toEqual({
      addProjectBaseDirectory: "",
    });
    expect(getSettingsPageReset("/settings/general", changed, { desktop: true }).patch).toEqual({
      addProjectBaseDirectory: "",
      powerSaveBlockerMode: "off",
    });
  });
  it("has no implicit global reset and renders labels in the requested locale", () => {
    expect(getSettingsPageReset("/settings/diagnostics", changed, { desktop: true }).patch).toEqual(
      {},
    );
    expect(
      getSettingsPageReset("/settings/general", changed, { desktop: true }, "ja").labels,
    ).toContain("プロジェクトフォルダー");
    expect(
      getSettingsPageReset("/settings/general", DEFAULT_UNIFIED_SETTINGS, { desktop: true }).labels,
    ).toEqual([]);
  });
});
