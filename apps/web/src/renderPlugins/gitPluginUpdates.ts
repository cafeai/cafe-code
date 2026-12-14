import { readPluginLibrary, type InstalledPlugin } from "@cafecode/shared/renderPlugins";
import {
  getDevicePreferencesSnapshot,
  subscribeDevicePreferences,
  updateDevicePreferences,
} from "../hooks/devicePreferencesState";
import { gitPluginEdit, reviewGit, type GitCheck } from "./gitPluginPolicy";

const dayMs = 24 * 60 * 60 * 1000;

// One monitor per renderer, independent of the Settings route. Status and
// previews are ephemeral and keyed by the entire reviewed installation,
// including its update consent. Only a confirmed install changes preferences.
export function createGitPluginMonitor() {
  let results = new Map<string, GitCheck>();
  const listeners = new Set<() => void>();
  function publish(next: Map<string, GitCheck>) {
    results = next;
    for (const notify of listeners) notify();
  }

  async function check(entry: InstalledPlugin) {
    const { source, git, plugin } = entry;
    if (!git || !plugin || results.get(source)?.kind === "checking") return;
    const owner: GitCheck = { kind: "checking" };
    publish(new Map(results).set(source, owner));
    const candidate = await reviewGit({ kind: "check", revision: git.revision });
    // A late reply cannot re-install a removed entry, carry consent across
    // replacements, or overwrite an unrelated edit made during the download.
    if (results.get(source) !== owner) return;
    const { installedRenderPlugins, enabledRenderPlugins } = getDevicePreferencesSnapshot();
    const library = readPluginLibrary(installedRenderPlugins);
    if (!library.some((item) => item.source === source && item.plugin)) return;
    const finish = (status: GitCheck) => publish(new Map(results).set(source, status));
    if (candidate.kind !== "review") return finish(candidate);
    if (candidate.plugin.id !== plugin.id) return finish({ kind: "invalid" });
    const edit = gitPluginEdit(library, enabledRenderPlugins, candidate, git.autoUpdate);
    if (!edit) return finish({ kind: "invalid" });
    if (!git.autoUpdate || !edit.automatic) return finish(candidate);
    const updated = edit.patch.installedRenderPlugins[installedRenderPlugins.indexOf(source)]!;
    updateDevicePreferences(edit.patch, () => {
      if (getDevicePreferencesSnapshot().installedRenderPlugins.includes(source))
        finish({ kind: "saveFailed" });
    });
    if (getDevicePreferencesSnapshot().installedRenderPlugins.includes(updated))
      publish(new Map(results).set(updated, { kind: "updated" }));
  }

  function start() {
    let live = true;
    let last = getDevicePreferencesSnapshot().installedRenderPlugins;
    const unsubscribe = subscribeDevicePreferences(() => {
      const current = getDevicePreferencesSnapshot().installedRenderPlugins;
      if (last === current) return;
      last = current;
      const kept = new Map([...results].filter(([source]) => current.includes(source)));
      if (kept.size !== results.size) publish(kept);
    });
    async function scan() {
      // Keep manual checks responsive even for a full library.
      for (const entry of readPluginLibrary(last)) {
        if (!live) return;
        if (entry.git && last.includes(entry.source)) await check(entry);
      }
    }
    const startup = window.setTimeout(scan, 0);
    const timer = window.setInterval(scan, dayMs);
    return () => {
      live = false;
      window.clearTimeout(startup);
      window.clearInterval(timer);
      unsubscribe();
      publish(new Map());
    };
  }

  return {
    start,
    check,
    snapshot: () => results,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
  };
}

export const gitPluginUpdates = createGitPluginMonitor();
