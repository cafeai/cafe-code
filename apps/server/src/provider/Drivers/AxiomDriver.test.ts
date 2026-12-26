// @effect-diagnostics nodeBuiltinImport:off
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@cafecode/contracts";
import { ServerConfig } from "../../config.ts";
import { AxiomDriver, axiomModelToCafe } from "./AxiomDriver.ts";
import { astreaContent, astreaContentScope } from "../astreaContent.ts";
import * as TestSqliteClient from "../../persistence/TestSqliteClient.ts";
import type { AxiomModel } from "../acp/AxiomAcpSupport.ts";
import { AXIOM_CURRENT_INITIALIZE_RESPONSE } from "../testUtils/axiomAcpContractFixture.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeRpcMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.optional(Schema.String),
    }),
  ),
);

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

describe("AstreaAI model presentation", () => {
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
          displayName: undefined,
          enabled: true,
          environment: [],
          config: { ...AxiomDriver.defaultConfig(), binaryPath: process.execPath },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peerSpawner));

        const refreshed = yield* driver.snapshot.refresh;
        expect(AxiomDriver.metadata.displayName).toBe("AstreaAI");
        expect(refreshed.displayName).toBe("AstreaAI");
        expect(refreshed.auth.status).toBe("authenticated");
        expect(refreshed.contentStorage).toBeUndefined();
        expect(refreshed.message).toContain("Update AstreaAI CLI");
        expect(refreshed.models.map((entry) => entry.slug)).toEqual([
          "tinfoil-model",
          "near-model",
          "direct:qwen3.8-27b",
        ]);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect(
    "retains AstreaAI accountRateLimits on same-account inconclusive billing and clears on account switch or sign-out",
    () =>
      Effect.gen(function* () {
        let currentAccount: { readonly id: string; readonly displayName: string } | null = {
          id: "acct-alice",
          displayName: "Alice",
        };
        let billingAvailable = true;
        const response = structuredClone(AXIOM_CURRENT_INITIALIZE_RESPONSE);
        Object.assign(response.agentCapabilities._meta.axiom.features, {
          cafeContent: 1,
          threadBinding: 1,
          mediaRanges: 1,
        });
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        const makeMockPeerSpawner = () =>
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const outQueue = yield* Queue.unbounded<Uint8Array>();
              let buffer = "";
              const writeLine = (payload: unknown) =>
                Queue.offer(outQueue, encoder.encode(`${encodeJson(payload)}\n`)).pipe(
                  Effect.asVoid,
                );
              const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
                Effect.gen(function* () {
                  buffer += decoder.decode(chunk, { stream: true });
                  const lines = buffer.split("\n");
                  buffer = lines.pop() ?? "";
                  for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    const message = decodeRpcMessage(trimmed);
                    if (message.id === undefined) continue;
                    switch (message.method) {
                      case "initialize":
                        yield* writeLine({
                          jsonrpc: "2.0",
                          id: message.id,
                          result: response,
                        });
                        break;
                      case "_axiom/account/status":
                        yield* writeLine({
                          jsonrpc: "2.0",
                          id: message.id,
                          result: {
                            status: currentAccount
                              ? { revision: 1, state: "valid", account: currentAccount }
                              : { revision: 2, state: "signed_out" },
                          },
                        });
                        break;
                      case "_axiom/models/list":
                        yield* writeLine({
                          jsonrpc: "2.0",
                          id: message.id,
                          result: { models: [] },
                        });
                        break;
                      case "_axiom/billing/credits":
                        if (billingAvailable) {
                          yield* writeLine({
                            jsonrpc: "2.0",
                            id: message.id,
                            result: {
                              result: {
                                kind: "summary",
                                value: {
                                  format: "credits@3",
                                  enabled: true,
                                  scale: "1000000",
                                  payment_review_required: false,
                                  purchased: {
                                    currency: "usd",
                                    scale: "100000000",
                                    available_units: "500000000",
                                  },
                                  allowance: {
                                    limit_units: "10000000",
                                    remaining_units: "4000000",
                                    held_units: "0",
                                    resets_at: "2026-12-31T00:00:00.000Z",
                                    effective_until: null,
                                  },
                                  subscription: null,
                                },
                              },
                            },
                          });
                        } else {
                          yield* writeLine({
                            jsonrpc: "2.0",
                            id: message.id,
                            error: { code: -32000, message: "billing unavailable" },
                          });
                        }
                        break;
                      default:
                        yield* writeLine({
                          jsonrpc: "2.0",
                          id: message.id,
                          error: { code: -32601, message: "method not found" },
                        });
                    }
                  }
                }),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                stdin,
                stdout: Stream.fromQueue(outQueue),
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Queue.shutdown(outQueue).pipe(Effect.asVoid),
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          );

        const driver = yield* AxiomDriver.create({
          instanceId: ProviderInstanceId.make("axiom-quota-test"),
          displayName: "Private account",
          enabled: true,
          environment: [],
          config: { ...AxiomDriver.defaultConfig(), binaryPath: process.execPath },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeMockPeerSpawner()),
        );

        const initial = yield* driver.snapshot.refresh;
        const sql = yield* SqlClient.SqlClient;
        const content = yield* astreaContent(sql, driver.instanceId);
        expect(initial.contentStorage).toBe("astrea-native");
        expect(initial.contentScope).toBe(astreaContentScope(content));
        expect(initial.displayName).toBe("Private account");
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.accountRateLimits?.rateLimits.primary?.usedPercent).toBe(60);

        // Same-account inconclusive billing keeps Alice's existing reading.
        billingAvailable = false;
        const retained = yield* driver.snapshot.refreshAccountUsage!;
        expect(retained.contentScope).toBe(initial.contentScope);
        expect(retained.accountRateLimits?.rateLimits.primary?.usedPercent).toBe(60);

        // Switching native accounts clears Alice's stale limits immediately.
        currentAccount = { id: "acct-bob", displayName: "Bob" };
        const switched = yield* driver.snapshot.refreshAccountUsage!;
        expect(switched.contentScope).toBeUndefined();
        expect(switched.contentStorage).toBeUndefined();
        expect(
          yield* Effect.isFailure(astreaContent(sql, driver.instanceId, content.accountKey)),
        ).toBe(true);
        expect(switched.accountRateLimits).toBeUndefined();

        // Re-establish limits for Bob, then sign out -> clears limits.
        billingAvailable = true;
        const beforeIdentityRefresh = yield* driver.snapshot.refreshAccountUsage!;
        expect(beforeIdentityRefresh.accountRateLimits).toBeUndefined();
        const bobReady = yield* driver.snapshot.refresh;
        expect(bobReady.contentScope).toBeDefined();
        expect(bobReady.contentScope).not.toBe(initial.contentScope);
        expect(bobReady.accountRateLimits?.rateLimits.primary?.usedPercent).toBe(60);
        currentAccount = null;
        const signedOut = yield* driver.snapshot.refreshAccountUsage!;
        expect(signedOut.accountRateLimits).toBeUndefined();
        expect(signedOut.contentScope).toBeUndefined();
      }).pipe(Effect.provide(layer), Effect.provide(TestSqliteClient.layerMemory()), Effect.scoped),
  );
});
