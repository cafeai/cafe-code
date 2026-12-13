import { describe, expect, it } from "vitest";

import {
  isSettingsNavItemActive,
  SETTINGS_FOOTER_ITEMS,
  SETTINGS_NAV_GROUPS,
  SETTINGS_USAGE_ITEM,
} from "./SettingsSidebarNav";

describe("SettingsSidebarNav", () => {
  it("groups pages by what they configure and keeps legacy destinations active", () => {
    expect(SETTINGS_NAV_GROUPS.map((group) => group.label)).toEqual(["App", "Agents", "Access"]);
    const items = SETTINGS_NAV_GROUPS.flatMap((group) => group.items);
    expect(items.map((item) => item.label)).toEqual([
      "General",
      "Appearance",
      "Plugins",
      "Chats & tabs",
      "Chat history",
      "Notifications",
      "Keyboard",
      "Agents",
      "MCP servers",
      "Voice",
      "Git",
      "Remote access",
    ]);
    const general = items.find((item) => item.to === "/settings/general")!;
    expect(isSettingsNavItemActive(general, "/settings/files")).toBe(true);
    expect(isSettingsNavItemActive(general, "/settings/system")).toBe(true);
    const appearance = items.find((item) => item.to === "/settings/appearance")!;
    expect(isSettingsNavItemActive(appearance, "/settings/ambiance")).toBe(true);
    expect(items.find((item) => item.label === "Plugins")?.to).toBe("/settings/plugins");
    expect(isSettingsNavItemActive(appearance, "/settings/plugins")).toBe(false);
    // Archive and Trash are two tabs of one Chat history page.
    const history = items.find((item) => item.to === "/settings/archived")!;
    expect(isSettingsNavItemActive(history, "/settings/recently-deleted")).toBe(true);
  });

  it("highlights Agents for account detail pages and MCP servers for /settings/mcp", () => {
    const items = SETTINGS_NAV_GROUPS.flatMap((group) => group.items);
    const agents = items.find((item) => item.to === "/settings/providers")!;
    const mcp = items.find((item) => item.to === "/settings/mcp")!;
    expect(isSettingsNavItemActive(agents, "/settings/mcp")).toBe(false);
    expect(isSettingsNavItemActive(mcp, "/settings/mcp")).toBe(true);
    expect(isSettingsNavItemActive(agents, "/settings/providers/codex_work")).toBe(true);
    expect(isSettingsNavItemActive(agents, "/settings/provider")).toBe(false);
  });

  it("keeps Usage and diagnostics reachable outside the groups", () => {
    expect(SETTINGS_USAGE_ITEM.to).toBe("/settings/stats");
    expect(SETTINGS_FOOTER_ITEMS.map((item) => item.to)).toEqual(["/settings/diagnostics"]);
    const grouped = new Set(
      SETTINGS_NAV_GROUPS.flatMap((group) => group.items).map((item) => item.to),
    );
    for (const item of [SETTINGS_USAGE_ITEM, ...SETTINGS_FOOTER_ITEMS])
      expect(grouped.has(item.to)).toBe(false);
  });
});
