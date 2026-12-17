// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GlobalMcpServerId, GlobalMcpServerName, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, type TestContext } from "vitest";
import { ServerConfig } from "../config.ts";
import { computerUseRegistration } from "../provider/codexComputerUse.ts";
import { toAcpGlobalMcpServers } from "../provider/acp/GeminiAcpRuntime.ts";
import {
  openCodexThread,
  sanitizeCodexProtocolDiagnosticPayload,
} from "../provider/Layers/CodexSessionRuntime.ts";
import { resolveOpenCodeSessionConfig } from "../provider/opencodeRuntime.ts";
import { GlobalMcpService, GlobalMcpServiceLive } from "./GlobalMcpService.ts";
import { GlobalMcpStore } from "./globalMcpStore.ts";
import {
  installGlobalMcpProxyRuntime,
  startRemoteMcpProxy,
  type GlobalMcpSessionServerBinding,
} from "./remoteMcpProxy.ts";

function makeBindings(): ReadonlyArray<GlobalMcpSessionServerBinding> {
  return [
    {
      id: GlobalMcpServerId.make("srv_stdio"),
      name: GlobalMcpServerName.make("local_tools"),
      transport: "stdio",
      command: "node",
      args: ["server.js", "--flag"],
      env: { API_TOKEN: "stdio-secret-123" },
      hasSensitiveEnv: true,
    },
    {
      id: GlobalMcpServerId.make("srv_http"),
      name: GlobalMcpServerName.make("linear"),
      transport: "http",
      url: "http://127.0.0.1:41234/mcp/remote/srv_http",
      headers: { Authorization: "Bearer cafe-global-mcp:deadbeef" },
      hasSensitiveHeaders: true,
    },
  ];
}

function makeThreadOpenResponse(id: string) {
  return {
    cwd: process.cwd(),
    model: "gpt-5.4",
    modelProvider: "openai",
    approvalPolicy: "never" as const,
    approvalsReviewer: "user" as const,
    sandbox: { type: "dangerFullAccess" as const },
    serviceTier: null,
    reasoningEffort: null,
    thread: {
      cliVersion: "0.177.3",
      createdAt: 1_713_403_200,
      cwd: process.cwd(),
      ephemeral: false,
      id,
      modelProvider: "openai",
      preview: "",
      projectId: null,
      sessionId: "session-1",
      source: "cli" as const,
      turns: [],
      status: { type: "idle" as const },
      updatedAt: 1_713_403_200,
    },
  };
}

describe("Global MCP provider adapter wiring & service authorization", () => {
  it.each(["thread/start", "thread/resume"] as const)(
    "Codex %s emits individual dotted mcp_servers.<name> keys coexisting with cua_repl and redacts secrets",
    async (method) => {
      const registration = computerUseRegistration({
        resources: "/private-app",
        helper: "/private-helper",
        supportHome: "/private-home",
      });
      const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

      await Effect.runPromise(
        openCodexThread({
          client: {
            raw: {
              request: (rpc, params) => {
                calls.push({ method: rpc, params });
                return Effect.succeed(makeThreadOpenResponse("native-codex-1"));
              },
            },
          },
          threadId: ThreadId.make("cafe-codex-global-mcp"),
          runtimeMode: "full-access",
          cwd: process.cwd(),
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId: method === "thread/resume" ? "native-codex-1" : undefined,
          computerUse: registration,
          globalMcpServers: makeBindings(),
        }),
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe(method);
      const params = calls[0]!.params as { config?: Record<string, unknown> };
      const config = params.config ?? {};

      // Never send nested `mcp_servers` table (which wipes CLI `-c` Cafe built-ins in Codex).
      expect(Object.hasOwn(config, "mcp_servers")).toBe(false);
      expect(config["mcp_servers.cua_repl"]).toEqual(registration);
      expect(config["mcp_servers.local_tools"]).toEqual({
        command: "node",
        args: ["server.js", "--flag"],
        env: { API_TOKEN: "stdio-secret-123" },
        enabled: true,
        required: false,
        startup_timeout_sec: 15,
        tool_timeout_sec: 60,
      });
      expect(config["mcp_servers.linear"]).toEqual({
        url: "http://127.0.0.1:41234/mcp/remote/srv_http",
        http_headers: { Authorization: "Bearer cafe-global-mcp:deadbeef" },
        enabled: true,
        required: false,
        startup_timeout_sec: 15,
        tool_timeout_sec: 60,
      });

      // Protocol diagnostics must redact dotted mcp_servers.* payloads on both start and resume.
      const diagnostic = sanitizeCodexProtocolDiagnosticPayload({
        direction: "outgoing",
        stage: "decoded",
        payload: calls[0],
      });
      const serialized = JSON.stringify(diagnostic);
      expect(serialized).not.toContain("stdio-secret-123");
      expect(serialized).not.toContain("cafe-global-mcp:deadbeef");
      expect(serialized).not.toContain("private-helper");
    },
  );

  it("Gemini & Grok ACP conversion gates HTTP servers on initializeResult.agentCapabilities.mcpCapabilities.http", () => {
    const bindings = makeBindings();

    const withHttp = toAcpGlobalMcpServers(bindings, {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true } },
    });
    expect(withHttp).toEqual([
      {
        name: "local_tools",
        command: "node",
        args: ["server.js", "--flag"],
        env: [{ name: "API_TOKEN", value: "stdio-secret-123" }],
      },
      {
        type: "http",
        name: "linear",
        url: "http://127.0.0.1:41234/mcp/remote/srv_http",
        headers: [{ name: "Authorization", value: "Bearer cafe-global-mcp:deadbeef" }],
      },
    ]);

    const withoutHttp = toAcpGlobalMcpServers(bindings, {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: false } },
    });
    expect(withoutHttp).toEqual([
      {
        name: "local_tools",
        command: "node",
        args: ["server.js", "--flag"],
        env: [{ name: "API_TOKEN", value: "stdio-secret-123" }],
      },
    ]);

    const absentCapabilities = toAcpGlobalMcpServers(bindings, {
      protocolVersion: 1,
    });
    expect(absentCapabilities).toHaveLength(1);
    expect(absentCapabilities[0]!.name).toBe("local_tools");
  });

  it("OpenCode merges global local/remote MCPs with oauth:false while preserving existing OPENCODE_CONFIG_CONTENT", () => {
    const existing = JSON.stringify({
      theme: "dark",
      mcp: {
        linear: { type: "remote", url: "https://user-override.example/mcp" },
        user_only: { type: "local", command: ["echo", "ok"] },
      },
    });
    const result = JSON.parse(
      resolveOpenCodeSessionConfig(
        {
          name: "cafe-code-abc",
          launch: { command: "node", args: ["bridge.js"], env: { CAFE_TOKEN: "t" } },
        },
        makeBindings(),
        existing,
      ).content,
    ) as {
      theme?: string;
      mcp?: Record<string, unknown>;
    };

    expect(result.theme).toBe("dark");
    // Built-in Cafe MCP is injected.
    expect(result.mcp?.["cafe-code-abc"]).toEqual({
      type: "local",
      command: ["node", "bridge.js"],
      environment: { CAFE_TOKEN: "t" },
      enabled: true,
    });
    // Existing user-defined MCP with colliding name `linear` is preserved.
    expect(result.mcp?.linear).toEqual({
      type: "remote",
      url: "https://user-override.example/mcp",
    });
    expect(result.mcp?.user_only).toEqual({
      type: "local",
      command: ["echo", "ok"],
    });
    // Non-colliding global stdio is added.
    expect(result.mcp?.local_tools).toEqual({
      type: "local",
      command: ["node", "server.js", "--flag"],
      environment: { API_TOKEN: "stdio-secret-123" },
      enabled: true,
    });

    // When no collision exists, global HTTP server gets oauth: false so OpenCode delegates OAuth to Cafe's proxy.
    const noCollision = JSON.parse(
      resolveOpenCodeSessionConfig(undefined, makeBindings()).content,
    ) as {
      mcp?: Record<string, unknown>;
    };
    expect(noCollision.mcp?.linear).toEqual({
      type: "remote",
      url: "http://127.0.0.1:41234/mcp/remote/srv_http",
      headers: { Authorization: "Bearer cafe-global-mcp:deadbeef" },
      oauth: false,
      enabled: true,
    });
  });

  it("GlobalMcpService enforces owner-only access and revokes active proxy grants on disable/delete", async (context: TestContext) => {
    const root = mkdtempSync(join(tmpdir(), "cafe-global-mcp-svc-"));
    context.onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const configLayer = ServerConfig.layerTest(root, { prefix: "cafe-global-mcp-svc-cfg-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    const serviceLayer = GlobalMcpServiceLive.pipe(Layer.provideMerge(configLayer));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const service = yield* GlobalMcpService;

        // Viewer gets empty list + canManage: false and cannot mutate.
        const viewerList = yield* service.list({ canManage: false });
        expect(viewerList).toEqual({ canManage: false, servers: [] });

        const viewerSaveErr = yield* service
          .save(
            { canManage: false },
            {
              name: GlobalMcpServerName.make("linear"),
              enabled: true,
              transport: "http",
              url: "https://mcp.linear.app/mcp",
              authMode: "oauth",
              headers: [],
            },
          )
          .pipe(Effect.flip);
        expect(viewerSaveErr.code).toBe("not_authorized");

        // Owner creates a server.
        const saved = yield* service.save(
          { canManage: true },
          {
            name: GlobalMcpServerName.make("linear"),
            enabled: true,
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            authMode: "oauth",
            headers: [],
          },
        );
        const ownerList = yield* service.list({ canManage: true });
        expect(ownerList.canManage).toBe(true);
        expect(ownerList.servers.map((entry) => entry.id)).toEqual([saved.id]);

        // Install a real loopback proxy runtime and confirm setEnabled(false) revokes server streams.
        const store = new GlobalMcpStore({
          stateDir: config.stateDir,
          secretsDir: config.secretsDir,
        });
        const proxy = yield* Effect.promise(() => startRemoteMcpProxy({ store }));
        const uninstall = installGlobalMcpProxyRuntime({ store, proxy });
        try {
          const grant = proxy.issueGrant({ serverId: saved.id, provider: "claudeAgent" });
          const disabled = yield* service.setEnabled(
            { canManage: true },
            { id: saved.id, enabled: false },
          );
          expect(disabled.enabled).toBe(false);

          const probeDisabled = yield* Effect.promise(() =>
            fetch(grant.url, {
              method: "POST",
              headers: { Authorization: `Bearer ${grant.token}` },
              body: "{}",
            }),
          );
          expect(probeDisabled.status).toBe(403);

          const deleted = yield* service.delete({ canManage: true }, { id: saved.id });
          expect(deleted).toEqual({ deleted: true });
        } finally {
          uninstall();
          yield* Effect.promise(() => proxy.close());
        }

        return true;
      }).pipe(Effect.provide(serviceLayer)),
    );
    expect(result).toBe(true);
  });
});
