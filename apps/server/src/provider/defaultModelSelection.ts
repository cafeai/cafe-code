import {
  isPluginProviderAccount,
  type ModelSelection,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@cafecode/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { deriveProviderInstanceConfigMap } from "./Layers/ProviderInstanceRegistryHydration.ts";

export class DefaultModelSelectionError extends Data.TaggedError("DefaultModelSelectionError")<{
  readonly message: string;
}> {}

export interface ModelSelectionInput {
  readonly instanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
}

/**
 * Pick the catalog default model for a provider snapshot: prefer an explicit
 * provider-advertised non-custom `isDefault` model, then the first built-in
 * model, and finally the first listed model.
 */
export function selectProviderCatalogDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
): string | undefined {
  return (
    models.find((model) => !model.isCustom && model.isDefault)?.slug ??
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug
  );
}

function effectiveProviderSettings(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined {
  return deriveProviderInstanceConfigMap(settings)[instanceId];
}

/** Account options can outlive a cleared default model. Ordinary preferences
 * still apply, but an inherited Persistent request must belong to the chosen
 * Codex model. Explicit input, project and current-chat options bypass this
 * helper because their owner is already known. */
function instanceOptionsForModel(settings: ProviderInstanceConfig | undefined, model: string) {
  const options = settings?.defaultModelOptions;
  if (settings?.driver !== "codex" || settings.defaultModel === model) return options;
  return options?.filter(
    (option) => option.id !== "reasoningEffort" || option.value !== "persistent",
  );
}

function isUsableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.models.length > 0
  );
}

function canServeImplicitSelection(
  provider: ServerProvider | undefined,
  settings: ServerSettings,
  projectDefaultModelSelection: ModelSelection | null | undefined,
): provider is ServerProvider {
  if (!provider || !provider.enabled || provider.availability === "unavailable") {
    return false;
  }
  const instanceSettings = effectiveProviderSettings(settings, provider.instanceId);
  const matchingProjectModel =
    projectDefaultModelSelection?.instanceId === provider.instanceId
      ? projectDefaultModelSelection.model
      : undefined;
  return (
    instanceSettings?.defaultModel !== undefined ||
    matchingProjectModel !== undefined ||
    selectProviderCatalogDefaultModel(provider.models) !== undefined
  );
}

const validInstanceId = Schema.is(ProviderInstanceId);

function requireSelectableProvider(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: string | undefined,
): Effect.Effect<ServerProvider, DefaultModelSelectionError> {
  if (!validInstanceId(instanceId)) {
    return Effect.fail(
      new DefaultModelSelectionError({ message: "No usable provider instance is configured." }),
    );
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (!provider) {
    return Effect.fail(
      new DefaultModelSelectionError({
        message: `Provider instance '${instanceId}' is not configured.`,
      }),
    );
  }
  if (!provider.enabled || provider.availability === "unavailable") {
    return Effect.fail(
      new DefaultModelSelectionError({
        message: `Provider instance '${instanceId}' is unavailable or disabled.`,
      }),
    );
  }
  return Effect.succeed(provider);
}

function requireExactPluginModel(
  provider: ServerProvider,
  account: ProviderInstanceConfig | undefined,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) {
  if (!provider.pluginDriver && !isPluginProviderAccount(account?.config)) return Effect.void;
  if (
    provider.pluginDriver &&
    provider.status === "ready" &&
    isUsableProvider(provider) &&
    provider.models.some((entry) => entry.slug === model) &&
    !options?.length
  )
    return Effect.void;
  return Effect.fail(
    new DefaultModelSelectionError({
      message: "The approved external provider does not support this model or its options.",
    }),
  );
}

/**
 * Resolve provider, model, and options for a newly created thread.
 *
 * Precedence matches the web composer:
 *   explicit input > configured Cafe settings (`defaultProviderInstanceId`,
 *   per-instance `defaultModel`/`defaultModelOptions`) > project default >
 *   provider catalog default (`isDefault` -> first built-in -> first model).
 */
export function resolveNewThreadModelSelection(params: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly input?: ModelSelectionInput | undefined;
  readonly projectDefaultModelSelection?: ModelSelection | null | undefined;
}): Effect.Effect<ModelSelection, DefaultModelSelectionError> {
  return Effect.gen(function* () {
    const { settings, providers, projectDefaultModelSelection } = params;
    const input = params.input ?? {};
    // Never opt an unrelated prompt into a native plugin because every
    // built-in happens to be down. An explicit plugin default is sticky:
    // requireSelectableProvider must reject it if its package disappeared.
    const firstUsableProvider = providers.find(
      (provider) => !provider.pluginDriver && isUsableProvider(provider),
    );

    const configuredDefaultProvider =
      settings.defaultProviderInstanceId !== null
        ? providers.find((candidate) => candidate.instanceId === settings.defaultProviderInstanceId)
        : undefined;
    const projectDefaultProvider = projectDefaultModelSelection
      ? providers.find(
          (candidate) => candidate.instanceId === projectDefaultModelSelection.instanceId,
        )
      : undefined;

    const implicit = (
      id: ProviderInstanceId | null | undefined,
      provider: ServerProvider | undefined,
    ) => {
      if (!id) return undefined;
      if (
        provider?.pluginDriver ||
        isPluginProviderAccount(settings.providerInstances?.[id]?.config)
      )
        return id;
      return canServeImplicitSelection(provider, settings, projectDefaultModelSelection)
        ? id
        : undefined;
    };
    const provider = yield* requireSelectableProvider(
      providers,
      input.instanceId ??
        implicit(settings.defaultProviderInstanceId, configuredDefaultProvider) ??
        implicit(projectDefaultModelSelection?.instanceId, projectDefaultProvider) ??
        firstUsableProvider?.instanceId,
    );

    const selectedInstanceId = provider.instanceId;
    const instanceSettings = effectiveProviderSettings(settings, selectedInstanceId);
    const matchingProjectSelection =
      projectDefaultModelSelection?.instanceId === selectedInstanceId
        ? projectDefaultModelSelection
        : undefined;

    const selectedModel =
      input.model ??
      instanceSettings?.defaultModel ??
      matchingProjectSelection?.model ??
      selectProviderCatalogDefaultModel(provider.models);
    if (!selectedModel) {
      return yield* Effect.fail(
        new DefaultModelSelectionError({
          message: `Provider instance '${selectedInstanceId}' has no selectable model.`,
        }),
      );
    }

    const instanceOptions = instanceOptionsForModel(instanceSettings, selectedModel);
    const options =
      input.options ??
      (input.model !== undefined
        ? input.model === instanceSettings?.defaultModel
          ? instanceOptions
          : matchingProjectSelection && input.model === matchingProjectSelection.model
            ? matchingProjectSelection.options
            : undefined
        : instanceSettings?.defaultModel !== undefined
          ? instanceOptions
          : (matchingProjectSelection?.options ?? instanceOptions));

    yield* requireExactPluginModel(provider, instanceSettings, selectedModel, options);
    return {
      instanceId: selectedInstanceId,
      model: selectedModel,
      ...(options !== undefined ? { options } : {}),
    } satisfies ModelSelection;
  });
}

/**
 * Resolve provider, model, and options when updating an existing thread.
 * Preserves the thread's current selection when fields are omitted, and uses
 * the destination instance's configured/catalog defaults when switching
 * provider instances without an explicit model.
 */
export function resolveUpdatedThreadModelSelection(params: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly input: ModelSelectionInput;
  readonly currentSelection: ModelSelection;
}): Effect.Effect<ModelSelection, DefaultModelSelectionError> {
  return Effect.gen(function* () {
    const { settings, providers, input, currentSelection } = params;
    const provider = yield* requireSelectableProvider(
      providers,
      input.instanceId ?? currentSelection.instanceId,
    );
    const selectedInstanceId = provider.instanceId;
    const instanceSettings = effectiveProviderSettings(settings, selectedInstanceId);
    const sameInstance = currentSelection.instanceId === selectedInstanceId;

    const selectedModel =
      input.model ??
      (sameInstance ? currentSelection.model : undefined) ??
      instanceSettings?.defaultModel ??
      selectProviderCatalogDefaultModel(provider.models);
    if (!selectedModel) {
      return yield* Effect.fail(
        new DefaultModelSelectionError({
          message: `Provider instance '${selectedInstanceId}' has no selectable model.`,
        }),
      );
    }

    const options =
      input.options ??
      (sameInstance && selectedModel === currentSelection.model
        ? currentSelection.options
        : input.model === undefined || input.model === instanceSettings?.defaultModel
          ? instanceOptionsForModel(instanceSettings, selectedModel)
          : undefined);

    yield* requireExactPluginModel(provider, instanceSettings, selectedModel, options);
    return {
      instanceId: selectedInstanceId,
      model: selectedModel,
      ...(options !== undefined ? { options } : {}),
    } satisfies ModelSelection;
  });
}
