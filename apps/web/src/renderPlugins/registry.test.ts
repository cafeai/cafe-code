import { describe, expect, it } from "vitest";
import { MAX_RENDER_PLUGIN_BYTES } from "@cafecode/contracts";
import { readFile } from "node:fs/promises";
import { meterZip, pluginZip } from "@cafecode/shared/test/pluginZip";

import {
  activeRenderPlugins,
  changePluginLibrary,
  parseRenderPlugin,
  readPluginLibrary,
  reviewRenderPluginFile,
} from "@cafecode/shared/renderPlugins";
import { compileDarkTheme } from "./darkTheme";

const sample = {
  format: 1,
  id: "firefly",
  name: "Firefly",
  slots: { progressFill: [{ paint: "#00ffaa" }] },
};
const source = JSON.stringify(sample);
const layers = (paint: unknown) => ({ progressFill: [{ paint }] });

describe("user-supplied visual plugins", () => {
  it("loads the ZIP example only on installation and clears its old built-in opt-in", async () => {
    const bytes = await readFile(
      new URL("../../../../docs/examples/slime.cafe-plugin.zip", import.meta.url),
    );
    const review = await reviewRenderPluginFile(new Blob([bytes]));
    if (review.kind !== "review") throw new Error("Expected valid Slime ZIP");
    const { plugin, source: example } = review;
    expect(plugin.id).toBe("slime");
    expect(
      changePluginLibrary([], ["slime"], { kind: "install", source: example, plugin }),
    ).toEqual({
      installedRenderPlugins: [example],
      enabledRenderPlugins: [],
    });
  });

  it("accepts data-only files and rejects unsupported versions, markup, code and out-of-range geometry", () => {
    expect(parseRenderPlugin(source)).toEqual(sample);
    for (const patch of [
      { format: 2 },
      { id: "../run" },
      { name: "  " },
      { name: "\u202eName" },
      { script: "alert(1)" },
      { hooks: {} },
      { slots: { ...sample.slots, sidebar: [] } },
      { slots: { progressFill: [] } },
      { slots: { progressFill: [{ paint: "#123456", css: "body{}" }] } },
      { slots: layers("url(https://example.org)") },
      { slots: layers("#abcdef;position:fixed") },
      { slots: layers({ kind: "linear", angle: 90, colors: ["#00ff00", "url(test)"] }) },
      { slots: { progressFill: [{ paint: "#abcdef", width: 401 }] } },
      {
        slots: {
          progressFill: [
            {
              paint: "#abcdef",
              shape: [
                [1, 0],
                [0, 100],
                [100, 200],
              ],
            },
          ],
        },
      },
      {
        slots: {
          progressFill: [
            { paint: "#abcdef", animation: { seconds: 1, frames: [{}, { x: "0px" }] } },
          ],
        },
      },
      { slots: { progressFill: Array.from({ length: 17 }, () => ({ paint: "#112233" })) } },
    ])
      expect(parseRenderPlugin(JSON.stringify({ ...sample, ...patch }))).toBeNull();
    expect(parseRenderPlugin("")).toBeNull();
    expect(parseRenderPlugin(source.replace("Firefly", "a".repeat(70)))).toBeNull();
    expect(parseRenderPlugin(" ".repeat(16_384) + source)).toEqual(sample);
    expect(parseRenderPlugin(source.replace("1,", "1e999,"))).toBeNull();
  });

  it("requires a package and checks every UTF-8 contribution before retaining a snapshot", async () => {
    expect((await reviewRenderPluginFile(new Blob([source]))).kind).toBe("invalid");
    const padding = " ".repeat(128 * 1024);
    const description = 'Two  spaces, "stars" and \\ [ ]';
    const layers = '[{"paint":"#00ffaa","width":1.' + "0".repeat(260) + "}]";
    const review = await reviewRenderPluginFile(
      new Blob([meterZip("firefly", "夜空", padding + layers, { description })]),
    );
    if (review.kind !== "review") throw new Error("Expected a review");
    expect(review.plugin).toMatchObject({
      description,
      name: "夜空",
      slots: { progressFill: [{ paint: "#00ffaa", width: 1 }] },
    });
    expect(parseRenderPlugin(review.source)).toEqual(review.plugin);
    for (const bad of [
      layers.replace("1.", "1 0."),
      layers.replace("1.", '1, "script": 1.'),
      "[".repeat(200_000),
      "[" + "0,".repeat(200_000) + "0]",
      new Uint8Array([...new TextEncoder().encode(layers), 0xe2]),
    ]) {
      const input = meterZip("firefly", "Night", typeof bad === "string" ? padding + bad : bad);
      expect((await reviewRenderPluginFile(new Blob([input]))).kind).toBe("invalid");
    }
  });

  it("checks the file size before any read", async () => {
    class Oversized extends Blob {
      override get size() {
        return MAX_RENDER_PLUGIN_BYTES + 1;
      }
    }
    expect((await reviewRenderPluginFile(new Oversized([source]))).kind).toBe("oversize");
  });

  it("isolates damaged and ambiguous records and ignores missing and stale IDs", () => {
    const other = JSON.stringify({ ...sample, id: "another" });
    const library = readPluginLibrary(["bad", source, other, source]);
    expect(
      activeRenderPlugins(library, ["firefly", "another", "constructor", "another"]).map(
        (p) => p.id,
      ),
    ).toEqual(["another"]);
    expect(activeRenderPlugins([], ["slime"])).toEqual([]);
    expect(activeRenderPlugins(readPluginLibrary([source]), [])).toEqual([]);
  });

  it("installs disabled, replaces in place and forgets removed selections", () => {
    const plugin = parseRenderPlugin(source)!;
    const other = JSON.stringify({ ...sample, id: "another" });
    const install = changePluginLibrary([], ["firefly"], { kind: "install", source, plugin });
    expect(install).toEqual({ installedRenderPlugins: [source], enabledRenderPlugins: [] });
    const library = readPluginLibrary([source, other]);
    const enabled = ["another", "firefly"];
    expect(activeRenderPlugins(library, enabled).map((p) => p.id)).toEqual(["firefly", "another"]);
    const replacement = JSON.stringify({ ...sample, name: "Firefly II" });
    expect(
      changePluginLibrary(library, enabled, {
        kind: "install",
        source: replacement,
        plugin: parseRenderPlugin(replacement)!,
      }),
    ).toEqual({
      installedRenderPlugins: [replacement, other],
      enabledRenderPlugins: ["another"],
    });
    expect(changePluginLibrary(library, enabled, { kind: "remove", entry: library[0]! })).toEqual({
      installedRenderPlugins: [other],
      enabledRenderPlugins: ["another"],
    });
  });

  it("bounds installed files and cumulative work per visible meter", () => {
    const sources = Array.from({ length: 16 }, (_, i) =>
      JSON.stringify({
        ...sample,
        id: `sample-${i}`,
        slots: { progressFill: Array.from({ length: 16 }, () => ({ paint: "#112233" })) },
      }),
    );
    const library = readPluginLibrary(sources);
    expect(
      changePluginLibrary(library, [], {
        kind: "install",
        source,
        plugin: parseRenderPlugin(source)!,
      }),
    ).toBeNull();
    expect(activeRenderPlugins(library, ["sample-0", "sample-1"])).toHaveLength(2);
    expect(activeRenderPlugins(library, ["sample-0", "sample-1", "sample-2"])).toHaveLength(0);
  });
});

const place = (symbol: number) => [symbol, 0, 0, 1, 0];

describe("dark themes", () => {
  const tile = ["#fefefe", "M0 0H24V24H0Z"];
  const stamp = place(0);
  const theme = {
    colors: {
      canvas: "#090909",
      panel: "#111111",
      card: "#191919",
      text: "#fafafa",
      muted: "#aaaabb",
      accent: "#dd88ff",
      highlight: "#ffaadd",
    },
    symbols: [[tile], [stamp]],
    wallpaper: [1, 240, 300],
    toolCorners: [0, 0, 0, 0],
    composerCorners: [1, 0, 1, 0],
    spinner: 0,
  };
  const file = (patch: object, id = "ink") =>
    JSON.stringify({
      ...sample,
      id,
      slots: { darkTheme: { ...theme, ...patch } },
    });

  it("loads a theme without a progress layer, composes with a meter and excludes competing themes", () => {
    const library = readPluginLibrary([file({}), source, file({}, "dusk")]);
    expect(activeRenderPlugins(library, ["ink", "firefly"]).map((p) => p.id)).toEqual([
      "ink",
      "firefly",
    ]);
    expect(activeRenderPlugins(library, ["ink", "dusk"])).toEqual([]);
    expect(parseRenderPlugin(JSON.stringify({ ...sample, slots: {} }))).toBeNull();
  });

  it("preserves all referenced art and validates unused drawings before compacting the saved copy", async () => {
    const drawing = ["#ccaaff", "M0 0" + "H1V1".repeat(450) + "Z"];
    const background = Array.from({ length: 14 }, () => drawing);
    const extras = Array.from({ length: 48 }, () => background);
    const symbols = [[tile], ...extras, background, [stamp]];
    const before = parseRenderPlugin(
      file({
        symbols,
        sidebarStars: [49, 320, 448],
        spinner: 50,
        wallpaper: [50, 240, 300],
        cornerSparkle: 0,
        composerCorners: [50, 0, 0, 50],
        railCompanion: { body: 50, foreground: 0, dream: 0, badge: 47 },
      }),
    )?.slots.darkTheme;
    function archive(damage: boolean) {
      const art = symbols.map((marks, i) => [
        "art-" + i,
        i === 50 ? [["art-0", 0, 0, 1, 0]] : marks,
      ]);
      if (damage) art[1] = ["art-1", [["url(bad)", "M1 1"]]];
      return new Blob([
        pluginZip({
          "manifest.json": {
            format: 2,
            id: "ink",
            name: "Ink",
            version: "1.0.0",
            visualApi: 1,
            contributes: { darkTheme: "theme.json" },
          },
          "palette.json": theme.colors,
          "art.json": art,
          "theme.json": {
            palette: "palette.json",
            symbols: ["art.json"],
            sidebarStars: ["art-49", 320, 448],
            spinner: "art-50",
            wallpaper: ["art-50", 240, 300],
            cornerSparkle: "art-0",
            toolCorners: Array(4).fill("art-0"),
            composerCorners: ["art-50", "art-0", "art-0", "art-50"],
            railCompanion: { body: "art-50", foreground: "art-0", dream: "art-0", badge: "art-47" },
          },
        }),
      ]);
    }
    const review = await reviewRenderPluginFile(archive(false));
    if (!before || review.kind !== "review") throw new Error("Expected a valid theme");
    const restored = readPluginLibrary([review.source])[0]?.plugin?.slots.darkTheme;
    if (!restored) throw new Error("Expected installed theme");
    expect(restored.symbols).toHaveLength(4);
    expect(compileDarkTheme(restored, "app")).toEqual(compileDarkTheme(before, "app"));
    expect((await reviewRenderPluginFile(archive(true))).kind).toBe("invalid");
  });

  it("admits a grid without artwork and only host-defined chrome, fonts and motion", () => {
    const grid = {
      wallpaper: "grid",
      chrome: "pixel",
      typeface: "rounded",
      spinnerMotion: "sweep",
    };
    expect(parseRenderPlugin(file(grid))?.slots.darkTheme).toEqual({ ...theme, ...grid });
    expect(parseRenderPlugin(file({ typeface: "system" }))?.slots.darkTheme?.typeface).toBe(
      "system",
    );
    for (const patch of [
      { wallpaper: "url(https://example.org)" },
      { chrome: { css: "body{}" } },
      { typeface: "rounded; color:red" },
      { spinnerMotion: "spin 1s linear" },
      { spinner: 2 },
      { composerCorners: [0, 0, 0, 2] },
    ]) {
      expect(parseRenderPlugin(file({ ...grid, ...patch }))).toBeNull();
    }
  });

  it("admits optional surfaces and checks each symbol reference and color", () => {
    const options = {
      wallpaper: "diamond-grid",
      colors: { ...theme.colors, sidebar: "#050509" },
      sidebarStars: [1, 320, 448],
      cornerSparkle: 0,
      railCompanion: { body: 0, foreground: 1, dream: 1, badge: 0 },
    };
    expect(parseRenderPlugin(file(options))?.slots.darkTheme).toEqual({ ...theme, ...options });
    const reactive = { ...options.railCompanion, running: 0 };
    expect(
      parseRenderPlugin(file({ railCompanion: reactive }))?.slots.darkTheme?.railCompanion,
    ).toEqual(reactive);
    for (const patch of [
      { wallpaper: "diagonal" },
      { colors: { ...theme.colors, sidebar: "#cccccc" } },
      { sidebarStars: [2, 80, 80] },
      { sidebarStars: [1, 0, 9999] },
      { cornerSparkle: 2 },
      { cornerSparkle: -1 },
      { railCompanion: { ...options.railCompanion, dream: 2 } },
      { railCompanion: { ...options.railCompanion, foreground: -1 } },
      { railCompanion: { ...options.railCompanion, body: "url(x)" } },
      { railCompanion: { ...options.railCompanion, badge: undefined } },
      { railCompanion: { ...options.railCompanion, running: 2 } },
      { railCompanion: { ...options.railCompanion, running: "url(x)" } },
      { railCompanion: { ...options.railCompanion, css: "body{}" } },
    ])
      expect(parseRenderPlugin(file({ ...options, ...patch }))).toBeNull();
  });

  it("restricts title art to one bounded inline VP8 frame", () => {
    // A 2 by 2 opaque WebP with a single VP8 chunk.
    const strip = "UklGRigAAABXRUJQVlA4IBwAAABQAQCdASoCAAIAAUAmJZwABDOAAP78wimHkAAA";
    const change = (offset: number, value: string) => {
      const raw = atob(strip);
      return btoa(raw.slice(0, offset) + value + raw.slice(offset + value.length));
    };
    expect(parseRenderPlugin(file({ titleBarWebp: strip }))?.slots.darkTheme?.titleBarWebp).toBe(
      strip,
    );
    for (const titleBarWebp of [
      "https://example.org/banner.webp",
      strip + '");}</style>',
      strip + "AAAA",
      strip.slice(0, -4),
      change(12, "VP8X"),
      change(16, "\x01"),
      change(20, "\x11"),
      change(21, "\xff"),
      change(20, "\x18"),
      change(23, "abc"),
      change(26, "\x00\x00"),
      change(26, "\x01\x04"),
      change(28, "\x01\x01"),
    ])
      expect(parseRenderPlugin(file({ titleBarWebp }))).toBeNull();
  });

  it("rejects markup, unsafe paint, malformed geometry and illegible controls before preview", () => {
    for (const patch of [
      { style: "body { display:none }" },
      { colors: { ...theme.colors, muted: "#111111" } },
      { colors: { ...theme.colors, text: "var(--foreground)" } },
      { colors: { ...theme.colors, card: "#ffffff" } },
      { wallpaper: [0, 2049, 20] },
      { spinner: 5 },
      { toolCorners: [0, 0, 0, 4] },
      ...[
        ["url(https://example.org)", tile[1]],
        ["#ff0000", 'M0 0"/><image href="x"/>'],
        ["#ff0000", "M0 0L1"],
        ["#ff0000", "M0 0a4 4 0 1 2 10 20"],
        ["#ff0000", "M0 0L5000 0"],
        ["none", "M1 0H4", "red;display:none", 1],
        [0, 0, 0, 200, 0],
      ].map((item) => ({ symbols: [[tile], [item]] })),
    ])
      expect(parseRenderPlugin(file(patch))).toBeNull();
  });

  it("counts every companion layer against the shared drawing budget", () => {
    const symbols = [
      [tile],
      Array.from({ length: 50 }, () => place(0)),
      Array.from({ length: 4 }, () => place(1)),
    ];
    const railCompanion = { body: 2, foreground: 2, dream: 2, badge: 2 };
    expect(parseRenderPlugin(file({ symbols }))).not.toBeNull();
    expect(parseRenderPlugin(file({ symbols, railCompanion }))).toBeNull();
    const lighter = { ...railCompanion, dream: 0, badge: 0 };
    expect(parseRenderPlugin(file({ symbols, railCompanion: lighter }))).not.toBeNull();
    expect(
      parseRenderPlugin(file({ symbols, railCompanion: { ...lighter, running: 2 } })),
    ).toBeNull();
  });

  it("bounds shared drawing expansion before emitting an image", () => {
    for (const symbols of [
      [[stamp]],
      [[tile], [place(2)], [place(1)]],
      [[tile], ...Array.from({ length: 6 }, (_, i) => [place(i)])],
      [
        [tile],
        Array.from({ length: 40 }, () => place(0)),
        Array.from({ length: 40 }, () => place(1)),
      ],
    ])
      expect(parseRenderPlugin(file({ symbols }))).toBeNull();
  });
});
