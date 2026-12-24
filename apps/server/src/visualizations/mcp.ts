import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as Effect from "effect/Effect";
import { z } from "zod";
import type { VisualizationArtifactService } from "./store.ts";
import type { VisualizationSessionAuthority } from "./sessionRuntime.ts";

const inputSchema = z
  .object({
    version: z.literal(1),
    purpose: z.literal("generated-visualization"),
    requestId: z.uuid(),
    source: z
      .string()
      .min(1)
      .max(512 * 1024),
    title: z.string().min(1).max(160),
    assets: z
      .array(
        z
          .object({
            assetId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
            attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
          })
          .strict(),
      )
      .max(16),
    appearance: z.enum(["auto", "light", "dark"]),
    viewport: z
      .object({
        width: z.number().int().min(240).max(1600),
        height: z.number().int().min(80).max(2000),
      })
      .strict()
      .optional(),
  })
  .strict();
const run = async <A, E>(effect: Effect.Effect<A, E>) => {
  try {
    return await Effect.runPromise(effect);
  } catch {
    throw new Error("Visualization could not be completed. Inspect its work-log entry.");
  }
};
// Keep the entire guide in the tool description. Claude can truncate long
// descriptions at 4,096 characters, including any trailing safety guidance.
export const GENERATED_VISUALIZATION_INSTRUCTIONS = `Publish user-requested interactive HTML inline in Cafe Code only with Full access. Publish directly without previews or posters. Publication stores immutable source. Only exact tool completion admits it to chat. Never paste source or private receipts/proofs into chat.
The document runs unsandboxed in the owning page while visible and current persisted Full access permits, and unloads offscreen. Missing or restricted access fails closed. Use bounded self-contained code. No network, CDN, storage, credentials, privileged APIs, parent access or screenshots. Use asset/<assetId> only for this chat's raster attachments. Attachment IDs are opaque. Visibility and publication grant no authority. Expansion belongs to the host. External App actions require separate exact consent.
Follow the user's design. Default to focused chart, table or KPI fragments interleaved with brief prose. Group linked controls or requested dashboards. Omit app chrome, heroes, outer cards, shadows and centered page wrappers. Use a transparent background and full column width (width/max-width:100%, min-width:0, border-box). Wrap or stack labels and controls. Use natural flow through the footer, with progressive disclosure for dense content. Let chat scroll. No 100vh, clipping, nested scroll or horizontal overflow. Measure and recompute plot coordinates and SVG viewBox on resize without stretching text.
Use --foreground, --background, --muted-foreground, --accent, --accent-foreground and --chart-1 through --chart-6 with contrasting light/dark fallbacks. Use vivid colorful marks, hover and selection with labels or patterns too. Give tooltips role=tooltip or data-cafe-tooltip, theme-backed surface, text and border, and wrap within the chart. Use offline DM Sans Variable via --font-sans at about 14px scaled by var(--cafe-interface-scale,1). Reserve --font-mono for code. For canvas text await document.fonts.load with actual computed family, size and style, then document.fonts.ready before measuring or drawing.
Animate charts by default. Play entrance once per document. Preserve state across resize, theme and visibility changes. Animate paths, filters and KPIs together on actual data changes (~650ms). Settle hover and selection quickly. Bound frame rate, stop idle frames and release listeners/resources on teardown. Animate only while document.documentElement.dataset.cafeVisible === 'true' && !document.hidden. Recheck each frame and on cafe-visibility-changed and visibilitychange. Provide static fallbacks for prefers-reduced-motion:reduce or html[data-cafe-reduced-motion=true] including changes, missing helpers, unsupported WebGL and context loss.
Default to the bundled fluid decoration behind each focused chart. Use at most one <canvas data-cafe-fluid aria-hidden="true"></canvas> per document, absolutely positioned inset:0 at 100% width and height inside a relative unit. Keep decorations pointer-events:none. Softly blur only the fluid behind a local 65% theme-background veil. Keep charts, text and controls crisp, opaque and usable independently. The host supplies and budgets continuous visible motion. Never import, imitate, reimplement or override the engine.`;

/** The bridge capability fixes the chat/account/session outside model input.
 * Effect's independent strict UTF-8 decoder is the final payload boundary. */
export function registerVisualizationTools(
  server: McpServer,
  service: VisualizationArtifactService,
  authority: VisualizationSessionAuthority,
) {
  server.registerTool(
    "publish_visualization",
    {
      title: "Publish a visualization",
      description: GENERATED_VISUALIZATION_INSTRUCTIONS,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const receipt = await run(service.publish(authority, input));
      return {
        structuredContent: { visualizationReceipt: receipt },
        content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
      };
    },
  );
}
