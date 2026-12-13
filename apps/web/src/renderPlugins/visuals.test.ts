import { describe, expect, it } from "vitest";
import {
  activeRenderPlugins,
  parseRenderPlugin,
  readPluginLibrary,
  reviewRenderPluginFile,
} from "@cafecode/shared/renderPlugins";
import { readFile } from "node:fs/promises";
import { compileVisuals } from "./visuals";

async function example(name: string) {
  const bytes = await readFile(
    new URL("../../../../docs/examples/" + name + ".cafe-plugin.zip", import.meta.url),
  );
  const review = await reviewRenderPluginFile(new Blob([bytes]));
  if (review.kind !== "review") throw new Error("Expected plugin ZIP");
  return review.source;
}
const harbor = await example("harbor");
const signal = await example("signal");
const drawing = { id: "leaf", width: 12, height: 12, paths: [["#118877", "M0 0H10V10Z"]] };
const base = { target: "composer", art: "leaf", size: 16 };
const send = { target: "sentMessage", radius: 3 };
const source = (visuals: unknown, preview?: unknown) =>
  JSON.stringify({ format: 1, id: "leaf", name: "Leaf", slots: { visuals }, preview });

const withCards = (...cards: unknown[]) =>
  parseRenderPlugin(source({ styles: [send] }, { format: 1, cards }));

describe("visual contributions", () => {
  it("composes a two-mode theme, a prompt effect and a single style without requiring a preset", () => {
    const tiny = source({ styles: [send] });
    const library = readPluginLibrary([harbor, signal, tiny]);
    const plugins = activeRenderPlugins(library, ["leaf", "signal", "harbor"]);
    expect(plugins.map((p) => p.id)).toEqual(["harbor", "signal", "leaf"]);
    expect(plugins[0]?.slots.visuals?.palettes?.map((p) => p.scheme)).toEqual(["dark", "light"]);
    expect(plugins.every((p) => !p.slots.darkTheme)).toBe(true);
    expect(activeRenderPlugins(library, ["signal"]).map((p) => p.id)).toEqual(["signal"]);
    expect(parseRenderPlugin(signal)).toEqual(plugins[1]);
  });
  it("keeps named artwork local to its plugin and only generates host-owned image URLs", () => {
    const visuals = parseRenderPlugin(
      source({
        art: [drawing],
        icons: [{ name: "paperclip", art: "leaf" }],
        styles: [{ target: "sidebar", pattern: { art: "leaf", size: 20 } }],
        layers: [
          { ...base, state: "idle", animation: { seconds: 1, frames: [{}, { art: "leaf" }] } },
        ],
      }),
    )?.slots.visuals;
    if (!visuals) throw new Error("Expected a valid drawing");
    const app = compileVisuals(visuals, "app", 0);
    const other = compileVisuals(visuals, "app", 1);
    const preview = compileVisuals(visuals, "preview", 0);
    expect(app.css).toContain("data:image/svg+xml,");
    expect(app.css).not.toMatch(/url\("(?!data:image\/svg\+xml,)/);
    expect(other.css).not.toContain(app.prefix);
    expect(preview.css).not.toContain(app.prefix);
  });
  it("rejects foreign selectors, unsafe data, unsupported states and incomplete drawings", () => {
    for (const visuals of [
      {},
      { art: [drawing] },
      { styles: [{ target: "app" }] },
      { styles: [{ ...send, background: "url(https://example.org)" }] },
      { styles: [{ ...send, pattern: { size: 16, art: "missing" } }] },
      { styles: [{ ...send, foreground: "#00000000" }] },
      { styles: [{ ...send, css: "position:fixed" }] },
      { styles: [{ ...send, target: "form button" }] },
      { styles: [{ ...send, state: "running", target: "settingsCard" }] },
      { styles: [{ ...send, edge: { side: "left", size: 9, color: "#112233" } }] },
      { art: [drawing], icons: [{ name: "x,body", art: "leaf" }] },
      { art: [drawing], icons: [{ name: "x", art: "other" }] },
      { art: [drawing, drawing], layers: [base] },
      { art: [{ ...drawing, paths: [["#118877", 'M0 0"/><script>']] }], layers: [base] },
      { art: [{ ...drawing, id: "a;}" }], layers: [base] },
      { art: [drawing], layers: [{ ...base, size: 100 }] },
      {
        art: [drawing],
        layers: [{ ...base, animation: { seconds: 1, frames: [{}, { art: "missing" }] } }],
      },
      { layers: [base] },
    ])
      expect(parseRenderPlugin(source(visuals))).toBeNull();
  });
  it("checks mode, foreground contrast, aggregate work and layer limits before activation", () => {
    const night = parseRenderPlugin(harbor)?.slots.visuals?.palettes?.[0];
    if (!night) throw new Error("Expected a palette");
    expect(parseRenderPlugin(source({ palettes: [night, night] }))).toBeNull();
    expect(parseRenderPlugin(source({ palettes: [{ ...night, scheme: "light" }] }))).toBeNull();
    expect(
      parseRenderPlugin(
        source({ palettes: [{ ...night, colors: { ...night.colors, text: night.colors.card } }] }),
      ),
    ).toBeNull();
    const moving = {
      ...base,
      animation: { seconds: 1, frames: Array.from({ length: 64 }, () => ({})) },
    };
    expect(
      parseRenderPlugin(
        source({ art: [drawing], layers: Array.from({ length: 5 }, () => moving) }),
      ),
    ).toBeNull();
    const many = Array.from({ length: 16 }, () => base);
    const one = source({ art: [drawing], layers: many });
    const two = JSON.stringify({
      format: 1,
      id: "meter",
      name: "Meter",
      slots: { progressFill: Array.from({ length: 16 }, () => ({ paint: "#221133" })) },
    });
    const library = readPluginLibrary([one, two, signal]);
    expect(activeRenderPlugins(library, ["leaf", "meter"])).toHaveLength(2);
    expect(activeRenderPlugins(library, ["leaf", "meter", "signal"])).toEqual([]);
  });
  it("keeps preview cards declarative and verifies that simulations match the supplied content", () => {
    const card = {
      id: "note",
      title: "Note",
      surface: "chat",
      blocks: [{ type: "frame", style: "sent", title: "Sent", text: "Hello" }],
    };
    expect(withCards(card)?.preview?.cards).toEqual([card]);
    expect(withCards(card, card)).toBeNull();
    for (const patch of [
      { title: "\u202ePlay" },
      { simulate: "prompt" },
      { blocks: [{ type: "companion" }] },
      { blocks: [{ type: "palette" }] },
      { blocks: [{ type: "script", url: "https://example.org" }] },
      { blocks: [{ type: "activity", idle: "Idle", running: "Active" }] },
      { blocks: [{ type: "meter", label: "Usage", value: 101 }] },
    ])
      expect(withCards({ ...card, ...patch })).toBeNull();
  });
});
