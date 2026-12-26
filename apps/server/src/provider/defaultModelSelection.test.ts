import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";

import {
  resolveNewThreadModelSelection,
  resolveUpdatedThreadModelSelection,
  selectProviderCatalogDefaultModel,
} from "./defaultModelSelection.ts";

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver?: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly availability?: ServerProvider["availability"];
  readonly models: ReadonlyArray<
    string | Pick<ServerProviderModel, "slug" | "isCustom" | "isDefault">
  >;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver ?? input.instanceId),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    availability: input.availability ?? "available",
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-08T00:00:00.000Z",
    models: input.models.map((entry) =>
      typeof entry === "string"
        ? { slug: entry, name: entry, isCustom: false, capabilities: null }
        : {
            slug: entry.slug,
            name: entry.slug,
            isCustom: entry.isCustom,
            ...(entry.isDefault ? { isDefault: true } : {}),
            capabilities: null,
          },
    ),
    slashCommands: [],
    skills: [],
  };
}

describe("approved external providers", () => {
  const instanceId = ProviderInstanceId.make("lantern");
  const plugin: ServerProvider = {
    ...makeProvider({ instanceId, models: ["exact"] }),
    pluginDriver: {
      pluginId: instanceId,
      digest: "f".repeat(64),
      name: "Lantern",
      protocol: "acp",
    },
  };
  const core = makeProvider({ instanceId: "codex", models: ["core"] });
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultProviderInstanceId: instanceId,
    providerInstances: {
      [instanceId]: {
        driver: plugin.driver,
        enabled: true,
        config: { pluginId: instanceId, protocol: "acp" },
      },
    },
  };
  const run = (providers: ServerProvider[], config = settings) =>
    Effect.runPromise(resolveNewThreadModelSelection({ settings: config, providers }));
  it("requires an assignment or explicit default and rejects missing or disabled assignments", async () => {
    await expect(run([plugin, core], DEFAULT_SERVER_SETTINGS)).resolves.toEqual({
      instanceId: "codex",
      model: "core",
    });
    await expect(run([plugin], DEFAULT_SERVER_SETTINGS)).rejects.toThrow("No usable provider");
    await expect(run([plugin, core])).resolves.toEqual({ instanceId, model: "exact" });
    await expect(run([core])).rejects.toThrow("not configured");
    await expect(run([{ ...plugin, enabled: false }, core])).rejects.toThrow("unavailable");
  });
  it("rejects stale model ids and foreign options for both creation and updates", async () => {
    const providers = [plugin, core];
    for (const input of [
      { model: "retired" },
      { options: [{ id: "reasoningEffort", value: "high" }] },
    ]) {
      await expect(
        Effect.runPromise(resolveNewThreadModelSelection({ settings, providers, input })),
      ).rejects.toThrow("does not support");
      await expect(
        Effect.runPromise(
          resolveUpdatedThreadModelSelection({
            settings,
            providers,
            input,
            currentSelection: { instanceId, model: "exact" },
          }),
        ),
      ).rejects.toThrow("does not support");
    }
  });
});

describe("selectProviderCatalogDefaultModel", () => {
  it("prefers a non-custom model flagged isDefault over earlier models", () => {
    expect(
      selectProviderCatalogDefaultModel([
        {
          slug: "custom-default",
          name: "Custom",
          isCustom: true,
          isDefault: true,
          capabilities: null,
        },
        { slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, capabilities: null },
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ]),
    ).toBe("gpt-6.2-sol");
  });

  it("falls back to the first built-in model and then the first custom model", () => {
    expect(
      selectProviderCatalogDefaultModel([
        { slug: "custom-a", name: "Custom A", isCustom: true, capabilities: null },
        { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null },
      ]),
    ).toBe("gpt-6.2-sol");
    expect(
      selectProviderCatalogDefaultModel([
        { slug: "custom-a", name: "Custom A", isCustom: true, capabilities: null },
      ]),
    ).toBe("custom-a");
  });
});

describe("resolveNewThreadModelSelection", () => {
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  it("keeps ordinary options without inheriting an unbound Persistent default", async () => {
    const tier = { id: "serviceTier", value: "default" };
    const options = [{ id: "reasoningEffort", value: "persistent" }, tier];
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: { driver: ProviderDriverKind.make("codex"), defaultModelOptions: options },
      },
    };
    const model = "gpt-6.3-astra";
    const providers = [makeProvider({ instanceId: codexId, models: [model] })];
    const project = { instanceId: codexId, model };
    const [created, moved, explicit] = await Effect.runPromise(
      Effect.all([
        resolveNewThreadModelSelection({
          settings,
          providers,
          projectDefaultModelSelection: project,
        }),
        resolveUpdatedThreadModelSelection({
          settings,
          providers,
          currentSelection: { instanceId: claudeId, model: "claude-fable-5-2" },
          input: { instanceId: codexId },
        }),
        resolveNewThreadModelSelection({
          settings,
          providers,
          projectDefaultModelSelection: { ...project, options },
        }),
      ]),
    );
    expect(created).toEqual({ ...project, options: [tier] });
    expect(moved).toEqual({ ...project, options: [tier] });
    expect(explicit).toEqual({ ...project, options });
  });

  it("prefers configured instance defaultModel and defaultModelOptions over a legacy project default", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          defaultModel: "gpt-6.2-sol",
          defaultModelOptions: [{ id: "reasoningEffort", value: "max" }],
        },
      },
    };
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6-astra", "gpt-6.2-sol"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveNewThreadModelSelection({
        settings,
        providers,
        projectDefaultModelSelection: { instanceId: codexId, model: "gpt-6-astra" },
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "max" }],
    });
  });

  it("prefers global defaultProviderInstanceId over a project default instance", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultProviderInstanceId: claudeId,
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          defaultModel: "claude-opus-5-5",
          defaultModelOptions: [{ id: "effort", value: "high" }],
        },
      },
    };
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6.2-sol"] }),
      makeProvider({ instanceId: "claudeAgent", models: ["claude-sonnet-5", "claude-opus-5-5"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveNewThreadModelSelection({
        settings,
        providers,
        projectDefaultModelSelection: { instanceId: codexId, model: "gpt-6-astra" },
      }),
    );

    expect(resolved).toEqual({
      instanceId: claudeId,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    });
  });

  it("does not leak instance defaultModelOptions onto an explicitly requested different model", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          defaultModel: "gpt-6.2-sol",
          defaultModelOptions: [{ id: "reasoningEffort", value: "ultra" }],
        },
      },
    };
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6.2-sol", "gpt-6-luna"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveNewThreadModelSelection({
        settings,
        providers,
        input: { instanceId: "codex", model: "gpt-6-luna" },
        projectDefaultModelSelection: { instanceId: codexId, model: "gpt-6-astra" },
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-6-luna",
    });
  });

  it("degrades past a disabled defaultProviderInstanceId and uses native catalog isDefault", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultProviderInstanceId: claudeId,
    };
    const providers = [
      makeProvider({ instanceId: "claudeAgent", enabled: false, models: ["claude-sonnet-5"] }),
      makeProvider({
        instanceId: "codex",
        models: [
          { slug: "gpt-6-astra", isCustom: false },
          { slug: "gpt-6.2-sol", isCustom: false, isDefault: true },
        ],
      }),
    ];

    const resolved = await Effect.runPromise(
      resolveNewThreadModelSelection({
        settings,
        providers,
        projectDefaultModelSelection: null,
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-6.2-sol",
    });
  });

  it("falls back to projectDefaultModelSelection when no settings default is configured", async () => {
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6.2-sol", "gpt-5.6-sol"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveNewThreadModelSelection({
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        projectDefaultModelSelection: {
          instanceId: codexId,
          model: "gpt-5.6-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-5.6-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });
});

describe("resolveUpdatedThreadModelSelection", () => {
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  it("preserves current model and options when updating only the unchanged instance", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          defaultModel: "gpt-6.2-sol",
        },
      },
    };
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6.2-sol", "gpt-6-astra"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveUpdatedThreadModelSelection({
        settings,
        providers,
        input: { options: [{ id: "reasoningEffort", value: "high" }] },
        currentSelection: { instanceId: codexId, model: "gpt-6-astra" },
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("uses destination instance defaults when switching providers without specifying a model", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          defaultModel: "gpt-6.2-sol",
          defaultModelOptions: [{ id: "reasoningEffort", value: "max" }],
        },
      },
    };
    const providers = [
      makeProvider({ instanceId: "codex", models: ["gpt-6-astra", "gpt-6.2-sol"] }),
      makeProvider({ instanceId: "claudeAgent", models: ["claude-sonnet-5"] }),
    ];

    const resolved = await Effect.runPromise(
      resolveUpdatedThreadModelSelection({
        settings,
        providers,
        input: { instanceId: "codex" },
        currentSelection: {
          instanceId: claudeId,
          model: "claude-sonnet-5",
          options: [{ id: "effort", value: "high" }],
        },
      }),
    );

    expect(resolved).toEqual({
      instanceId: codexId,
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "max" }],
    });
  });
});
