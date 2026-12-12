// @effect-diagnostics nodeBuiltinImport:off
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@cafecode/contracts";
import { ServerConfig } from "../../config.ts";
import { AxiomDriver, axiomModelToCafe } from "./AxiomDriver.ts";
import type { AxiomModel } from "../acp/AxiomAcpSupport.ts";

const fixturePath = fileURLToPath(new URL("../testUtils/axiomMockPeer.ts", import.meta.url));
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-axiom-driver-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const model: AxiomModel = {
  id: "tinfoil-deepseek-v4-1-flash",
  label: "Tinfoil · DeepSeek V4.1 Flash",
  shortLabel: "DeepSeek V4.1 Flash",
  providerId: "tinfoil",
  providerLabel: "Tinfoil",
  upstreamModel: "deepseek-v4-1-flash",
  thinkingLevels: [],
  contextWindowTokens: 100000,
  maxOutputTokens: 4000,
  autoCompactThresholdTokens: 85000,
  supportsImages: false,
  fileMimeTypes: [],
};

describe("Axiom model presentation", () => {
  it.each([
    { levels: ["disabled", "enabled"], selected: "enabled", label: "Enabled" },
    { levels: ["low", "medium", "high"], selected: "medium", label: "Medium" },
    { levels: ["high", "xhigh"], selected: "high", label: "High" },
  ])("exposes a supported concrete default for $levels", ({ levels, selected, label }) => {
    const result = axiomModelToCafe({ ...model, thinkingLevels: levels });
    expect(result.slug).toBe(model.id);
    expect(result.name).toBe("DeepSeek V4.1 Flash");
    expect(result.shortName).toBe("DeepSeek V4.1 Flash");
    expect(result.subProvider).toBeUndefined();
    const descriptor = result.capabilities?.optionDescriptors?.[0];
    expect(descriptor?.type).toBe("select");
    if (descriptor?.type !== "select") throw new Error("Thinking selector missing");
    expect(descriptor.options.filter((option) => option.isDefault)).toEqual([
      { id: selected, label, isDefault: true },
    ]);
  });

  it("does not invent thinking controls for a model without supported levels", () => {
    expect(axiomModelToCafe(model).capabilities?.optionDescriptors).toEqual([]);
  });

  it.effect(
    "admits near, tinfoil, and axiom-direct models while excluding test-runner and unreviewed providers",
    () =>
      Effect.gen(function* () {
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const config = yield* ServerConfig;
        const peerSpawner = ChildProcessSpawner.make(() =>
          nativeSpawner.spawn(
            ChildProcess.make(
              process.execPath,
              [fixturePath, "desktop-chat", config.baseDir, "admitted-catalog"],
              {
                shell: false,
                extendEnv: false,
                env: {
                  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                  ...(process.env.windir ? { windir: process.env.windir } : {}),
                },
              },
            ),
          ),
        );
        const driver = yield* AxiomDriver.create({
          instanceId: ProviderInstanceId.make("axiom-driver-test"),
          displayName: "Axiom",
          enabled: true,
          environment: [],
          config: AxiomDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peerSpawner));

        const refreshed = yield* driver.snapshot.refresh;
        expect(refreshed.auth.status).toBe("authenticated");
        expect(refreshed.models.map((entry) => entry.slug)).toEqual([
          "tinfoil-model",
          "near-model",
          "direct:qwen3.8-27b",
        ]);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
