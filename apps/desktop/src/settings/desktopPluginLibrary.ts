import { MAX_INLINE_RENDER_PLUGIN_BYTES, type RenderPluginPreferences } from "@cafecode/contracts";
import type { DesktopPluginCommand, DesktopPluginResult } from "@cafecode/shared/desktopPlugins";
import {
  activeRenderPlugins,
  changePluginLibrary,
  parseRenderPlugin,
  readPluginLibrary,
  reviewRenderPluginFile,
} from "@cafecode/shared/renderPlugins";
import { createHash } from "node:crypto";

const digest = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");

// Re-evaluate the exact library inside the device writer. In particular an
// enable from an old review cannot turn on a replacement with the same ID.
export async function preparePluginCommand(
  current: RenderPluginPreferences,
  command: DesktopPluginCommand,
): Promise<{ result: DesktopPluginResult; patch?: RenderPluginPreferences }> {
  const library = readPluginLibrary(current.installedRenderPlugins);
  const active = activeRenderPlugins(library, current.enabledRenderPlugins);
  if (command.kind === "list") {
    const plugins = library.flatMap(({ plugin, source }) =>
      plugin
        ? [
            {
              id: plugin.id,
              name: plugin.name,
              ...(plugin.version ? { version: plugin.version } : {}),
              ...(plugin.description ? { description: plugin.description } : {}),
              sha256: digest(source),
              enabled: active.includes(plugin),
              darkTheme: !!plugin.slots.darkTheme,
              progressLayers: plugin.slots.progressFill?.length ?? 0,
            },
          ]
        : [],
    );
    return { result: { kind: "library", plugins, unreadable: library.length - plugins.length } };
  }

  const { id } = command;
  const entry = library.find(({ plugin }) => plugin?.id === id);
  if (command.kind === "install") {
    const invalid = { result: { kind: "error", reason: "invalid" } } as const;
    const { archiveBase64 } = command;
    if (typeof archiveBase64 !== "string" || archiveBase64.length > MAX_INLINE_RENDER_PLUGIN_BYTES)
      return invalid;
    const bytes = Buffer.from(archiveBase64, "base64");
    if (bytes.toString("base64") !== archiveBase64) return invalid;
    const review = await reviewRenderPluginFile(new Blob([bytes]));
    if (review.kind !== "review" || review.plugin.id !== id) return invalid;
    const { plugin, source } = review;
    if (
      command.replaceSha256 !== (entry && digest(entry.source)) ||
      (!entry && library.some((item) => !item.plugin && parseRenderPlugin(item.source)?.id === id))
    ) {
      return { result: { kind: "error", reason: "changed" } };
    }
    const patch = changePluginLibrary(library, current.enabledRenderPlugins, {
      kind: "install",
      plugin,
      source,
    });
    if (!patch) return { result: { kind: "error", reason: "full" } };
    return {
      patch,
      result: {
        kind: "saved",
        id,
        installed: true,
        enabled: false,
        sha256: digest(source),
      },
    };
  }
  if (!entry?.plugin) return { result: { kind: "error", reason: "missing" } };
  const sha256 = digest(entry.source);
  if (sha256 !== command.sha256) return { result: { kind: "error", reason: "changed" } };
  if (command.kind === "remove") {
    const patch = changePluginLibrary(library, current.enabledRenderPlugins, {
      kind: "remove",
      entry,
    });
    if (!patch) return { result: { kind: "error", reason: "missing" } };
    return { patch, result: { kind: "saved", id, installed: false, enabled: false, sha256 } };
  }
  const enabledRenderPlugins = active.filter((item) => item.id !== id).map((item) => item.id);
  if (command.enabled) {
    enabledRenderPlugins.push(id);
    if (!activeRenderPlugins(library, enabledRenderPlugins).includes(entry.plugin)) {
      return { result: { kind: "error", reason: "incompatible" } };
    }
  }
  return {
    patch: { installedRenderPlugins: current.installedRenderPlugins, enabledRenderPlugins },
    result: { kind: "saved", id, installed: true, enabled: command.enabled, sha256 },
  };
}
