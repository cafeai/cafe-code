import * as ProviderDateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderAttestationEvidence,
  type ProviderAttestationEvidence as Evidence,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as AcpErrors from "effect-acp/errors";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import {
  AXIOM_CLIENT_CAPABILITIES,
  AXIOM_CLI_CLIENT_CAPABILITIES,
  axiomAccountKey,
  axiomAccountRateLimitsFromBilling,
  axiomConfigurationKey,
  axiomCompatibilityMessage,
  axiomMcpSelectionIsReviewable,
  axiomUsdCreditBalance,
  applyAxiomSelection,
  axiomSpawnInput,
  isAdmittedAxiomProvider,
  makeAxiomBackgroundControl,
  makeAxiomControl,
  negotiateAxiom,
  validateAxiomEvidence,
} from "./AxiomAcpSupport.ts";
import { AxiomSettings, ProviderInstanceId, ProviderMcpState } from "@cafecode/contracts";
import {
  AXIOM_CURRENT_INITIALIZE_RESPONSE,
  axiomContractInitializeResponse,
} from "../testUtils/axiomAcpContractFixture.ts";

const decodeSettings = Schema.decodeSync(AxiomSettings);
const decodeMcp = Schema.decodeUnknownSync(ProviderMcpState);
const isEvidence = Schema.is(ProviderAttestationEvidence);

export const evidenceFixture = (
  now = Math.floor(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) / 1000),
): Evidence => ({
  status: { state: "verified" },
  providerId: "tinfoil",
  modelId: "test-model",
  attestationProtocol: "tinfoil-snp-sigstore-v1",
  e2eeProtocol: "tinfoil-ehbp-v1",
  e2eeEncryptionVersion: 1,
  trustPolicyVersion: "test-policy",
  verifiedAtUnixSeconds: now,
  hardExpiresAtUnixSeconds: now + 240,
  modelKeyFingerprint: "a".repeat(64),
  tlsSpkiFingerprint: "b".repeat(64),
  checks: [{ name: "SNP router", passed: true, detail: "Fixture quote checked" }],
  providerClaims: [],
});

describe("AstreaAI native protocol admission", () => {
  it.effect(
    "never retries an unsupported background probe with interactive credential access",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const attempts: boolean[] = [];
        const rejectingPeer = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die(new Error("Expected a direct native probe command"));
          }
          attempts.push(command.args.includes("--no-keychain-ui"));
          return spawner.spawn(
            ChildProcess.make(process.execPath, ["-e", "process.exit(2)"], { shell: false }),
          );
        });
        const settings = decodeSettings({ binaryPath: process.execPath });
        const result = yield* makeAxiomBackgroundControl(
          settings,
          process.cwd(),
          undefined,
          "darwin",
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rejectingPeer),
          Effect.scoped,
          Effect.exit,
        );
        expect(result._tag).toBe("Failure");
        expect(attempts).toEqual([true]);
        const foreground = yield* makeAxiomControl(settings, process.cwd()).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rejectingPeer),
          Effect.scoped,
          Effect.exit,
        );
        expect(foreground._tag).toBe("Failure");
        expect(attempts).toEqual([true, false]);
        const otherPlatform = yield* makeAxiomBackgroundControl(
          settings,
          process.cwd(),
          undefined,
          "win32",
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rejectingPeer),
          Effect.scoped,
          Effect.exit,
        );
        expect(otherPlatform._tag).toBe("Failure");
        expect(attempts).toEqual([true, false, false]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
  it.effect("applies supported native defaults while retaining an explicit thinking choice", () =>
    Effect.gen(function* () {
      for (const [levels, explicit, expected] of [
        [["disabled", "enabled"], undefined, "enabled"],
        [["low", "medium", "high"], undefined, "medium"],
        [["low", "medium", "high"], "high", "high"],
        [[], undefined, undefined],
      ] as const) {
        const calls: Array<[string, string | boolean]> = [];
        yield* applyAxiomSelection(
          {
            setModel: (model) =>
              Effect.sync(() => {
                calls.push(["model", model]);
              }),
            setConfigOption: (id, value) =>
              Effect.sync(() => {
                calls.push([id, value]);
              }),
          },
          {
            instanceId: ProviderInstanceId.make("axiom"),
            model: "native-model",
            ...(explicit ? { options: [{ id: "thinkingLevel", value: explicit }] } : {}),
          },
          { thinkingLevels: levels },
        );
        expect(calls).toEqual([
          ["model", "native-model"],
          ...(expected ? [["thinking", expected]] : []),
        ]);
      }
    }),
  );
  it.effect(
    "admits the current native contract independently of Cafe's requested capabilities",
    () =>
      Effect.gen(function* () {
        const extension = yield* negotiateAxiom(AXIOM_CURRENT_INITIALIZE_RESPONSE);
        expect(extension.features.activity).toBe(2);
        expect(extension.features.desktopChat).toBe(2);
        expect(extension.features.desktopMcp).toBe(3);
        expect(AXIOM_CLIENT_CAPABILITIES._meta.axiom.features).toMatchObject({
          desktopChat: 1,
          desktopMcp: 2,
          localPayload: 2,
          threadBinding: 1,
        });
        expect(AXIOM_CLI_CLIENT_CAPABILITIES._meta.axiom.features).toMatchObject({
          desktopChat: 0,
          desktopMcp: 0,
          localPayload: 0,
          threadBinding: 0,
        });
        expect(extension.features.billing).toBe(9);
        expect(extension.features.videoResources).toBe(1);
        expect(extension.features.sessionContinuation).toBe(1);
        expect(extension.features.composer).toBe(1);
        expect(extension.features.commandInvocation).toBe(1);
        yield* negotiateAxiom({
          ...AXIOM_CURRENT_INITIALIZE_RESPONSE,
          agentInfo: { name: "axiomcli", version: "9.99.0" },
        });
        yield* negotiateAxiom(
          axiomContractInitializeResponse("10000000-0000-4000-8000-000000000002", "cli"),
          "cli",
        );
      }),
  );
  it.effect(
    "admits only the reviewed compatible activity, saved chat and desktop MCP versions",
    () =>
      Effect.gen(function* () {
        for (const activity of [1, 2]) {
          for (const desktopMcp of [1, 2, 3]) {
            const response = axiomContractInitializeResponse(
              "10000000-0000-4000-8000-000000000001",
            );
            response.agentCapabilities._meta.axiom.features.activity = activity;
            response.agentCapabilities._meta.axiom.features.desktopMcp = desktopMcp;
            for (const desktopChat of [1, 2]) {
              response.agentCapabilities._meta.axiom.features.desktopChat = desktopChat;
              yield* negotiateAxiom(response);
            }
          }
        }
      }),
  );
  it.effect(
    "rejects absent or unreviewed required contracts with the exact local feature name",
    () =>
      Effect.gen(function* () {
        for (const [feature, version] of [
          ["activity", 0],
          ["activity", 3],
          ["desktopMcp", 0],
          ["desktopMcp", 4],
          ["desktopChat", 0],
          ["desktopChat", 3],
          ["securityEvidence", 3],
          ["securityEvidence", 5],
          ["account", 1],
          ["attachments", 1],
          ["timeline", 1],
          ["commandInvocation", 0],
          ["commandInvocation", 2],
        ] as const) {
          const response = axiomContractInitializeResponse("10000000-0000-4000-8000-000000000001");
          const features: Record<string, number> = response.agentCapabilities._meta.axiom.features;
          features[feature] = version;
          const failure = yield* negotiateAxiom(response).pipe(Effect.flip);
          expect(failure.message).toContain(`Unsupported AstreaAI ${feature} contract ${version}`);
          expect(axiomCompatibilityMessage(Cause.fail(failure))).toBe(failure.message);
        }
        const remote = AcpErrors.AcpRequestError.invalidParams(
          "Unsupported AstreaAI private error",
        );
        expect(axiomCompatibilityMessage(Cause.fail(remote))).toBeUndefined();
        const missing = axiomContractInitializeResponse("10000000-0000-4000-8000-000000000001");
        const features: Record<string, number> = missing.agentCapabilities._meta.axiom.features;
        delete features.commandInvocation;
        expect((yield* negotiateAxiom(missing).pipe(Effect.result))._tag).toBe("Failure");
      }),
  );
  it.effect("rejects unsupported protocol families and malformed native runtime identities", () =>
    Effect.gen(function* () {
      for (const invalid of [
        {
          protocolVersion: 2,
          extensionVersion: "0.2",
          runtimeId: "10000000-0000-4000-8000-000000000001",
        },
        {
          protocolVersion: 1,
          extensionVersion: "1.0",
          runtimeId: "10000000-0000-4000-8000-000000000001",
        },
        { protocolVersion: 1, extensionVersion: "0.2", runtimeId: "not-a-native-runtime" },
      ]) {
        const response = axiomContractInitializeResponse(invalid.runtimeId);
        response.protocolVersion = invalid.protocolVersion;
        response.agentCapabilities._meta.axiom.protocolVersion = invalid.extensionVersion;
        expect((yield* negotiateAxiom(response).pipe(Effect.result))._tag).toBe("Failure");
      }
    }),
  );
  it.effect("ignores an unknown optional advertisement without granting its use", () =>
    Effect.gen(function* () {
      const response = axiomContractInitializeResponse("10000000-0000-4000-8000-000000000001");
      const features: Record<string, number> = response.agentCapabilities._meta.axiom.features;
      features.futureOptionalFeature = 1;
      yield* negotiateAxiom(response);
      expect("futureOptionalFeature" in AXIOM_CLIENT_CAPABILITIES._meta.axiom.features).toBe(false);
    }),
  );
  it.effect(
    "discovers native aliases in order without probing the workspace or overriding a configured binary",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-astrea-cli-" });
        const settings = decodeSettings({});
        const environment = { PATH: root };
        expect(axiomSpawnInput(settings, root, environment)).toBeNull();
        expect(
          (yield* makeAxiomBackgroundControl(settings, root, environment).pipe(Effect.flip))._tag,
        ).toBe("AcpSpawnError");
        for (const alias of ["axiomcli", "astrea", "astreaai"]) {
          const file = path.join(root, alias + (process.platform === "win32" ? ".EXE" : ""));
          yield* fs.writeFileString(file, "fixture");
          if (process.platform !== "win32") {
            yield* fs.chmod(file, 0o600);
            expect(axiomSpawnInput(settings, root, environment)?.command).not.toBe(file);
            yield* fs.chmod(file, 0o700);
          }
          expect(axiomSpawnInput(settings, root, environment)?.command).toBe(file);
          expect(axiomSpawnInput(settings, root, environment, "cli")?.command).toBe(file);
        }
        expect(axiomSpawnInput(settings, root, { PATH: "." })).toBeNull();
        for (const binaryPath of ["axiomcli", "custom-command", path.join(root, "missing")]) {
          expect(axiomSpawnInput({ ...settings, binaryPath }, root, environment)?.command).toBe(
            binaryPath,
          );
        }
        expect(axiomConfigurationKey(settings)).toBe(
          axiomConfigurationKey({ binaryPath: "axiomcli" }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
  it("requires a complete and visible v3 selection before granting a remote MCP revision", () => {
    const name = "mcp__remote__lookup";
    const server = {
      name: "remote",
      enabled: true,
      status: "tested",
      command: "",
      args: [],
      environmentKeys: [],
      remote: { url: "https://example.invalid/mcp", auth: "none" },
      toolCount: 1,
      tools: [{ name, description: "Public lookup", schemaHash: "hash" }],
      credentialId: "never-forward",
      diagnostics: "never-forward",
    };
    const raw = {
      revision: 5,
      remoteSupported: true,
      servers: [server],
      selectedTools: [name],
      serverSelections: { remote: { mode: "all" } },
    };
    const state = decodeMcp(raw);
    expect(JSON.stringify(state)).not.toContain("never-forward");
    expect(axiomMcpSelectionIsReviewable(raw, state)).toBe(true);
    for (const altered of [
      { ...raw, servers: [{ ...server, toolCount: 600 }] },
      { ...raw, servers: [{ ...server, supportsResources: true }] },
      { ...raw, serverSelections: { remote: { mode: "exclude", tools: [name] } } },
      { ...raw, remoteSupported: false },
      { ...raw, selectedTools: ["hidden"] },
    ])
      expect(axiomMcpSelectionIsReviewable(altered, decodeMcp(altered))).toBe(false);
  });
  it("uses structured native argv, including executable paths with spaces", () => {
    const settings = decodeSettings({
      binaryPath: "/Applications/Example App/bin/axiomcli",
    });
    expect(axiomSpawnInput(settings, process.cwd(), { EXAMPLE: "$(inert)" })).toEqual({
      command: settings.binaryPath,
      args: ["acp", "--frontend", "desktop-chat"],
      cwd: process.cwd(),
      env: { EXAMPLE: "$(inert)" },
    });
    expect(axiomAccountKey("private-account")).toMatch(/^[a-f0-9]{64}$/);
    expect(axiomAccountKey("private-account")).not.toContain("private-account");
    expect(axiomSpawnInput(settings, process.cwd(), undefined, "cli")?.args).toEqual([
      "acp",
      "--frontend",
      "cli",
    ]);
    expect(
      axiomSpawnInput(settings, process.cwd(), undefined, "desktop-chat", "forbidden")?.args,
    ).toEqual(["acp", "--frontend", "desktop-chat", "--no-keychain-ui"]);
  });
  it.effect("requires desktop contracts for chats while allowing isolated CLI helpers", () =>
    Effect.gen(function* () {
      const response = {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: {
            axiom: {
              ...AXIOM_CLI_CLIENT_CAPABILITIES._meta.axiom,
              runtimeInstanceId: "10000000-0000-4000-8000-000000000001",
            },
          },
        },
      };
      expect((yield* negotiateAxiom(response).pipe(Effect.result))._tag).toBe("Failure");
      yield* negotiateAxiom(response, "cli");
    }),
  );
  it("admits the actual Tinfoil scope without inventing a relay lease", () => {
    const evidence = evidenceFixture(1000);
    expect(
      validateAxiomEvidence(
        { status: { state: "verified" }, evidence },
        "test-model",
        "tinfoil",
        1001,
      ),
    ).toEqual(evidence);
    expect(isEvidence(evidence)).toBe(true);
    // A valid report for the same model id on another provider is not evidence for this session.
    expect(() =>
      validateAxiomEvidence(
        { status: { state: "verified" }, evidence },
        "test-model",
        "near",
        1001,
      ),
    ).toThrow();
  });
  it("commits effective executable/environment values without presentation flags and preserves microUSD", () => {
    const key = axiomConfigurationKey({}, [
      { name: "PRIVATE", value: "secret-value", sensitive: true },
      { name: "ORDER", value: "second" },
    ]);
    expect(key).toEqual(
      axiomConfigurationKey({ enabled: false }, [
        { name: "ORDER", value: "old" },
        { name: "PRIVATE", value: "secret-value", sensitive: false },
        { name: "ORDER", value: "second" },
      ]),
    );
    expect(key).not.toContain("secret-value");
    expect(key).not.toEqual(
      axiomConfigurationKey({ binaryPath: "other-cli" }, [
        { name: "PRIVATE", value: "secret-value" },
        { name: "ORDER", value: "second" },
      ]),
    );
    expect(axiomUsdCreditBalance(1307440200n, 100_000_000n)).toBe("$13.07");
    expect(axiomUsdCreditBalance(500_000n, 100_000_000n)).toBe("<$0.01");
    expect(axiomUsdCreditBalance(0n, 100_000_000n)).toBe("$0.00");
    expect(axiomUsdCreditBalance(-150_000_000n, 100_000_000n)).toBe("-$1.50");
  });
  it("projects AstreaAI subscription weekly allowance and pay-per-use USD credits into account rate limits", () => {
    const checkedAt = "2026-11-24T05:20:00.000Z";
    const projected = axiomAccountRateLimitsFromBilling({
      checkedAt,
      creditSummary: {
        format: "credits@3",
        enabled: true,
        scale: "1000000",
        payment_review_required: false,
        purchased: {
          currency: "usd",
          scale: "100000000",
          available_units: "1307440200",
        },
        allowance: {
          limit_units: "1250000000",
          remaining_units: "1148453000",
          held_units: "0",
          resets_at: "2026-11-30T16:35:04+00:00",
          effective_until: "2026-11-30T16:35:04+00:00",
        },
        subscription: {
          plan_key: "starter",
          state: "active",
        },
      },
    });
    expect(projected).toEqual({
      checkedAt,
      rateLimits: {
        limitId: "axiom-credit",
        limitName: "AstreaAI · Starter",
        planType: "starter",
        primary: {
          usedPercent: 8.123,
          windowDurationMins: 10_080,
          resetsAt: Date.parse("2026-11-30T16:35:04+00:00") / 1_000,
        },
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "$13.07",
        },
      },
    });

    const fallback = axiomAccountRateLimitsFromBilling({
      checkedAt,
      creditSummary: null,
      billingStatus: {
        status: {
          availableMicrousd: 13_074_402,
          currency: "microUSD",
        },
      },
    });
    expect(fallback).toEqual({
      checkedAt,
      rateLimits: {
        limitId: "axiom-credit",
        limitName: "AstreaAI",
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "$13.07",
        },
      },
    });
  });
  it("rejects wrong model, expiry, future verification and unregistered protocols", () => {
    const evidence = evidenceFixture(1000);
    for (const invalid of [
      { ...evidence, modelId: "another-model" },
      { ...evidence, hardExpiresAtUnixSeconds: 1001 },
      { ...evidence, verifiedAtUnixSeconds: 1200 },
      { ...evidence, e2eeProtocol: "tls-only" },
      { ...evidence, checks: [{ name: "SNP router", passed: false, detail: "Failure" }] },
    ])
      expect(() =>
        validateAxiomEvidence(
          { status: { state: "verified" }, evidence: invalid },
          "test-model",
          "tinfoil",
          1001,
        ),
      ).toThrow();
  });
  it("allows only the exact explicitly degraded NEAR posture", () => {
    const evidence: Evidence = {
      ...evidenceFixture(1000),
      status: { state: "degraded" },
      providerId: "near",
      attestationProtocol: "near-tdx-nvidia-v2",
      e2eeProtocol: "near-v3",
      e2eeEncryptionVersion: 2,
      attestationGeneration: 1,
      checks: [
        { name: "Intel TDX", passed: false, detail: "OutOfDate" },
        { name: "NVIDIA", passed: true, detail: "GPU checked" },
      ],
    };
    expect(
      validateAxiomEvidence(
        { status: { state: "degraded" }, evidence },
        "test-model",
        "near",
        1001,
      ),
    ).toEqual(evidence);
    expect(() =>
      validateAxiomEvidence(
        { status: { state: "verified" }, evidence },
        "test-model",
        "near",
        1001,
      ),
    ).toThrow();
    expect(() =>
      validateAxiomEvidence(
        {
          status: { state: "degraded" },
          evidence: {
            ...evidence,
            checks: [...evidence.checks, { name: "GPU", passed: false, detail: "Revoked" }],
          },
        },
        "test-model",
        "near",
        1001,
      ),
    ).toThrow();
    expect(
      validateAxiomEvidence(
        { status: { state: "outdated" }, evidence: null },
        "test-model",
        "near",
        1001,
      ),
    ).toBeNull();
  });
  it("admits near gateway v1/v2 and axiom-direct evidence while rejecting unsupported checks and test runners", () => {
    expect(isAdmittedAxiomProvider("near")).toBe(true);
    expect(isAdmittedAxiomProvider("tinfoil")).toBe(true);
    expect(isAdmittedAxiomProvider("axiom-direct")).toBe(true);
    for (const denied of ["axiom", "axiom-pool", "chutes", "chutes-preview", "unknown"]) {
      expect(isAdmittedAxiomProvider(denied)).toBe(false);
    }

    const gw1Verified: Evidence = {
      ...evidenceFixture(1000),
      status: { state: "verified" },
      providerId: "near",
      attestationProtocol: "near-tdx-nvidia-gateway-v1",
      e2eeProtocol: "near-v3",
      e2eeEncryptionVersion: 2,
      attestationGeneration: 1,
      checks: [
        { name: "Intel TDX", passed: true, detail: "UpToDate" },
        { name: "NEAR gateway (Intel TDX)", passed: true, detail: "UpToDate" },
      ],
    };
    expect(
      validateAxiomEvidence(
        { status: { state: "verified" }, evidence: gw1Verified },
        "test-model",
        "near",
        1001,
      ),
    ).toEqual(gw1Verified);

    const gw1DegradedGateway: Evidence = {
      ...gw1Verified,
      status: { state: "degraded" },
      checks: [
        { name: "Intel TDX", passed: true, detail: "UpToDate" },
        { name: "NEAR gateway (Intel TDX)", passed: false, detail: "OutOfDate" },
      ],
    };
    expect(
      validateAxiomEvidence(
        { status: { state: "degraded" }, evidence: gw1DegradedGateway },
        "test-model",
        "near",
        1001,
      ),
    ).toEqual(gw1DegradedGateway);

    // Worker N OutOfDate check is only valid on gateway v2 (workers 2..16), never on gateway v1 or v2 direct.
    expect(() =>
      validateAxiomEvidence(
        {
          status: { state: "degraded" },
          evidence: {
            ...gw1DegradedGateway,
            checks: [{ name: "Worker 2 (Intel TDX)", passed: false, detail: "OutOfDate" }],
          },
        },
        "test-model",
        "near",
        1001,
      ),
    ).toThrow();
    expect(() =>
      validateAxiomEvidence(
        {
          status: { state: "degraded" },
          evidence: {
            ...gw1DegradedGateway,
            attestationProtocol: "near-tdx-nvidia-v2",
          },
        },
        "test-model",
        "near",
        1001,
      ),
    ).toThrow();

    const gw2Worker: Evidence = {
      ...gw1Verified,
      status: { state: "degraded" },
      attestationProtocol: "near-tdx-nvidia-gateway-v2",
      checks: [
        { name: "NEAR gateway (Intel TDX)", passed: true, detail: "UpToDate" },
        { name: "Worker 2 (Intel TDX)", passed: false, detail: "OutOfDate" },
        { name: "Worker 16 (Intel TDX)", passed: false, detail: "OutOfDate" },
      ],
    };
    expect(
      validateAxiomEvidence(
        { status: { state: "degraded" }, evidence: gw2Worker },
        "test-model",
        "near",
        1001,
      ),
    ).toEqual(gw2Worker);

    for (const invalidWorker of ["Worker 1 (Intel TDX)", "Worker 17 (Intel TDX)"]) {
      expect(() =>
        validateAxiomEvidence(
          {
            status: { state: "degraded" },
            evidence: {
              ...gw2Worker,
              checks: [{ name: invalidWorker, passed: false, detail: "OutOfDate" }],
            },
          },
          "test-model",
          "near",
          1001,
        ),
      ).toThrow();
    }

    const directEvidence: Evidence = {
      ...evidenceFixture(1000),
      status: { state: "verified" },
      providerId: "axiom-direct",
      modelId: "direct:qwen3.8-27b",
      attestationProtocol: "axiom-snp-nvidia-v1",
      e2eeProtocol: "axiom-pool-e2ee-v1",
      e2eeEncryptionVersion: 1,
      attestationGeneration: 3,
      tlsSpkiFingerprint: null,
      checks: [{ name: "AMD SEV-SNP", passed: true, detail: "verified" }],
    };
    expect(
      validateAxiomEvidence(
        { status: { state: "verified" }, evidence: directEvidence },
        "direct:qwen3.8-27b",
        "axiom-direct",
        1001,
      ),
    ).toEqual(directEvidence);

    for (const badDirect of [
      { ...directEvidence, attestationGeneration: null },
      { ...directEvidence, attestationGeneration: 0 },
      { ...directEvidence, e2eeEncryptionVersion: 2 },
      { ...directEvidence, providerId: "axiom-pool" },
      { ...directEvidence, providerId: "axiom" },
    ]) {
      expect(() =>
        validateAxiomEvidence(
          { status: { state: "verified" }, evidence: badDirect },
          "direct:qwen3.8-27b",
          "axiom-direct",
          1001,
        ),
      ).toThrow();
    }
    expect(() =>
      validateAxiomEvidence(
        {
          status: { state: "degraded" },
          evidence: { ...directEvidence, status: { state: "degraded" } },
        },
        "direct:qwen3.8-27b",
        "axiom-direct",
        1001,
      ),
    ).toThrow();
  });
});
