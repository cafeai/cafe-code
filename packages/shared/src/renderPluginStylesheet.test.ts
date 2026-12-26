import { describe, expect, it } from "vitest";
import { pluginZip } from "./pluginZip.test.fixture.ts";
import { parseRenderPlugin, pluginSheet, reviewRenderPluginFile } from "./renderPlugins.ts";

const name = { id: "paper", name: "Paper", version: "2.0.0" };
function snapshot(stylesheet: string, extra: Record<string, unknown> = {}) {
  return parseRenderPlugin(
    JSON.stringify({ format: 1, ...name, slots: { visuals: { stylesheet, ...extra } } }),
  );
}
const archive = (
  stylesheet: string,
  extra: Record<string, unknown> = {},
  files: Record<string, unknown> = {},
) =>
  reviewRenderPluginFile(
    new Blob([
      pluginZip({
        "manifest.json": {
          ...name,
          format: 2,
          visualApi: 1,
          contributes: { stylesheet: "style.css", ...extra },
        },
        "style.css": stylesheet,
        ...files,
      }),
    ]),
  );

describe("CSS-like visual packages", () => {
  it("uses the same grammar in a standalone stylesheet and a stored snapshot", async () => {
    const css =
      "/* Desk */ @layout {sidebar:right; composer:top; rail:left} @dark { @media (max-width: 48rem) { chat primaryButton:hover, composer:focus { color:var(--primary); padding: 0.5rem 1rem } } @syntax { keyword: #778899 } @atrium { tint:#fed123; } }";
    const result = await archive(css);
    if (result.kind !== "review") throw new Error("expected CSS review");
    expect(parseRenderPlugin(result.source)).toEqual(snapshot(css));
    const sheet = pluginSheet(result.plugin.slots.visuals!);
    expect(sheet?.layout).toEqual({ sidebar: "right", composer: "top", rail: "left" });
    expect(sheet?.atrium).toEqual({ dark: "#fed123" });
    expect(sheet?.rules).toMatchObject([
      {
        target: "primaryButton",
        within: "chat",
        state: "hover",
        media: "max-width: 48rem",
        scheme: "dark",
      },
      { target: "composer", state: "focus", scheme: "dark" },
      { target: "app", declarations: [["--syntax-keyword", "#778899"]] },
    ]);
  });
  it("validates shared WebP references, including snapshots and missing or duplicated IDs", async () => {
    const encoded = "UklGRigAAABXRUJQVlA4IBwAAABQAQCdASoCAAIAAUAmJZwABDOAAP78wimHkAAA";
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const images = [{ id: "map", file: "map.webp" }];
    const css = "sidebar { background: art(map) center / cover no-repeat }";
    const result = await archive(css, { images }, { "map.webp": bytes });
    expect(result.kind).toBe("review");
    expect(snapshot(css, { images: [{ id: "map", webp: encoded }] })).not.toBeNull();
    expect((await archive(css, { images }, { "map.webp": bytes.slice(2) })).kind).toBe("invalid");
    expect((await archive(css, { images })).kind).toBe("invalid");
    expect(
      snapshot(css, {
        images: [{ id: "map", webp: encoded }],
        art: [{ id: "map", width: 1, height: 1, paths: [["#ffeedd", "M0 0H1"]] }],
      }),
    ).toBeNull();
  });
  it("requires unique view IDs and genuine named view parts and chat state", () => {
    const spec = {
      id: "test",
      placement: "chat",
      parts: [{ type: "text", id: "message", text: "Hey" }],
    };
    const css = "view#test .message:running { color: #e12345; }";
    expect(snapshot(css, { views: [spec] })).not.toBeNull();
    for (const views of [
      [spec, spec],
      [{ ...spec, placement: "sidebar" }],
      [{ ...spec, parts: [...spec.parts, ...spec.parts] }],
      [{ ...spec, collapsed: true }],
      [{ ...spec, placement: "footer" }],
      [{ ...spec, parts: [{ type: "art", id: "message", art: "missing" }] }],
    ])
      expect(snapshot(css, { views })).toBeNull();
    expect(snapshot("view#test .nope { color:red }", { views: [spec] })).toBeNull();
  });
  it("rejects unbounded, malformed or out-of-scope CSS in every ingestion path", async () => {
    for (const css of [
      "",
      "/* empty */",
      "app{}",
      "app{ color:blue } }",
      "@dark {app {color:red}",
      "@light { @dark {app{color:blue}} }",
      ".private{display:none}",
      "chat * {opacity:0}",
      "app:has(input){padding:2px}",
      "sidebar:running{opacity:1}",
      "chat{--app-titlebar-height:1px}",
      "app{--local-x:url(test)}",
      "app{font-family: 'url(a)'}",
      "app{background-image:uRl(abc)}",
      "app{background-image:u\\72l(foo)}",
      "app{background:image-set('x' 1x)}",
      "app{background:var(--local-test,URL(a))}",
      "app{background:art(nope)}",
      "app{color: rgb(1 2 3}",
      "app{color:var(--secret)}",
      "app{animation: missing 1s infinite}",
      "@keyframes a{101%{scale:2}}app{animation:a 1s}",
      "@keyframes a{to{scale:2}}app{animation:a 1s, native 5s}",
      "app{animation-name:host-spin}",
      "@layout{sidebar:bottom}",
      "@dark{@layout{rail:right}}",
      "@atrium{tint:tomato}",
      "@syntax{foo:#000000}",
      "view#ghost{padding:1rem}",
      "chat{color:red;".repeat(70),
      "app{opacity:1}".repeat(257),
      "app{color:red}" + " ".repeat(49152),
    ]) {
      expect(snapshot(css), css.slice(0, 60)).toBeNull();
      expect((await archive(css)).kind, css.slice(0, 60)).toBe("invalid");
    }
  });
});
