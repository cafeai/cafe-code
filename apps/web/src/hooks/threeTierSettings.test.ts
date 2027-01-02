import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_DEVICE_PREFERENCES,
  type RenderPluginPreferences,
  EnvironmentId,
  IsoDateTime,
  ThreadId,
  type WorkspaceDeskState,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLIENT_SETTINGS_STORAGE_KEY } from "../clientPersistenceStorage";
import type { DraftId } from "../composerDraftStore";
import { hasUnseenCompletion } from "../components/Sidebar.logic";
import { shortcutConflictKey } from "../components/settings/KeybindingsSettings.logic";
import { keybindingValueForCommand } from "../lib/projectScriptKeybindings";
import { commandForProjectScript, nextProjectScriptId } from "../projectScripts";
import {
  areWorkspaceDeskStructuresEqual,
  createDeskState,
  deskTabKey,
  mergeWorkspaceDeskState,
  reduceDesk,
  toWorkspaceDeskState,
} from "../deskModel";
import {
  __resetDeviceKeybindingsForTests,
  DEVICE_KEYBINDINGS_STORAGE_KEY,
  getDeviceKeybindings,
  hydrateDeviceKeybindings,
  removeDeviceKeybinding,
  upsertDeviceKeybinding,
} from "./deviceKeybindingsState";
import {
  __resetDevicePreferencesForTests,
  DEVICE_PREFERENCES_STORAGE_KEY,
  getDevicePreferencesSnapshot,
  hydrateDevicePreferences,
  updateDevicePreferences,
} from "./devicePreferencesState";

function createMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    },
  };
}

beforeEach(() => {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("window", {
    localStorage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("localStorage", localStorage);
});

afterEach(() => {
  __resetDevicePreferencesForTests();
  __resetDeviceKeybindingsForTests();
  vi.unstubAllGlobals();
});

describe("Device preferences, device keybindings, Desk sync, and read cursors", () => {
  it("keeps a newer desktop plugin notification while loading the rest of the device settings", async () => {
    let publish: ((plugins: RenderPluginPreferences) => void) | undefined;
    const stop = vi.fn();
    vi.stubGlobal("window", {
      desktopBridge: {
        getDevicePreferences: async () => ({
          ...DEFAULT_DEVICE_PREFERENCES,
          languagePreference: "ko",
        }),
        onRenderPluginsChanged: (listener: (plugins: RenderPluginPreferences) => void) => {
          publish = listener;
          return stop;
        },
      },
    });
    const hydration = hydrateDevicePreferences();
    publish?.({ installedRenderPlugins: ["new"], enabledRenderPlugins: ["new"] });
    await hydration;
    expect(getDevicePreferencesSnapshot()).toMatchObject({
      languagePreference: "ko",
      installedRenderPlugins: ["new"],
      enabledRenderPlugins: ["new"],
    });
    __resetDevicePreferencesForTests();
    expect(stop).toHaveBeenCalledOnce();
  });
  it("reports a failed plugin write without losing the current session's selection", async () => {
    await hydrateDevicePreferences();
    const failed = vi.fn();
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    updateDevicePreferences({ enabledRenderPlugins: ["firefly"] }, failed);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(getDevicePreferencesSnapshot().enabledRenderPlugins).toEqual(["firefly"]);
    __resetDevicePreferencesForTests();
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().enabledRenderPlugins).toEqual([]);
  });

  it("enables render plugins only from the local device record across reloads", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        enabledRenderPlugins: ["slime"],
        installedRenderPlugins: ["legacy"],
      }),
    );
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().enabledRenderPlugins).toEqual([]);
    expect(getDevicePreferencesSnapshot().installedRenderPlugins).toEqual([]);
    const installedRenderPlugins = ['{"format":1,"id":"slime"}'];
    updateDevicePreferences({ enabledRenderPlugins: ["slime"], installedRenderPlugins });
    __resetDevicePreferencesForTests();
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().enabledRenderPlugins).toEqual(["slime"]);
    expect(getDevicePreferencesSnapshot().installedRenderPlugins).toEqual(installedRenderPlugins);
    updateDevicePreferences({ enabledRenderPlugins: [] });
    __resetDevicePreferencesForTests();
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().enabledRenderPlugins).toEqual([]);
    expect(getDevicePreferencesSnapshot().installedRenderPlugins).toEqual(installedRenderPlugins);
  });

  it("keeps subagents in the sidebar on existing devices and remembers explicit choices independently", async () => {
    localStorage.setItem(
      DEVICE_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ chatClickBehavior: "open" }),
    );
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().subagentTabBehavior).toBe("sidebar");
    for (const subagentTabBehavior of ["preview", "open", "sidebar"] as const) {
      updateDevicePreferences({ subagentTabBehavior });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({
        chatClickBehavior: "open",
        subagentTabBehavior,
      });
    }
  });

  it("enables Celestial mode only from an explicit device choice across reloads", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        celestialMode: true,
        geminiCelestialMode: true,
        claudePaperSun: true,
        grokEventHorizon: true,
      }),
    );
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot()).toMatchObject({
      celestialMode: false,
      geminiCelestialMode: false,
      claudePaperSun: false,
      grokEventHorizon: false,
    });
    for (const celestialMode of [true, false]) {
      updateDevicePreferences({ celestialMode });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({
        celestialMode,
        geminiCelestialMode: false,
      });
    }
  });

  it("preserves a prior Codex opt-in while Gemini starts off and remembers its own choice", async () => {
    localStorage.setItem(DEVICE_PREFERENCES_STORAGE_KEY, JSON.stringify({ celestialMode: true }));
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot()).toMatchObject({
      celestialMode: true,
      geminiCelestialMode: false,
    });
    for (const geminiCelestialMode of [true, false]) {
      updateDevicePreferences({ geminiCelestialMode });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({
        celestialMode: true,
        geminiCelestialMode,
      });
    }
  });

  it("remembers Paper Sun across reloads without changing existing picker choices", async () => {
    const older = { celestialMode: true, geminiCelestialMode: true };
    localStorage.setItem(DEVICE_PREFERENCES_STORAGE_KEY, JSON.stringify(older));
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot()).toMatchObject({ ...older, claudePaperSun: false });
    for (const claudePaperSun of [true, false]) {
      updateDevicePreferences({ claudePaperSun });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({ ...older, claudePaperSun });
    }
  });

  it("keeps Event Horizon opt-in separate from the other three pickers across reloads", async () => {
    const older = { celestialMode: true, geminiCelestialMode: true, claudePaperSun: true };
    localStorage.setItem(DEVICE_PREFERENCES_STORAGE_KEY, JSON.stringify(older));
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot()).toMatchObject({ ...older, grokEventHorizon: false });
    for (const grokEventHorizon of [true, false]) {
      updateDevicePreferences({ grokEventHorizon });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({ ...older, grokEventHorizon });
    }
  });

  it("wraps by default on older devices and restores both word wrap choices across reloads", async () => {
    window.localStorage.setItem(
      DEVICE_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ interfaceScalePercent: 115 }),
    );
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().chatFileWordWrap).toBe(true);
    for (const chatFileWordWrap of [false, true]) {
      updateDevicePreferences({ chatFileWordWrap });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({
        chatFileWordWrap,
        interfaceScalePercent: 115,
      });
    }
  });

  it("defaults older devices to fit width and remembers the shared PDF mode across reloads", async () => {
    window.localStorage.setItem(
      DEVICE_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ chatFileWordWrap: false }),
    );
    await hydrateDevicePreferences();
    expect(getDevicePreferencesSnapshot().pdfSizingMode).toBe("fit-width");
    for (const pdfSizingMode of ["actual-size", "fit-window", "fit-width"] as const) {
      updateDevicePreferences({ pdfSizingMode });
      __resetDevicePreferencesForTests();
      await hydrateDevicePreferences();
      expect(getDevicePreferencesSnapshot()).toMatchObject({
        pdfSizingMode,
        chatFileWordWrap: false,
      });
    }
  });

  it("seeds browser device preferences without inheriting legacy notification toggles", async () => {
    window.localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        languagePreference: "ja",
        interfaceScalePercent: 115,
        notificationsEnabled: true,
        userInputNotificationsEnabled: true,
      }),
    );

    await hydrateDevicePreferences();
    const prefs = getDevicePreferencesSnapshot();
    expect(prefs.languagePreference).toBe("ja");
    expect(prefs.interfaceScalePercent).toBe(115);
    expect(prefs.notificationsEnabled).toBe(false);
    expect(prefs.userInputNotificationsEnabled).toBe(false);

    updateDevicePreferences({ notificationsEnabled: true });
    expect(getDevicePreferencesSnapshot().notificationsEnabled).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(DEVICE_PREFERENCES_STORAGE_KEY)!)).toMatchObject({
      languagePreference: "ja",
      notificationsEnabled: true,
    });
  });

  it("persists browser device-local keybindings and normalizes mod conflicts by platform", async () => {
    await hydrateDeviceKeybindings();
    await upsertDeviceKeybinding({ command: "commandPalette.toggle", key: "mod+shift+p" });

    expect(
      getDeviceKeybindings().some(
        (rule) =>
          rule.command === "commandPalette.toggle" &&
          rule.shortcut.modKey &&
          rule.shortcut.shiftKey &&
          rule.shortcut.key === "p",
      ),
    ).toBe(true);
    expect(window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY)).toContain("mod+shift+p");

    await removeDeviceKeybinding({ command: "commandPalette.toggle", key: "mod+shift+p" });
    expect(
      getDeviceKeybindings().some(
        (rule) =>
          rule.command === "commandPalette.toggle" &&
          rule.shortcut.modKey &&
          rule.shortcut.shiftKey &&
          rule.shortcut.key === "p",
      ),
    ).toBe(false);

    // `mod+k` must match `meta+k` on macOS and `ctrl+k` on Windows/Linux.
    expect(shortcutConflictKey("mod+k", "MacIntel")).toBe("meta+k");
    expect(shortcutConflictKey("meta+k", "MacIntel")).toBe("meta+k");
    expect(shortcutConflictKey("mod+k", "Win32")).toBe("ctrl+k");
    expect(shortcutConflictKey("ctrl+k", "Linux x86_64")).toBe("ctrl+k");
    expect(shortcutConflictKey("mod+k", "MacIntel")).not.toBe(
      shortcutConflictKey("ctrl+k", "MacIntel"),
    );
  });

  it("merges server-synced Desk layout while keeping viewport focus, previews, drafts, and docking device-local", () => {
    const envId = EnvironmentId.make("env-desk");
    const t1 = ThreadId.make("t1");
    const t2 = ThreadId.make("t2");
    const t3 = ThreadId.make("t3");
    const draftId = "draft-local-1" as DraftId;

    let local = createDeskState(envId);
    local = reduceDesk(local, {
      type: "open",
      target: { kind: "server", threadRef: { environmentId: envId, threadId: t1 } },
    });
    local = reduceDesk(local, {
      type: "open",
      target: { kind: "draft", draftId },
    });
    local = reduceDesk(local, {
      type: "open",
      target: { kind: "server", threadRef: { environmentId: envId, threadId: t2 } },
      preview: true,
    });
    local = reduceDesk(local, { type: "sidebarMode", mode: "desk" });
    local = reduceDesk(local, { type: "sessionRail", groupId: "g1", docked: true });

    // Server projection strips draft and preview tabs cleanly.
    const projected = toWorkspaceDeskState(local, 1);
    expect(projected.groups.g1?.threadIds).toEqual([t1]);

    // Remote device opens t3 in a split pane.
    const remote: WorkspaceDeskState = {
      revision: 2,
      nextId: 3,
      groups: {
        g1: { id: "g1", name: "Main", threadIds: [t1] },
        g2: { id: "g2", name: "Review", threadIds: [t3] },
      },
      layout: {
        kind: "split",
        id: "s1",
        axis: "x",
        ratio: 0.5,
        children: [
          { kind: "leaf", groupId: "g1" },
          { kind: "leaf", groupId: "g2" },
        ],
      },
    };
    expect(areWorkspaceDeskStructuresEqual(projected, remote)).toBe(false);

    const merged = mergeWorkspaceDeskState(local, remote);
    const t1Key = deskTabKey({ kind: "server", threadRef: { environmentId: envId, threadId: t1 } });
    const t2Key = deskTabKey({ kind: "server", threadRef: { environmentId: envId, threadId: t2 } });
    const t3Key = deskTabKey({ kind: "server", threadRef: { environmentId: envId, threadId: t3 } });
    const draftKey = deskTabKey({ kind: "draft", draftId });

    // Synced structure adopted:
    expect(merged.layout.kind).toBe("split");
    expect(merged.groups.g2?.name).toBe("Review");
    expect(merged.groups.g2?.tabs).toEqual([t3Key]);

    // Device-local overlays preserved:
    expect(merged.groups.g1?.tabs).toContain(t1Key);
    expect(merged.groups.g1?.tabs).toContain(draftKey);
    expect(merged.groups.g1?.previewTabKey).toBe(t2Key);
    expect(merged.groups.g1?.sessionRailDocked).toBe(true);
    expect(merged.sidebarMode).toBe("desk");
  });

  it("prefers server lastReadAt over stale local lastVisitedAt for unread calculation", () => {
    const base = {
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      interactionMode: "default" as const,
      session: null,
      latestTurn: {
        turnId: "turn-1" as never,
        state: "completed" as const,
        requestedAt: IsoDateTime.make("2026-01-01T10:00:00.000Z"),
        startedAt: IsoDateTime.make("2026-01-01T10:00:01.000Z"),
        completedAt: IsoDateTime.make("2026-01-01T10:05:00.000Z"),
        assistantMessageId: null,
      },
    };

    // Another device read the thread at 10:06, even though this device's local lastVisitedAt is old.
    expect(
      hasUnseenCompletion({
        ...base,
        lastReadAt: "2026-01-01T10:06:00.000Z",
        lastVisitedAt: "2026-01-01T09:00:00.000Z",
      }),
    ).toBe(false);

    // Server says thread has never been read (null), even if stale localStorage says 10:10.
    expect(
      hasUnseenCompletion({
        ...base,
        lastReadAt: null,
        lastVisitedAt: "2026-01-01T10:10:00.000Z",
      }),
    ).toBe(true);

    // Older server omits lastReadAt (undefined) -> falls back to local lastVisitedAt.
    expect(
      hasUnseenCompletion({
        ...base,
        lastVisitedAt: "2026-01-01T10:06:00.000Z",
      }),
    ).toBe(false);
  });

  it("reads latest matching keybinding value for a project script command", () => {
    const command = commandForProjectScript("test");
    const value = keybindingValueForCommand(
      [
        {
          command,
          shortcut: {
            key: "escape",
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
            modKey: true,
          },
        },
        {
          command,
          shortcut: {
            key: "k",
            metaKey: false,
            ctrlKey: false,
            shiftKey: true,
            altKey: false,
            modKey: true,
          },
        },
      ],
      command,
    );

    expect(value).toBe("mod+shift+k");
  });

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });
});
