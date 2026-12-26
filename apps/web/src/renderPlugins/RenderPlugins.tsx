import { useEffect, useMemo, type ReactNode } from "react";

import {
  useDevicePreferences,
  useDevicePreferencesHydrated,
} from "../hooks/devicePreferencesState";
import { gitPluginUpdates } from "./gitPluginUpdates";
import { syncBrowserChromeTheme } from "../hooks/useTheme";
import {
  activeRenderPlugins,
  readPluginLibrary,
  type RenderPlugin,
} from "@cafecode/shared/renderPlugins";
import { ActivePlugins } from "./useRenderSlot";
import { compileProgressLayer } from "./progressLayer";
import { compileDarkTheme } from "./darkTheme";
import { compileVisuals } from "./visuals";
import paletteCss from "./palette.css?inline";
import darkThemeStyles from "./darkTheme.css?inline";
import { pixelIconStyles } from "./pixelIcons";
import pixelChrome from "./pixelChrome.css?inline";
import rotateSpinner from "./rotateSpinner.css?inline";
import titleBar from "./titleBar.css?inline";
import sidebarStars from "./sidebarStars.css?inline";
import railCompanion from "./railCompanion.css?inline";
import cornerSparkles from "./cornerSparkles.css?inline";
import sweepSpinner from "./sweepSpinner.css?inline";
import "./renderPlugins.css";

// Reuse one stylesheet per surface across all controls. The preview has its
// own namespace, so even a replacement can't restyle an installed plugin.
export function PluginSurface({
  plugins,
  scope,
  children,
}: {
  readonly plugins: readonly RenderPlugin[];
  readonly scope: "app" | "preview";
  readonly children: ReactNode;
}) {
  const { styles, contributions, theme, chrome, previewScheme, customPreview } = useMemo(() => {
    const rules: string[] = [];
    const customPreview = scope === "preview" && plugins.some((plugin) => plugin.preview);
    const theme = plugins.find((plugin) => plugin.slots.darkTheme)?.slots.darkTheme;
    if (theme) {
      rules.push(compileDarkTheme(theme, scope, scope === "app" || customPreview));
      if (scope === "app") {
        rules.push(paletteCss, darkThemeStyles);
        // In forced colors the browser can remove gradients and override mask
        // backgrounds. Keep the native glyphs and spinner visible there.
        rules.push("@media (forced-colors: none) {");
        if (theme.titleBarWebp) rules.push(titleBar);
        if (theme.sidebarStars) rules.push(sidebarStars);
        if (theme.railCompanion) rules.push(railCompanion);
        if (theme.cornerSparkle !== undefined) rules.push(cornerSparkles);
        if (theme.chrome === "pixel") rules.push(pixelChrome, pixelIconStyles());
        rules.push(theme.spinnerMotion === "sweep" ? sweepSpinner : rotateSpinner);
        rules.push("}");
      }
    }
    const modes = new Set<"light" | "dark">();
    const chrome =
      !!theme ||
      plugins.some(
        ({ slots: { visuals } }) =>
          visuals?.palettes ||
          visuals?.stylesheet ||
          visuals?.styles?.some((rule) => rule.target === "app"),
      );
    for (const { slots } of plugins) {
      for (const palette of slots.visuals?.palettes ?? []) modes.add(palette.scheme);
      for (const rule of slots.visuals?.styles ?? []) {
        if (rule.tokens && rule.scheme) modes.add(rule.scheme);
      }
    }

    if (customPreview && theme) {
      rules.push(
        paletteCss.replace(":root.dark", "[data-plugin-theme-preview]"),
        darkThemeStyles.replaceAll(":root.dark", "[data-plugin-theme-preview]"),
      );
    }
    if (customPreview && theme?.railCompanion) {
      rules.push(
        "@media (forced-colors:none){",
        railCompanion.replaceAll(":root.dark", "[data-plugin-theme-preview]"),
        "}",
      );
    }
    const contributions = plugins.map((plugin, index) => {
      const visuals = plugin.slots.visuals;
      const compiled = visuals && compileVisuals(visuals, scope, index);
      if (compiled) rules.push(compiled.css);
      for (const rule of compiled?.sheet?.rules ?? []) {
        if (rule.scheme) modes.add(rule.scheme);
      }
      return {
        visuals: compiled && {
          prefix: compiled.prefix,
          layers: visuals?.layers,
          views: visuals?.views,
          layout: compiled.sheet?.layout,
          atrium: compiled.sheet?.atrium,
          signals: compiled.signals,
        },
        id: plugin.id,
        cornerSparkle: scope === "app" && plugin.slots.darkTheme?.cornerSparkle !== undefined,
        railCompanion: plugin.slots.darkTheme?.railCompanion,
        slots: {
          progressFill: plugin.slots.progressFill?.map((layer, i) => {
            const name = `cafe-plugin-${scope}-${index}-${i}`;
            rules.push(compileProgressLayer(layer, name));
            return <span key={name} className={name} />;
          }),
        },
      };
    });
    return {
      styles: rules.join("\n"),
      contributions,
      theme,
      chrome,
      previewScheme: theme ? "dark" : modes.size === 1 ? [...modes][0] : undefined,
      customPreview,
    };
  }, [plugins, scope]);
  // Mirror the themed surface in browser and mobile chrome after the
  // stylesheet mounts, and read the restored surface after removal.
  const chromeStyles = scope === "app" && chrome ? styles : undefined;
  useEffect(() => {
    if (scope === "app") document.dispatchEvent(new Event("cafe-plugin-theme-change"));
    if (!chromeStyles) return;
    syncBrowserChromeTheme();
    return syncBrowserChromeTheme;
  }, [scope, chromeStyles]);
  return (
    <ActivePlugins.Provider value={contributions}>
      {styles ? <style data-plugin-theme={theme ? scope : undefined}>{styles}</style> : null}
      {theme && scope === "preview" ? (
        <div
          data-visual-preview=""
          data-visual-scheme={previewScheme}
          data-plugin-theme-preview={typeof theme.wallpaper === "string" ? "grid" : "art"}
          data-plugin-chrome={theme.chrome}
        >
          {theme.titleBarWebp && <div data-plugin-title-strip="" aria-hidden="true" />}
          {customPreview ? children : <div data-plugin-theme-sample="">{children}</div>}
        </div>
      ) : scope === "preview" ? (
        <div data-visual-preview="" data-visual-scheme={previewScheme}>
          {children}
        </div>
      ) : (
        children
      )}
    </ActivePlugins.Provider>
  );
}

export function usePluginLibrary() {
  const sources = useDevicePreferences((prefs) => prefs.installedRenderPlugins);
  return useMemo(() => readPluginLibrary(sources), [sources]);
}

export function RenderPlugins({ children }: { readonly children: ReactNode }) {
  const library = usePluginLibrary();
  const hydrated = useDevicePreferencesHydrated();
  useEffect(() => {
    if (hydrated && window.desktopBridge?.reviewGitPlugin) return gitPluginUpdates.start();
  }, [hydrated]);
  const ids = useDevicePreferences((prefs) => prefs.enabledRenderPlugins);
  const plugins = useMemo(() => activeRenderPlugins(library, ids), [library, ids]);
  return (
    <PluginSurface plugins={plugins} scope="app">
      {children}
    </PluginSurface>
  );
}
