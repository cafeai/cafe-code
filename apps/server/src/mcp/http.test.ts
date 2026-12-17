import { meterZip } from "@cafecode/shared/test/pluginZip";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@cafecode/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import { HttpRouter } from "effect/unstable/http";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { z } from "zod";

import { ServerAuthLive } from "../auth/Layers/ServerAuth.ts";
import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ServerConfig } from "../config.ts";
import { DesktopPlugins } from "../desktopPlugins.ts";
import type { DesktopPluginHandler } from "@cafecode/shared/desktopPlugins";
import { DesktopRestart, makeDesktopRestart } from "../desktopRestart.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ScheduledFollowups } from "../scheduledFollowups/service.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { WorkspacePaths } from "../workspace/Services/WorkspacePaths.ts";
import type { CafeMcpDependencies } from "./CafeMcpServer.ts";
import { cafeMcpRouteLayer } from "./http.ts";
import { makeMcpOperations, operationReferenceSchema } from "./operations.ts";
import { installManagementSessionRuntime, makeManagementSessionRuntime } from "./sessionRuntime.ts";
import { MAX_STATUS_WAITERS } from "./statusWait.ts";
import type { IssuedSession } from "../auth/Services/SessionCredentialService.ts";

const threadId = ThreadId.make("http-launch-chat");
const otherThreadId = ThreadId.make("http-other-chat");
const instanceId = ProviderInstanceId.make("codex_http");
const launchNonce = "b1173a3e-8ad6-4707-8bca-7e4682a7d7be";
const now = "2026-10-31T00:00:00.000Z";

function shell(id: ThreadId): OrchestrationThreadShell {
  return {
    id,
    projectId: null,
    title: "PRIVATE_HTTP_THREAD_TITLE",
    modelSelection: { instanceId, model: "gpt-6.1-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    session: {
      threadId: id,
      providerInstanceId: instanceId,
      providerName: "codex",
      status: "ready",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
}

const dependencies = {
  orchestrationEngine: { dispatch: () => Effect.die("Usage must not submit work.") },
  projectionSnapshotQuery: {
    getSnapshot: () => Effect.die("Usage must not load a transcript snapshot."),
    getShellSnapshot: () => Effect.die("Usage must not scan all chats."),
    getArchivedShellSnapshot: () => Effect.die("Usage must not scan archives."),
    getDeletedShellSnapshot: () => Effect.die("Usage must not scan deleted chats."),
    getActiveProjectByWorkspaceRoot: () => Effect.die("Usage must not inspect a workspace."),
    getProjectShellById: () => Effect.die("Usage must not inspect a project."),
    getThreadDetailById: () => Effect.die("Usage must not load messages."),
    getThreadMessageTail: () => Effect.die("Usage must not load messages."),
    getThreadWorkStatusById: () => Effect.die("Usage must not read work status."),
    getThreadShellById: (id: ThreadId) =>
      Effect.succeed(
        id === threadId || id === otherThreadId ? Option.some(shell(id)) : Option.none(),
      ),
    getThreadContextWindowActivity: () => Effect.succeed(Option.none()),
    getThreadAsyncQuestionActivitiesPage: () => Effect.die("unused"),
    getThreadAsyncQuestionActivity: () => Effect.die("unused"),
    getThreadQuestionContextById: () => Effect.die("unused"),
  },
  providerRegistry: {
    getProviders: Effect.succeed([]),
    refreshInstance: () => Effect.die("Usage must not refresh a provider."),
  },
  providerService: {
    getInstanceInfo: () => Effect.die("Usage must not resolve a native provider."),
    listSessions: () => Effect.die("Usage must not read native sessions."),
    restartProviderRuntime: () => Effect.die("Usage must not restart a provider."),
  },
  serverSettings: {
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, mcpEnabled: true }),
    updateSettings: () => Effect.die("Usage must not update settings."),
    updateSettingsWith: () => Effect.die("Usage must not update settings."),
  },
  startup: { enqueueCommand: () => Effect.die("Usage must not enqueue work.") },
  workspacePaths: { normalizeWorkspaceRoot: () => Effect.die("Usage must not resolve files.") },
} satisfies CafeMcpDependencies;

/** Real signed credentials and production owner authentication, real MCP SDK
 * client/server HTTP transports. The fetch adapter routes Web Requests directly
 * through the production router: no listening socket, provider, real profile,
 * credential source, or command is opened. SQLite/config/secret layers are
 * the existing isolated test fixtures and are finalized by their owned runtime.
 */
async function harness(
  context: TestContext,
  restart?: () => boolean,
  manage?: DesktopPluginHandler,
  overrides?: {
    readonly getThreadWorkStatusById?: CafeMcpDependencies["projectionSnapshotQuery"]["getThreadWorkStatusById"];
    readonly getProviders?: CafeMcpDependencies["providerRegistry"]["getProviders"];
    readonly readInstanceAccountQuota?: NonNullable<
      CafeMcpDependencies["providerRegistry"]["readInstanceAccountQuota"]
    >;
  },
) {
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "cafe-management-http-test-",
  });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      SqlitePersistenceTest,
      ServerAuthLive.pipe(
        Layer.provide(SqlitePersistenceTest),
        Layer.provide(ServerSecretStoreLive),
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      ),
      // Typed mocks retain the real router's complete service contracts while
      // defecting if an unrelated operation is accidentally used. Authentication
      // and signed credential storage remain the actual production layers.
      Layer.mock(OrchestrationEngineService)(dependencies.orchestrationEngine),
      Layer.mock(ProjectionSnapshotQuery)({
        ...dependencies.projectionSnapshotQuery,
        ...(overrides?.getThreadWorkStatusById
          ? { getThreadWorkStatusById: overrides.getThreadWorkStatusById }
          : {}),
      }),
      Layer.mock(ProviderRegistry)({
        ...dependencies.providerRegistry,
        ...(overrides?.getProviders ? { getProviders: overrides.getProviders } : {}),
        ...(overrides?.readInstanceAccountQuota
          ? { readInstanceAccountQuota: overrides.readInstanceAccountQuota }
          : {}),
      }),
      Layer.mock(ProviderService)(dependencies.providerService),
      Layer.mock(ServerSettingsService)(dependencies.serverSettings),
      Layer.mock(ServerRuntimeStartup)(dependencies.startup),
      Layer.mock(WorkspacePaths)(dependencies.workspacePaths),
      Layer.mock(ScheduledFollowups)({}),
      Layer.succeed(DesktopPlugins, manage ? { manage } : {}),
      Layer.succeed(DesktopRestart, restart ? makeDesktopRestart(restart) : {}),
    ),
  );
  const app = HttpRouter.toWebHandler(cafeMcpRouteLayer, { disableLogger: true });
  const clients = new Set<Client>();
  const requests = new Set<AbortController>();
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  let closing: Promise<void> | undefined;
  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => undefined);
    return work;
  };
  const close = (): Promise<void> => {
    retired = true;
    closing ??= (async () => {
      for (const request of requests) request.abort();
      const first = await Promise.allSettled([...clients].map((client) => client.close()));
      const routes = await Promise.allSettled([app.dispose()]);
      await Promise.allSettled([...pending]);
      const last = await Promise.allSettled([...clients].map((client) => client.close()));
      // Finish the exact authenticated HTTP/client operations before closing
      // their synthetic credential database and secret-store ownership.
      const services = await Promise.allSettled([runtime.dispose()]);
      context.signal.removeEventListener("abort", retire);
      if (
        [...first, ...routes, ...last, ...services].some((result) => result.status === "rejected")
      ) {
        throw new Error("HTTP MCP fixture cleanup failed.");
      }
    })();
    return closing;
  };
  const retire = (): void => {
    void close().catch(() => undefined);
  };
  // Register retirement before the first asynchronous layer/client acquisition.
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(close);
  const assertLive = (): void => {
    if (retired || context.signal.aborted) throw new Error("HTTP MCP fixture retired.");
  };
  assertLive();
  const services = await track(
    runtime.runPromise(runtime.contextEffect, { signal: context.signal }),
  );
  assertLive();
  const issuer = await track(
    runtime.runPromise(Effect.service(SessionCredentialService), { signal: context.signal }),
  );
  assertLive();
  const fetchRequest: typeof fetch = async (input, init) => {
    assertLive();
    const controller = new AbortController();
    requests.add(controller);
    const incoming = new Request(input, init);
    const signal = AbortSignal.any([incoming.signal, controller.signal]);
    try {
      return await track(app.handler(new Request(incoming, { signal }), services));
    } finally {
      requests.delete(controller);
    }
  };
  const connect = async (token: string, browserCookie?: string) => {
    assertLive();
    const client = new Client({ name: "synthetic-management-http-client", version: "1" });
    clients.add(client);
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: fetchRequest,
      requestInit: {
        headers: {
          authorization: `Bearer ${token}`,
          ...(browserCookie ? { cookie: `${issuer.cookieName}=${browserCookie}` } : {}),
          "x-cafe-thread-id": otherThreadId,
          "x-cafe-provider-instance-id": "forged-instance",
        },
      },
    });
    await track(client.connect(transport as Parameters<Client["connect"]>[0]));
    assertLive();
    return client;
  };
  const issue = (input: Parameters<typeof issuer.issue>[0]) => {
    assertLive();
    return track(runtime.runPromise(issuer.issue(input), { signal: context.signal }));
  };
  const revoke = (id: Parameters<typeof issuer.revoke>[0]) =>
    track(runtime.runPromise(issuer.revoke(id), { signal: context.signal }));
  const postTool = (
    token: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) =>
    fetchRequest("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
      ...(signal ? { signal } : {}),
    });
  const raw = (token: string) => postTool(token, "get_thread_usage", {});
  const call = (client: Client, input: Parameters<Client["callTool"]>[0]) =>
    track(client.callTool(input));
  const list = (client: Client) => track(client.listTools());
  const text = (response: Response) => track(response.text());
  const seedOperation = (session: IssuedSession, requestId: string) =>
    track(
      runtime.runPromise(
        Effect.gen(function* () {
          const operations = yield* makeMcpOperations;
          const owner = {
            sessionId: session.sessionId,
            expiresAt: DateTime.formatIso(session.expiresAt),
          };
          yield* operations.reserve(owner, requestId, "send_message", "a".repeat(64));
          yield* operations.settle(owner, requestId, "recorded", {
            messageId: "owner-only-message",
            sequence: 7,
          });
        }),
        { signal: context.signal },
      ),
    );
  return { issue, revoke, connect, raw, postTool, call, list, text, close, seedOperation };
}

describe("desktop plugins over management HTTP", () => {
  it("cannot reach a plugin library without a desktop channel", async (context) => {
    const h = await harness(context);
    const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
    const client = await h.connect(owner.token);
    expect((await h.list(client)).tools.some((t) => t.name === "list_plugins")).toBe(false);
    expect((await h.call(client, { name: "list_plugins", arguments: {} })).isError).toBe(true);
  });

  it("returns only summaries, binds exact revisions and never replays writes", async (context) => {
    const sha256 = "a".repeat(64);
    const id = "sample";
    const archive = (name: string) =>
      Buffer.from(
        meterZip(id, name, [{ paint: "#aaffcc" }], { description: "PRIVATE_PLUGIN_DOCUMENT" }),
      ).toString("base64");
    const archiveBase64 = archive("Sample");
    const actions: string[] = [];
    const h = await harness(context, undefined, (command) =>
      Effect.sync(() => {
        actions.push(command.kind);
        if (command.kind === "list")
          return {
            kind: "library",
            unreadable: 1,
            plugins: [id, "sample-b"].map((key) => ({
              id: key,
              name: key,
              enabled: false,
              sha256,
              darkTheme: false,
              progressLayers: 1,
            })),
          } as const;
        if (command.kind === "install") expect(command.archiveBase64).toBe(archiveBase64);
        if (command.kind !== "install" && command.sha256 !== sha256)
          return { kind: "error", reason: "changed" } as const;
        return {
          kind: "saved",
          id,
          sha256,
          enabled: command.kind === "setEnabled" && command.enabled,
          installed: command.kind !== "remove",
        } as const;
      }),
    );
    const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
    const client = await h.connect(owner.token);
    const tools = (await h.list(client)).tools;
    expect(tools.find((t) => t.name === "list_plugins")?.annotations?.readOnlyHint).toBe(true);
    const first = await h.call(client, { name: "list_plugins", arguments: { limit: 1 } });
    expect(first.structuredContent).toMatchObject({
      plugins: [{ id, sha256 }],
      totalMatches: 2,
      unreadable: 1,
      hasMore: true,
    });
    const { nextCursor } = z.object({ nextCursor: z.string() }).parse(first.structuredContent);
    expect(
      (
        await h.call(client, {
          name: "list_plugins",
          arguments: { cursor: nextCursor, query: "b" },
        })
      ).isError,
    ).toBe(true);
    const requestId = crypto.randomUUID();
    for (const bad of [
      { source: '{"format":1}' },
      { archiveBase64: Buffer.from('{"format":1}').toString("base64") },
      { archiveBase64: archiveBase64 + "=" },
    ]) {
      expect(
        (
          await h.call(client, {
            name: "install_plugin",
            arguments: { id, requestId: crypto.randomUUID(), ...bad },
          })
        ).isError,
      ).toBe(true);
    }
    const input = { name: "install_plugin", arguments: { requestId, id, archiveBase64 } };
    const saved = await h.call(client, input);
    expect(saved.structuredContent).toMatchObject({
      id,
      sha256,
      phase: "completed",
      enabled: false,
    });
    expect(saved.content).toEqual([
      { type: "text", text: JSON.stringify(saved.structuredContent) },
    ]);
    expect((await h.call(client, input)).structuredContent).toEqual(saved.structuredContent);
    const receipt = await h.call(client, { name: "get_operation", arguments: { requestId } });
    expect(receipt.structuredContent).toMatchObject({ result: { id, sha256, phase: "completed" } });
    expect(JSON.stringify(receipt)).not.toContain("PRIVATE_PLUGIN_DOCUMENT");
    expect(JSON.stringify(receipt)).not.toContain(archiveBase64);
    expect(
      (
        await h.call(client, {
          ...input,
          arguments: { ...input.arguments, archiveBase64: archive("Different") },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await h.call(client, {
          name: "set_plugin_enabled",
          arguments: { id, sha256, enabled: true },
        })
      ).structuredContent,
    ).toMatchObject({ enabled: true });
    const stale = {
      name: "remove_plugin",
      arguments: { id, sha256: "b".repeat(64), requestId: crypto.randomUUID() },
    };
    expect((await h.call(client, stale)).structuredContent).toMatchObject({
      error: { code: "conflict" },
    });
    expect((await h.call(client, stale)).isError).toBe(true);
    expect(
      (await h.call(client, { name: "remove_plugin", arguments: { id, sha256 } }))
        .structuredContent,
    ).toMatchObject({ installed: false });
    expect(actions.filter((kind) => kind !== "list")).toEqual([
      "install",
      "setEnabled",
      "remove",
      "remove",
    ]);
  });
});

describe("Debug desktop restart over management HTTP", () => {
  const name = "restart_cafe_code";
  it("omits and refuses the tool without desktop authority", async (context) => {
    const h = await harness(context);
    const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
    const client = await h.connect(owner.token);
    expect((await h.list(client)).tools.some((tool) => tool.name === name)).toBe(false);
    expect((await h.call(client, { name, arguments: {} })).isError).toBe(true);
  });

  it("accepts an empty request once, binds the receipt and never dispatches provider work", async (context) => {
    let requests = 0;
    const h = await harness(context, () => {
      requests++;
      return true;
    });
    const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
    const client = await h.connect(owner.token);
    expect(
      (await h.list(client)).tools.find((tool) => tool.name === name)?.annotations,
    ).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect((await h.call(client, { name, arguments: { profile: "production" } })).isError).toBe(
      true,
    );
    expect(requests).toBe(0);
    const result = await h.call(client, { name, arguments: {} });
    expect(result.structuredContent).toMatchObject({
      phase: "scheduled",
      scheduled: true,
      target: "debug-desktop",
      providerSessions: "leave-running",
      operation: { state: "scheduled", requestId: expect.any(String) },
    });
    expect(requests).toBe(1);
    const {
      operation: { requestId },
    } = z.object({ operation: operationReferenceSchema }).parse(result.structuredContent);
    const repeated = await h.call(client, { name, arguments: { requestId } });
    expect(repeated.structuredContent).toEqual(result.structuredContent);
    const duplicate = await h.call(client, { name, arguments: {} });
    expect(duplicate.structuredContent).toMatchObject({ error: { code: "conflict" } });
    expect(requests).toBe(1);
  });

  it("records a failed handoff and consumes the original request ID", async (context) => {
    let requests = 0;
    const h = await harness(context, () => {
      requests++;
      return false;
    });
    const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
    const client = await h.connect(owner.token);
    const requestId = "fe6a719c-f96c-49d1-a962-442db77770ae";
    const result = await h.call(client, { name, arguments: { requestId } });
    expect(result.structuredContent).toMatchObject({ phase: "scheduled" });
    const receipt = await h.call(client, { name: "get_operation", arguments: { requestId } });
    expect(receipt.structuredContent).toMatchObject({
      operation: { state: "failed" },
      result: { scheduled: false, phase: "failed" },
    });
    expect((await h.call(client, { name, arguments: { requestId } })).isError).toBe(true);
    expect(requests).toBe(1);
  });
});

describe("management usage HTTP ownership", () => {
  it("binds durable receipt reads to the actual bearer rather than a competing cookie or supplied owner fields", async (context) => {
    const h = await harness(context);
    try {
      const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
      const foreign = await h.issue({ role: "owner", method: "bearer-session-token" });
      const requestId = "cf5f1652-de44-4c40-bd7f-6e40b1536ad3";
      await h.seedOperation(owner, requestId);
      const owning = await h.connect(owner.token);
      const known = await h.call(owning, { name: "get_operation", arguments: { requestId } });
      expect(known.structuredContent).toMatchObject({
        found: true,
        operation: { state: "recorded" },
        result: { messageId: "owner-only-message" },
      });
      const other = await h.connect(foreign.token, owner.token);
      const unavailable = await h.call(other, {
        name: "get_operation",
        arguments: { requestId, sessionId: owner.sessionId },
      });
      expect(unavailable.isError).not.toBe(true);
      expect(unavailable.structuredContent).toMatchObject({
        found: false,
        operation: null,
        result: null,
        mayHaveApplied: true,
      });
      expect(JSON.stringify(unavailable)).not.toContain("owner-only-message");
      expect(JSON.stringify(known)).not.toContain(owner.token);
      expect(JSON.stringify(known)).not.toContain(owner.sessionId);
    } finally {
      await h.close();
    }
  });
  it("uses only signed launch context, requires explicit manual targets and rechecks revocation per request", async (context) => {
    const h = await harness(context);
    try {
      const launched = await h.issue({
        subject: "provider:cafe-management:synthetic",
        role: "owner",
        method: "bearer-session-token",
        managementLaunchContext: { threadId, providerInstanceId: instanceId, launchNonce },
      });
      // An identical signed subject is deliberately insufficient without the
      // actual internal claim. A valid competing browser cookie must also not
      // replace the bearer identity selected by the management HTTP endpoint.
      const manual = await h.issue({
        subject: "provider:cafe-management:synthetic",
        role: "owner",
        method: "bearer-session-token",
      });
      const browser = await h.issue({
        subject: "browser-owner",
        role: "owner",
        method: "browser-session-cookie",
      });
      const client = await h.connect(launched.token, browser.token);
      const current = await h.call(client, { name: "get_thread_usage", arguments: {} });
      expect(current.isError).not.toBe(true);
      expect(current.structuredContent).toMatchObject({
        threadId,
        target: {
          selection: "authenticated-launch",
          scope: "cafe-thread",
          launchMatchesSession: true,
        },
      });
      expect(JSON.stringify(current)).not.toContain(launchNonce);
      expect(JSON.stringify(current)).not.toContain(launched.token);
      expect(JSON.stringify(current)).not.toContain("PRIVATE_HTTP_THREAD_TITLE");

      const manualClient = await h.connect(manual.token, browser.token);
      expect(
        (await h.call(manualClient, { name: "get_thread_usage", arguments: {} })).isError,
      ).toBe(true);
      const explicit = await h.call(manualClient, {
        name: "get_thread_usage",
        arguments: { threadId: otherThreadId },
      });
      expect(explicit.isError).not.toBe(true);
      expect(explicit.structuredContent).toMatchObject({
        threadId: otherThreadId,
        target: { selection: "explicit", scope: "cafe-thread", launchMatchesSession: null },
      });

      await h.revoke(launched.sessionId);
      const revoked = await h.raw(launched.token);
      expect(revoked.status).toBe(401);
      expect(await h.text(revoked)).not.toContain(launched.token);
      const stillManual = await h.call(manualClient, {
        name: "get_thread_usage",
        arguments: { threadId },
      });
      expect(stillManual.isError).not.toBe(true);
      expect(stillManual.structuredContent).toMatchObject({
        threadId,
        target: { selection: "explicit" },
      });
    } finally {
      await h.close();
    }
  });

  it("authenticates ephemeral daemon-owned management tokens without auth_sessions and revokes immediately on dispose or close", async (context) => {
    const h = await harness(context);
    const ephemeralRuntime = makeManagementSessionRuntime();
    const uninstall = installManagementSessionRuntime(ephemeralRuntime);
    try {
      const browser = await h.issue({
        subject: "browser-owner",
        role: "owner",
        method: "browser-session-cookie",
      });
      const grant = await Effect.runPromise(
        ephemeralRuntime.issue({
          threadId,
          providerInstanceId: instanceId,
        }),
      );
      const client = await h.connect(grant.token, browser.token);
      const current = await h.call(client, { name: "get_thread_usage", arguments: {} });
      expect(current.isError).not.toBe(true);
      expect(current.structuredContent).toMatchObject({
        threadId,
        target: {
          selection: "authenticated-launch",
          scope: "cafe-thread",
          launchMatchesSession: true,
        },
      });
      expect(JSON.stringify(current)).not.toContain(grant.token);

      const malformed = await h.raw("cafe-mgmt-session:not-hex");
      expect(malformed.status).toBe(401);

      grant.revoke();
      const revoked = await h.raw(grant.token);
      expect(revoked.status).toBe(401);
      expect(await h.text(revoked)).not.toContain(grant.token);

      const second = await Effect.runPromise(
        ephemeralRuntime.issue({
          threadId,
          providerInstanceId: instanceId,
        }),
      );
      ephemeralRuntime.close();
      const afterClose = await h.raw(second.token);
      expect(afterClose.status).toBe(401);
    } finally {
      uninstall();
      ephemeralRuntime.close();
      await h.close();
    }
  });
});

describe("management HTTP request lifetimes", () => {
  it("retires waiting wait_for_thread calls and frees status-wait capacity on caller cancellation", async (context) => {
    const waitIds = Array.from({ length: MAX_STATUS_WAITERS }, (_, index) =>
      ThreadId.make(`http-wait-chat-${index}`),
    );
    const waitIdSet = new Set<ThreadId>(waitIds);
    const enteredWaits = new Set<ThreadId>();
    const allWaiting = Promise.withResolvers<void>();
    let trackingWaits = false;
    const h = await harness(context, undefined, undefined, {
      getThreadWorkStatusById: (id) =>
        Effect.sync(() => {
          if (!waitIdSet.has(id)) return Option.none();
          if (trackingWaits) {
            enteredWaits.add(id);
            if (enteredWaits.size === MAX_STATUS_WAITERS) allWaiting.resolve();
          }
          const base = shell(id);
          return Option.some({
            thread: {
              ...base,
              session: base.session ? { ...base.session, status: "running" as const } : null,
            },
            pendingTurnStart: null,
          });
        }),
    });
    const controllers: AbortController[] = [];
    const waitRequests: Promise<Response>[] = [];
    try {
      const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
      const client = await h.connect(owner.token);
      const tokenSchema = z.object({ observationToken: z.string() });
      const tokens = await Promise.all(
        waitIds.map(async (id) => {
          const status = await h.call(client, {
            name: "get_thread_status",
            arguments: { threadId: id },
          });
          return tokenSchema.parse(status.structuredContent).observationToken;
        }),
      );

      trackingWaits = true;
      for (const [index, id] of waitIds.entries()) {
        const controller = new AbortController();
        controllers.push(controller);
        waitRequests.push(
          h.postTool(
            owner.token,
            "wait_for_thread",
            { threadId: id, observationToken: tokens[index]!, timeoutMs: 25_000 },
            controller.signal,
          ),
        );
      }
      await allWaiting.promise;

      const saturated = await h.call(client, {
        name: "wait_for_thread",
        arguments: { threadId: waitIds[0]!, observationToken: tokens[0]!, timeoutMs: 0 },
      });
      expect(saturated.isError).toBe(true);
      expect(saturated.structuredContent).toMatchObject({ error: { code: "capacity" } });

      controllers[0]!.abort();
      const cancelled = await waitRequests[0]!;
      expect(cancelled.status).toBe(499);

      const freed = await h.call(client, {
        name: "wait_for_thread",
        arguments: { threadId: waitIds[0]!, observationToken: tokens[0]!, timeoutMs: 0 },
      });
      expect(freed.isError).not.toBe(true);
      expect(freed.structuredContent).toMatchObject({ reason: "timeout" });
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(waitRequests);
      await h.close();
    }
  });

  it("interrupts an in-flight get_provider_usage quota probe on caller cancellation and skips already-aborted requests", async (context) => {
    const claudeProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("claude-http-cancel"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude HTTP cancel",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      availability: "available",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const started = Promise.withResolvers<void>();
    const retired = Promise.withResolvers<void>();
    let readCalls = 0;
    const h = await harness(context, undefined, undefined, {
      getProviders: Effect.succeed([claudeProvider]),
      readInstanceAccountQuota: () =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            readCalls++;
            started.resolve();
          }),
          () => Effect.never,
          () => Effect.sync(() => retired.resolve()),
        ),
    });
    const controller = new AbortController();
    let pending: Promise<Response> | undefined;
    try {
      const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
      const preAborted = await h.postTool(
        owner.token,
        "get_provider_usage",
        {},
        AbortSignal.abort(),
      );
      expect(preAborted.status).toBeGreaterThanOrEqual(400);
      expect(readCalls).toBe(0);

      pending = h.postTool(owner.token, "get_provider_usage", {}, controller.signal);
      await started.promise;
      expect(readCalls).toBe(1);

      controller.abort();
      const response = await pending;
      expect(response.status).toBe(499);
      await retired.promise;
    } finally {
      controller.abort();
      await pending?.catch(() => undefined);
      await h.close();
    }
  });

  it("preserves an admitted server-owned mutation and settles its receipt after caller cancellation without replay", async (context) => {
    const sha256 = "c".repeat(64);
    const id = "cancel-safe";
    const archiveBase64 = Buffer.from(meterZip(id, "Cancel Safe", [{ paint: "#aaffcc" }])).toString(
      "base64",
    );
    const requestId = "3b6c6a3d-7d53-42d0-9b40-1b6a2c4f8f10";
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const onContextAbort = () => release.resolve();
    context.signal.addEventListener("abort", onContextAbort, { once: true });
    let installCalls = 0;
    const h = await harness(context, undefined, (command) => {
      if (command.kind !== "install") return Effect.die("Unexpected plugin command.");
      installCalls++;
      started.resolve();
      return Effect.promise(async () => {
        await release.promise;
        return {
          kind: "saved",
          id,
          sha256,
          enabled: false,
          installed: true,
        } as const;
      });
    });
    const controller = new AbortController();
    let pending: Promise<Response> | undefined;
    try {
      const owner = await h.issue({ role: "owner", method: "bearer-session-token" });
      const client = await h.connect(owner.token);

      pending = h.postTool(
        owner.token,
        "install_plugin",
        { requestId, id, archiveBase64 },
        controller.signal,
      );
      await started.promise;

      controller.abort();
      const aborted = await pending;
      expect(aborted.status).toBe(499);

      const inFlight = await h.call(client, { name: "get_operation", arguments: { requestId } });
      expect(inFlight.structuredContent).toMatchObject({
        found: true,
        operation: { state: "unconfirmed", requestId },
      });

      const duplicate = await h.call(client, {
        name: "install_plugin",
        arguments: { requestId, id, archiveBase64 },
      });
      expect(duplicate.isError).toBe(true);
      expect(duplicate.structuredContent).toMatchObject({ error: { code: "conflict" } });
      expect(installCalls).toBe(1);

      release.resolve();
      await vi.waitFor(async () => {
        const settled = await h.call(client, { name: "get_operation", arguments: { requestId } });
        expect(settled.structuredContent).toMatchObject({
          found: true,
          operation: { state: "completed", requestId },
          result: { id, sha256, installed: true, enabled: false, phase: "completed" },
        });
      });

      const replayed = await h.call(client, {
        name: "install_plugin",
        arguments: { requestId, id, archiveBase64 },
      });
      expect(replayed.isError).not.toBe(true);
      expect(replayed.structuredContent).toMatchObject({
        id,
        sha256,
        installed: true,
        enabled: false,
        phase: "completed",
        operation: { state: "completed", requestId },
      });
      expect(installCalls).toBe(1);
    } finally {
      context.signal.removeEventListener("abort", onContextAbort);
      controller.abort();
      release.resolve();
      await pending?.catch(() => undefined);
      await h.close();
    }
  });
});
