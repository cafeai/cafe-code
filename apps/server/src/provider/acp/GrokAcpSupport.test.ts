// Expected paths must use the host drive and separator, independent of the provider.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";

import { mapAcpToAdapterError } from "./AcpAdapterSupport.ts";
import {
  applyGrokAcpModelSelection,
  buildGrokAcpSpawnInput,
  classifyGrokSandboxStartupStderr,
  findGrokReasoningEffortConfigOption,
  GrokPermissionMode,
  GrokSandboxProfile,
  GrokSandboxStartupError,
  grokPermissionModeForRuntimeMode,
  grokSandboxProfileForRuntimeMode,
  readGrokAcpModelMetadata,
  resolveGrokAuthMethodId,
  resolveGrokAcpBaseModelId,
  resolveGrokHome,
} from "./GrokAcpSupport.ts";

describe("resolveGrokAcpBaseModelId", () => {
  it("normalizes empty and custom Grok model ids", () => {
    expect(resolveGrokAcpBaseModelId(undefined)).toBe("grok-build");
    expect(resolveGrokAcpBaseModelId("   ")).toBe("grok-build");
    expect(resolveGrokAcpBaseModelId("  grok-test-custom-model  ")).toBe("grok-test-custom-model");
  });
});

describe("buildGrokAcpSpawnInput", () => {
  it("maps every Cafe runtime mode to its explicit Grok sandbox", () => {
    expect(grokSandboxProfileForRuntimeMode("approval-required")).toBe("read-only");
    expect(grokSandboxProfileForRuntimeMode("auto-accept-edits")).toBe("workspace");
    expect(grokSandboxProfileForRuntimeMode("full-access")).toBe("off");
    expect(grokSandboxProfileForRuntimeMode("full-access", "plan")).toBe("read-only");
  });
  it("pins every Cafe runtime mode to the matching native Grok permission mode", () => {
    expect(grokPermissionModeForRuntimeMode("approval-required")).toBe("default");
    expect(grokPermissionModeForRuntimeMode("auto-accept-edits")).toBe("acceptEdits");
    expect(grokPermissionModeForRuntimeMode("full-access")).toBe("bypassPermissions");
    expect(grokPermissionModeForRuntimeMode("approval-required", "plan")).toBe("plan");
    expect(grokPermissionModeForRuntimeMode("auto-accept-edits", "auto")).toBe("auto");
  });
  it("passes the Cafe Code referrer through Grok OAuth env", () => {
    const spawn = buildGrokAcpSpawnInput({ binaryPath: "/usr/local/bin/grok" }, "/tmp/project", {
      XAI_API_KEY: "secret",
      GROK_OAUTH2_REFERRER: "other-client",
    });

    expect(spawn).toEqual({
      command: "/usr/local/bin/grok",
      args: [
        "--no-auto-update",
        "--sandbox",
        "read-only",
        "--permission-mode",
        "default",
        "agent",
        "--no-leader",
        "stdio",
      ],
      cwd: "/tmp/project",
      env: {
        XAI_API_KEY: "secret",
        GROK_OAUTH2_REFERRER: "cafe-code",
      },
    });
  });

  it("passes reasoning effort as a structured process argument", () => {
    const spawn = buildGrokAcpSpawnInput(
      { binaryPath: "grok" },
      "/tmp/project",
      {},
      GrokSandboxProfile.Off,
      GrokPermissionMode.Bypass,
      "xhigh",
    );
    expect(spawn.args).toEqual([
      "--no-auto-update",
      "--sandbox",
      "off",
      "--permission-mode",
      "bypassPermissions",
      "--reasoning-effort",
      "xhigh",
      "agent",
      "--no-leader",
      "stdio",
    ]);
  });

  it("sets GROK_HOME only when explicitly configured and maps the selected sandbox", () => {
    const spawn = buildGrokAcpSpawnInput(
      { binaryPath: "grok", homePath: "/private/grok" },
      "/tmp/project",
      {},
      GrokSandboxProfile.Workspace,
    );
    expect(spawn.args).toContain("workspace");
    expect(spawn.env?.GROK_HOME).toBe("/private/grok");
    expect(
      buildGrokAcpSpawnInput({ binaryPath: "grok", homePath: "" }, "/tmp", {}).env,
    ).not.toHaveProperty("GROK_HOME");
  });

  it("expands ~/... in configured homePath and account GROK_HOME with the configured home taking precedence", () => {
    // os.homedir reads USERPROFILE on Windows, even when HOME is present.
    const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const previousHome = process.env[homeKey];
    const tempHome = NodePath.resolve("/tmp/cafe-grok-home-unit");
    process.env[homeKey] = tempHome;
    try {
      const fromConfig = buildGrokAcpSpawnInput(
        { binaryPath: "grok", homePath: "~/grok-work" },
        "/tmp/project",
        { GROK_HOME: "~/grok-env" },
        GrokSandboxProfile.ReadOnly,
      );
      expect(fromConfig.env?.GROK_HOME).toBe(NodePath.join(tempHome, "grok-work"));

      const fromEnv = buildGrokAcpSpawnInput(
        { binaryPath: "grok", homePath: "" },
        "/tmp/project",
        { GROK_HOME: "~/grok-env" },
        GrokSandboxProfile.ReadOnly,
      );
      expect(fromEnv.env?.GROK_HOME).toBe(NodePath.join(tempHome, "grok-env"));

      expect(
        resolveGrokHome({
          homePath: "",
          environment: {},
          fallbackEnvironment: { GROK_HOME: "~/grok-server" },
        }),
      ).toEqual({
        envOverride: NodePath.join(tempHome, "grok-server"),
        effectiveHome: NodePath.join(tempHome, "grok-server"),
      });

      expect(
        resolveGrokHome({
          homePath: "",
          environment: {},
          fallbackEnvironment: {},
        }),
      ).toEqual({
        envOverride: undefined,
        effectiveHome: NodePath.join(tempHome, ".grok"),
      });
    } finally {
      if (previousHome === undefined) {
        delete process.env[homeKey];
      } else {
        process.env[homeKey] = previousHome;
      }
    }
  });
});

describe("Grok live effort selectors", () => {
  const effort = {
    id: "reasoning_effort",
    category: "thought_level",
    name: "Reasoning",
    type: "select",
    currentValue: "high",
    options: [{ value: "high", name: "High" }],
  } as const;

  it("prefers the exact id and keeps a unique category-only selector on older clients", () => {
    const mode = { ...effort, id: "model_mode" };
    const legacy = { ...effort, id: "thought_level" };
    expect(findGrokReasoningEffortConfigOption([mode, effort])).toBe(effort);
    expect(findGrokReasoningEffortConfigOption([legacy])).toBe(legacy);
    expect(findGrokReasoningEffortConfigOption([])).toBeUndefined();
  });

  it("never resolves conflicting controls by their order or by trimming native ids", () => {
    expect(findGrokReasoningEffortConfigOption([effort, effort])).toBe("ambiguous");
    expect(findGrokReasoningEffortConfigOption([{ ...effort, category: "mode" }])).toBe(
      "ambiguous",
    );
    expect(findGrokReasoningEffortConfigOption([{ ...effort, id: "reasoning_effort " }])).toBe(
      "ambiguous",
    );
    expect(findGrokReasoningEffortConfigOption([{ ...effort, id: "model_mode" }])).toBe(
      "ambiguous",
    );
    expect(
      findGrokReasoningEffortConfigOption([
        { ...effort, id: "a" },
        { ...effort, id: "b" },
      ]),
    ).toBe("ambiguous");
  });
});

describe("readGrokAcpModelMetadata", () => {
  it("uses max only for the matching family or native default and honors explicit choices", () => {
    const model = {
      modelId: "grok-5-beta",
      name: "Grok 5",
      _meta: { supportsReasoningEffort: true, reasoningEffort: "medium" },
    };
    expect(readGrokAcpModelMetadata(model).reasoningEfforts.map((choice) => choice.value)).toEqual([
      "max",
      "high",
      "medium",
      "low",
    ]);
    expect(
      readGrokAcpModelMetadata({
        ...model,
        modelId: "custom",
        _meta: { ...model._meta, reasoningEffort: "max" },
      }).reasoningEfforts[0],
    ).toEqual({ value: "max", label: "Max", isDefault: true });
    expect(
      readGrokAcpModelMetadata({
        ...model,
        _meta: { ...model._meta, reasoningEfforts: [{ value: "medium" }] },
      }).reasoningEfforts,
    ).toEqual([{ value: "medium", label: "Medium", isDefault: true }]);
  });

  it("decodes context capacity and canonical reasoning choices", () => {
    expect(
      readGrokAcpModelMetadata({
        modelId: "grok-4.6",
        name: "Grok 4.6",
        _meta: {
          totalContextTokens: 500_000,
          supportsReasoningEffort: true,
          reasoningEffort: "high",
          reasoningEfforts: [
            { id: "deep", value: "xhigh", label: "Deep", description: "Maximum reasoning" },
            { value: "high", label: "High" },
          ],
        },
      }),
    ).toEqual({
      totalContextTokens: 500_000,
      reasoningEffort: "high",
      reasoningEfforts: [
        {
          value: "xhigh",
          label: "Deep",
          description: "Maximum reasoning",
          isDefault: false,
        },
        { value: "high", label: "High", isDefault: true },
      ],
    });
  });

  it("ignores malformed metadata and uses Grok's documented effort fallback", () => {
    expect(
      readGrokAcpModelMetadata({
        modelId: "future",
        name: "Future",
        _meta: {
          totalContextTokens: -1,
          supportsReasoningEffort: true,
          reasoningEffort: "medium",
          reasoningEfforts: [],
        },
      }),
    ).toEqual({
      reasoningEffort: "medium",
      reasoningEfforts: [
        { value: "xhigh", label: "Extra High", isDefault: false },
        { value: "high", label: "High", isDefault: false },
        { value: "medium", label: "Medium", isDefault: true },
        { value: "low", label: "Low", isDefault: false },
      ],
    });
  });
});

describe("classifyGrokSandboxStartupStderr", () => {
  it("fails protected profiles without retaining raw stderr details", () => {
    const raw = "warning: sandbox could not be applied: kernel rejected /private/secret/path";
    const failure = classifyGrokSandboxStartupStderr(GrokSandboxProfile.ReadOnly, raw);
    expect(failure).toBeInstanceOf(GrokSandboxStartupError);
    expect(failure?.reason).toBe("sandbox-unavailable");
    expect(failure?.message).not.toContain("/private/secret/path");
    expect(JSON.stringify(failure)).not.toContain("/private/secret/path");
  });

  it.each([GrokSandboxProfile.ReadOnly, GrokSandboxProfile.Workspace])(
    "classifies the socket-symlink refusal without retaining its path in %s mode",
    (profile) => {
      const failure = classifyGrokSandboxStartupStderr(
        profile,
        "warning: sandbox could not be applied: socket deny resolution failed: could not resolve runtime-socket deny path /private/secret-token.sock: endpoint is a symlink\n",
      );
      expect(failure).toBeInstanceOf(GrokSandboxStartupError);
      expect(failure?.reason).toBe("container-socket-symlink");
      expect(failure?.message).toContain("socket is a symbolic link");
      expect(failure?.message).toContain("has not disabled sandbox protection");
      expect(JSON.stringify(failure)).not.toContain("secret-token");
      expect(failure?.cause).toBeUndefined();
      expect(failure?.data).toBeUndefined();
    },
  );

  it("does not misclassify unrelated symlink or provider errors as socket failures", () => {
    expect(
      classifyGrokSandboxStartupStderr(
        GrokSandboxProfile.ReadOnly,
        "runtime-socket deny path /private/token: endpoint is a symlink\n",
      ),
    ).toBeUndefined();
    expect(
      classifyGrokSandboxStartupStderr(
        GrokSandboxProfile.ReadOnly,
        "warning: sandbox could not be applied: hook directory is a symlink\n",
      )?.reason,
    ).toBe("sandbox-unavailable");
  });

  it("does not reinterpret warnings for explicit full access", () => {
    expect(
      classifyGrokSandboxStartupStderr(
        GrokSandboxProfile.Off,
        "warning: sandbox could not be applied: unavailable",
      ),
    ).toBeUndefined();
  });
});

describe("resolveGrokAuthMethodId", () => {
  const initialize = (ids: ReadonlyArray<string>) => ({
    protocolVersion: 1,
    authMethods: ids.map((id) => ({ id, name: id })),
  });

  it.effect("uses an API key only when the matching advertised method exists", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveGrokAuthMethodId(initialize(["cached_token", "xai.api_key"]), {
          XAI_API_KEY: "secret",
        }),
      ).toBe("xai.api_key");
      expect(
        yield* resolveGrokAuthMethodId(initialize(["cached_token"]), { XAI_API_KEY: "secret" }),
      ).toBe("cached_token");
    }),
  );

  it.effect("does not let a preferred login bypass the key or launch a browser", () =>
    Effect.gen(function* () {
      for (const id of ["xai.api_key", "grok.com"]) {
        const preferred = { id, name: id, _meta: { preferred: true } };
        expect(
          yield* resolveGrokAuthMethodId(
            {
              protocolVersion: 1,
              authMethods: [preferred, { id: "cached_token", name: "Cached" }],
            },
            {},
          ),
        ).toBe("cached_token");
        const error = yield* resolveGrokAuthMethodId(
          {
            protocolVersion: 1,
            authMethods: [preferred],
          },
          {},
        ).pipe(Effect.flip);
        expect(error._tag).toBe("AcpRequestError");
      }
    }),
  );

  it.effect("rejects terminal login even when it reuses a familiar noninteractive id", () =>
    Effect.gen(function* () {
      for (const id of ["cached_token", "xai.api_key"]) {
        const error = yield* resolveGrokAuthMethodId(
          { protocolVersion: 1, authMethods: [{ type: "terminal", id, name: id }] },
          { XAI_API_KEY: "test-only" },
        ).pipe(Effect.flip);
        expect(error._tag).toBe("AcpRequestError");
      }
    }),
  );

  it.effect("fails closed when no noninteractive advertised method is usable", () =>
    Effect.gen(function* () {
      const error = yield* resolveGrokAuthMethodId(initialize(["grok.com"]), {}).pipe(Effect.flip);
      expect(error._tag).toBe("AcpRequestError");
      if (error._tag === "AcpRequestError") expect(error.code).toBe(-32000);
    }),
  );
});

describe("applyGrokAcpModelSelection", () => {
  it.effect(
    "preserves the active concrete model when grok-build fallback is absent from availableModelIds and otherwise switches only when changed",
    () =>
      Effect.gen(function* () {
        const modelCalls: Array<string> = [];
        const runtime = {
          setSessionModel: (modelId: string) => {
            modelCalls.push(modelId);
            return modelId === "grok-fail"
              ? Effect.fail(EffectAcpErrors.AcpRequestError.invalidParams("session id not known"))
              : Effect.succeed({});
          },
        };
        const mapError = (cause: EffectAcpErrors.AcpError) => cause.message;

        expect(
          yield* applyGrokAcpModelSelection({
            runtime,
            currentModelId: "grok-4.7",
            requestedModelId: "grok-build",
            availableModelIds: ["grok-4.7"],
            mapError,
          }),
        ).toBe("grok-4.7");
        expect(
          yield* applyGrokAcpModelSelection({
            runtime,
            currentModelId: "grok-4.7",
            requestedModelId: "grok-4.7",
            mapError,
          }),
        ).toBe("grok-4.7");
        expect(
          yield* applyGrokAcpModelSelection({
            runtime,
            currentModelId: "grok-4.7",
            requestedModelId: "grok-mock-alt",
            availableModelIds: ["grok-4.7", "grok-mock-alt"],
            mapError,
          }),
        ).toBe("grok-mock-alt");
        expect(modelCalls).toEqual(["grok-mock-alt"]);

        const error = yield* Effect.flip(
          applyGrokAcpModelSelection({
            runtime,
            currentModelId: "grok-4.7",
            requestedModelId: "grok-fail",
            mapError,
          }),
        );
        expect(error).toContain("session id not known");
      }),
  );
});

describe("AcpAdapterSupport", () => {
  it("maps ACP request errors to provider adapter request errors without leaking raw error text", () => {
    const error = mapAcpToAdapterError(
      ProviderDriverKind.make("cursor"),
      "thread-1" as never,
      "session/prompt",
      new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: "Invalid params",
      }),
    );

    expect(error._tag).toBe("ProviderAdapterRequestError");
    expect(error.message).toContain("rejected 'session/prompt'");
    expect(error.message).not.toContain("Invalid params");
  });
});
