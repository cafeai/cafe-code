import { describe, expect, it } from "vitest";
import {
  activeRenderPlugins,
  changePluginLibrary,
  readPluginLibrary,
  trackedPluginSource,
} from "@cafecode/shared/renderPlugins";
import { gitPluginEdit, type GitCandidate } from "./gitPluginPolicy";

function candidate(version = "1.0.0", digit = "1"): GitCandidate {
  return {
    kind: "review",
    plugin: {
      format: 1,
      version,
      id: "ink",
      name: "Ink",
      slots: { progressFill: [{ paint: "#cc3355" }] },
    },
    revision: {
      url: "https://github.com/owner/ink",
      tagVersion: version,
      commit: digit.repeat(40),
      objectId: digit.repeat(40),
    },
  };
}
function installed(item: GitCandidate) {
  return readPluginLibrary([
    trackedPluginSource(item.plugin, { revision: item.revision, autoUpdate: true })!,
  ]);
}

describe("Git visual plugin library", () => {
  it("keeps new installs off, preserves an exact ZIP link, and forgets tracking on local replacement", () => {
    const item = candidate();
    const source = JSON.stringify(item.plugin);
    const fresh = gitPluginEdit([], ["ink"], item, false)!;
    expect(fresh.action).toBe("install");
    expect(fresh.patch.enabledRenderPlugins).toEqual([]);
    const linked = gitPluginEdit(readPluginLibrary([source]), ["ink"], item, false)!;
    expect(linked.action).toBe("link");
    const library = readPluginLibrary(linked.patch.installedRenderPlugins);
    expect(library[0]?.git).toEqual({ revision: item.revision, autoUpdate: false });
    expect(activeRenderPlugins(library, linked.patch.enabledRenderPlugins)).toEqual([item.plugin]);
    expect(
      changePluginLibrary(library, ["ink"], { kind: "install", plugin: item.plugin, source }),
    ).toEqual({ enabledRenderPlugins: [], installedRenderPlugins: [source] });
    expect(
      readPluginLibrary([source, linked.patch.installedRenderPlugins[0]!]).every(
        (entry) => !entry.plugin && !entry.git,
      ),
    ).toBe(true);
  });

  it("retains activation only when compatible and rejects silent downgrades or retags", () => {
    const previous = installed(candidate("1.9.0"));
    for (const enabled of [[], ["ink"]]) {
      const edit = gitPluginEdit(previous, enabled, candidate("1.10.0", "2"), true);
      expect(edit).toMatchObject({
        automatic: true,
        action: "update",
        patch: { enabledRenderPlugins: enabled },
      });
      expect(readPluginLibrary(edit!.patch.installedRenderPlugins)[0]?.git?.autoUpdate).toBe(true);
    }
    expect(gitPluginEdit(previous, ["ink"], candidate("1.8.0"), true)).toBeNull();
    expect(gitPluginEdit(previous, ["ink"], candidate("1.9.0", "4"), true)).toBeNull();
    for (const [from, to] of [
      ["1.9.0", "2.0.0"],
      ["0.1.0", "0.2.0"],
    ]) {
      expect(
        gitPluginEdit(installed(candidate(from)), [], candidate(to, "2"), true)?.automatic,
      ).toBe(false);
    }
  });

  it("requires review for branches, source changes and new drawing targets", () => {
    const release = candidate("1.1.0", "2");
    const head = { ...release, revision: { ...release.revision, tagVersion: null } };
    const next = candidate("1.2.0", "3");
    expect(gitPluginEdit(installed(head), [], next, true)?.automatic).toBe(false);
    const other = { ...next, revision: { ...next.revision, url: "https://codeberg.org/new/ink" } };
    const expanded = {
      ...next,
      plugin: {
        ...next.plugin,
        slots: {
          ...next.plugin.slots,
          visuals: { styles: [{ target: "composer" as const, radius: 3 }] },
        },
      },
    };
    for (const update of [other, expanded]) {
      expect(gitPluginEdit(installed(release), ["ink"], update, true)).toMatchObject({
        action: "replace",
        automatic: false,
        patch: { enabledRenderPlugins: [] },
      });
    }
  });

  it("never silently breaks other active layers", () => {
    const first = installed(candidate())[0]!;
    const other = Array.from({ length: 2 }, (_, index) =>
      JSON.stringify({
        ...candidate().plugin,
        id: "other-" + index,
        slots: { progressFill: Array.from({ length: 15 }, () => ({ paint: "#113377" })) },
      }),
    );
    const next = candidate("1.1.0", "2");
    const update = {
      ...next,
      plugin: {
        ...next.plugin,
        slots: { progressFill: Array.from({ length: 3 }, () => ({ paint: "#113377" })) },
      },
    };
    expect(
      gitPluginEdit(
        readPluginLibrary([first.source, ...other]),
        ["ink", "other-0", "other-1"],
        update,
        true,
      ),
    ).toMatchObject({
      automatic: false,
      action: "replace",
      patch: { enabledRenderPlugins: ["other-0", "other-1"] },
    });
  });
});
