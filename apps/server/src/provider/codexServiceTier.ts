import type { ModelSelection, ProviderInstanceId, ServerProviderModel } from "@cafecode/contracts";
import { getModelSelectionOptionValue, supportsLegacyCodexFastTier } from "@cafecode/shared/model";

/** Private, runtime-bound native routing evidence; never a billing receipt. */
export interface CodexServiceTierSnapshot {
  readonly providerThreadId: string;
  readonly serviceTier: string | undefined;
}

export function readCodexServiceTier(value: string | null | undefined): string | undefined {
  // Codex 0.160.0's native config snapshot uses null for standard routing.
  // An omitted experimental field from an older runtime carries no evidence.
  if (value === null) return "default";
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : undefined;
}

export function observeCodexServiceTier(input: {
  readonly current: CodexServiceTierSnapshot | undefined;
  readonly providerThreadId: string;
  readonly serviceTier: string | null | undefined;
}): CodexServiceTierSnapshot {
  const serviceTier = readCodexServiceTier(input.serviceTier);
  // Missing/invalid metadata cannot clear matching known native settings.
  if (serviceTier === undefined && input.current?.providerThreadId === input.providerThreadId) {
    return input.current;
  }
  return { providerThreadId: input.providerThreadId, serviceTier };
}

export function resolveCodexTurnServiceTier(input: {
  readonly providerThreadId: string;
  readonly snapshot: CodexServiceTierSnapshot | undefined;
  readonly requestedTier: string | undefined;
}): string | undefined {
  return (
    readCodexServiceTier(input.requestedTier) ??
    (input.snapshot?.providerThreadId === input.providerThreadId
      ? input.snapshot.serviceTier
      : undefined)
  );
}

export function acknowledgeCodexServiceTier(input: {
  readonly current: CodexServiceTierSnapshot | undefined;
  readonly admitted: CodexServiceTierSnapshot | undefined;
  readonly providerThreadId: string;
  readonly requestedTier: string | undefined;
}): CodexServiceTierSnapshot | undefined {
  // A native settings notification is newer than the admitted snapshot. A
  // delayed ACK may retain an explicit choice only if no observation replaced
  // that snapshot; it must never overwrite newer settings or another root.
  if (input.current !== input.admitted || input.requestedTier === undefined) return input.current;
  return observeCodexServiceTier({
    current: input.current,
    providerThreadId: input.providerThreadId,
    serviceTier: input.requestedTier,
  });
}

/** Resolve only this account's selection. Native ids are opaque catalogue
 * values, never aliases or inferred prices. Legacy Fast retains its exact old
 * mapping; an unset Cafe selection explicitly requests Standard rather than
 * inheriting a native paid tier. Canonical Fast accepts its equivalent legacy capability, while new
 * exact tiers still require model-specific modern catalogue evidence. */
export function resolveCodexServiceTier(
  selection: ModelSelection | undefined,
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<ServerProviderModel> | undefined,
  policy: "initial" | "recheck-missing-tier" = "initial",
): { readonly serviceTier?: string; readonly error?: string; readonly missingFromCatalog?: true } {
  // Codex's pinned protocol config_types.rs defines `default` as the explicit
  // standard-routing sentinel (not a catalogue id). Omission retains native
  // settings, which may be priority even while Cafe's unset Fast control shows
  // Off. Resolve absence at the request boundary, never by relabeling native
  // observations or changing the user's provider configuration on disk.
  if (selection === undefined) return { serviceTier: "default" };
  if (selection.instanceId !== instanceId) return {};
  const raw = getModelSelectionOptionValue(selection, "serviceTier");
  const fast = getModelSelectionOptionValue(selection, "fastMode");
  if (raw === undefined && typeof fast !== "boolean") return { serviceTier: "default" };
  const tier = raw ?? (fast ? "priority" : "default");
  if (typeof tier !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(tier)) {
    return {
      error: "The selected Codex service tier is invalid. Choose an available service tier.",
    };
  }
  if (tier === "default") return { serviceTier: tier };
  const model = models?.find((candidate) => candidate.slug === selection.model);
  const descriptor = model?.capabilities?.optionDescriptors?.find(
    (option) => option.id === "serviceTier",
  );
  if (descriptor?.type === "select" && descriptor.options.some((option) => option.id === tier)) {
    return { serviceTier: tier };
  }
  // A backend-native picker can emit `priority` while this daemon still has
  // its independently owned legacy status catalogue. Rejecting that encoding
  // while admitting Fast=true loses the first send for identical native routing.
  // Use only the exact selected model's existing capability, never caller-sent
  // catalogue data. Modern revocation and unadvertised/new tiers remain refused.
  if (tier === "priority" && supportsLegacyCodexFastTier(model?.capabilities)) {
    return { serviceTier: tier };
  }
  // Cached legacy fallback catalogues predate the advertised-tier descriptor.
  // Preserve old saved Fast semantics, but never infer new-tier eligibility
  // from those fallback rows or another model's/account's capabilities.
  // A refresh following an explicit refusal can also return a catalogue
  // without this model. Absence there must not turn a denied Boolean Fast
  // into permission. A real legacy Fast descriptor is still accepted above.
  if (policy === "initial" && raw === undefined && descriptor === undefined)
    return { serviceTier: tier };
  return {
    // Only a well-formed selection on this exact instance can get here.
    // Keep this signal separate from localized/provider-facing prose.
    missingFromCatalog: true,
    error:
      "This Codex model/account no longer advertises the selected service tier. Refresh the model list and choose an available tier.",
  };
}
