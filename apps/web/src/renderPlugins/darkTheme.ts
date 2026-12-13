import type { DarkTheme } from "@cafecode/shared/renderPlugins";

import { fonts, vectorImage, drawPath } from "./paint";

export function compileDarkTheme(
  theme: DarkTheme,
  scope: "app" | "preview",
  includeCompanion = scope === "app",
) {
  const {
    colors,
    symbols,
    wallpaper,
    toolCorners,
    composerCorners,
    sidebarStars,
    cornerSparkle,
    railCompanion,
  } = theme;
  function draw(i: number): string {
    return symbols[i]!.map((item) => {
      if (item.length === 5) {
        const [paint, d, stroke, width, angle] = item;
        return `<g transform="translate(${d} ${stroke}) rotate(${angle}) scale(${width})">${draw(paint)}</g>`;
      }
      return drawPath(item);
    }).join("");
  }
  function image(i: number, w = 24, h = 24) {
    return vectorImage(draw(i), w, h, theme.chrome === "pixel");
  }
  function frame(ids: typeof toolCorners) {
    return ids.map((id) => image(id)).join(",");
  }
  const target = scope === "app" ? ":root.dark" : "[data-plugin-theme-preview]";
  const grid = typeof wallpaper === "string";
  return `${target} {
    --theme-canvas:${colors.canvas}; --theme-panel:${colors.panel}; --theme-card:${colors.card};
    --theme-text:${colors.text}; --theme-muted:${colors.muted};
    --theme-accent:${colors.accent}; --theme-highlight:${colors.highlight};
    --theme-wallpaper:${grid ? "none" : image(...wallpaper)};
    ${grid ? "--theme-grid-size:1.5rem; --theme-grid-opacity:12%; --theme-copy-backing:transparent;" : ""}
    --theme-grid-angle:${wallpaper === "diamond-grid" ? "45deg" : "0deg"};
    --theme-grid-feather:${wallpaper === "diamond-grid" ? "0.8px" : "0px"};
    ${theme.titleBarWebp ? `--theme-title-art:url("data:image/webp;base64,${theme.titleBarWebp}");` : ""}
    ${colors.sidebar ? `--theme-sidebar:${colors.sidebar};` : ""}
    ${sidebarStars ? `--theme-stars:${image(...sidebarStars)};--theme-star-size:${sidebarStars[1] / 16}rem ${sidebarStars[2] / 16}rem;` : ""}
    ${cornerSparkle !== undefined ? `--theme-sparkle:${image(cornerSparkle)};` : ""}
    ${
      railCompanion && includeCompanion
        ? `
      --theme-rail-body:${image(railCompanion.body, 44, 30)};
      --theme-rail-foreground:${image(railCompanion.foreground, 44, 30)};
      --theme-rail-dream:${image(railCompanion.dream, 8, 8)};
      --theme-rail-badge:${image(railCompanion.badge)};
      ${railCompanion.pressed !== undefined ? `--theme-rail-pressed-height:${railCompanion.pressedHeight ?? 36};--theme-rail-pressed:${image(railCompanion.pressed, 3 * 52, railCompanion.pressedHeight ?? 36)};` : ""}
      ${railCompanion.running !== undefined ? `--theme-rail-poses:${image(railCompanion.running, 21 * 52, 52)};` : ""}
    `
        : ""
    }
    ${theme.typeface ? `--font-sans:${fonts[theme.typeface]};` : ""}
    --theme-tools:${frame(toolCorners)};
    --theme-composer:${frame(composerCorners)};
    --theme-spinner:${image(theme.spinner)};
  }`;
}
