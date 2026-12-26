import { describe, it, expect } from "vitest";
import { pluginZip } from "./pluginZip.test.fixture.ts";
import { reviewRenderPluginFile, readPluginLibrary, activeRenderPlugins } from "./renderPlugins.ts";

const manifest = {
  format: 2,
  visualApi: 1,
  id: "dawn",
  version: "1.2.3",
  name: "Dawn",
  contributes: { progressFill: "meter.json" },
};
const entries = { "manifest.json": manifest, "meter.json": [{ paint: "#ffaadd" }] };
const review = (bytes: Uint8Array<ArrayBuffer>) => reviewRenderPluginFile(new Blob([bytes]));
const invalid = async (bytes: Uint8Array<ArrayBuffer>) =>
  expect((await review(bytes)).kind).toBe("invalid");
const styleZip = (styles: readonly unknown[]) =>
  pluginZip({
    "manifest.json": { ...manifest, contributes: { visuals: "style.json" } },
    "style.json": { styles },
  });

describe("visual plugin ZIP review", () => {
  it("accepts stored and deflated data at the root or in one enclosing source directory", async () => {
    const archive = pluginZip(entries, 0);
    const root = await review(archive);
    if (root.kind !== "review") throw new Error("Expected ZIP review");
    const wrapped = pluginZip({
      "dawn-1.2.3/": new Uint8Array(),
      "dawn-1.2.3/README.md": "Dawn",
      "dawn-1.2.3/manifest.json": manifest,
      "dawn-1.2.3/meter.json": entries["meter.json"],
    });
    expect(await review(wrapped)).toEqual(root);
    expect(root.plugin.version).toBe("1.2.3");
    expect(activeRenderPlugins(readPluginLibrary([root.source]), ["dawn"])).toEqual([root.plugin]);
  });

  it("keeps an existing device snapshot active but refuses to import it, even inside a ZIP", async () => {
    const old =
      '{"format":1,"id":"dawn","name":"Dawn","slots":{"progressFill":[{"paint":"#ffaadd"}]}}';
    expect(activeRenderPlugins(readPluginLibrary([old]), ["dawn"])[0]?.id).toBe("dawn");
    await invalid(new TextEncoder().encode(old));
    await invalid(pluginZip({ "manifest.json": old }));
    await invalid(pluginZip({ "dawn.cafe-plugin.json": old }));
  });

  it("round-trips scoped tokens and accepts only inert values and named color references", async () => {
    const styles = [
      {
        target: "app",
        scheme: "light",
        tokens: {
          primary: "#124938",
          "font-sans": "rounded",
          radius: 0,
          "font-mono": { family: "IBM Plex Mono", fallback: "mono" },
        },
      },
      { target: "deskTab", state: "selected", background: { token: "primary" } },
      {
        target: "composer",
        state: "running",
        tokens: { border: "#43887780" },
        edge: { side: "top", size: 3, color: { token: "border" } },
      },
    ];
    const result = await review(styleZip(styles));
    if (result.kind !== "review") throw new Error("Expected a token theme");
    const [restored] = activeRenderPlugins(readPluginLibrary([result.source]), ["dawn"]);
    expect(restored?.slots.visuals?.styles).toEqual(styles);

    for (const tokens of [
      {},
      { "--primary": "#012345" },
      { "sidebar-width": "#012345" },
      { primary: "#00000000" },
      { foreground: "var(--primary)" },
      { card: { token: "primary" } },
      { radius: 33 },
      { "font-sans": "serif;}" },
      { "font-mono": { family: 'A";}body{color:red', fallback: "mono" } },
    ])
      await invalid(styleZip([{ target: "app", tokens }]));
    for (const style of [
      { target: "button", foreground: { token: "border" } },
      { target: "button", border: { token: "radius" } },
      { target: "button", background: { token: "primary);display:none" } },
      { target: "deskTab", state: "responding", tokens: { radius: 5 } },
    ])
      await invalid(styleZip([style]));
    const tokens = { primary: "#101010", ring: "#000000", radius: 6, "font-sans": "sans" };
    const full = Array.from({ length: 64 }, () => ({ target: "chat", tokens }));
    expect((await review(styleZip(full))).kind).toBe("review");
    await invalid(
      styleZip([...full.slice(1), { target: "chat", tokens: { ...tokens, accent: "#bebebe" } }]),
    );
  });

  it("rejects ambiguous package roots, traversal, unreferenced files and invalid contributions", async () => {
    for (const extra of [
      "../extra.json",
      "/readme.json",
      "dir\\extra.json",
      "dawn/manifest.json",
      "hook.js",
      "unused.json",
      "NUL.json",
    ]) {
      await invalid(pluginZip({ ...entries, [extra]: "{}" }));
    }
    for (const patch of [
      { format: 1 },
      { visualApi: 2 },
      { version: "latest" },
      { scripts: ["run"] },
      { preview: "missing.json" },
      { contributes: { progressFill: "../meter.json" } },
      { contributes: { progressFill: "README.md" } },
    ]) {
      await invalid(pluginZip({ ...entries, "manifest.json": { ...manifest, ...patch } }));
    }
    await invalid(pluginZip({ ...entries, "meter.json": new Uint8Array([0xff]) }));
    await invalid(pluginZip({ ...entries, "meter.json": [{ paint: "url(bad)" }] }));
    await invalid(pluginZip({ ...entries, "manifest.json": " ".repeat(16385) }));
    await invalid(
      pluginZip({
        ...entries,
        "manifest.json": { ...manifest, preview: "preview.json" },
        "preview.json": " ".repeat(16385),
      }),
    );
    await invalid(
      pluginZip({
        ...entries,
        ...Object.fromEntries(Array.from({ length: 255 }, (_, i) => ["sheet" + i + ".json", "[]"])),
      }),
    );
  });

  it("rejects truncated, encrypted, linked, corrupt and mis-sized entries before installation", async () => {
    const original = pluginZip(entries);
    await invalid(original.slice(0, -1));
    for (const corrupt of [
      (view: DataView, at: number) => view.setUint32(at + 38, 0xa0000000, true),
      (view: DataView, at: number) => view.setUint16(at + 8, 1, true),
      (view: DataView, at: number) => view.setUint32(at + 24, 0xffffffff, true),
      (view: DataView, at: number) => view.setUint32(at + 42, 64, true),
      (view: DataView) => view.setUint8(30, 65),
      (view: DataView, at: number) => {
        view.setUint32(at + 16, 1, true);
        view.setUint32(14, 1, true);
      },
      (view: DataView, at: number) => {
        view.setUint32(at + 24, 5, true);
        view.setUint32(22, 5, true);
      },
    ]) {
      const bytes = original.slice();
      const view = new DataView(bytes.buffer);
      corrupt(view, view.getUint32(bytes.length - 6, true));
      await invalid(bytes);
    }
    // Duplicate a documentation entry without changing its name length or checksum.
    const duplicate = pluginZip({ ...entries, LICENSE: "first", READMEa: "second" }, 0);
    const name = new TextEncoder().encode("READMEa");
    for (let i = 0; i < duplicate.length; i++) {
      if (name.every((byte, j) => duplicate[i + j] === byte))
        duplicate.set(new TextEncoder().encode("LICENSE"), i);
    }
    await invalid(duplicate);
  });

  it("resolves named symbols, all three motion phases and author previews as one snapshot", async () => {
    const mark = ["#ffffff", "M0 0H2V1Z"];
    const shot = [["pin", 0, 0, 1, 0]];
    const poses = (length: number) => Array.from({ length }, () => shot);
    const theme = {
      palette: "palette.json",
      symbols: ["icons.json"],
      wallpaper: "diamond-grid",
      spinner: "pin",
      composerCorners: Array(4).fill("pin"),
      toolCorners: Array(4).fill("face"),
      railCompanion: {
        body: "face",
        foreground: "pin",
        dream: "pin",
        badge: "face",
        pressed: ["pin", "face", "pin"],
        pressedHeight: 28,
        running: { wake: "wake.json", awake: "awake.json", sleep: "sleep.json" },
      },
    };
    const archive = {
      "manifest.json": {
        ...manifest,
        preview: "preview.json",
        contributes: { darkTheme: "theme.json", visuals: "visuals.json" },
      },
      "theme.json": theme,
      "palette.json": {
        canvas: "#000000",
        panel: "#101010",
        card: "#111111",
        text: "#ffffff",
        muted: "#dddddd",
        accent: "#cceeff",
        highlight: "#ffaacc",
      },
      "icons.json": [
        ["pin", [mark]],
        ["face", shot],
      ],
      "wake.json": poses(13),
      "awake.json": poses(4),
      "sleep.json": poses(4),
      "visuals.json": { styles: [{ target: "sentMessage", radius: 5 }] },
      "preview.json": {
        format: 1,
        cards: [
          {
            id: "sample",
            title: "Sample",
            surface: "chat",
            blocks: [{ type: "frame", style: "sent", title: "Message", text: "Hi" }],
          },
        ],
      },
    };
    const result = await review(pluginZip(archive));
    if (result.kind !== "review") throw new Error("Expected theme");
    const resolved = result.plugin.slots.darkTheme;
    const running = resolved?.railCompanion?.running;
    if (!resolved || running === undefined) throw new Error("Missing poses");
    expect(resolved.symbols[running]).toHaveLength(21);
    const pressed = resolved.railCompanion?.pressed;
    if (pressed === undefined) throw new Error("Missing compact poses");
    expect(resolved.symbols[pressed]).toHaveLength(3);
    expect(resolved.railCompanion?.pressedHeight).toBe(28);
    expect(result.plugin.preview).toEqual(archive["preview.json"]);
    expect(result.plugin.slots.visuals).toEqual(archive["visuals.json"]);
    for (const patch of [
      { "wake.json": poses(12) },
      {
        "icons.json": [
          ["pin", shot],
          ["face", [mark]],
        ],
      },
      { "icons.json": [...archive["icons.json"], ["pin", [mark]]] },
      { "icons.json": [...archive["icons.json"], ["bad", [["url(bad)", "M0 0Z"]]]] },
      { "theme.json": { ...theme, spinner: "nope" } },
      { "theme.json": { ...theme, railCompanion: { ...theme.railCompanion, pressedHeight: 0 } } },
      { "theme.json": { ...theme, railCompanion: { ...theme.railCompanion, pressed: undefined } } },
      {
        "theme.json": {
          ...theme,
          railCompanion: { ...theme.railCompanion, pressed: ["pin", "face", "missing"] },
        },
      },
      { "visuals.json": { styles: [{ target: "body", radius: 7 }] } },
    ]) {
      await invalid(pluginZip({ ...archive, ...patch }));
    }
  });
});
