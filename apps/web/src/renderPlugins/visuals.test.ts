import { describe, expect, it } from "vitest";
import {
  activeRenderPlugins,
  parseRenderPlugin,
  readPluginLibrary,
  reviewRenderPluginFile,
  simulationRuns,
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
  it("composes the Folio ZIP with legacy palettes and restores its scoped rules", async () => {
    const folio = await example("folio");
    const library = readPluginLibrary([harbor, folio]);
    const active = activeRenderPlugins(library, ["folio", "harbor"]);
    expect(active.map((p) => p.id)).toEqual(["harbor", "folio"]);
    const visuals = active[1]?.slots.visuals;
    if (!visuals) throw new Error("Missing Folio visuals");
    expect(visuals.styles).toContainEqual(
      expect.objectContaining({
        target: "sentMessage",
        within: "chat",
        background: { token: "secondary" },
      }),
    );
    expect(compileVisuals(visuals, "app", 1).css).not.toMatch(/url\("(?!data:image\/svg\+xml,)/);
    expect(activeRenderPlugins(library, ["harbor"])).toEqual([parseRenderPlugin(harbor)]);
  });
  it("installs a reactive ZIP alongside the existing prompt and palette examples", async () => {
    const beacon = await example("beacon");
    const library = readPluginLibrary([signal, beacon, harbor]);
    const active = activeRenderPlugins(library, ["harbor", "beacon", "signal"]);
    expect(active.map((plugin) => plugin.id)).toEqual(["signal", "beacon", "harbor"]);
    expect(active[0]?.preview?.cards[0]?.simulate).toBe("prompt");
    expect(active[1]?.preview?.cards.map((card) => card.simulate)).toContain("completed");
    expect(parseRenderPlugin(beacon)).toEqual(active[1]);
  });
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
  it("accepts new signals in styles, layers and matching previews alongside original rules", () => {
    for (const state of [
      "focus-mode",
      "connecting",
      "responding",
      "compacting",
      "resting",
      "steering",
      "subagents",
      "background",
      "stopped",
      "approval",
      "question",
      "reasoning",
      "tool",
      "completed",
      "error",
      "quotaWarning",
    ]) {
      const card = {
        id: "case",
        title: "A sample",
        surface: "chat",
        simulate: state,
        blocks: [{ type: "frame", style: "composer", title: "Prompt", text: "Hello" }],
      };
      const visuals = {
        art: [drawing],
        layers: [{ ...base, state }],
        styles: ["hover", "focus", "running", "idle", state].map((name) => ({
          target: send.target,
          radius: send.radius,
          state: name,
        })),
      };
      const original = source(visuals, { format: 1, cards: [card] });
      const [entry] = readPluginLibrary([original]);
      expect(entry?.source).toBe(original);
      expect(entry?.plugin).toEqual(JSON.parse(original));
      const rendered = compileVisuals(entry!.plugin!.slots.visuals!, "app", 0);
      expect(rendered.css).toContain(`[data-visual-state~="${state}"]`);
      expect(rendered.css).toContain('[data-visual-running="true"]');
      expect(rendered.css).toContain('[data-visual-running="false"]');
      expect(
        parseRenderPlugin(source({ styles: [send] }, { format: 1, cards: [card] })),
      ).toBeNull();
      // A sent-message rule has no matching frame on this composer-only card.
      expect(
        parseRenderPlugin(source({ styles: [{ ...send, state }] }, { format: 1, cards: [card] })),
      ).toBeNull();
      expect(
        parseRenderPlugin(source({ styles: [{ ...send, target: "sidebar", state }] })),
      ).toBeNull();
    }
  });

  it("simulates detached tasks and interruptions without starting a foreground prompt", () => {
    expect(simulationRuns("prompt")).toBe(true);
    expect(simulationRuns("compacting")).toBe(true);
    expect(simulationRuns("connecting")).toBe(false);
    expect(simulationRuns("background")).toBe(false);
    expect(simulationRuns("stopped")).toBe(false);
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
      { styles: [{ target: "app", within: "composer", radius: 4 }] },
      { styles: [{ target: "button", within: "composer" }] },
      { styles: [{ target: "button", within: "composer,body", radius: 4 }] },
      { styles: [{ target: "button", within: "settings", state: "running", radius: 4 }] },
      { styles: [{ target: "button", tokens: { background: "url(https://example.org)" } }] },
      { styles: [{ target: "button", tokens: { "primary;color:red": "#00aa33" } }] },
      { styles: [{ ...send, background: "url(https://example.org)" }] },
      { styles: [{ ...send, pattern: { size: 16, art: "missing" } }] },
      { styles: [{ ...send, foreground: "#00000000" }] },
      { styles: [{ ...send, css: "position:fixed" }] },
      { styles: [{ ...send, target: "form button" }] },
      { styles: [{ ...send, state: "running", target: "settingsCard" }] },
      { styles: [{ ...send, state: "unknown" }] },
      { styles: [{ ...send, state: 'tool"] body [x="' }] },
      { art: [drawing], layers: [{ ...base, state: "quotaWarning", target: "settingsCard" }] },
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
    const preview = { format: 1, cards: [{ ...card, simulate: "responding" }] };
    const scoped = (target: string, within?: string) =>
      parseRenderPlugin(
        source({ styles: [{ target, within, state: "responding", radius: 1 }] }, preview),
      );
    expect(scoped("sentMessage", "chat")).not.toBeNull();
    expect(scoped("sentMessage", "rail")).toBeNull();
    expect(scoped("primaryButton")).not.toBeNull();
    expect(scoped("primaryButton", "chat")).toBeNull();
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

describe("Lookout theme", () => {
  it("compiles artwork, custom parts, state and keyframes into independent live and preview namespaces", async () => {
    const plugin = parseRenderPlugin(await example("lookout"));
    const visuals = plugin?.slots.visuals;
    if (!visuals) throw new Error("Expected Lookout package");
    const app = compileVisuals(visuals, "app", 1);
    const preview = compileVisuals(visuals, "preview", 0);
    expect(app.sheet?.layout).toEqual({ sidebar: "right", rail: "left", composer: "top" });
    expect(app.sheet?.atrium).toEqual({ light: "#1b9384", dark: "#85dab9" });
    expect(app.css).toContain("preserveAspectRatio%3D%22none%22");
    expect(app.css).toContain("var(--cafe-visual-app-1-art-range)");
    expect(app.css).toContain("var(--cafe-visual-app-1-local-sky)");
    expect(app.css).toContain("@keyframes cafe-visual-app-1-motion-glide");
    expect(app.css).toContain("@media (prefers-reduced-motion:no-preference)");
    expect(app.css).toContain("var(--cafe-plugin-play-state,running)");
    expect(app.css).toContain(
      '[data-visual-running="true"] [data-plugin-view="cafe-visual-app-1-summit"] [data-view-part="status"]',
    );
    expect(preview.css).toContain("@keyframes cafe-visual-preview-0-motion-glide");
    expect(preview.css).not.toContain("cafe-visual-app-");
    expect(preview.css).toContain("--syntax-function:#e0aafa");
    expect(app.css).not.toContain("art(");
  });
  it("namespaces variable references without rewriting a family or a drawing name", () => {
    const { css } = compileVisuals(
      {
        art: [{ id: "art--local-one", width: 3, height: 3, paths: [["#123456", "M0 0H2"]] }],
        stylesheet:
          'app{--local-a--local-b: #123456; font-family:"My--local-font"; color: var( --local-a--local-b); background-image:art(art--local-one)}',
      },
      "app",
      2,
    );
    expect(css).toContain("var(--cafe-visual-app-2-local-a--local-b)");
    expect(css).toContain("var(--cafe-visual-app-2-art-art--local-one)");
    expect(css).toContain('font-family:"My--local-font"');
  });
  it("subscribes to signals used exclusively by stylesheet rules", () => {
    expect(
      compileVisuals({ stylesheet: "chat composer:tool { border-color: red; }" }, "app", 0).signals,
    ).toEqual(["tool"]);
  });
});
