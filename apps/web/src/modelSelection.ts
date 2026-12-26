import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT,
  DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  isPluginProviderAccount,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@cafecode/contracts";
import {
  createModelSelection,
  isCodexDaybreakAlias,
  normalizeModelSlug,
  resolveSelectableModel,
} from "@cafecode/shared/model";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { UnifiedSettings } from "@cafecode/contracts/settings";
import {
  getDefaultServerModel,
  getProviderModels,
  resolveSelectableProvider,
} from "./providerModels";
import { ModelEsque } from "./components/chat/providerIconUtils";
import { type ProviderInstanceEntry, deriveProviderInstanceEntries } from "./providerInstances";
import { sortModelsForProviderInstance } from "./modelOrdering";

const MAX_CUSTOM_MODEL_COUNT = 32;
export const MAX_CUSTOM_MODEL_LENGTH = 256;
const DEFAULT_TEXT_GENERATION_INSTANCE_ID = ProviderInstanceId.make("codex");

/** These drivers accept only model IDs returned by their native catalogs. */
export function supportsCustomModels(driver: ProviderDriverKind | null): boolean {
  return driver !== "gemini" && driver !== "muse";
}

/**
 * Resolve the custom-model list for a given instance, preferring the
 * instance's own `providerInstances[id].config.customModels` blob when
 * present and falling back to the legacy per-kind
 * `settings.providers[kind].customModels` bucket for default instances only.
 *
 * The Settings UI promotes the legacy bucket into an explicit
 * `providerInstances[defaultId]` entry on every edit (the "migrate on
 * first write" scheme documented in
 * `ProviderInstanceRegistryHydration`), so this helper exists primarily
 * so readers pick up that promotion immediately — and so first-time
 * viewers on pre-migration settings still see their legacy list on
 * default slots. Custom instances intentionally do not read the legacy
 * per-driver bucket; otherwise one custom model added to `claude_openrouter`
 * can appear on the stock `claudeAgent` instance.
 */
function readInstanceCustomModels(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
): ReadonlyArray<string> {
  if (!supportsCustomModels(driverKind)) return [];
  const instance = settings.providerInstances?.[instanceId];
  const config = instance?.config;
  if (isPluginProviderAccount(config)) return [];
  if (config !== null && typeof config === "object") {
    const value = (config as Record<string, unknown>).customModels;
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === "string");
    }
  }
  const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
  if (instanceId !== defaultInstanceId) {
    return [];
  }
  const legacyProviders = settings.providers as Record<
    string,
    { readonly customModels: ReadonlyArray<string> } | undefined
  >;
  return legacyProviders[driverKind]?.customModels ?? [];
}

export interface AppModelOption {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  isCustom: boolean;
  isDefault?: boolean;
}

function toAppModelOption(model: ServerProvider["models"][number]): AppModelOption {
  const option: AppModelOption = {
    slug: model.slug,
    name: model.name,
    isCustom: model.isCustom,
  };
  if (model.shortName) option.shortName = model.shortName;
  if (model.subProvider) option.subProvider = model.subProvider;
  if (model.isDefault) option.isDefault = true;
  return option;
}

function readInstanceModelPreferences(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
): { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> } {
  return (
    settings.providerModelPreferences?.[instanceId] ?? {
      hiddenModels: [],
      modelOrder: [],
    }
  );
}

function applyInstanceModelPreferences(
  options: ReadonlyArray<AppModelOption>,
  preferences: {
    readonly hiddenModels: ReadonlyArray<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
  driver: ProviderDriverKind,
): AppModelOption[] {
  const hiddenModels = new Set(preferences.hiddenModels);
  const visible = options.filter((option) => option.isCustom || !hiddenModels.has(option.slug));
  const nativeDefaultOrder =
    preferences.modelOrder.length === 0
      ? visible
          .filter((option) => !option.isCustom && option.isDefault)
          .map((option) => option.slug)
      : [];
  return sortModelsForProviderInstance(visible, {
    modelOrder:
      preferences.modelOrder.length > 0
        ? preferences.modelOrder
        : nativeDefaultOrder.length > 0
          ? nativeDefaultOrder
          : driver === "codex"
            ? [DEFAULT_MODEL]
            : [],
  });
}

export function normalizeCustomModelSlugs(
  models: Iterable<string | null | undefined>,
  builtInModelSlugs: ReadonlySet<string>,
  provider: ProviderDriverKind = ProviderDriverKind.make("codex"),
): string[] {
  const normalizedModels: string[] = [];
  const seen = new Set<string>();

  for (const candidate of models) {
    const normalized = normalizeModelSlug(candidate, provider);
    if (
      !normalized ||
      (provider === "codex" && isCodexDaybreakAlias(normalized)) ||
      normalized.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(normalized) ||
      seen.has(normalized)
    ) {
      continue;
    }

    seen.add(normalized);
    normalizedModels.push(normalized);
    if (normalizedModels.length >= MAX_CUSTOM_MODEL_COUNT) {
      break;
    }
  }

  return normalizedModels;
}

export function getAppModelOptions(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
  _selectedModel?: string | null,
): AppModelOption[] {
  const options: AppModelOption[] = getProviderModels(providers, provider)
    .filter((model) => provider !== "codex" || !isCodexDaybreakAlias(model.slug))
    .map(toAppModelOption);
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    getProviderModels(providers, provider)
      .filter((model) => !model.isCustom)
      .map((model) => model.slug),
  );

  // Read from the default instance's config first (that's where edits
  // now land), falling back to the legacy per-kind bucket so unmigrated
  // settings and the initial render before the first write both still
  // see the user's authored custom models.
  const defaultInstanceId = defaultInstanceIdForDriver(provider);
  const customModels = readInstanceCustomModels(settings, defaultInstanceId, provider);
  for (const slug of normalizeCustomModelSlugs(customModels, builtInModelSlugs, provider)) {
    if (seen.has(slug)) {
      continue;
    }

    seen.add(slug);
    options.push({
      slug,
      name: slug,
      isCustom: true,
    });
  }

  return applyInstanceModelPreferences(
    options,
    readInstanceModelPreferences(settings, defaultInstanceId),
    provider,
  );
}

/**
 * Instance-scoped variant of {@link getAppModelOptions}. Built-in models
 * come from the instance's own `entry.models` snapshot (rather than the
 * first-matching-kind fallback in `getProviderModels`), so each custom
 * instance gets the precise model list its driver reported. Custom model
 * slugs come from the instance's own `providerInstances[id].config.customModels`
 * when present, falling back to the legacy per-kind
 * `settings.providers[driverKind].customModels` bucket for default
 * instances only. This keeps two instances of the same kind from leaking
 * custom slugs into each other.
 */
export function getAppModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
): AppModelOption[] {
  const options: AppModelOption[] = entry.models
    .filter((model) => entry.driverKind !== "codex" || !isCodexDaybreakAlias(model.slug))
    .map(toAppModelOption);
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    entry.models.filter((model) => !model.isCustom).map((model) => model.slug),
  );

  const customModels = entry.snapshot.pluginDriver
    ? []
    : readInstanceCustomModels(settings, entry.instanceId, entry.driverKind);
  const normalizer = entry.driverKind;
  for (const slug of normalizeCustomModelSlugs(customModels, builtInModelSlugs, normalizer)) {
    if (seen.has(slug) || (entry.driverKind === "codex" && isCodexDaybreakAlias(slug))) {
      continue;
    }

    seen.add(slug);
    options.push({ slug, name: slug, isCustom: true });
  }

  return applyInstanceModelPreferences(
    options,
    readInstanceModelPreferences(settings, entry.instanceId),
    entry.driverKind,
  );
}

export function resolveAppModelSelection(
  provider: ProviderDriverKind,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
): string {
  // An empty registry is the bootstrap/reconnect gap, not evidence that a
  // saved model disappeared. Preserve the explicit choice until a catalog
  // can validate it; otherwise a new bundled default (such as Astra) silently
  // replaces existing thread and draft selections before providers hydrate.
  if (providers.length === 0) {
    return (
      normalizeModelSlug(selectedModel, provider) ?? getDefaultServerModel(providers, provider)
    );
  }
  const resolvedProvider = resolveSelectableProvider(providers, provider);
  const options = getAppModelOptions(settings, providers, resolvedProvider, selectedModel);
  return (
    resolveSelectableModel(resolvedProvider, selectedModel, options) ??
    getDefaultServerModel(providers, resolvedProvider)
  );
}

export function resolveAppModelSelectionForInstance(
  instanceId: ProviderInstanceId,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
  { retainUnconfirmedCodexModel = false }: { readonly retainUnconfirmedCodexModel?: boolean } = {},
): string | null {
  const entry = deriveProviderInstanceEntries(providers).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  const options = entry ? getAppModelOptionsForInstance(settings, entry) : [];
  // The owner-approved slug is exact. Replacing it with the new revision's
  // first model would silently redirect the next prompt.
  if (
    entry?.snapshot.pluginDriver ||
    isPluginProviderAccount(settings.providerInstances?.[instanceId]?.config)
  ) {
    return selectedModel ?? options[0]?.slug ?? "";
  }
  if (entry?.isAvailable === false && selectedModel) return selectedModel;
  const listedModel = entry && resolveSelectableModel(entry.driverKind, selectedModel, options);
  if (listedModel) return listedModel;

  // Startup, reconnect and historical snapshots can all present fewer models
  // than the account actually supports. A missing row in those snapshots
  // cannot displace this exact account's saved model.
  if (retainUnconfirmedCodexModel && entry?.snapshot.codexModelCatalogSource !== "native") {
    const driver =
      entry?.driverKind ??
      settings.providerInstances?.[instanceId]?.driver ??
      (instanceId === "codex" ? "codex" : undefined);
    const slug = driver === "codex" ? normalizeModelSlug(selectedModel) : null;
    if (
      slug &&
      !isCodexDaybreakAlias(slug) &&
      !readInstanceModelPreferences(settings, instanceId).hiddenModels.includes(slug)
    ) {
      return slug;
    }
  }

  return options[0]?.slug ?? entry?.models[0]?.slug ?? null;
}

/**
 * Instance-keyed model options map. Each configured instance gets its own
 * option list so the model picker can show the same driver's built-in and
 * custom instances side by side without collapsing them.
 */
export function getCustomModelOptionsByInstance(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  _selectedInstanceId?: ProviderInstanceId | null,
  _selectedModel?: string | null,
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> {
  const out = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of deriveProviderInstanceEntries(providers)) {
    out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
  }
  return out;
}

function helperOptions(
  driver: ProviderDriverKind | undefined,
  options: ModelSelection["options"],
): ModelSelection["options"] {
  // Daybreak is a turn/start control, not a supported one-shot CLI option.
  if (driver === "codex") {
    options = options?.filter((option) => option.id !== "cyberAccessProgram");
  }
  // This default belongs only to Cafe's one-shot helper requests. A normal
  // conversation must continue to use its own explicit/native model defaults.
  return driver === "codex" && !options?.some((option) => option.id === "reasoningEffort")
    ? [
        ...(options ?? []),
        { id: "reasoningEffort", value: DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT },
      ]
    : options;
}

export function resolveAppModelSelectionState(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = settings.textGenerationModelSelection ?? {
    instanceId: DEFAULT_TEXT_GENERATION_INSTANCE_ID,
    model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  };

  if (providers.length === 0) {
    // An unhydrated catalog cannot revoke the saved helper account, model, or
    // traits. Only infer a custom account's driver from its exact saved config;
    // an arbitrary account id is not evidence that it uses Codex.
    const driver =
      settings.providerInstances?.[selection.instanceId]?.driver ??
      (selection.instanceId === DEFAULT_TEXT_GENERATION_INSTANCE_ID
        ? ProviderDriverKind.make("codex")
        : undefined);
    return createModelSelection(
      selection.instanceId,
      selection.model,
      helperOptions(driver, selection.options),
    );
  }
  const entries = deriveProviderInstanceEntries(providers);
  const selectedEntry = entries.find(
    (entry) => entry.instanceId === selection.instanceId && entry.enabled && entry.isAvailable,
  );
  const entry =
    selectedEntry ?? entries.find((candidate) => candidate.enabled && candidate.isAvailable);
  if (entry) {
    // When the instance changed due to fallback (e.g. selected instance was disabled),
    // don't carry over the old instance's model — use the fallback instance's default.
    const selectedModel = selectedEntry
      ? selection.model
      : entry.driverKind === "codex"
        ? DEFAULT_GIT_TEXT_GENERATION_MODEL
        : null;
    const model =
      // Helpers execute the requested slug directly. A stale or partial model
      // catalog is not authority to display a different, unrequested model.
      selectedModel ??
      resolveAppModelSelectionForInstance(entry.instanceId, settings, providers, selectedModel) ??
      entry.models[0]?.slug ??
      DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind];
    if (!model) {
      return createModelSelection(entry.instanceId, "", []);
    }
    const provider = entry.driverKind;
    const requestedOptions = helperOptions(provider, selectedEntry ? selection.options : undefined);
    const descriptors = entry.models.find(
      (candidate) => candidate.slug === normalizeModelSlug(model, provider),
    )?.capabilities?.optionDescriptors;
    const { modelOptionsForDispatch } = getComposerProviderState({
      provider,
      model,
      models: entry.models,
      prompt: "",
      modelOptions: requestedOptions,
    });

    // Without descriptors there is nothing authoritative to validate against.
    // Preserve the options the server will use rather than silently erase them.
    return createModelSelection(
      entry.instanceId,
      model,
      helperOptions(provider, descriptors?.length ? modelOptionsForDispatch : requestedOptions),
    );
  }

  const provider = resolveSelectableProvider(providers, null);

  // When the provider changed due to fallback (e.g. selected provider was disabled),
  // don't carry over the old provider's model — use the fallback provider's default.
  const selectedModel = provider === "codex" ? DEFAULT_GIT_TEXT_GENERATION_MODEL : null;
  const model = selectedModel ?? resolveAppModelSelection(provider, settings, providers, null);
  const models = getProviderModels(providers, provider);
  const requestedOptions = helperOptions(provider, undefined);
  const descriptors = models.find(
    (candidate) => candidate.slug === normalizeModelSlug(model, provider),
  )?.capabilities?.optionDescriptors;
  const { modelOptionsForDispatch } = getComposerProviderState({
    provider,
    model,
    models,
    prompt: "",
    modelOptions: requestedOptions,
  });

  return createModelSelection(
    defaultInstanceIdForDriver(provider),
    model,
    helperOptions(provider, descriptors?.length ? modelOptionsForDispatch : requestedOptions),
  );
}
