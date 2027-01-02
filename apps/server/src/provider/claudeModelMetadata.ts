import type {
  ModelCapabilities,
  ProviderOptionDescriptor,
  ServerProviderModel,
} from "@cafecode/contracts";
import { createModelCapabilities } from "@cafecode/shared/model";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";
import * as Schema from "effect/Schema";
import { ProviderOptionDescriptor as ProviderOptionDescriptorSchema } from "@cafecode/contracts";
import claudeModelCatalog from "./Layers/ClaudeModelCatalog.json" with { type: "json" };

export interface ClaudeNativeModel {
  readonly value: string;
  readonly resolvedModel?: string;
  readonly displayName: string;
  readonly supportedEffortLevels?: ReadonlyArray<string>;
  readonly supportsEffort?: boolean;
  readonly supportsFastMode?: boolean;
  readonly supportsAutoMode?: boolean;
}
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_ULTRACODE_MINIMUM_VERSION = "2.1.284";
const ULTRACODE_DESCRIPTOR = Schema.decodeUnknownSync(ProviderOptionDescriptorSchema)(
  claudeModelCatalog.sharedOptionDescriptors.find((descriptor) => descriptor.id === "ultracode"),
);

/**
 * The public Boolean settings key became independent of effort in 2.1.284.
 * Qualify the configured executable, never the imported SDK or an unknown
 * version. Native workflow/account/managed-policy eligibility still wins.
 */
export function supportsClaudeUltracode(version: string | null | undefined): boolean {
  const parsed = typeof version === "string" && version.length <= 64 ? parseSemver(version) : null;
  return (
    typeof version === "string" &&
    parsed !== null &&
    parsed.prerelease.length === 0 &&
    compareSemverVersions(version, CLAUDE_ULTRACODE_MINIMUM_VERSION) >= 0
  );
}

export function gateClaudeUltracodeCapabilities(
  caps: ModelCapabilities,
  version: string | null | undefined,
): ModelCapabilities {
  if (supportsClaudeUltracode(version)) return caps;
  return createModelCapabilities({
    ...caps,
    optionDescriptors: (caps.optionDescriptors ?? []).filter(
      (descriptor) => descriptor.id !== "ultracode",
    ),
  });
}
function clean(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length > max || !value.trim()) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return false;
  }
  return true;
}
const canonical = (value: string) => value.replace(/\[1m\]$/, "");

/** Native initialization is already fetched by the existing admitted probe.
 * Bound and allowlist its model metadata; never trigger an extra query, infer
 * availability from an alias omission, or forward arbitrary option values.
 * https://code.claude.com/docs/en/agent-sdk/typescript#modelinfo
 */
export function normalizeClaudeNativeModels(
  value: unknown,
): ReadonlyArray<ClaudeNativeModel> | undefined {
  if (!Array.isArray(value) || value.length > 128) return undefined;
  const models: ClaudeNativeModel[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || !clean(raw.value, 256) || !clean(raw.displayName, 256))
      continue;
    if (raw.resolvedModel !== undefined && !clean(raw.resolvedModel, 256)) continue;
    if (models.some((model) => model.value === raw.value)) continue;
    const levels =
      Array.isArray(raw.supportedEffortLevels) && raw.supportedEffortLevels.length <= 8
        ? EFFORTS.filter((effort) => raw.supportedEffortLevels.includes(effort))
        : undefined;
    models.push({
      value: raw.value,
      displayName: raw.displayName,
      ...(raw.resolvedModel ? { resolvedModel: raw.resolvedModel } : {}),
      ...(typeof raw.supportsEffort === "boolean" ? { supportsEffort: raw.supportsEffort } : {}),
      ...(typeof raw.supportsFastMode === "boolean"
        ? { supportsFastMode: raw.supportsFastMode }
        : {}),
      ...(typeof raw.supportsAutoMode === "boolean"
        ? { supportsAutoMode: raw.supportsAutoMode }
        : {}),
      // An explicit empty native list is a conclusive account/policy cap, not
      // missing discovery. Dropping it would re-enable the static effort and
      // Ultracode controls after the provider deliberately excluded them.
      ...(levels !== undefined ? { supportedEffortLevels: levels } : {}),
    });
  }
  return models.length ? models : undefined;
}

export function findClaudeNativeModel(
  models: ReadonlyArray<ClaudeNativeModel> | undefined,
  slug: string,
): ClaudeNativeModel | undefined {
  // Native discovery can include both a base model and a [1m] selection.
  // An exact selector's effort and Fast limits must win regardless of row
  // order. Keep the context and alias fallbacks for older saved selections
  // when the provider only advertises a related row.
  const base = canonical(slug);
  return (
    models?.find((model) => model.value === slug) ??
    models?.find((model) => canonical(model.value) === base) ??
    models?.find((model) => model.resolvedModel && canonical(model.resolvedModel) === base)
  );
}

export function reconcileClaudeModelCapabilities(
  caps: ModelCapabilities,
  native: ClaudeNativeModel | undefined,
): ModelCapabilities {
  if (!native) return caps;
  let descriptors: ProviderOptionDescriptor[] = [...(caps.optionDescriptors ?? [])];
  if (native.supportsEffort === false || native.supportedEffortLevels?.length === 0)
    descriptors = descriptors.filter((item) => item.id !== "effort");
  else if (native.supportedEffortLevels) {
    const prior = descriptors.find((item) => item.id === "effort" && item.type === "select");
    const levels = native.supportedEffortLevels;
    const current =
      prior?.type === "select" &&
      typeof prior.currentValue === "string" &&
      levels.includes(prior.currentValue)
        ? prior.currentValue
        : levels.includes("high")
          ? "high"
          : levels[0]!;
    const injected =
      prior?.type === "select"
        ? prior.options.filter((option) => prior.promptInjectedValues?.includes(option.id))
        : [];
    descriptors = descriptors.filter((item) => item.id !== "effort");
    descriptors.push({
      id: "effort",
      label: "Reasoning",
      type: "select",
      currentValue: current,
      options: [
        ...levels.map((id) =>
          Object.assign(
            {
              id,
              label: id === "xhigh" ? "Extra High" : id[0]!.toUpperCase() + id.slice(1),
            },
            id === current ? { isDefault: true } : {},
          ),
        ),
        ...injected,
      ],
      ...(injected.length ? { promptInjectedValues: injected.map((option) => option.id) } : {}),
    });
  }
  if (native.supportsFastMode === false)
    descriptors = descriptors.filter((item) => item.id !== "fastMode");
  else if (native.supportsFastMode === true && !descriptors.some((item) => item.id === "fastMode"))
    descriptors.push({ id: "fastMode", label: "Fast Mode", type: "boolean" });
  // Ultracode is orchestration, never a sixth effort enum or a prompt prefix.
  // Only affirmative native xhigh support can add it to a discovered/custom
  // model; a conclusive native effort exclusion removes stale saved choices.
  if (
    native.supportsEffort === false ||
    (native.supportedEffortLevels !== undefined && !native.supportedEffortLevels.includes("xhigh"))
  ) {
    descriptors = descriptors.filter((descriptor) => descriptor.id !== "ultracode");
  } else if (
    native.supportedEffortLevels?.includes("xhigh") &&
    !descriptors.some((descriptor) => descriptor.id === "ultracode")
  ) {
    descriptors.push({ ...ULTRACODE_DESCRIPTOR });
  }
  return createModelCapabilities({
    ...caps,
    optionDescriptors: descriptors,
    ...(native.supportsAutoMode !== undefined ? { supportsAutoMode: native.supportsAutoMode } : {}),
  });
}

export function reconcileClaudeModels(
  models: ReadonlyArray<ServerProviderModel>,
  native: ReadonlyArray<ClaudeNativeModel> | undefined,
  fallback: ModelCapabilities,
): ReadonlyArray<ServerProviderModel> {
  if (!native) return models;
  const reconciled = models.map((model) => {
    // A catalog row may outlive its display name. Only an exact native ID
    // can rename it. A moving alias such as "default" can describe the
    // same capabilities, but must never relabel a pinned version or a
    // user-defined entry. No display string participates in model routing.
    const metadata = findClaudeNativeModel(native, model.slug);
    return {
      ...model,
      name:
        !model.isCustom &&
        metadata?.value === model.slug &&
        (!metadata.resolvedModel || canonical(metadata.resolvedModel) === canonical(model.slug))
          ? metadata.displayName
          : model.name,
      capabilities: reconcileClaudeModelCapabilities(model.capabilities ?? fallback, metadata),
    };
  });
  for (const model of native) {
    // A native alias resolving to an existing explicit row is metadata for that
    // row, not a duplicate picker entry. Unlisted historical/custom IDs remain
    // available: supportedModels() is a picker, not an exhaustive access list.
    if (
      reconciled.some(
        (row) =>
          row.slug === model.value || row.slug === model.resolvedModel?.replace(/\[1m\]$/, ""),
      )
    )
      continue;
    reconciled.push({
      slug: model.value,
      name: model.displayName,
      isCustom: false,
      capabilities: reconcileClaudeModelCapabilities(fallback, model),
    });
  }
  return reconciled;
}
