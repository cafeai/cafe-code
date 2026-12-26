import "../index.css";
import { expect, it, vi } from "vitest";
import { PluginSurface } from "../renderPlugins/RenderPlugins";
import { PluginViews } from "../renderPlugins/PluginViews";
import { PreviewCards } from "../renderPlugins/PreviewCards";
import { useAtriumPluginTint } from "../renderPlugins/useRenderSlot";
import { visualizationPresentation } from "./visualizations/visualizationPresentation";
import { createScopedBrowserRender } from "./scopedRender.browser.fixture";
import { parseRenderPlugin, type RenderPlugin } from "@cafecode/shared/renderPlugins";
import { ChatFileDocument } from "./chat/ChatFileDocument";
import ChatMarkdown from "./ChatMarkdown";

function plugin(id: string, label: string, color: string) {
  const plugin = parseRenderPlugin(
    JSON.stringify({
      format: 1,
      id,
      name: id,
      slots: {
        visuals: {
          stylesheet:
            "@atrium {tint:" +
            color +
            "} @syntax {keyword:" +
            color +
            "} app { --chart-1:" +
            color +
            " } view#note .body {color:" +
            color +
            "}",
          views: [
            { placement: "chat", id: "note", parts: [{ type: "text", id: "body", text: label }] },
          ],
        },
      },
      preview: {
        format: 1,
        cards: [
          { id: "sample", surface: "chat", title: "Test", blocks: [{ type: "view", id: "note" }] },
        ],
      },
    }),
  );
  if (!plugin) throw new Error("Invalid fixture");
  return plugin;
}
function Tint() {
  return <span data-tint={useAtriumPluginTint("dark")} />;
}
const snippet = 'if (ok) return "test";';
function Scene({ plugins }: { plugins: readonly RenderPlugin[] }) {
  return (
    <PluginSurface scope="app" plugins={plugins}>
      <Tint />
      <PluginViews placement="chat" />
      <ChatMarkdown cwd={undefined} text={"```typescript\n" + snippet + "\n```"} />
      <ChatFileDocument
        text={snippet}
        name="test.ts"
        kind="text"
        line={null}
        interactiveHtml={false}
        wordWrap
      />
    </PluginSurface>
  );
}
it("updates cached Markdown, source tokens, canvas and guest colors without retokenizing", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const pluginA = plugin("ink", "A", "#604238");
  const pluginB = plugin("sand", "B", "#113355");
  const screen = await fixture.render(<Scene plugins={[pluginA, pluginB]} />);
  const root = screen.container;
  const keywords = () =>
    [...root.querySelectorAll("pre span")].filter((s) => s.textContent === "if");
  await fixture.run(() => vi.waitFor(() => expect(keywords()).toHaveLength(2), { timeout: 10000 }));
  const nodes = keywords();
  for (const span of nodes) expect(getComputedStyle(span).color).toBe("rgb(17, 51, 85)");
  expect(root.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe("#113355");
  expect(visualizationPresentation("en").colors.chart1).toBe("#113355");
  await fixture.run(() => screen.rerender(<Scene plugins={[pluginA]} />));
  for (const span of nodes) {
    expect(span.isConnected).toBe(true);
    expect(getComputedStyle(span).color).toBe("rgb(96, 66, 56)");
  }
  expect(visualizationPresentation("en").colors.chart1).toBe("#604238");
  await fixture.run(() => screen.rerender(<Scene plugins={[]} />));
  expect(root.querySelector("[data-tint]")).toBeNull();
  expect(root.querySelector("[data-plugin-view]")).toBeNull();
  for (const span of nodes) expect(getComputedStyle(span).color).not.toBe("rgb(96, 66, 56)");
});
it("renders a preview block only from its owning plugin when IDs overlap", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const a = plugin("ink", "A", "#604238");
  const b = plugin("sand", "B", "#113355");
  const screen = await fixture.render(
    <PluginSurface scope="preview" plugins={[a, b]}>
      <PreviewCards owner={a.id} preview={a.preview!} />
    </PluginSurface>,
  );
  const parts = screen.container.querySelectorAll("[data-view-part]");
  expect(parts.length).toBe(1);
  expect(parts[0]?.textContent).toBe("A");
  expect(getComputedStyle(parts[0]!).color).toBe("rgb(96, 66, 56)");
});
