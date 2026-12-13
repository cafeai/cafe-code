import {
  GitPluginResult,
  type GitPluginRequest,
  type GitPluginRevision,
  type RenderPluginPreferences,
} from "@cafecode/contracts";
import {
  activeRenderPlugins,
  changePluginLibrary,
  parseRenderPlugin,
  trackedPluginSource,
  type InstalledPlugin,
  type RenderPlugin,
} from "@cafecode/shared/renderPlugins";
import { compareSemverVersions } from "@cafecode/shared/semver";
import * as Schema from "effect/Schema";

export type GitCandidate = {
  kind: "review";
  revision: GitPluginRevision;
  plugin: RenderPlugin;
};
export type GitReview = GitCandidate | Exclude<GitPluginResult, { kind: "review" }>;
export type GitCheck = GitReview | { kind: "checking" | "saveFailed" | "updated" };

export async function reviewGit(request: GitPluginRequest): Promise<GitReview> {
  try {
    const result = await window.desktopBridge?.reviewGitPlugin?.(request);
    if (!Schema.is(GitPluginResult)(result)) return { kind: "unavailable" };
    if (result.kind !== "review") return result;
    const plugin = parseRenderPlugin(result.source);
    const { revision } = result;
    const url = request.kind === "import" ? request.url : request.revision.url;
    if (
      revision.url !== url ||
      !plugin?.version ||
      (revision.tagVersion && revision.tagVersion !== plugin.version)
    )
      return { kind: "invalid" };
    return { kind: "review", revision, plugin };
  } catch {
    return { kind: "unavailable" };
  }
}

// Widening where a plugin can draw requires fresh review, even if its
// publisher calls the change a patch release.
function contributions({ slots }: RenderPlugin) {
  const visuals = slots.visuals;
  return [
    ...new Set([
      ...(slots.darkTheme ? ["darkTheme"] : []),
      ...(slots.progressFill ? ["progressFill"] : []),
      ...(visuals?.palettes ?? []).map((v) => "palette:" + v.scheme),
      ...(visuals?.styles ?? []).map((v) => "style:" + v.target),
      ...(visuals?.layers ?? []).map((v) => "layer:" + v.target),
      ...(visuals?.icons ?? []).map((v) => "icon:" + v.name),
    ]),
  ]
    .sort()
    .join(",");
}

type GitEdit = {
  action: "install" | "replace" | "link" | "update";
  automatic: boolean;
  patch: RenderPluginPreferences;
};

export function gitPluginEdit(
  library: readonly InstalledPlugin[],
  enabled: readonly string[],
  { plugin, revision }: GitCandidate,
  autoUpdate: boolean,
): GitEdit | null {
  const previous = library.find((entry) => entry.plugin?.id === plugin.id);
  const prior = previous?.plugin;
  const pinned = previous?.git?.revision;
  const sameRepo = pinned?.url === revision.url;
  const source = trackedPluginSource(plugin, { revision, autoUpdate });
  if (!source || !plugin.version) return null;
  const install = changePluginLibrary(library, enabled, { kind: "install", source, plugin });
  if (!install) return null;
  if (!prior) return { action: "install", automatic: false, patch: install };
  const exact = JSON.stringify(prior) === JSON.stringify(plugin);
  if (
    sameRepo &&
    pinned.tagVersion &&
    (!revision.tagVersion ||
      (pinned.tagVersion === revision.tagVersion &&
        (pinned.objectId !== revision.objectId || pinned.commit !== revision.commit || !exact)))
  )
    return null;
  if (sameRepo && prior.version && compareSemverVersions(plugin.version, prior.version) < 0)
    return null;

  // A ZIP can be linked without changing the artwork. A different source
  // or contribution set otherwise uses normal replacement (starts off).
  const compatible = sameRepo && contributions(prior) === contributions(plugin);
  const next = library.map((item) => (item === previous ? { source, plugin } : item));
  const fits =
    activeRenderPlugins(next, enabled).length === activeRenderPlugins(library, enabled).length;
  if (!exact && (!compatible || !fits))
    return { action: "replace", automatic: false, patch: install };
  const major = prior.version?.split(".")[0];
  const automatic = !!(
    compatible &&
    pinned.tagVersion &&
    revision.tagVersion &&
    major &&
    major !== "0" &&
    major === plugin.version.split(".")[0] &&
    compareSemverVersions(revision.tagVersion, pinned.tagVersion) > 0
  );
  return {
    action: exact ? "link" : "update",
    automatic,
    patch: { ...install, enabledRenderPlugins: enabled },
  };
}
