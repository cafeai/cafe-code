import * as ProviderDateTime from "effect/DateTime";
import { axiomContractInitializeResponse } from "./axiomAcpContractFixture.ts";
// Test-only ACP peer. Desktop state stays in its fixture-owned temporary root;
// it never reads provider configuration, credentials or user files.
import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
// Native provider filesystem boundary: retain no-follow descriptors, bigint identity and exact namespace ownership.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
// Native provider path boundary: retain host drive, namespace and separator semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

const frontend = process.argv[2] ?? "cli";
const desktop = frontend === "desktop-chat";
const fixtureRoot = process.argv[3];
const scenario = process.argv[4];
let accountState =
  scenario?.startsWith("login-") && scenario !== "login-valid"
    ? scenario === "login-unavailable"
      ? "unavailable"
      : "signed_out"
    : "valid";
const loginMethods: string[] = [];
const runtimeInstanceId = randomUUID();
const acceptedPrompts = new Set<string>();
let sessionId = randomUUID();
let cwd = "";
let agent = {
  enabled: false,
  permission: "approve_commands",
  workingDirectory: "",
  defaultWorkingDirectory: "",
  usesDefaultDirectory: true,
  revision: 0,
};
const persist = () => {
  if (desktop)
    writeFileSync(
      join(fixtureRoot!, sessionId + ".json"),
      JSON.stringify({ cwd, agent, model, thinking }),
      { mode: 0o600 },
    );
};
let mcp = {
  revision: 0,
  servers: [] as Array<{
    name: string;
    command: string;
    args: string[];
    remote?: { url: string; auth: "none" | "bearer" | "oauth" };
    enabled: boolean;
    environmentKeys: string[];
    credentialId: string | null;
    tools: Array<{ name: string; description: string; schemaHash: string }>;
    status: string;
    error: string | null;
  }>,
  selectedTools: [] as string[],
};
if (scenario === "remote-mcp") {
  mcp.servers.push({
    name: "fixture_remote",
    command: "",
    args: [],
    remote: { url: "https://example.invalid/mcp", auth: "none" },
    enabled: false,
    environmentKeys: [],
    credentialId: null,
    tools: [],
    status: "untested",
    error: null,
  });
}
if (scenario === "selected-mcp") {
  const name = "mcp__fixture__example";
  mcp.revision = 2;
  mcp.servers.push({
    name: "fixture",
    command: "fixture-command",
    args: [],
    enabled: true,
    environmentKeys: [],
    credentialId: null,
    tools: [{ name, description: "Fixture tool", schemaHash: "c".repeat(64) }],
    status: "tested",
    error: null,
  });
  mcp.selectedTools.push(name);
}
let sequence = 0;
let model = "test-model";
let thinking = "medium";
let mode = "confirm";
let turn = 0;
let lastNativeTurn = "";
let pending:
  | { id: string | number; prompt: string; nativeTurn: string; webEnabled: boolean }
  | undefined;
let questionId: string | undefined;
let approvalId: string | undefined;
const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const result = (id: string | number, value: unknown) =>
  write({ jsonrpc: "2.0", id, result: value });
const reject = (id: string | number, message: string) =>
  write({ jsonrpc: "2.0", id, error: { code: -32602, message } });
const notify = (method: string, params: unknown) => write({ jsonrpc: "2.0", method, params });
const activity = (event: unknown) =>
  notify("_axiom/event", {
    runtimeInstanceId,
    sessionId,
    sequence: ++sequence,
    occurredAt: ProviderDateTime.formatIso(ProviderDateTime.nowUnsafe()),
    event,
  });
const configs = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "test-model", name: "Test model" },
      { value: "other-model", name: "Other model" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: thinking,
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];
const setup = (localRestore = false) => ({
  sessionId,
  configOptions: localRestore
    ? [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: [{ value: model, name: model }],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: thinking,
          options: [{ value: thinking, name: thinking }],
        },
      ]
    : configs(),
  modes: {
    currentModeId: mode,
    availableModes: [
      { id: "confirm", name: "Confirm" },
      { id: "none", name: "None" },
      { id: "observe", name: "Observe" },
      { id: "full_access", name: "Full access" },
    ],
  },
});
const evidence = () => ({
  status: { state: "verified" },
  providerId: "tinfoil",
  modelId: model,
  attestationProtocol: "tinfoil-snp-sigstore-v1",
  e2eeProtocol: "tinfoil-ehbp-v1",
  e2eeEncryptionVersion: 1,
  trustPolicyVersion: "fixture-policy",
  verifiedAtUnixSeconds: Math.floor(
    ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) / 1000,
  ),
  hardExpiresAtUnixSeconds:
    Math.floor(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) / 1000) + 240,
  modelKeyFingerprint: "a".repeat(64),
  tlsSpkiFingerprint: "b".repeat(64),
  checks: [{ name: "SNP router", passed: true, detail: "Synthetic fixture evidence" }],
  providerClaims: [],
});
const finish = (authenticated: boolean) => {
  if (!pending) return;
  if (pending.prompt.includes("accounting before verification"))
    activity({
      kind: "request_usage_changed",
      usage: {
        requestId: `request-${turn}`,
        modelId: model,
        turnId: pending.nativeTurn,
        purpose: "conversation",
        state: "completed",
        responseVerified: false,
        providerId: "tinfoil",
        completeness: "final",
        settled: true,
        inputTokens: "100",
        cachedInputTokens: "20",
        outputTokens: "30",
        reasoningTokens: "5",
        costMicrousd: "123456",
        startedAtMs: String(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) - 10),
        finishedAtMs: String(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe())),
      },
    });
  activity({
    kind: "request_usage_changed",
    usage: {
      requestId: `request-${turn}`,
      modelId: model,
      turnId: pending.nativeTurn,
      purpose: "conversation",
      state: "completed",
      responseVerified: authenticated,
      providerId: "tinfoil",
      completeness: "final",
      settled: true,
      inputTokens: "100",
      cachedInputTokens: "20",
      outputTokens: "30",
      reasoningTokens: "5",
      costMicrousd: "123456",
      startedAtMs: String(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) - 10),
      finishedAtMs: String(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe())),
    },
  });
  activity({ kind: "active_turn_changed", turnId: null });
  result(pending.id, { stopReason: "end_turn" });
  pending = undefined;
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.method) {
    if (
      message.id === questionId &&
      message.result?.action === "accept" &&
      (pending?.prompt.includes("string question")
        ? message.result.content?.build === "local build" &&
          message.result.content?.scope === "npm only"
        : JSON.stringify(message.result.content?.choices) === JSON.stringify(["first"]))
    )
      finish(true);
    if (message.id === approvalId) {
      if (message.result?.outcome?.outcome === "cancelled" && pending) {
        result(pending.id, { stopReason: "cancelled" });
        pending = undefined;
        return;
      }
      const choice = message.result?.outcome?.optionId;
      if (!["allow_once", "allow_exact_session"].includes(choice)) return;
      finish(true);
    }
    return;
  }
  const { id, method, params = {} } = message;
  if (scenario?.startsWith("login-")) {
    loginMethods.push(method);
    writeFileSync(join(fixtureRoot!, "login-methods.json"), JSON.stringify(loginMethods));
  }
  switch (method) {
    case "initialize": {
      const response = axiomContractInitializeResponse(
        runtimeInstanceId,
        desktop ? "desktop-chat" : "cli",
      );
      if (scenario === "thread-binding") {
        Object.assign(response.agentCapabilities._meta.axiom.features, {
          threadBinding: 1,
          cafeContent: 1,
          mediaRanges: 1,
        });
      }
      result(id, response);
      break;
    }
    case "_axiom/thread/binding": {
      const { action, accountId, profileId, creationId } = params;
      if (scenario !== "thread-binding" || accountId !== "fixture-account") {
        reject(id, "Unowned binding");
        break;
      }
      if (action.kind === "reserve") {
        if (action.cwd !== fixtureRoot || cwd) {
          reject(id, "Unexpected reserve");
          break;
        }
        cwd = realpathSync(fixtureRoot!);
        agent.workingDirectory = cwd;
        agent.defaultWorkingDirectory = cwd;
        persist();
      } else if (action.threadId !== sessionId) {
        reject(id, "Substituted thread");
        break;
      }
      result(id, {
        accountId,
        profileId,
        creationId,
        threadId: sessionId,
        ...(action.kind === "lookup" && acceptedPrompts.has(action.clientItemId)
          ? { item: { itemId: "fixture-user", turnId: lastNativeTurn, status: "completed" } }
          : {}),
      });
      break;
    }
    case "_axiom/desktop/bootstrap":
      if (!desktop) {
        reject(id, "Desktop bootstrap requires desktop-chat");
        break;
      }
      result(id, {
        frontend,
        chatCwd: scenario === "invalid-bootstrap" ? "relative-folder" : fixtureRoot,
        permissionProfile: "web",
      });
      break;
    case "authenticate":
      write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Axiom has no standard authenticate method" },
      });
      break;
    case "_axiom/account/status":
      result(id, {
        status: {
          revision: 1,
          state: accountState,
          ...(accountState === "valid"
            ? { account: { id: "fixture-account", displayName: "Fixture" } }
            : {}),
        },
      });
      break;
    case "_axiom/account/native_login_start":
      if (accountState === "valid") {
        reject(id, "sign out of the current Axiom account before starting another native login");
        break;
      }
      result(id, {
        login: {
          loginId: "fixture-native-login",
          browserOpened: false,
          authorizationUrl: `https://${scenario === "login-invalid-url" ? "untrusted.example" : "auth.ai.astrea.systems"}/native/authorize?authorization_id=fixture&state=fixture-private-authorization-state`,
        },
      });
      break;
    case "_axiom/account/native_login_complete":
      accountState = "valid";
      result(id, { status: { revision: 2, state: "valid", account: { id: "fixture-account" } } });
      break;
    case "_axiom/account/native_login_cancel":
      result(id, {});
      break;
    case "_axiom/models/list":
      if (scenario === "admitted-catalog") {
        result(id, {
          models: [
            ["tinfoil-model", "tinfoil", "Tinfoil"],
            ["near-model", "near", "NEAR AI"],
            ["direct:qwen3.8-27b", "axiom-direct", "AstreaAI"],
            ["axiom-test-model", "axiom", "Axiom"],
            ["pool-model", "axiom-pool", "Axiom Pool"],
            ["chutes-model", "chutes", "Chutes"],
          ].map(([modelId, providerId, providerLabel]) => ({
            id: modelId,
            label: `${providerLabel} · ${modelId}`,
            shortLabel: modelId,
            providerId,
            providerLabel,
            upstreamModel: modelId,
            thinkingLevels: ["medium", "high"],
            contextWindowTokens: 100000,
            maxOutputTokens: 4000,
            autoCompactThresholdTokens: 85000,
            supportsImages: true,
            fileMimeTypes: ["application/pdf"],
          })),
        });
        break;
      }
      result(id, {
        models: ["test-model", "other-model"].map((id) => ({
          id,
          label: id,
          shortLabel: id,
          providerId: "tinfoil",
          providerLabel: "Tinfoil",
          upstreamModel: id,
          thinkingLevels: ["medium", "high"],
          contextWindowTokens: 100000,
          maxOutputTokens: 4000,
          autoCompactThresholdTokens: 85000,
          supportsImages: true,
          fileMimeTypes: ["application/pdf"],
        })),
      });
      break;
    case "session/new":
    case "session/load":
      if (method === "session/load") {
        sessionId = params.sessionId;
        if (desktop) {
          if (params._meta?.axiom?.skipHistoryReplay !== true) {
            reject(id, "Desktop load requires skipHistoryReplay metadata");
            break;
          }
          const saved = JSON.parse(readFileSync(join(fixtureRoot!, sessionId + ".json"), "utf8"));
          if (params.cwd !== saved.cwd) {
            reject(id, "Desktop load requires saved native cwd");
            break;
          }
          cwd = saved.cwd;
          agent = saved.agent;
          if (typeof saved.model === "string") model = saved.model;
          if (typeof saved.thinking === "string") thinking = saved.thinking;
        } else cwd = params.cwd;
      } else if (desktop) {
        if (params._meta?.axiom?.temporary === true) {
          reject(id, "Desktop new must be persistent");
          break;
        }
        if (scenario === "temporary-session") sessionId = "10000000-0000-8000-8000-000000000001";
        if (params.cwd !== fixtureRoot) {
          reject(id, "Desktop new requires bootstrap cwd");
          break;
        }
        mkdirSync(join(fixtureRoot!, sessionId), { mode: 0o700 });
        cwd = realpathSync(join(fixtureRoot!, sessionId));
      } else cwd = params.cwd;
      if (desktop && method === "session/new") {
        agent.workingDirectory = cwd;
        agent.defaultWorkingDirectory = cwd;
        persist();
      }
      result(id, setup(desktop && method === "session/load"));
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "help", description: "Fixture help" },
            { name: "compact", description: "Compact the fixture context" },
            { name: "update", description: "Native update" },
          ],
        },
      });
      break;
    case "session/set_config_option":
      if (scenario === "auth-required-config" && params.value === "other-model") {
        write({
          jsonrpc: "2.0",
          id,
          error: { code: -32001, message: "Authentication required." },
        });
        break;
      }
      if (params.configId === "model") model = params.value;
      else if (params.configId === "thinking") thinking = params.value;
      persist();
      result(id, { configOptions: configs() });
      break;
    case "session/set_mode":
      if (desktop) {
        reject(id, "Use desktop Agent configuration");
        break;
      }
      mode = params.modeId;
      result(id, {});
      break;
    case "_axiom/desktop/agent/configure":
      if (
        !desktop ||
        params.threadId !== sessionId ||
        params.expectedRevision !== agent.revision ||
        pending
      ) {
        reject(id, "Unowned or stale Agent configuration");
        break;
      }
      cwd = realpathSync(params.workingDirectory);
      agent = {
        ...agent,
        enabled: params.enabled,
        permission: params.permission,
        workingDirectory: cwd,
        usesDefaultDirectory: cwd === agent.defaultWorkingDirectory,
        revision: agent.revision + 1,
      };
      persist();
      result(id, {
        thread: { threadId: scenario === "wrong-thread" ? randomUUID() : sessionId, cwd },
        agent: {
          ...agent,
          ...(scenario === "wrong-workspace" ? { workingDirectory: fixtureRoot } : {}),
          ...(scenario === "wrong-revision" ? { revision: agent.revision + 1 } : {}),
          ...(scenario === "wrong-permission" ? { permission: "full_access" } : {}),
        },
      });
      break;
    case "_axiom/desktop/mcp": {
      if (params.action.kind !== "list") {
        if (pending || params.expectedRevision !== mcp.revision) {
          reject(id, "MCP requires exact idle revision");
          break;
        }
        if (params.action.kind === "save") {
          const server = params.action.server;
          mcp.servers = [
            ...mcp.servers.filter((value) => value.name !== server.name),
            {
              ...server,
              env: undefined,
              environmentKeys: Object.keys(server.env ?? {}),
              credentialId: "private-native-credential",
              tools: [],
              status: "untested",
              error: null,
            },
          ];
        }
        if (params.action.kind === "test") {
          const server = mcp.servers.find((value) => value.name === params.action.name);
          if (server) {
            server.status = "tested";
            server.tools = [
              {
                name: "mcp__" + server.name + "__example",
                description: "Fixture tool",
                schemaHash: "c".repeat(64),
              },
            ];
          }
        }
        if (params.action.kind === "delete") {
          mcp.servers = mcp.servers.filter((value) => value.name !== params.action.name);
          mcp.selectedTools = [];
        }
        if (params.action.kind === "select") mcp.selectedTools = params.action.tools;
        mcp.revision++;
      }
      result(id, {
        ...mcp,
        remoteSupported: true,
        v3Supported: false,
        servers: mcp.servers.map((server) => ({
          ...server,
          toolCount: server.tools.length,
          supportsResources: false,
        })),
        ...(mcp.selectedTools.length > 0 && {
          serverSelections: Object.fromEntries(
            mcp.servers
              .filter((server) => server.tools.some(({ name }) => mcp.selectedTools.includes(name)))
              .map((server) => [server.name, { mode: "include", tools: mcp.selectedTools }]),
          ),
        }),
        ...(scenario === "hidden-mcp" && {
          servers: [
            {
              name: "partial",
              command: "fixture",
              args: [],
              enabled: true,
              environmentKeys: [],
              tools: [],
              toolCount: 600,
              status: "tested",
            },
          ],
          serverSelections: { partial: { mode: "all" } },
        }),
      });
      break;
    }
    case "_axiom/security/prewarm":
    case "_axiom/security/verify":
      result(id, { status: { state: "verified" }, evidence: evidence() });
      break;
    case "_axiom/session/command": {
      if (
        params.sessionId !== sessionId ||
        pending ||
        !/^\s*\/(help|compact)(?:\s|$)/u.test(params.command)
      ) {
        reject(id, "Only exact idle advertised fixture commands are supported");
        break;
      }
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Native command: ${params.command}` },
        },
      });
      result(id, { stopReason: "end_turn" });
      break;
    }
    case "session/prompt": {
      if (scenario === "thread-binding") acceptedPrompts.add(params._meta?.axiom?.clientItemId);
      if (
        desktop &&
        (params._meta?.axiom?.agentRevision !== agent.revision ||
          typeof params._meta?.axiom?.webEnabled !== "boolean")
      ) {
        reject(id, "Prompt requires exact Agent revision and web consent");
        break;
      }
      const prompt =
        params.prompt?.map((block: { text?: string }) => block.text ?? "").join(" ") ?? "";
      turn++;
      const nativeTurn = randomUUID();
      lastNativeTurn = nativeTurn;
      pending = { id, prompt, nativeTurn, webEnabled: params._meta?.axiom?.webEnabled === true };
      activity({ kind: "active_turn_changed", turnId: nativeTurn });
      if (scenario === "thread-binding" && prompt === "generated resources") {
        const [file, image] = params._meta.axiom.attachments;
        if (
          file?.file?.data !== Buffer.from("private-file").toString("base64") ||
          image?.image?.data !== Buffer.from("private-image").toString("base64")
        ) {
          reject(id, "Invalid fixture attachment");
          break;
        }
        for (const kind of ["image", "video"]) {
          const callId = "native-" + kind;
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: callId,
              title: "Generate " + kind,
              status: "pending",
            },
          });
          for (let repeat = 0; repeat < 2; repeat++) {
            notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: callId,
                rawOutput: {
                  [kind + "Resource"]: {
                    callId,
                    sha256: createHash("sha256")
                      .update("generated-" + kind)
                      .digest("hex"),
                    mimeType: kind === "image" ? "image/png" : "video/mp4",
                    width: 128,
                    height: 96,
                  },
                },
              },
            });
          }
          notify("session/update", {
            sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId: callId, status: "completed" },
          });
        }
      }
      if (prompt.includes("legacy native failure")) {
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "AxiomCLI error: private fixture failure" },
          },
        });
        activity({ kind: "active_turn_changed", turnId: null });
        result(id, { stopReason: "end_turn" });
        pending = undefined;
        break;
      }
      if (mode === "none") {
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `notice:${nativeTurn}`,
            content: { type: "text", text: 'Fixture notice {"wrong":true}\n' },
          },
        });
      }
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant:" + nativeTurn,
          content: {
            type: "text",
            text:
              mode === "none"
                ? JSON.stringify({
                    title: "Fixture title",
                    branch: "fixture-branch",
                    subject: "feat(fixture): add example",
                    body: "Fixture body",
                  })
                : prompt.includes("configuration fixture")
                  ? JSON.stringify({
                      frontend,
                      agent,
                      model,
                      thinking,
                      webEnabled: params._meta.axiom.webEnabled,
                      agentRevision: params._meta.axiom.agentRevision,
                      mcpRevision: params._meta.axiom.mcpRevision,
                    })
                  : prompt.startsWith("/")
                    ? `Literal prompt: ${prompt}`
                    : "Fixture reply",
          },
        },
      });
      if (prompt.includes("structured native failure")) {
        activity({ kind: "active_turn_changed", turnId: null });
        write({ jsonrpc: "2.0", id, error: { code: -32603, message: "private fixture failure" } });
        pending = undefined;
        break;
      }
      if (prompt.includes("trailing file diff")) {
        const editCallId = `${nativeTurn}:replace_text`;
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: editCallId,
            kind: "edit",
            status: "pending",
            title: "Editing fixture.txt: replace_text",
            rawInput: { path: "fixture.txt", old: "before\n", new: "after\n" },
          },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: editCallId,
            status: "in_progress",
            content: [{ type: "content", content: { type: "text", text: "updated fixture.txt" } }],
          },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: editCallId,
            status: "completed",
          },
        });
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: editCallId,
            content: [
              {
                type: "diff",
                path: "/workspace/fixture.txt",
                oldText: "before\n",
                newText: "after\n",
              },
            ],
            locations: [{ path: "/workspace/fixture.txt" }],
          },
        });
      }
      if (prompt.includes("native web tools")) {
        for (const [name, rawInput] of [
          ["web_search", { query: "fixture web query" }],
          ["fetch_url", { url: "https://example.com/fixture" }],
          ["search_text", { pattern: "fixture file pattern" }],
        ] as const) {
          const toolCallId = `${nativeTurn}:${name}`;
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              kind: "search",
              status: "pending",
              title:
                name === "web_search"
                  ? "Searching the web: web_search"
                  : name === "fetch_url"
                    ? "Fetching URL: fetch_url"
                    : "Searching files: search_text",
              rawInput,
            },
          });
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
              content: [{ type: "content", content: { type: "text", text: "fixture results" } }],
            },
          });
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
            },
          });
        }
      }
      if (prompt.includes("question")) {
        questionId = randomUUID();
        write({
          jsonrpc: "2.0",
          id: questionId,
          method: "elicitation/create",
          params: {
            sessionId,
            mode: "form",
            message: "Choose the fixture answer",
            requestedSchema: prompt.includes("string question")
              ? {
                  type: "object",
                  required: ["build", "scope"],
                  properties: {
                    build: {
                      type: "string",
                      title: "Choose the build",
                      enum: ["local build", "CI build"],
                    },
                    scope: {
                      type: "string",
                      title: "Choose the scope",
                      enum: ["npm only", "everything"],
                    },
                  },
                }
              : {
                  type: "object",
                  required: ["choices"],
                  properties: {
                    choices: {
                      type: "array",
                      title: "Choose one or more",
                      items: { type: "string", enum: ["first", "second"] },
                      minItems: 1,
                      maxItems: 2,
                    },
                  },
                },
          },
        });
      } else if (prompt.includes("approval")) {
        approvalId = randomUUID();
        write({
          jsonrpc: "2.0",
          id: approvalId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: "fixture-tool",
              title: "Run the scoped fixture operation",
              kind: "execute",
              status: "pending",
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              {
                optionId: "allow_exact_session",
                name: "Allow exact session",
                kind: "allow_always",
              },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (!prompt.includes("hold")) {
        finish(!prompt.includes("unverified"));
        if (desktop && prompt.includes("change agent configuration")) {
          agent.revision++;
          persist();
        }
      }
      break;
    }
    case "session/cancel":
      if (Object.hasOwn(message, "id")) {
        reject(id, "session/cancel must be a notification");
        break;
      }
      if (pending) {
        activity({ kind: "active_turn_changed", turnId: null });
        result(pending.id, { stopReason: "cancelled" });
        pending = undefined;
      }
      break;
    case "_axiom/turn/steer":
      if (
        desktop &&
        (params.agentRevision !== agent.revision || params.webEnabled !== pending?.webEnabled)
      ) {
        reject(id, "Steering requires exact Agent revision and web consent");
        break;
      }
      result(id, { turnId: params.expectedTurnId, clientItemId: params.clientItemId });
      break;
    case "_axiom/thread/timeline":
      result(id, {
        thread: { threadId: sessionId, cwd, revision: turn, lastTimelineSequence: turn },
        ...(desktop ? { desktopAgent: agent } : {}),
        requestUsage:
          scenario === "recover-billing" &&
          params.afterSequence === undefined &&
          params.afterRequestId === undefined
            ? [
                {
                  requestId: "recovered-request",
                  modelId: model,
                  providerId: "tinfoil",
                  purpose: "conversation",
                  state: "completed",
                  completeness: "final",
                  settled: true,
                  responseVerified: false,
                  inputTokens: "10",
                  cachedInputTokens: "0",
                  outputTokens: "2",
                  reasoningTokens: "0",
                  costMicrousd: "99",
                  startedAtMs: "1791849600000",
                  finishedAtMs: "1791849601000",
                },
              ]
            : [],
        items: [
          {
            id: `assistant-${turn}`,
            turnId: lastNativeTurn || null,
            kind: "assistant_message",
            content: "Fixture reply",
          },
        ],
      });
      break;
    case "_axiom/compaction/start":
      result(id, { messagesBefore: 4 });
      break;
    default:
      if (id !== undefined)
        write({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Fixture method unavailable" },
        });
  }
});
