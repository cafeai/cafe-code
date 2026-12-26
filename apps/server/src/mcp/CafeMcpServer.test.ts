import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadGroupId,
  ThreadId,
  type OrchestrationProject,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type OrchestrationThreadShell,
  type ServerProvider,
  type ProviderSessionQuotaReport,
  type ServerSettings,
} from "@cafecode/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "@effect/vitest";
import type { TestContext } from "vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Layer from "effect/Layer";
import {
  McpOperations,
  McpOperationsLive,
  operationInputHash,
  type McpOperationsShape,
} from "./operations.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { McpToolError } from "./results.ts";
import { MAX_STATUS_WAITERS, withStatusWait } from "./statusWait.ts";
import { summarizeThread } from "./views.ts";
import { decideOrchestrationCommand } from "../orchestration/decider.ts";
import { projectEvent } from "../orchestration/projector.ts";
import { TurnId } from "@cafecode/contracts";

import {
  CAFE_MCP_RESTART_DELAY_MS,
  makeCafeMcpServer,
  type CafeMcpDependencies,
} from "./CafeMcpServer.ts";

const now = "2026-08-12T12:00:00.000Z";
const projectId = ProjectId.make("project-one");
const threadId = ThreadId.make("thread-one");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

const project: OrchestrationProject = {
  id: projectId,
  title: "Cafe Code",
  workspaceRoot: "/workspace/cafe-code",
  additionalWorkspaceRoots: [],
  defaultModelSelection: { instanceId, model: "gpt-5.6-sol" },
  scripts: [],
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const thread: OrchestrationThread = {
  id: threadId,
  projectId,
  title: "MCP work",
  modelSelection: { instanceId, model: "gpt-5.6-sol" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  messages: [
    {
      id: MessageId.make("message-one"),
      role: "user",
      text: "Inspect the MCP design.",
      turnId: null,
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  ],
  proposedPlans: [],
  activities: [],
  checkpoints: [],
  session: null,
  goal: null,
};

const snapshot: OrchestrationReadModel = {
  snapshotSequence: 1,
  projects: [project],
  threads: [thread],
  updatedAt: now,
};

const threadShell: OrchestrationThreadShell = {
  id: thread.id,
  projectId: thread.projectId,
  title: thread.title,
  modelSelection: thread.modelSelection,
  runtimeMode: thread.runtimeMode,
  interactionMode: thread.interactionMode,
  branch: thread.branch,
  worktreePath: thread.worktreePath,
  latestTurn: thread.latestTurn,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  archivedAt: thread.archivedAt,
  deletedAt: thread.deletedAt,
  session: thread.session,
  latestUserMessageAt: now,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};

const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  availability: "available",
  models: [
    {
      slug: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

function makeDependencies(input?: {
  readonly settings?: ServerSettings;
  readonly threads?: ReadonlyArray<OrchestrationThread>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly contexts?: ReadonlyMap<ThreadId, OrchestrationThreadActivity>;
  readonly dispatched?: Array<
    Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]
  >;
}): CafeMcpDependencies {
  const dispatched = input?.dispatched ?? [];
  const settings = input?.settings ?? DEFAULT_SERVER_SETTINGS;
  const threads = input?.threads ?? [thread];
  const providers = input?.providers ?? [provider];
  const shell = (value: OrchestrationThread): OrchestrationThreadShell => ({
    ...threadShell,
    id: value.id,
    projectId: value.projectId,
    title: value.title,
    modelSelection: value.modelSelection,
    latestTurn: value.latestTurn,
    session: value.session,
  });
  return {
    orchestrationEngine: {
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        }),
    },
    projectionSnapshotQuery: {
      getSnapshot: () => Effect.succeed({ ...snapshot, threads }),
      getShellSnapshot: () => Effect.succeed({ ...snapshot, threads: threads.map(shell) }),
      getArchivedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
      getDeletedShellSnapshot: () => Effect.succeed({ ...snapshot, threads: [] }),
      getActiveProjectByWorkspaceRoot: (workspaceRoot) =>
        Effect.succeed(
          workspaceRoot === project.workspaceRoot ? Option.some(project) : Option.none(),
        ),
      getProjectShellById: (requestedProjectId) =>
        Effect.succeed(requestedProjectId === projectId ? Option.some(project) : Option.none()),
      getThreadDetailById: (requestedThreadId) =>
        Effect.succeed(
          Option.fromUndefinedOr(threads.find((value) => value.id === requestedThreadId)),
        ),
      getThreadMessageTail: ({ threadId: requestedThreadId, limit }) => {
        const messages = threads.find((value) => value.id === requestedThreadId)?.messages ?? [];
        return Effect.succeed({
          messages: messages.slice(-limit).map((message) => ({ ...message, textOmitted: false })),
          hasMore: messages.length > limit,
        });
      },
      getThreadWorkStatusById: (requestedThreadId) =>
        Effect.succeed(
          Option.map(
            Option.fromUndefinedOr(threads.find((value) => value.id === requestedThreadId)),
            (value) => ({ thread: shell(value), pendingTurnStart: null }),
          ),
        ),
      getThreadShellById: (requestedThreadId) =>
        Effect.succeed(
          Option.map(
            Option.fromUndefinedOr(threads.find((value) => value.id === requestedThreadId)),
            shell,
          ),
        ),
      getThreadContextWindowActivity: (requestedThreadId) =>
        Effect.succeed(Option.fromUndefinedOr(input?.contexts?.get(requestedThreadId))),
      getThreadQuestionContextById: (requestedThreadId) =>
        Effect.succeed(
          Option.map(
            Option.fromUndefinedOr(threads.find((value) => value.id === requestedThreadId)),
            (value) => ({
              ...shell(value),
              activities: value.activities,
              pendingRequestRetentionTruncated: value.pendingRequestRetentionTruncated ?? false,
            }),
          ),
        ),
      getThreadAsyncQuestionActivitiesPage: ({
        threadId: requestedThreadId,
        limit = 20,
        before,
      }) => {
        const rows = (threads.find((value) => value.id === requestedThreadId)?.activities ?? [])
          .filter((activity) => activity.kind === "provider.async-questions")
          .filter(
            (activity) =>
              before === undefined ||
              activity.createdAt < before.createdAt ||
              (activity.createdAt === before.createdAt && activity.id < before.activityId),
          )
          .toSorted(
            (left, right) =>
              right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
          );
        const activities = rows.slice(0, limit);
        const last = activities.at(-1);
        const hasMore = rows.length > limit;
        return Effect.succeed({
          activities,
          hasMore,
          omittedCount: 0,
          nextCursor:
            hasMore && last
              ? { sequence: last.sequence ?? null, createdAt: last.createdAt, activityId: last.id }
              : null,
        });
      },
      getThreadAsyncQuestionActivity: ({ threadId: requestedThreadId, activityId }) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            threads
              .find((value) => value.id === requestedThreadId)
              ?.activities.find(
                (activity) =>
                  activity.id === activityId && activity.kind === "provider.async-questions",
              ),
          ),
        ),
    },
    providerRegistry: {
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    },
    providerService: {
      getInstanceInfo: () =>
        Effect.succeed({
          instanceId,
          driverKind: driver,
          displayName: undefined,
          enabled: true,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
        }),
      listSessions: () => Effect.succeed([]),
      restartProviderRuntime: () =>
        Effect.succeed({
          instanceId,
          provider: driver,
          stoppedSessionCount: 0,
        }),
    },
    serverSettings: {
      getSettings: Effect.succeed(settings),
      updateSettings: () => Effect.succeed(settings),
      updateSettingsWith: (prepare) => prepare(settings).pipe(Effect.as(settings)),
    },
    startup: {
      enqueueCommand: (effect) => effect,
    },
    workspacePaths: {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    },
  };
}

async function withClient<A>(
  context: TestContext,
  dependencies: CafeMcpDependencies,
  run: (client: Client) => Promise<A>,
  options?: Parameters<typeof makeCafeMcpServer>[1],
): Promise<A> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = makeCafeMcpServer(dependencies, options);
  const client = new Client({ name: "cafe-mcp-test", version: "1.0.0" });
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
      const first = await Promise.allSettled([client.close(), server.close()]);
      await Promise.allSettled([...pending]);
      // A connection may have completed after retirement's first close.
      const last = await Promise.allSettled([client.close(), server.close()]);
      context.signal.removeEventListener("abort", retire);
      if ([...first, ...last].some((result) => result.status === "rejected")) {
        throw new Error("MCP fixture cleanup failed.");
      }
    })();
    return closing;
  };
  const retire = (): void => {
    void close().catch(() => undefined);
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(close);
  const assertLive = (): void => {
    if (retired || context.signal.aborted) throw new Error("MCP fixture retired.");
  };
  try {
    assertLive();
    await track(server.connect(serverTransport));
    assertLive();
    await track(client.connect(clientTransport));
    assertLive();
    return await track(run(client));
  } finally {
    await close();
  }
}

const actualInstanceId = ProviderInstanceId.make("codex_actual");
const selectedInstanceId = ProviderInstanceId.make("codex_next");
const secondThreadId = ThreadId.make("thread-two");
const launchNonce = "c3939e16-8c99-4eea-a496-06496baf0324";

const callbackTarget = { kind: "callback", requestId: "question-request", createdAt: now } as const;
const inlineActivityId = EventId.make(`codex-async-questions:${"c".repeat(64)}`);
const inlineTarget = { kind: "async", activityId: inlineActivityId, questionIndex: 1 } as const;
const nativeQuestions = [
  {
    id: "route",
    header: "Route",
    question: "Which route should we use?",
    options: [{ label: "A", description: "Keep route A" }],
    multiSelect: false,
  },
  {
    id: "targets",
    header: "Targets",
    question: "Which platforms?",
    options: [
      { label: "Desktop", description: "Desktop app" },
      { label: "Server", description: "Headless server" },
    ],
    multiSelect: true,
  },
  {
    id: "followup",
    header: "Details",
    question: "Any additional context?",
    options: [],
    multiSelect: false,
  },
];

function nativeQuestionActivity(
  payload: Record<string, unknown> = {},
): OrchestrationThreadActivity {
  return {
    id: EventId.make("native-question-activity"),
    kind: "user-input.requested",
    tone: "info",
    turnId: null,
    createdAt: now,
    sequence: 10,
    summary: "Provider question",
    payload: {
      requestId: callbackTarget.requestId,
      questions: nativeQuestions,
      supportsUnanswered: true,
      PRIVATE_PROVIDER_PAYLOAD: "do not expose",
      ...payload,
    },
  };
}

function inlineQuestionActivity(): OrchestrationThreadActivity {
  return {
    id: inlineActivityId,
    kind: "provider.async-questions",
    tone: "info",
    turnId: null,
    createdAt: now,
    sequence: 11,
    summary: "Inline questions",
    payload: {
      itemId: "PRIVATE_NATIVE_ITEM",
      questions: [
        { title: "Already handled?", options: ["Yes", "No"] },
        { title: "Which retained detail?", options: ["First", "Second"] },
      ],
      handledQuestionIndexes: [0],
      PRIVATE_PROVIDER_PAYLOAD: "do not expose",
    },
  };
}

function questionThread(
  activities: OrchestrationThreadActivity[] = [nativeQuestionActivity(), inlineQuestionActivity()],
): OrchestrationThread {
  return { ...thread, activities, pendingRequestRetentionTruncated: false };
}

function usageThread(id: ThreadId = threadId): OrchestrationThread {
  return {
    ...thread,
    id,
    title: "PRIVATE_THREAD_TITLE",
    modelSelection: { instanceId: selectedInstanceId, model: "next-turn-model" },
    session: {
      threadId: id,
      providerInstanceId: actualInstanceId,
      providerName: "codex",
      status: "running",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: "PRIVATE_PROVIDER_ERROR",
      updatedAt: now,
    },
  };
}

function contextActivity(usedTokens: number): OrchestrationThreadActivity {
  return {
    id: EventId.make("context-observation"),
    tone: "info",
    kind: "context-window.updated",
    summary: "PRIVATE_ACTIVITY_SUMMARY",
    turnId: null,
    createdAt: now,
    payload: {
      usedTokens,
      maxTokens: 800_000,
      totalProcessedTokens: 1_200_000,
      compactsAutomatically: true,
      autoCompactTokenLimit: 720_000,
      privateHistoryCursor: "PRIVATE_NATIVE_CURSOR",
      rawProviderText: "PRIVATE_ACTIVITY_PAYLOAD",
    },
  };
}

const usageProvider: ServerProvider = {
  ...provider,
  instanceId: actualInstanceId,
  auth: {
    status: "authenticated",
    email: "PRIVATE_ACCOUNT_EMAIL@example.invalid",
    label: "PRIVATE_ACCOUNT_LABEL",
  },
  message: "PRIVATE_PROVIDER_MESSAGE",
  accountRateLimits: {
    checkedAt: now,
    rateLimitResetCredits: { availableCount: 3 },
    rateLimits: {
      limitId: "codex",
      limitName: "Codex plan",
      normalModelSlug: "gpt-6.1-sol",
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_793_300_400 },
      secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: 1_793_900_000 },
      credits: { hasCredits: true, unlimited: false, balance: "123.00" },
    },
  },
};

const claudeUsageProvider: ServerProvider = {
  ...usageProvider,
  instanceId: ProviderInstanceId.make("claude-account"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude account",
  accountRateLimits: {
    checkedAt: now,
    rateLimits: { primary: { windowDurationMins: 300, resetsAt: 1_793_300_400 } },
  },
};
const claudeAccountReport: ProviderSessionQuotaReport = {
  source: "claude-cli",
  observedAt: now,
  meters: [
    {
      kind: "session",
      group: "session",
      usedPercent: 25.5,
      resetsAt: now,
      severity: "warning",
      isActive: true,
    },
    {
      kind: "weekly_all",
      group: "weekly",
      usedPercent: 90,
      resetsAt: null,
      severity: "unknown",
      isActive: false,
    },
    {
      kind: "weekly_scoped",
      group: "weekly",
      modelLabel: "Fable",
      usedPercent: 10,
      resetsAt: now,
      severity: "ok",
      isActive: false,
    },
    {
      kind: "weekly_scoped",
      group: "weekly",
      modelLabel: "Fable",
      surfaceLabel: "OAuth apps",
      usedPercent: 20,
      resetsAt: now,
      severity: "ok",
      isActive: false,
    },
  ],
  extraUsage: {
    enabled: true,
    monthlyLimit: 15_000,
    usedCredits: 1234,
    usedPercent: 8.226,
    currency: "USD",
  },
};

/** A successful usage read must remain possible while every consequential or
 * provider-opening path refuses. These guards protect public read-only behavior,
 * not an internal count/order of metadata method calls. */
function passiveDependencies(input: Parameters<typeof makeDependencies>[0]): CafeMcpDependencies {
  const dependencies = makeDependencies(input);
  return {
    ...dependencies,
    projectionSnapshotQuery: {
      ...dependencies.projectionSnapshotQuery,
      getThreadDetailById: () => Effect.die("Usage must not load a transcript."),
      getThreadMessageTail: () => Effect.die("Usage must not load messages."),
    },
    providerRegistry: {
      ...dependencies.providerRegistry,
      refreshInstance: () => Effect.die("Usage must not refresh a provider."),
    },
    providerService: {
      ...dependencies.providerService,
      getInstanceInfo: () => Effect.die("Usage must not resolve a native provider."),
      listSessions: () => Effect.die("Usage must not touch native session ownership."),
      restartProviderRuntime: () => Effect.die("Usage must not restart a provider."),
    },
    startup: { enqueueCommand: () => Effect.die("Usage must not enqueue work.") },
  };
}

describe("Cafe Code MCP server", () => {
  it("finds duplicate chat titles through bounded query-bound pages usable by text-only clients", async (context) => {
    const threads = Array.from({ length: 5 }, (_, index) => ({
      ...thread,
      id: ThreadId.make(`duplicate-${index}`),
      title: index < 4 ? "Review relay" : "Other work",
    }));
    await withClient(context, makeDependencies({ threads }), async (client) => {
      const first = await client.callTool({
        name: "list_threads",
        arguments: { query: "RELAY", limit: 2 },
      });
      expect(first.isError).not.toBe(true);
      const content = first.content as Array<{ type: string; text: string }>;
      const page = JSON.parse(content.find((entry) => entry.type === "text")!.text);
      expect(page).toEqual(first.structuredContent);
      expect(page).toMatchObject({
        totalMatches: 4,
        hasMore: true,
        threads: [{ id: "duplicate-0" }, { id: "duplicate-1" }],
      });
      const second = await client.callTool({
        name: "list_threads",
        arguments: { query: "RELAY", limit: 2, cursor: page.nextCursor },
      });
      expect(second.structuredContent).toMatchObject({
        hasMore: false,
        nextCursor: null,
        threads: [{ id: "duplicate-2" }, { id: "duplicate-3" }],
      });
      const foreign = await client.callTool({
        name: "list_threads",
        arguments: { query: "Other", limit: 2, cursor: page.nextCursor },
      });
      expect(foreign.isError).toBe(true);
      expect(JSON.stringify(foreign)).toContain("different query");
    });
  });

  it("keeps provider discovery compact and fetches only the requested model/options page", async (context) => {
    const models = Array.from({ length: 116 }, (_, index) => ({
      ...provider.models[0]!,
      slug: `model-${String(index).padStart(3, "0")}`,
      name: `Model ${index}`,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            type: "select" as const,
            label: "Reasoning",
            options: [{ id: "high", label: "High" }],
          },
        ],
      },
    }));
    await withClient(
      context,
      makeDependencies({ providers: [{ ...provider, models }] }),
      async (client) => {
        const list = await client.callTool({ name: "list_providers", arguments: {} });
        expect(list.structuredContent).toMatchObject({
          providers: [{ instanceId, modelCount: 116, modelsIncluded: false }],
        });
        expect(JSON.stringify(list)).not.toContain("optionDescriptors");
        const page = await client.callTool({
          name: "list_provider_models",
          arguments: { instanceId, query: "model-11", includeOptions: true, limit: 2 },
        });
        expect(page.structuredContent).toMatchObject({
          totalMatches: 6,
          hasMore: true,
          models: [
            { slug: "model-110", capabilities: { optionDescriptors: [{ id: "effort" }] } },
            { slug: "model-111" },
          ],
        });
      },
    );
  });

  it("uses authenticated context and status without loading inventories, messages or native sessions", async (context) => {
    const usage = usageThread();
    const dependencies = passiveDependencies({
      threads: [
        {
          ...usage,
          projectId: null,
          session: { ...usage.session!, status: "ready", lastError: null },
        },
      ],
    });
    await withClient(
      context,
      dependencies,
      async (client) => {
        const current = await client.callTool({ name: "get_cafe_context", arguments: {} });
        expect(current.isError).not.toBe(true);
        expect(current.structuredContent).toMatchObject({
          thread: { id: threadId },
          target: { selection: "authenticated-launch", launchMatchesSession: true },
          provider: {
            configuredInstanceId: selectedInstanceId,
            sessionInstanceId: actualInstanceId,
          },
          project: null,
          operationStorage: null,
          contractVersion: 2,
        });
        const status = await client.callTool({
          name: "get_thread_status",
          arguments: { threadId },
        });
        expect(status.isError).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          thread: { id: threadId },
          wholeChatIdle: true,
          waitingFor: "none",
        });
        const empty = await client.callTool({
          name: "get_thread",
          arguments: { threadId, messageLimit: 0 },
        });
        expect(empty.isError).not.toBe(true);
        expect(empty.structuredContent).toMatchObject({ messages: [], omittedMessageTexts: 0 });
      },
      { managementLaunchContext: { threadId, providerInstanceId: actualInstanceId, launchNonce } },
    );
    await withClient(context, dependencies, async (client) => {
      const manual = await client.callTool({ name: "get_cafe_context", arguments: {} });
      expect(manual.isError).toBe(true);
      expect(JSON.stringify(manual)).toContain("Pass threadId explicitly");
    });
  });

  it("reports pending input and surviving agents independently of root completion", async (context) => {
    const defaults = makeDependencies();
    const dependencies = {
      ...defaults,
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getThreadWorkStatusById: () =>
          Effect.succeed(
            Option.some({
              pendingTurnStart: null,
              thread: {
                ...threadShell,
                hasPendingUserInput: true,
                liveWork: {
                  runtimeId: "runtime-live" as NonNullable<
                    OrchestrationThreadShell["liveWork"]
                  >["runtimeId"],
                  taskCount: 1,
                  agentCount: 2,
                },
                latestTurn: {
                  turnId: "root-complete" as NonNullable<
                    OrchestrationThreadShell["latestTurn"]
                  >["turnId"],
                  state: "completed" as const,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  assistantMessageId: null,
                },
              },
            }),
          ),
      },
    };
    await withClient(context, dependencies, async (client) => {
      const result = await client.callTool({ name: "get_thread_status", arguments: { threadId } });
      expect(result.structuredContent).toMatchObject({
        rootComplete: true,
        wholeChatIdle: false,
        waitingFor: "user-input",
        thread: { hasPendingUserInput: true, liveWork: { taskCount: 1, agentCount: 2 } },
      });
      const token = (result.structuredContent as { observationToken: string }).observationToken;
      const attention = await client.callTool({
        name: "wait_for_thread",
        arguments: { threadId, observationToken: token, timeoutMs: 25_000 },
      });
      expect(attention.structuredContent).toMatchObject({
        reason: "attention",
        rootComplete: true,
        wholeChatIdle: false,
      });
      const replaced = await client.callTool({
        name: "wait_for_thread",
        arguments: { threadId, observationToken: token, turnId: "old-root", timeoutMs: 25_000 },
      });
      expect(replaced.structuredContent).toMatchObject({ reason: "turn-changed" });
    });
  });

  it("returns an honest zero-timeout observation and detects subsequent state changes", async (context) => {
    let current = threadShell;
    const defaults = makeDependencies();
    const dependencies = {
      ...defaults,
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getThreadWorkStatusById: () =>
          Effect.sync(() => Option.some({ thread: current, pendingTurnStart: null })),
      },
    };
    await withClient(context, dependencies, async (client) => {
      const status = await client.callTool({ name: "get_thread_status", arguments: { threadId } });
      const token = (status.structuredContent as { observationToken: string }).observationToken;
      const timeout = await client.callTool({
        name: "wait_for_thread",
        arguments: { threadId, observationToken: token, timeoutMs: 0 },
      });
      expect(timeout.structuredContent).toMatchObject({ reason: "timeout" });
      current = { ...current, hasPendingApprovals: true };
      const attention = await client.callTool({
        name: "wait_for_thread",
        arguments: { threadId, observationToken: token, timeoutMs: 0 },
      });
      expect(attention.structuredContent).toMatchObject({
        reason: "attention",
        waitingFor: "approval",
      });
      current = { ...current, hasPendingApprovals: false, title: "Updated work" };
      const changed = await client.callTool({
        name: "wait_for_thread",
        arguments: { threadId, observationToken: token, timeoutMs: 0 },
      });
      expect(changed.structuredContent).toMatchObject({
        reason: "changed",
        thread: { title: "Updated work" },
      });
    });
  });

  it("preserves omitted/redacted secrets and untouched environment entries through MCP patches", async (context) => {
    let settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver,
          config: { binaryPath: "/test/codex", cwd: "/workspace" },
          environment: [
            { name: "API_KEY", value: "PRIVATE_KEY", sensitive: true, valueRedacted: true },
            { name: "KEEP", value: "keep", sensitive: false },
          ],
        },
      },
    };
    const defaults = makeDependencies();
    const serverSettings: CafeMcpDependencies["serverSettings"] = {
      getSettings: Effect.sync(() => settings),
      updateSettings: (patch) =>
        Effect.sync(() => {
          settings = { ...settings, ...patch } as ServerSettings;
          return settings;
        }),
      updateSettingsWith: (prepare) =>
        Effect.suspend(() => prepare(settings)).pipe(
          Effect.map((patch) => {
            settings = { ...settings, ...patch } as ServerSettings;
            return settings;
          }),
        ),
    };
    const dependencies = { ...defaults, serverSettings };
    await withClient(context, dependencies, async (client) => {
      const read = await client.callTool({
        name: "get_provider_settings",
        arguments: { instanceId },
      });
      expect(JSON.stringify(read)).not.toContain("PRIVATE_KEY");
      expect((read.structuredContent as { configSchema: unknown }).configSchema).not.toBeNull();
      const environment = (read.structuredContent as { settings: { environment: unknown[] } })
        .settings.environment;
      const write = await client.callTool({
        name: "set_provider_settings",
        arguments: { instanceId, environment, displayName: "Renamed" },
      });
      expect(write.isError).not.toBe(true);
      expect(settings.providerInstances[instanceId]?.environment).toContainEqual({
        name: "API_KEY",
        value: "PRIVATE_KEY",
        sensitive: true,
        valueRedacted: true,
      });
      const patch = await client.callTool({
        name: "set_provider_settings",
        arguments: {
          instanceId,
          environment: [{ name: "OTHER", value: "new" }],
          config: { cwd: "/other" },
        },
      });
      expect(patch.isError).not.toBe(true);
      expect(
        settings.providerInstances[instanceId]?.environment?.map((entry) => entry.name),
      ).toEqual(["API_KEY", "KEEP", "OTHER"]);
      expect(settings.providerInstances[instanceId]?.config).toMatchObject({
        binaryPath: "/test/codex",
        cwd: "/other",
      });
      const clear = await client.callTool({
        name: "set_provider_settings",
        arguments: { instanceId, clearEnvironment: ["API_KEY"] },
      });
      expect(clear.isError).not.toBe(true);
      expect(
        settings.providerInstances[instanceId]?.environment?.map((entry) => entry.name),
      ).toEqual(["KEEP", "OTHER"]);
      settings = {
        ...settings,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            config: { serverPassword: "PRIVATE_OLD_DRIVER_PASSWORD", serverPasswordRedacted: true },
          },
        },
      };
      const changedDriver = await client.callTool({
        name: "set_provider_settings",
        arguments: { instanceId, driver: "codex" },
      });
      expect(changedDriver.isError).not.toBe(true);
      expect(JSON.stringify(settings.providerInstances[instanceId])).not.toContain(
        "PRIVATE_OLD_DRIVER_PASSWORD",
      );
    });
  });

  it("reconciles a lost message acknowledgement across server instances without another dispatch", async (context) => {
    const runtime = ManagedRuntime.make(
      McpOperationsLive.pipe(Layer.provide(SqlitePersistenceTest)),
    );
    context.onTestFinished(() => runtime.dispose());
    const operations = await runtime.runPromise(Effect.service(McpOperations));
    const owner = { sessionId: "test-owner", expiresAt: "2099-01-01T00:00:00.000Z" };
    const requestId = "291f4c55-143d-49c6-859b-33291806d86b";
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const dependencies = makeDependencies({ dispatched });
    let original: unknown;
    await withClient(
      context,
      dependencies,
      async (client) => {
        const result = await client.callTool({
          name: "send_message",
          arguments: { threadId, message: "PRIVATE_MESSAGE", requestId },
        });
        expect(result.isError).not.toBe(true);
        original = result.structuredContent;
      },
      { operations, operationOwner: owner },
    );
    await withClient(
      context,
      dependencies,
      async (client) => {
        const receipt = await client.callTool({ name: "get_operation", arguments: { requestId } });
        expect(receipt.structuredContent).toMatchObject({
          found: true,
          operation: { state: "recorded" },
          result: original,
        });
        expect(JSON.stringify(receipt)).not.toContain("PRIVATE_MESSAGE");
        const storage = await client.callTool({
          name: "get_cafe_context",
          arguments: { threadId },
        });
        expect(storage.isError).not.toBe(true);
        expect(storage.structuredContent).toMatchObject({
          operationStorage: {
            scope: "global",
            policyVersion: 1,
            receiptCount: 1,
            budgetBytes: 665_600_000,
          },
        });
        const ledger = (
          storage.structuredContent as {
            operationStorage: { chargedBytes: number; availableBytes: number };
          }
        ).operationStorage;
        expect(ledger.chargedBytes).toBeGreaterThanOrEqual(1_024);
        expect(ledger.chargedBytes).toBeLessThan(66_560);
        expect(ledger.availableBytes + ledger.chargedBytes).toBe(665_600_000);
        expect(JSON.stringify(ledger)).not.toContain(requestId);
        expect(JSON.stringify(ledger)).not.toContain("PRIVATE_MESSAGE");
        const replay = await client.callTool({
          name: "send_message",
          arguments: { message: "PRIVATE_MESSAGE", requestId, threadId },
        });
        expect(replay.structuredContent).toEqual(original);
        const conflict = await client.callTool({
          name: "send_message",
          arguments: { threadId, message: "Different intent", requestId },
        });
        expect(conflict.isError).toBe(true);
        expect(dispatched).toHaveLength(1);
      },
      { operations, operationOwner: owner },
    );
    await withClient(
      context,
      dependencies,
      async (client) => {
        const foreign = await client.callTool({ name: "get_operation", arguments: { requestId } });
        expect(foreign.structuredContent).toMatchObject({
          found: false,
          operation: null,
          mayHaveApplied: true,
        });
      },
      { operations, operationOwner: { ...owner, sessionId: "other-owner" } },
    );
    await withClient(
      context,
      dependencies,
      async (client) => {
        const current = await client.callTool({
          name: "get_cafe_context",
          arguments: { threadId },
        });
        expect(current.isError).not.toBe(true);
        expect(current.structuredContent).toMatchObject({
          thread: { id: threadId },
          operationStorage: null,
        });
        expect(JSON.stringify(current)).not.toContain("PRIVATE_ACCOUNTING_FAILURE");
        expect(dispatched).toHaveLength(1);
      },
      {
        operationOwner: owner,
        operations: {
          ...operations,
          storageStatus: Effect.fail(new McpToolError("unavailable", "PRIVATE_ACCOUNTING_FAILURE")),
        },
      },
    );
    const unsettledId = "b30d5792-ccce-4025-a6a1-53c4c4fed452";
    await withClient(
      context,
      dependencies,
      async (client) => {
        const accepted = await client.callTool({
          name: "send_message",
          arguments: {
            threadId,
            message: "Accepted with unavailable journal",
            requestId: unsettledId,
          },
        });
        expect(accepted.isError).not.toBe(true);
        expect(accepted.structuredContent).toMatchObject({
          phase: "recorded",
          operation: { state: "unconfirmed" },
        });
        expect(JSON.stringify(accepted)).not.toContain("PRIVATE_JOURNAL_FAILURE");
        expect(dispatched).toHaveLength(2);
      },
      {
        operationOwner: owner,
        operations: {
          ...operations,
          settle: () => Effect.fail(new McpToolError("unavailable", "PRIVATE_JOURNAL_FAILURE")),
        },
      },
    );
    await withClient(
      context,
      dependencies,
      async (client) => {
        expect(
          (
            await client.callTool({
              name: "send_message",
              arguments: {
                threadId,
                message: "Accepted with unavailable journal",
                requestId: unsettledId,
              },
            })
          ).isError,
        ).toBe(true);
        expect(dispatched).toHaveLength(2);
      },
      { operations, operationOwner: owner },
    );
  });

  it("keeps interrupted admission and partial command failures consumed without repeating effects", async (context) => {
    const runtime = ManagedRuntime.make(
      McpOperationsLive.pipe(Layer.provide(SqlitePersistenceTest)),
    );
    context.onTestFinished(() => runtime.dispose());
    const operations = await runtime.runPromise(Effect.service(McpOperations));
    const owner = { sessionId: "uncertain-owner", expiresAt: "2099-01-01T00:00:00.000Z" };
    const requestId = "65892814-be59-4812-a5cf-21906ba08239";
    const input = { threadId, message: "unconfirmed input" };
    await runtime.runPromise(
      operations.reserve(
        owner,
        requestId,
        "send_message",
        operationInputHash(owner, "send_message", input),
      ),
    );
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const defaults = makeDependencies({ dispatched });
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      orchestrationEngine: {
        dispatch: (command) =>
          command.type === "thread.metadata.update"
            ? Effect.die(new Error("PRIVATE_NATIVE_FAILURE"))
            : defaults.orchestrationEngine.dispatch(command),
      },
    };
    await withClient(
      context,
      dependencies,
      async (client) => {
        const uncertain = await client.callTool({
          name: "send_message",
          arguments: { ...input, requestId },
        });
        expect(uncertain.isError).toBe(true);
        expect(dispatched).toHaveLength(0);
        const pending = await client.callTool({ name: "get_operation", arguments: { requestId } });
        expect(pending.structuredContent).toMatchObject({
          found: true,
          operation: { state: "unconfirmed" },
          result: null,
        });
        const partialId = "916dddec-3b9a-43da-9971-54953d5f5cfb";
        const change = {
          threadId,
          title: "Changed metadata",
          originClassification: "agent",
          requestId: partialId,
        };
        const partial = await client.callTool({ name: "update_thread", arguments: change });
        expect(partial.isError).toBe(true);
        expect(dispatched).toHaveLength(1);
        const failed = await client.callTool({
          name: "get_operation",
          arguments: { requestId: partialId },
        });
        expect(failed.structuredContent).toMatchObject({
          operation: { state: "failed" },
          result: { error: { mayHaveApplied: true } },
        });
        expect(JSON.stringify(failed)).not.toContain("PRIVATE_NATIVE_FAILURE");
        expect((await client.callTool({ name: "update_thread", arguments: change })).isError).toBe(
          true,
        );
        expect(dispatched).toHaveLength(1);
      },
      { operations, operationOwner: owner },
    );
  });

  it("tracks restart scheduling and later policy completion without rescheduling a repeated intent", async (context) => {
    const runtime = ManagedRuntime.make(
      McpOperationsLive.pipe(Layer.provide(SqlitePersistenceTest)),
    );
    context.onTestFinished(() => runtime.dispose());
    const operations = await runtime.runPromise(Effect.service(McpOperations));
    const owner = { sessionId: "restart-owner", expiresAt: "2099-01-01T00:00:00.000Z" };
    const requestId = "322e6c67-878c-4351-979c-989ac481d89c";
    const jobs: Effect.Effect<void>[] = [];
    await withClient(
      context,
      makeDependencies(),
      async (client) => {
        const scheduled = await client.callTool({
          name: "restart_provider",
          arguments: { instanceId, requestId },
        });
        expect(scheduled.structuredContent).toMatchObject({
          phase: "scheduled",
          operation: { state: "scheduled" },
        });
        expect(jobs).toHaveLength(1);
        await Effect.runPromise(jobs[0]!);
        const completed = await client.callTool({
          name: "get_operation",
          arguments: { requestId },
        });
        expect(completed.structuredContent).toMatchObject({
          operation: { state: "completed" },
          result: {
            phase: "completed",
            completion: {
              stoppedSessionCount: 0,
              activeSessionCount: 0,
              resumedThreadCount: 0,
              failedResumeThreadCount: 0,
            },
          },
        });
        const replay = await client.callTool({
          name: "restart_provider",
          arguments: { instanceId, requestId },
        });
        expect(replay.isError).not.toBe(true);
        expect(replay.structuredContent).toMatchObject({
          phase: "completed",
          operation: { state: "completed" },
        });
        expect(jobs).toHaveLength(1);
      },
      { operations, operationOwner: owner, scheduleRestart: (job) => jobs.push(job) },
    );
  });

  it("advertises focused tools with accurate safety annotations", async (context) => {
    const tools = await withClient(context, makeDependencies(), (client) => client.listTools());

    expect(tools.tools.find((tool) => tool.name === "list_projects")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools.tools.find((tool) => tool.name === "get_thread_usage")?.annotations).toMatchObject(
      {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    );
    expect(
      tools.tools.find((tool) => tool.name === "get_provider_usage")?.annotations,
    ).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(
      tools.tools.find((tool) => tool.name === "get_thread_question")?.annotations,
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(
      tools.tools.find((tool) => tool.name === "clear_thread_question")?.annotations,
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    expect(tools.tools.find((tool) => tool.name === "delete_project")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "create_project",
        "create_thread",
        "send_message",
        "set_provider_settings",
        "restart_provider",
        "restart_provider_and_resume",
      ]),
    );
    // Cafe's owner credential must not discover the separate desktop catalog.
    expect(tools.tools.some((tool) => tool.name.startsWith("desktop_"))).toBe(false);
  });

  it.for([
    { limit: 0, expectedIds: [] },
    { limit: 1, expectedIds: ["bounded-message-21"] },
    {
      limit: undefined,
      expectedIds: Array.from({ length: 20 }, (_, index) => `bounded-message-${index + 2}`),
    },
  ])(
    "bounds get_thread message output for limit $limit",
    async ({ limit, expectedIds }, context) => {
      const messages = Array.from({ length: 21 }, (_, index) => ({
        ...thread.messages[0]!,
        id: MessageId.make(`bounded-message-${index + 1}`),
        text: `PRIVATE_BODY_${index + 1}_END`,
      }));
      const result = await withClient(
        context,
        makeDependencies({ threads: [{ ...thread, messages }] }),
        (client) =>
          client.callTool({
            name: "get_thread",
            arguments: { threadId, ...(limit === undefined ? {} : { messageLimit: limit }) },
          }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        messages: expectedIds.map((id) => ({ id })),
      });
      for (const message of messages) {
        if (!expectedIds.includes(message.id))
          expect(JSON.stringify(result)).not.toContain(message.text);
      }
    },
  );

  it("reads both accounts, normal and Fable meters, extra usage and reset metadata in one thread-independent call", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    const dependencies = passiveDependencies({
      providers: [usageProvider, claudeUsageProvider],
      threads: [],
      dispatched,
    });
    const read = vi.fn(() =>
      Effect.succeed({
        report: { ...claudeAccountReport, PRIVATE_NATIVE_FIELD: "must stay private" },
      }),
    );
    const result = await withClient(
      context,
      {
        ...dependencies,
        projectionSnapshotQuery: new Proxy(dependencies.projectionSnapshotQuery, {
          get: () => {
            throw new Error("Account quota must not depend on a chat.");
          },
        }),
        providerRegistry: {
          ...dependencies.providerRegistry,
          readInstanceAccountQuota: read,
        },
      },
      (client) => client.callTool({ name: "get_provider_usage", arguments: {} }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      hasMore: false,
      nextCursor: null,
      totalMatches: 2,
      providers: [
        {
          instanceId: claudeUsageProvider.instanceId,
          driver: "claudeAgent",
          accountQuota: {
            status: "reported",
            report: {
              source: "claude-cli",
              observedAt: now,
              meters: [
                {
                  kind: "session",
                  usedPercent: 25.5,
                  remainingPercent: 74.5,
                  resetsAt: now,
                  severity: "warning",
                  isActive: true,
                },
                { kind: "weekly_all", usedPercent: 90, remainingPercent: 10, resetsAt: null },
                { kind: "weekly_scoped", modelLabel: "Fable", remainingPercent: 90 },
                {
                  kind: "weekly_scoped",
                  modelLabel: "Fable",
                  surfaceLabel: "OAuth apps",
                  remainingPercent: 80,
                },
              ],
              extraUsage: {
                ...claudeAccountReport.extraUsage,
                amountsUnit: "minor-currency-units",
              },
            },
          },
          cachedRateLimits: {
            source: "cached",
            checkedAt: now,
            limits: [
              {
                primary: {
                  usedPercent: null,
                  remainingPercent: null,
                  resetsAtEpochSeconds: 1_793_300_400,
                },
              },
            ],
          },
        },
        {
          instanceId: actualInstanceId,
          cachedRateLimits: {
            status: "reported",
            source: "cached",
            checkedAt: now,
            limits: [
              {
                primary: { usedPercent: 25, remainingPercent: 75 },
                secondary: { remainingPercent: 90 },
                credits: { balance: "123.00" },
              },
            ],
            availableResetCount: 3,
          },
          accountQuota: { status: "unsupported", report: null },
        },
      ],
    });
    expect(read.mock.calls).toEqual([[claudeUsageProvider.instanceId]]);
    expect(dispatched).toEqual([]);
    for (const secret of [
      "PRIVATE_NATIVE_FIELD",
      "PRIVATE_ACCOUNT_EMAIL",
      "PRIVATE_ACCOUNT_LABEL",
      "PRIVATE_PROVIDER_MESSAGE",
    ])
      expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("propagates MCP cancellation to the admitted account reader and joins its cleanup", async (context) => {
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const dependencies = passiveDependencies({ providers: [claudeUsageProvider], threads: [] });
    const read = vi.fn(() =>
      Effect.acquireUseRelease(
        Effect.sync(() => started.resolve()),
        () => Effect.never,
        () => Effect.sync(() => closed.resolve()),
      ),
    );
    await withClient(
      context,
      {
        ...dependencies,
        providerRegistry: { ...dependencies.providerRegistry, readInstanceAccountQuota: read },
      },
      async (client) => {
        const controller = new AbortController();
        const request = client.callTool({ name: "get_provider_usage", arguments: {} }, undefined, {
          signal: controller.signal,
        });
        const settled = request.catch(() => undefined);
        try {
          await started.promise;
          controller.abort();
          await settled;
          await closed.promise;
          expect(read.mock.calls).toEqual([[claudeUsageProvider.instanceId]]);
        } finally {
          controller.abort();
          await settled;
        }
      },
    );
  });

  it("keeps filtered account pages separate and rejects a cursor from a different quota query", async (context) => {
    const read = vi.fn(() => Effect.succeed({ report: claudeAccountReport }));
    const dependencies = passiveDependencies({
      providers: [usageProvider, claudeUsageProvider],
      threads: [],
    });
    await withClient(
      context,
      {
        ...dependencies,
        providerRegistry: { ...dependencies.providerRegistry, readInstanceAccountQuota: read },
      },
      async (client) => {
        const first = await client.callTool({
          name: "get_provider_usage",
          arguments: { limit: 1 },
        });
        expect(first.structuredContent).toMatchObject({
          providers: [{ instanceId: claudeUsageProvider.instanceId }],
          hasMore: true,
          totalMatches: 2,
        });
        const cursor = (first.structuredContent as Record<string, unknown> | undefined)?.nextCursor;
        expect(typeof cursor).toBe("string");
        const second = await client.callTool({
          name: "get_provider_usage",
          arguments: { limit: 1, cursor },
        });
        expect(second.structuredContent).toMatchObject({
          providers: [{ instanceId: actualInstanceId }],
          hasMore: false,
          nextCursor: null,
          totalMatches: 2,
        });
        read.mockClear();
        const filtered = await client.callTool({
          name: "get_provider_usage",
          arguments: { instanceId: actualInstanceId, query: "CODEX" },
        });
        expect(filtered.structuredContent).toMatchObject({
          providers: [{ instanceId: actualInstanceId }],
          totalMatches: 1,
        });
        expect(read).not.toHaveBeenCalled();
        const wrongCursor = await client.callTool({
          name: "get_provider_usage",
          arguments: { query: "Claude", cursor },
        });
        expect(wrongCursor.isError).toBe(true);
        expect(wrongCursor.structuredContent).toMatchObject({ error: { code: "invalid_request" } });
        expect(
          (
            await client.callTool({
              name: "get_provider_usage",
              arguments: { instanceId: "missing" },
            })
          ).structuredContent,
        ).toMatchObject({ providers: [], totalMatches: 0 });
      },
    );
  });

  it("does not read disabled, unavailable or unauthenticated accounts and preserves unknown reports", async (context) => {
    const disabled = {
      ...claudeUsageProvider,
      instanceId: ProviderInstanceId.make("disabled"),
      enabled: false,
    };
    const signedOut = {
      ...claudeUsageProvider,
      instanceId: ProviderInstanceId.make("signed-out"),
      auth: { status: "unauthenticated" as const },
    };
    const unavailable = {
      ...claudeUsageProvider,
      instanceId: ProviderInstanceId.make("unavailable"),
      availability: "unavailable" as const,
    };
    const dependencies = passiveDependencies({
      providers: [disabled, signedOut, unavailable, claudeUsageProvider],
    });
    const read = vi.fn(() => Effect.die("PRIVATE_QUOTA_ERROR key=secret"));
    const result = await withClient(
      context,
      {
        ...dependencies,
        providerRegistry: { ...dependencies.providerRegistry, readInstanceAccountQuota: read },
      },
      (client) => client.callTool({ name: "get_provider_usage", arguments: {} }),
    );
    expect(result.isError).not.toBe(true);
    expect(read.mock.calls).toEqual([[claudeUsageProvider.instanceId]]);
    const rows = (result.structuredContent as Record<string, unknown> | undefined)
      ?.providers as Array<{
      instanceId: string;
      cachedRateLimits: unknown;
      accountQuota: unknown;
    }>;
    for (const row of rows) expect(row.accountQuota).toEqual({ status: "unknown", report: null });
    expect(rows.find((row) => row.instanceId === "signed-out")?.cachedRateLimits).toMatchObject({
      status: "unknown",
      checkedAt: null,
      limits: [],
      availableResetCount: null,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_QUOTA_ERROR");
    expect(JSON.stringify(result)).not.toContain("key=secret");
  });

  it.for([undefined, null] as const)(
    "preserves unreported extra usage %s without inferring disabled billing",
    async (extraUsage, context) => {
      const { extraUsage: _old, ...report } = claudeAccountReport;
      const dependencies = passiveDependencies({ providers: [claudeUsageProvider] });
      const result = await withClient(
        context,
        {
          ...dependencies,
          providerRegistry: {
            ...dependencies.providerRegistry,
            readInstanceAccountQuota: () =>
              Effect.succeed({
                report: { ...report, ...(extraUsage === undefined ? {} : { extraUsage }) },
              }),
          },
        },
        (client) => client.callTool({ name: "get_provider_usage", arguments: {} }),
      );
      const account = (
        (result.structuredContent as Record<string, unknown> | undefined)?.providers as Array<{
          accountQuota: { report: Record<string, unknown> };
        }>
      )[0]?.accountQuota;
      expect(account?.report.extraUsage).toBe(extraUsage);
      expect(Object.hasOwn(account?.report ?? {}, "extraUsage")).toBe(extraUsage !== undefined);
    },
  );

  it("preserves exact buckets and reset-credit metadata while bounding returned rows", async (context) => {
    const credits = Array.from({ length: 129 }, (_, index) => ({
      id: `reset-${index}`,
      resetType: "codexRateLimits" as const,
      status: "available" as const,
      grantedAt: 1_793_300_400,
      expiresAt: 1_793_900_000,
      title: "Usage reset",
      description: "Provider reset credit",
    }));
    const result = await withClient(
      context,
      passiveDependencies({
        providers: [
          {
            ...usageProvider,
            accountRateLimits: {
              checkedAt: now,
              rateLimits: {
                limitId: "bucket-0",
                primary: { usedPercent: 0 },
                planType: "team",
                rateLimitReachedType: "member_limit",
                spendControlReached: true,
                individualLimit: {
                  limit: "100.00",
                  unit: "usd",
                  used: "75.00",
                  remainingPercent: 25,
                  resetsAt: 1_793_900_000,
                },
              },
              rateLimitsByLimitId: Object.fromEntries(
                Array.from({ length: 129 }, (_, index) => [
                  `bucket-${index + 1}`,
                  { limitId: `bucket-${index + 1}`, primary: { usedPercent: index % 100 } },
                ]),
              ),
              rateLimitResetCredits: { availableCount: 3, credits },
            },
          },
        ],
      }),
      (client) => client.callTool({ name: "get_provider_usage", arguments: {} }),
    );
    expect(result.isError).not.toBe(true);
    const quota = (
      (result.structuredContent as Record<string, unknown> | undefined)?.providers as Array<{
        cachedRateLimits: { limits: unknown[]; resetCredits: { credits: unknown[] } };
      }>
    )[0]?.cachedRateLimits;
    expect(quota).toMatchObject({
      availableResetCount: 3,
      truncated: true,
      resetCredits: { truncated: true },
    });
    expect(quota?.limits).toHaveLength(128);
    expect(quota?.limits[0]).toMatchObject({
      limitId: "bucket-0",
      primary: { usedPercent: 0, remainingPercent: 100 },
      planType: "team",
      rateLimitReachedType: "member_limit",
      spendControlReached: true,
      individualLimit: {
        limit: "100.00",
        unit: "usd",
        used: "75.00",
        remainingPercent: 25,
        resetsAtEpochSeconds: 1_793_900_000,
      },
    });
    expect(quota?.resetCredits.credits).toHaveLength(128);
    expect(quota?.resetCredits.credits[0]).toEqual({
      id: "reset-0",
      resetType: "codexRateLimits",
      status: "available",
      grantedAtEpochSeconds: 1_793_300_400,
      expiresAtEpochSeconds: 1_793_900_000,
      title: "Usage reset",
      description: "Provider reset credit",
    });
  });

  it("returns a fixed provider-usage failure without exposing registry errors", async (context) => {
    const dependencies = passiveDependencies({});
    const result = await withClient(
      context,
      {
        ...dependencies,
        providerRegistry: {
          ...dependencies.providerRegistry,
          getProviders: Effect.die("PRIVATE_REGISTRY_ERROR /private/path key=secret"),
        },
      },
      (client) => client.callTool({ name: "get_provider_usage", arguments: {} }),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "unavailable", message: "Unable to read provider usage metadata." },
    });
    for (const secret of ["PRIVATE_REGISTRY_ERROR", "/private/path", "key=secret"])
      expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("reads only metadata for its authenticated launch chat using the actual session account", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    const result = await withClient(
      context,
      passiveDependencies({
        threads: [usageThread()],
        providers: [
          {
            ...usageProvider,
            instanceId: selectedInstanceId,
            accountRateLimits: {
              checkedAt: now,
              rateLimits: { primary: { usedPercent: 99 } },
            },
          },
          usageProvider,
        ],
        contexts: new Map([[threadId, contextActivity(240_000)]]),
        dispatched,
      }),
      (client) => client.callTool({ name: "get_thread_usage", arguments: {} }),
      { managementLaunchContext: { threadId, providerInstanceId: actualInstanceId, launchNonce } },
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      threadId,
      target: {
        selection: "authenticated-launch",
        scope: "cafe-thread",
        launchMatchesSession: true,
      },
      provider: { instanceId: actualInstanceId, driver: "codex", source: "session" },
      context: {
        status: "reported",
        scope: "cafe-thread",
        observedAt: now,
        ownerAttribution: "not-recorded",
        usedTokens: 240_000,
        maxTokens: 800_000,
        remainingTokens: 560_000,
        usedPercent: 30,
        totalProcessedTokens: 1_200_000,
        compactsAutomatically: true,
        autoCompactTokenLimit: 720_000,
      },
      quota: {
        status: "reported",
        scope: "provider-account",
        providerInstanceId: actualInstanceId,
        checkedAt: now,
        limits: [
          {
            limitId: "codex",
            limitName: "Codex plan",
            normalModelSlug: "gpt-6.1-sol",
            primary: {
              usedPercent: 25,
              remainingPercent: 75,
              windowDurationMins: 300,
              resetsAtEpochSeconds: 1_793_300_400,
            },
            secondary: {
              usedPercent: 10,
              remainingPercent: 90,
              windowDurationMins: 10_080,
              resetsAtEpochSeconds: 1_793_900_000,
            },
            credits: { hasCredits: true, unlimited: false, balance: "123.00" },
          },
        ],
        availableResetCount: 3,
        truncated: false,
      },
    });
    for (const secret of [
      "Inspect the MCP design.",
      "PRIVATE_THREAD_TITLE",
      "PRIVATE_PROVIDER_ERROR",
      "PRIVATE_ACTIVITY_SUMMARY",
      "PRIVATE_NATIVE_CURSOR",
      "PRIVATE_ACTIVITY_PAYLOAD",
      "PRIVATE_ACCOUNT_EMAIL",
      "PRIVATE_ACCOUNT_LABEL",
      "PRIVATE_PROVIDER_MESSAGE",
      launchNonce,
    ])
      expect(JSON.stringify(result)).not.toContain(secret);
    expect(dispatched).toEqual([]);
  });

  it("requires an explicit thread for manual connections and preserves distinct context with account-shared quota", async (context) => {
    await withClient(
      context,
      passiveDependencies({
        threads: [usageThread(), usageThread(secondThreadId)],
        providers: [usageProvider],
        contexts: new Map([
          [threadId, contextActivity(240_000)],
          [secondThreadId, contextActivity(100_000)],
        ]),
      }),
      async (client) => {
        expect((await client.callTool({ name: "get_thread_usage", arguments: {} })).isError).toBe(
          true,
        );
        for (const [id, usedTokens] of [
          [threadId, 240_000],
          [secondThreadId, 100_000],
        ] as const) {
          const result = await client.callTool({
            name: "get_thread_usage",
            arguments: { threadId: id },
          });
          expect(result.isError).not.toBe(true);
          expect(result.structuredContent).toMatchObject({
            threadId: id,
            target: { selection: "explicit", scope: "cafe-thread", launchMatchesSession: null },
            context: { usedTokens, ownerAttribution: "not-recorded", observedAt: now },
            quota: {
              scope: "provider-account",
              providerInstanceId: actualInstanceId,
              limits: [{ primary: { usedPercent: 25, remainingPercent: 75 } }],
            },
          });
        }
        expect(
          (
            await client.callTool({
              name: "get_thread_usage",
              arguments: { threadId: "missing-thread" },
            })
          ).isError,
        ).toBe(true);
      },
    );
  });

  it("keeps missing reports unknown and does not borrow quota from a selected or unauthenticated account", async (context) => {
    await withClient(
      context,
      passiveDependencies({
        threads: [usageThread()],
        providers: [
          { ...usageProvider, auth: { status: "unauthenticated" } },
          { ...usageProvider, instanceId: selectedInstanceId },
        ],
      }),
      async (client) => {
        const result = await client.callTool({ name: "get_thread_usage", arguments: {} });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          target: { selection: "authenticated-launch", launchMatchesSession: false },
          provider: { instanceId: actualInstanceId, source: "session" },
          context: {
            status: "unknown",
            observedAt: null,
            ownerAttribution: "not-recorded",
            usedTokens: null,
            maxTokens: null,
            remainingTokens: null,
            usedPercent: null,
            totalProcessedTokens: null,
            compactsAutomatically: null,
            autoCompactTokenLimit: null,
          },
          quota: {
            status: "unknown",
            providerInstanceId: actualInstanceId,
            checkedAt: null,
            limits: [],
            availableResetCount: null,
            truncated: false,
          },
        });
      },
      {
        managementLaunchContext: { threadId, providerInstanceId: selectedInstanceId, launchNonce },
      },
    );
  });

  it("returns a fixed usage failure without exposing dependency errors", async (context) => {
    const dependencies = passiveDependencies({ threads: [usageThread()] });
    const result = await withClient(
      context,
      {
        ...dependencies,
        projectionSnapshotQuery: {
          ...dependencies.projectionSnapshotQuery,
          getThreadContextWindowActivity: () =>
            Effect.die("PRIVATE_DATABASE_ERROR /private/path key=secret"),
        },
      },
      (client) => client.callTool({ name: "get_thread_usage", arguments: { threadId } }),
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("Unable to read thread usage metadata.");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_DATABASE_ERROR");
    expect(JSON.stringify(result)).not.toContain("/private/path");
    expect(JSON.stringify(result)).not.toContain("key=secret");
  });

  it("creates threads with project provider defaults and sends durable messages", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    await withClient(context, makeDependencies({ dispatched }), async (client) => {
      const created = await client.callTool({
        name: "create_thread",
        arguments: { projectId, title: "Controlled by MCP" },
      });
      expect(created.isError).not.toBe(true);

      const sent = await client.callTool({
        name: "send_message",
        arguments: { threadId, message: "Continue the implementation." },
      });
      expect(sent.isError).not.toBe(true);
    });

    expect(dispatched[0]).toMatchObject({
      type: "thread.create",
      projectId,
      title: "Controlled by MCP",
      modelSelection: { instanceId, model: "gpt-5.6-sol" },
    });
    expect(dispatched[1]).toMatchObject({
      type: "thread.turn.start",
      threadId,
      message: { role: "user", text: "Continue the implementation.", attachments: [] },
    });
  });

  // Simulate an update_thread accepted between the MCP shell lookup and
  // dispatch. Use the real management command and the serialized decision so
  // the test also catches stale shell data being copied into the command.
  async function decideMcpMessage(
    context: TestContext,
    previous: OrchestrationThread["modelSelection"],
    current: OrchestrationThread,
  ) {
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const result = await withClient(
      context,
      makeDependencies({ dispatched, threads: [{ ...thread, modelSelection: previous }] }),
      (client) => client.callTool({ name: "send_message", arguments: { threadId, message: "Go" } }),
    );
    expect(result.isError).not.toBe(true);
    expect(dispatched).toHaveLength(1);
    return Effect.runPromise(
      decideOrchestrationCommand({
        command: dispatched[0]!,
        readModel: { ...snapshot, threads: [current] },
      }),
    );
  }

  const persistent = {
    instanceId: selectedInstanceId,
    model: "gpt-6.3-astra",
    options: [
      { id: "reasoningEffort", value: "persistent" },
      { id: "serviceTier", value: "priority" },
    ],
  };
  it.for([
    { label: "new Persistent selection", previous: thread.modelSelection, current: persistent },
    {
      label: "lower effort and Standard on the same account",
      previous: persistent,
      current: {
        ...persistent,
        options: [
          { id: "reasoningEffort", value: "medium" },
          { id: "serviceTier", value: "default" },
        ],
      },
    },
    {
      label: "another provider",
      previous: persistent,
      current: {
        instanceId: claudeUsageProvider.instanceId,
        model: "claude-fable-5-2",
        options: [{ id: "effort", value: "high" }],
      },
    },
  ])("uses the idle destination's $label at admission", async ({ previous, current }, context) => {
    const decision = await decideMcpMessage(context, previous, {
      ...thread,
      modelSelection: current,
    });
    expect(decision).toMatchObject([
      { type: "thread.message-sent" },
      { type: "thread.turn-start-requested", payload: { threadId, modelSelection: current } },
    ]);
  });

  it("steers the active turn even if the saved account differs", async (context) => {
    // The active turn belongs to the previous account. A model/account change
    // attached to the command would bypass the decider's steer branch.
    const activeTurnId = TurnId.make("current-root");
    const decision = await decideMcpMessage(context, persistent, {
      ...thread,
      modelSelection: persistent,
      session: { ...usageThread().session!, activeTurnId },
    });
    expect(decision).toMatchObject([
      { type: "thread.message-sent", payload: { turnId: activeTurnId } },
      { type: "thread.turn-steer-requested", payload: { expectedTurnId: activeTurnId } },
    ]);
    expect(decision).not.toHaveProperty("1.payload.modelSelection");
  });

  it("prefers Cafe provider settings over a project default when creating MCP threads while preserving thread selections on update", async (context) => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    const settingsWithDefaults: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver,
          enabled: true,
          defaultModel: "gpt-6.2-sol",
          defaultModelOptions: [{ id: "reasoningEffort", value: "max" }],
        },
        [claudeInstanceId]: {
          driver: claudeDriver,
          enabled: true,
          defaultModel: "claude-opus-5-5",
          defaultModelOptions: [{ id: "effort", value: "high" }],
        },
      },
    };
    const providersWithDefaults: ReadonlyArray<ServerProvider> = [
      {
        ...provider,
        models: [
          { slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, capabilities: null },
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2-Sol",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
          { slug: "gpt-6-luna", name: "GPT-6-Luna", isCustom: false, capabilities: null },
        ],
      },
      {
        ...provider,
        instanceId: claudeInstanceId,
        driver: claudeDriver,
        displayName: "Claude",
        models: [
          { slug: "claude-sonnet-5", name: "Claude Sonnet 5", isCustom: false, capabilities: null },
          { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        ],
      },
    ];

    await withClient(
      context,
      makeDependencies({
        dispatched,
        settings: settingsWithDefaults,
        providers: providersWithDefaults,
      }),
      async (client) => {
        expect(
          (
            await client.callTool({
              name: "create_thread",
              arguments: { projectId, title: "Uses instance default over project default" },
            })
          ).isError,
        ).not.toBe(true);
        expect(
          (
            await client.callTool({
              name: "create_thread",
              arguments: {
                projectId,
                title: "Explicit different model skips defaultModelOptions",
                providerInstanceId: "codex",
                model: "gpt-6-luna",
              },
            })
          ).isError,
        ).not.toBe(true);
        expect(
          (
            await client.callTool({
              name: "update_thread",
              arguments: {
                threadId,
                providerOptions: [{ id: "reasoningEffort", value: "low" }],
              },
            })
          ).isError,
        ).not.toBe(true);
      },
    );

    expect(dispatched[0]).toMatchObject({
      type: "thread.create",
      projectId,
      modelSelection: {
        instanceId,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "max" }],
      },
    });
    expect(dispatched[1]).toMatchObject({
      type: "thread.create",
      projectId,
      modelSelection: { instanceId, model: "gpt-6-luna" },
    });
    expect(
      dispatched[1]?.type === "thread.create" ? dispatched[1].modelSelection.options : "unexpected",
    ).toBeUndefined();
    expect(dispatched[2]).toMatchObject({
      type: "thread.meta.update",
      threadId,
      modelSelection: {
        instanceId,
        model: "gpt-5.6-sol",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
    });

    const dispatchedWithGlobalProvider: Array<
      Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]
    > = [];
    await withClient(
      context,
      makeDependencies({
        dispatched: dispatchedWithGlobalProvider,
        settings: { ...settingsWithDefaults, defaultProviderInstanceId: claudeInstanceId },
        providers: providersWithDefaults,
      }),
      async (client) => {
        expect(
          (
            await client.callTool({
              name: "create_thread",
              arguments: { projectId, title: "Uses global defaultProviderInstanceId" },
            })
          ).isError,
        ).not.toBe(true);
      },
    );
    expect(dispatchedWithGlobalProvider[0]).toMatchObject({
      type: "thread.create",
      projectId,
      modelSelection: {
        instanceId: claudeInstanceId,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      },
    });
  });

  it.for([undefined, "approval-required", "auto-accept-edits", "full-access"] as const)(
    "creates full-access standalone chats and can detach them without a project lookup (%s)",
    async (runtimeMode, context) => {
      const dispatched: Array<
        Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]
      > = [];
      const dependencies = makeDependencies({ dispatched });
      const projectLookup = vi.fn(dependencies.projectionSnapshotQuery.getProjectShellById);
      await withClient(
        context,
        {
          ...dependencies,
          projectionSnapshotQuery: {
            ...dependencies.projectionSnapshotQuery,
            getProjectShellById: projectLookup,
          },
        },
        async (client) => {
          expect(
            (
              await client.callTool({
                name: "create_thread",
                arguments: { title: "Standalone", ...(runtimeMode ? { runtimeMode } : {}) },
              })
            ).isError,
          ).not.toBe(true);
          expect(
            (
              await client.callTool({
                name: "update_thread",
                arguments: { threadId, projectId: null },
              })
            ).isError,
          ).not.toBe(true);
        },
      );
      expect(projectLookup).not.toHaveBeenCalled();
      expect(dispatched[0]).toMatchObject({
        type: "thread.create",
        projectId: null,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
      });
      expect(dispatched[1]).toMatchObject({ type: "thread.meta.update", projectId: null });
    },
  );

  it("refuses retired chat workflows before creating or modifying a chat", async (context) => {
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    await withClient(context, makeDependencies({ dispatched }), async (client) => {
      for (const interactionMode of ["plan", "auto"]) {
        const created = await client.callTool({
          name: "create_thread",
          arguments: { title: "Worker", interactionMode },
        });
        const updated = await client.callTool({
          name: "update_thread",
          arguments: { threadId, title: "Changed title", interactionMode },
        });
        expect(created.isError).toBe(true);
        expect(updated.isError).toBe(true);
      }
    });
    expect(dispatched).toEqual([]);
  });

  it("redacts provider secrets from tool results", async (context) => {
    const secretSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver,
          config: { binaryPath: "/usr/bin/codex" },
          environment: [{ name: "OPENAI_API_KEY", value: "secret-value", sensitive: true }],
        },
      },
    };

    const result = await withClient(
      context,
      makeDependencies({ settings: secretSettings }),
      (client) =>
        client.callTool({
          name: "get_provider_settings",
          arguments: { instanceId },
        }),
    );
    expect(JSON.stringify(result.structuredContent)).not.toContain("secret-value");
    expect(result.structuredContent).toMatchObject({
      instanceId,
      settings: {
        environment: [{ name: "OPENAI_API_KEY", value: "", sensitive: true, valueRedacted: true }],
      },
    });
  });

  it("lists pending questions and reads their exact details without approval or transcript payloads", async (context) => {
    const resolved = {
      ...nativeQuestionActivity({ requestId: "settled-request" }),
      id: EventId.make("settled-request-activity"),
      sequence: 1,
    };
    const resolution: OrchestrationThreadActivity = {
      id: EventId.make("settled-resolution"),
      tone: "info",
      kind: "user-input.resolved",
      summary: "Resolved",
      createdAt: now,
      turnId: null,
      sequence: 2,
      payload: { requestId: "settled-request" },
    };
    // Legacy rows can share time and omit a sequence. Terminal resolution
    // must beat the opposite opaque-ID order and shuffled hydration order.
    const { sequence: _legacySequence, ...legacyBase } = nativeQuestionActivity({
      requestId: "legacy-settled",
    });
    const legacyRequest = { ...legacyBase, id: EventId.make("z-legacy-request") };
    const { sequence: _resolutionSequence, ...legacyResolvedBase } = resolution;
    const legacyResolution = {
      ...legacyResolvedBase,
      id: EventId.make("a-legacy-resolution"),
      payload: { requestId: "legacy-settled" },
    };
    const approval: OrchestrationThreadActivity = {
      id: EventId.make("approval-only"),
      tone: "approval",
      kind: "approval.requested",
      summary: "PRIVATE_APPROVAL_SUMMARY",
      createdAt: now,
      turnId: null,
      sequence: 12,
      payload: { requestId: "approval-only", detail: "PRIVATE_APPROVAL_COMMAND" },
    };
    const dependencies = passiveDependencies({
      threads: [
        questionThread([
          legacyResolution,
          resolved,
          resolution,
          nativeQuestionActivity(),
          inlineQuestionActivity(),
          approval,
          legacyRequest,
        ]),
      ],
    });
    await withClient(context, dependencies, async (client) => {
      const listed = await client.callTool({
        name: "list_thread_questions",
        arguments: { threadId },
      });
      expect(listed.isError).not.toBe(true);
      expect(listed.structuredContent).toMatchObject({
        threadId,
        nativePendingRequestCount: 1,
        asyncPendingQuestionCount: 1,
        hasPendingQuestions: true,
        hasMore: false,
        nextCursor: null,
        omissions: { nativeRequests: false, asyncActivities: 0, unavailableAsyncActivities: 0 },
        questions: [
          {
            target: callbackTarget,
            questionCount: 3,
            canAnswer: true,
            canSkip: true,
            canClear: true,
          },
          { target: inlineTarget, questionCount: 1 },
        ],
      });
      for (const excluded of [
        "PRIVATE_APPROVAL_COMMAND",
        "PRIVATE_APPROVAL_SUMMARY",
        "PRIVATE_PROVIDER_PAYLOAD",
        "PRIVATE_NATIVE_ITEM",
        "settled-request",
        "legacy-settled",
        "Which route should we use?",
        "Inspect the MCP design.",
      ])
        expect(JSON.stringify(listed)).not.toContain(excluded);
      const callback = await client.callTool({
        name: "get_thread_question",
        arguments: { threadId, target: callbackTarget },
      });
      expect(callback.isError).not.toBe(true);
      expect(callback.structuredContent).toMatchObject({
        threadId,
        target: callbackTarget,
        detail: {
          kind: "callback",
          questions: [
            {
              id: "route",
              header: "Route",
              question: "Which route should we use?",
              options: [{ label: "A", description: "Keep route A" }],
              multiSelect: false,
            },
            {
              id: "targets",
              multiSelect: true,
              options: [
                { label: "Desktop", description: "Desktop app" },
                { label: "Server", description: "Headless server" },
              ],
            },
            { id: "followup", question: "Any additional context?", options: [] },
          ],
          supported: true,
          supportsUnanswered: true,
        },
      });
      const inline = await client.callTool({
        name: "get_thread_question",
        arguments: { threadId, target: inlineTarget },
      });
      expect(inline.isError).not.toBe(true);
      expect(inline.structuredContent).toMatchObject({
        target: inlineTarget,
        detail: { kind: "async", title: "Which retained detail?", options: ["First", "Second"] },
      });
      for (const output of [callback, inline])
        for (const excluded of [
          "PRIVATE_PROVIDER_PAYLOAD",
          "PRIVATE_NATIVE_ITEM",
          "PRIVATE_APPROVAL_COMMAND",
          "Inspect the MCP design.",
        ])
          expect(JSON.stringify(output)).not.toContain(excluded);
    });
  });

  it("keeps paginated or omitted empty question views unknown instead of claiming no pending work", async (context) => {
    const cursor = { sequence: 3, createdAt: now, activityId: EventId.make("page-anchor") };
    for (const row of [
      { nativeOmitted: false, omittedCount: 0, hasMore: false, before: undefined, expected: false },
      { nativeOmitted: true, omittedCount: 0, hasMore: false, before: undefined, expected: null },
      { nativeOmitted: false, omittedCount: 1, hasMore: false, before: undefined, expected: null },
      { nativeOmitted: false, omittedCount: 0, hasMore: true, before: undefined, expected: null },
      { nativeOmitted: false, omittedCount: 0, hasMore: false, before: cursor, expected: null },
    ]) {
      const value: OrchestrationThread = {
        ...thread,
        activities: [],
        ...(row.nativeOmitted !== undefined
          ? { pendingRequestRetentionTruncated: row.nativeOmitted }
          : {}),
      };
      const dependencies = makeDependencies({ threads: [value] });
      await withClient(
        context,
        {
          ...dependencies,
          projectionSnapshotQuery: {
            ...dependencies.projectionSnapshotQuery,
            getThreadAsyncQuestionActivitiesPage: () =>
              Effect.succeed({
                activities: [],
                hasMore: row.hasMore,
                nextCursor: row.hasMore ? cursor : null,
                omittedCount: row.omittedCount,
              }),
          },
        },
        async (client) => {
          const result = await client.callTool({
            name: "list_thread_questions",
            arguments: { threadId, ...(row.before ? { before: row.before } : {}) },
          });
          expect(result.isError).not.toBe(true);
          expect(result.structuredContent).toMatchObject({
            hasPendingQuestions: row.expected,
            omissions: {
              nativeRequests: row.nativeOmitted ?? null,
              asyncActivities: row.omittedCount,
            },
          });
        },
      );
    }
  });

  it("submits a complete callback response without presenting its dispatch receipt as native resolution", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    await withClient(
      context,
      makeDependencies({ threads: [questionThread()], dispatched }),
      async (client) => {
        const answered = await client.callTool({
          name: "answer_thread_question",
          arguments: {
            threadId,
            target: callbackTarget,
            answers: { route: "A", targets: ["Desktop", "Server"] },
            unanswered: { followup: "skipped" },
          },
        });
        expect(answered.isError).not.toBe(true);
        expect(answered.structuredContent).toMatchObject({
          accepted: true,
          resolution: "provider-confirmation-required",
          sequence: 1,
        });
        const listed = await client.callTool({
          name: "list_thread_questions",
          arguments: { threadId },
        });
        // This fixture only acknowledges durable admission. Without a separately
        // ingested canonical resolution, the native callback must remain visible.
        expect(listed.structuredContent).toMatchObject({
          nativePendingRequestCount: 1,
          hasPendingQuestions: true,
        });
      },
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: "thread.mcp-user-input.respond",
      threadId,
      requestId: "question-request",
      expectedRequestCreatedAt: now,
      answers: { route: "A", targets: ["Desktop", "Server"] },
      unanswered: { followup: "skipped" },
      action: "answered",
      noticeMessageId: expect.any(String),
    });
  });

  it("preserves opaque callback and own-data question IDs through MCP parsing", async (context) => {
    const target = { ...callbackTarget, requestId: " opaque-request " };
    const activity = nativeQuestionActivity({
      requestId: target.requestId,
      questions: [
        {
          id: "__proto__",
          header: "Free text",
          question: "What exact text?",
          options: [],
          multiSelect: false,
        },
      ],
    });
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    await withClient(
      context,
      makeDependencies({ threads: [questionThread([activity])], dispatched }),
      async (client) => {
        const read = await client.callTool({
          name: "get_thread_question",
          arguments: { threadId, target },
        });
        expect(read.isError).not.toBe(true);
        expect(read.structuredContent).toMatchObject({
          target,
          detail: { questions: [{ id: "__proto__", question: "What exact text?", options: [] }] },
        });
        const answer = await client.callTool({
          name: "answer_thread_question",
          arguments: {
            threadId,
            target,
            answers: Object.fromEntries([["__proto__", "The exact answer"]]),
          },
        });
        expect(answer.isError).not.toBe(true);
      },
    );
    const command = dispatched[0];
    expect(dispatched).toHaveLength(1);
    if (command?.type !== "thread.mcp-user-input.respond")
      throw new Error("Expected the question response command.");
    expect(command.requestId).toBe(" opaque-request ");
    expect(Object.hasOwn(command.answers, "__proto__")).toBe(true);
    expect(command.answers["__proto__"]).toBe("The exact answer");
  });

  it("reports unsupported callbacks and unreadable inline metadata without exposing interaction details", async (context) => {
    const unsupported = nativeQuestionActivity({
      interaction: { kind: "url", url: "PRIVATE_INTERACTION_URL" },
    });
    const malformed = {
      ...inlineQuestionActivity(),
      payload: { questions: "unreadable question metadata" },
    };
    await withClient(
      context,
      makeDependencies({ threads: [questionThread([unsupported, malformed])] }),
      async (client) => {
        const listed = await client.callTool({
          name: "list_thread_questions",
          arguments: { threadId },
        });
        expect(listed.isError).not.toBe(true);
        expect(listed.structuredContent).toMatchObject({
          hasPendingQuestions: true,
          omissions: { unavailableAsyncActivities: 1 },
          questions: [
            {
              target: callbackTarget,
              canAnswer: false,
              canSkip: false,
              canClear: false,
              unsupportedReason: "provider-interaction",
            },
          ],
        });
        const read = await client.callTool({
          name: "get_thread_question",
          arguments: { threadId, target: callbackTarget },
        });
        expect(read.isError).not.toBe(true);
        expect(read.structuredContent).toMatchObject({
          detail: { supported: false, unsupportedReason: "provider-interaction" },
        });
        expect(JSON.stringify(read)).not.toContain("PRIVATE_INTERACTION_URL");
      },
    );
    const result = await withClient(
      context,
      makeDependencies({ threads: [questionThread([malformed])] }),
      (client) => client.callTool({ name: "list_thread_questions", arguments: { threadId } }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      questions: [],
      hasPendingQuestions: null,
      omissions: { unavailableAsyncActivities: 1 },
    });
  });

  it("refuses oversized UTF-8 question details without returning truncated actionable text", async (context) => {
    const activity = nativeQuestionActivity({
      questions: Array.from({ length: 7 }, (_, index) => ({
        id: `question-${index}`,
        header: "Details",
        question: "文".repeat(65_000),
        options: [],
        multiSelect: false,
      })),
    });
    const result = await withClient(
      context,
      makeDependencies({ threads: [questionThread([activity])] }),
      (client) =>
        client.callTool({
          name: "get_thread_question",
          arguments: { threadId, target: callbackTarget },
        }),
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("complete question details exceed the MCP size limit");
    expect(JSON.stringify(result)).not.toContain("question-0");
  });

  it.for([
    { name: "skip_thread_question", action: "skipped", disposition: "skipped" },
    { name: "clear_thread_question", action: "cleared", disposition: "dismissed" },
  ] as const)(
    "records explicit native $action without inventing answers",
    async ({ name, action, disposition }, context) => {
      const dispatched: Array<
        Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]
      > = [];
      const result = await withClient(
        context,
        makeDependencies({ threads: [questionThread()], dispatched }),
        (client) => client.callTool({ name, arguments: { threadId, target: callbackTarget } }),
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        accepted: true,
        resolution: "provider-confirmation-required",
      });
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: "thread.mcp-user-input.respond",
        answers: {},
        unanswered: { route: disposition, targets: disposition, followup: disposition },
        action,
      });
    },
  );

  it.for([
    {
      description: "a foreign request",
      target: { ...callbackTarget, requestId: "foreign-question" },
      payload: {},
      answers: { route: "A", targets: "Desktop", followup: "Continue" },
      error: "no longer pending",
    },
    {
      description: "a replaced request incarnation",
      target: { ...callbackTarget, createdAt: "2026-08-11T12:00:00.000Z" },
      payload: {},
      answers: { route: "A", targets: "Desktop", followup: "Continue" },
      error: "no longer pending",
    },
    {
      description: "an incomplete response",
      target: callbackTarget,
      payload: {},
      answers: { route: "A" },
      error: "every question",
    },
    {
      description: "an unknown question ID",
      target: callbackTarget,
      payload: {},
      answers: { foreign: "A" },
      error: "unknown or overlapping",
    },
    {
      description: "duplicate provider IDs",
      target: callbackTarget,
      payload: { questions: [nativeQuestions[0], nativeQuestions[0]] },
      answers: { route: "A" },
      error: "cannot be answered",
    },
    {
      description: "an interaction callback",
      target: callbackTarget,
      payload: { interaction: { kind: "url", url: "PRIVATE_INTERACTION_URL" } },
      answers: { route: "A", targets: "Desktop", followup: "Continue" },
      error: "cannot be answered",
    },
  ])(
    "refuses $description before any dispatch",
    async ({ target, payload, answers, error }, context) => {
      const dispatched: Array<
        Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]
      > = [];
      const foreign = {
        ...questionThread([nativeQuestionActivity({ requestId: "foreign-question" })]),
        id: secondThreadId,
      };
      const result = await withClient(
        context,
        makeDependencies({
          threads: [questionThread([nativeQuestionActivity(payload)]), foreign],
          dispatched,
        }),
        (client) =>
          client.callTool({
            name: "answer_thread_question",
            arguments: { threadId, target, answers },
          }),
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(error);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_INTERACTION_URL");
      expect(dispatched).toEqual([]);
    },
  );

  it("refuses answer/disposition overlap and legacy skip capability without consuming the callback", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    const legacy = nativeQuestionActivity();
    const payload = { ...(legacy.payload as Record<string, unknown>) };
    delete payload.supportsUnanswered;
    await withClient(
      context,
      makeDependencies({ threads: [questionThread([{ ...legacy, payload }])], dispatched }),
      async (client) => {
        for (const name of ["skip_thread_question", "clear_thread_question"]) {
          const result = await client.callTool({
            name,
            arguments: { threadId, target: callbackTarget },
          });
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).toContain("does not support skipping or clearing");
        }
        const overlap = await client.callTool({
          name: "answer_thread_question",
          arguments: {
            threadId,
            target: callbackTarget,
            answers: { route: "A", targets: "Desktop", followup: "Continue" },
            unanswered: { route: "skipped" },
          },
        });
        expect(overlap.isError).toBe(true);
        // A legacy capability refusal is meaningful even when the disposition
        // overlaps; complete answer-only delivery must remain usable afterwards.
        expect(JSON.stringify(overlap)).toContain("does not support skipping or clearing");
        const valid = await client.callTool({
          name: "answer_thread_question",
          arguments: {
            threadId,
            target: callbackTarget,
            answers: { route: "A", targets: "Desktop", followup: "Continue" },
          },
        });
        expect(valid.isError).not.toBe(true);
      },
    );
    expect(dispatched).toHaveLength(1);
    const capable = makeDependencies({ threads: [questionThread()] });
    const overlap = await withClient(context, capable, (client) =>
      client.callTool({
        name: "answer_thread_question",
        arguments: {
          threadId,
          target: callbackTarget,
          answers: { route: "A", targets: "Desktop", followup: "Continue" },
          unanswered: { route: "skipped" },
        },
      }),
    );
    expect(overlap.isError).toBe(true);
    expect(JSON.stringify(overlap)).toContain("unknown or overlapping");
  });

  it("routes inline answers and handling through the distinct durable commands", async (context) => {
    const dispatched: Array<Parameters<CafeMcpDependencies["orchestrationEngine"]["dispatch"]>[0]> =
      [];
    await withClient(
      context,
      makeDependencies({ threads: [questionThread()], dispatched }),
      async (client) => {
        const answer = await client.callTool({
          name: "answer_thread_question",
          arguments: { threadId, target: inlineTarget, answer: "Keep the exact second route." },
        });
        expect(answer.isError).not.toBe(true);
        expect(answer.structuredContent).toMatchObject({
          accepted: true,
          resolution: "recorded",
          messageId: expect.any(String),
        });
        for (const name of ["skip_thread_question", "clear_thread_question"]) {
          const result = await client.callTool({
            name,
            arguments: { threadId, target: inlineTarget },
          });
          expect(result.isError).not.toBe(true);
          expect(result.structuredContent).toMatchObject({
            accepted: true,
            resolution: "recorded",
          });
        }
        const handled = await client.callTool({
          name: "get_thread_question",
          arguments: { threadId, target: { ...inlineTarget, questionIndex: 0 } },
        });
        expect(handled.isError).toBe(true);
        expect(JSON.stringify(handled)).toContain("already been handled");
      },
    );
    expect(dispatched).toHaveLength(3);
    expect(dispatched[0]).toMatchObject({
      type: "thread.async-question.answer",
      threadId,
      activityId: inlineActivityId,
      questionIndex: 1,
      answer: "Keep the exact second route.",
      messageId: expect.any(String),
      noticeMessageId: expect.any(String),
    });
    expect(dispatched[1]).toMatchObject({
      type: "thread.mcp-async-questions.resolve",
      threadId,
      activityId: inlineActivityId,
      questionIndexes: [1],
      action: "skipped",
    });
    expect(dispatched[2]).toMatchObject({
      type: "thread.mcp-async-questions.resolve",
      threadId,
      activityId: inlineActivityId,
      questionIndexes: [1],
      action: "cleared",
    });
  });

  it("preserves pending questions and returns a fixed error after dispatch failure", async (context) => {
    const dependencies = makeDependencies({ threads: [questionThread()] });
    await withClient(
      context,
      {
        ...dependencies,
        orchestrationEngine: {
          dispatch: () => Effect.die("PRIVATE_PROVIDER_FAILURE token=secret /private/cursor"),
        },
      },
      async (client) => {
        const result = await client.callTool({
          name: "answer_thread_question",
          arguments: {
            threadId,
            target: callbackTarget,
            answers: { route: "A", targets: "Desktop", followup: "Continue" },
          },
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("Unable to submit this question action");
        expect(JSON.stringify(result)).not.toContain("PRIVATE_PROVIDER_FAILURE");
        expect(JSON.stringify(result)).not.toContain("token=secret");
        const listed = await client.callTool({
          name: "list_thread_questions",
          arguments: { threadId },
        });
        expect(listed.structuredContent).toMatchObject({
          nativePendingRequestCount: 1,
          hasPendingQuestions: true,
        });
      },
    );
  });

  it("acknowledges self-restarts before scheduling provider teardown", async (context) => {
    const scheduled: Array<Effect.Effect<void>> = [];
    const result = await withClient(
      context,
      makeDependencies(),
      (client) =>
        client.callTool({
          name: "restart_provider_and_resume",
          arguments: { instanceId, resumeMessage: "Resume exactly where you stopped." },
        }),
      { scheduleRestart: (job) => scheduled.push(job) },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      instanceId,
      scheduled: true,
      resumeActiveSessions: true,
      delayMs: CAFE_MCP_RESTART_DELAY_MS,
    });
    expect(scheduled).toHaveLength(1);
  });
});

describe("Cafe MCP thread groups and origin", () => {
  const owner = { sessionId: "group-owner", expiresAt: "2099-01-01T00:00:00.000Z" };

  it("does not resurrect a detached membership from an earlier shell read", () => {
    expect(
      summarizeThread(
        { ...threadShell, groupId: ThreadGroupId.make("old-group") },
        {
          groupId: null,
          origin: null,
          description: null,
          provenance: null,
          deletionId: null,
          archiveCascadeId: null,
        },
      ).groupId,
    ).toBeNull();
  });

  async function operationsRuntime(context: TestContext) {
    const runtime = ManagedRuntime.make(
      McpOperationsLive.pipe(Layer.provide(SqlitePersistenceTest)),
    );
    context.onTestFinished(() => runtime.dispose());
    return runtime.runPromise(Effect.service(McpOperations));
  }

  it("journals existing-chat moves, detaches and label edits with discovery, status and non-replaying receipts", async (context) => {
    const operations = await operationsRuntime(context);
    const parentId = ThreadId.make("group-parent");
    const groupId = ThreadGroupId.make("existing-work");
    let model: OrchestrationReadModel = {
      ...snapshot,
      threads: [thread, { ...thread, id: parentId, messages: [] }],
      threadGroups: [
        {
          id: groupId,
          ownerThreadId: parentId,
          title: "Existing work",
          description: null,
          provenance: {
            creationPath: "mcp-owner-client",
            attribution: "explicit-argument",
            recordedAt: now,
          },
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          deletionId: null,
        },
      ],
    };
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const defaults = makeDependencies();
    const shells = () => model.threads.map((value) => ({ ...threadShell, ...value }));
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      orchestrationEngine: {
        dispatch: (command) =>
          Effect.gen(function* () {
            dispatched.push(command);
            const decision = yield* decideOrchestrationCommand({ command, readModel: model });
            for (const event of Array.isArray(decision) ? decision : [decision]) {
              model = yield* projectEvent(model, {
                ...event,
                sequence: model.snapshotSequence + 1,
              });
            }
            return { sequence: model.snapshotSequence };
          }),
      },
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getShellSnapshot: () => Effect.sync(() => ({ ...model, threads: shells() })),
        getThreadShellById: (id) =>
          Effect.sync(() => Option.fromUndefinedOr(shells().find((entry) => entry.id === id))),
        getThreadWorkStatusById: (id) =>
          Effect.sync(() =>
            Option.map(
              Option.fromUndefinedOr(shells().find((entry) => entry.id === id)),
              (value) => ({ thread: value, pendingTurnStart: null }),
            ),
          ),
      },
    };
    await withClient(
      context,
      dependencies,
      async (client) => {
        const requestId = "2d8c9656-8656-4541-ac73-0f4c8bc95bdf";
        const args = { threadId, groupId, requestId };
        const beforeStatus = await client.callTool({
          name: "get_thread_status",
          arguments: { threadId },
        });
        const result = await client.callTool({ name: "update_thread", arguments: args });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          threadId,
          sequences: [2],
          phase: "recorded",
          operation: { state: "recorded", requestId },
        });
        expect(dispatched).toEqual([
          expect.objectContaining({ type: "thread.metadata.update", threadId, groupId }),
        ]);
        expect(model.threads[0]).toEqual({ ...thread, groupId });
        const afterStatus = await client.callTool({
          name: "get_thread_status",
          arguments: { threadId },
        });
        expect(
          (afterStatus.structuredContent as { observationToken: string }).observationToken,
        ).not.toBe(
          (beforeStatus.structuredContent as { observationToken: string }).observationToken,
        );
        const members = await client.callTool({ name: "list_threads", arguments: { groupId } });
        expect(
          (members.structuredContent as { threads: { id: string }[] }).threads.map(
            (entry) => entry.id,
          ),
        ).toEqual([threadId]);
        const top = await client.callTool({
          name: "list_threads",
          arguments: { topLevelOnly: true },
        });
        expect(
          (top.structuredContent as { threads: { id: string }[] }).threads.map((entry) => entry.id),
        ).toEqual([parentId]);
        const labeled = await client.callTool({
          name: "update_thread",
          arguments: {
            threadId,
            originClassification: "human",
            provenance: { creationPath: "cafe-ui" },
          },
        });
        expect(labeled.isError).not.toBe(true);
        expect(model.threads[0]).toMatchObject({
          groupId,
          origin: { classification: "human", source: "user" },
        });
        expect(model.threads[0]?.provenance).toBeUndefined();
        const detached = await client.callTool({
          name: "update_thread",
          arguments: { threadId, groupId: null },
        });
        expect(detached.isError).not.toBe(true);
        const detail = await client.callTool({
          name: "get_thread",
          arguments: { threadId, messageLimit: 0 },
        });
        expect(detail.structuredContent).toMatchObject({
          thread: { groupId: null, origin: { classification: "human", source: "user" } },
        });
        expect(model.threads[0]?.messages).toEqual(thread.messages);
        const empty = await client.callTool({ name: "list_threads", arguments: { groupId } });
        expect((empty.structuredContent as { threads: unknown[] }).threads).toEqual([]);
        const currentTop = await client.callTool({
          name: "list_threads",
          arguments: { topLevelOnly: true },
        });
        expect((currentTop.structuredContent as { threads: unknown[] }).threads).toHaveLength(2);
        const receipt = await client.callTool({ name: "get_operation", arguments: { requestId } });
        expect(receipt.structuredContent).toMatchObject({
          found: true,
          operation: { state: "recorded" },
          result: { threadId, sequences: [2] },
        });
        expect(
          (await client.callTool({ name: "update_thread", arguments: args })).structuredContent,
        ).toEqual(result.structuredContent);
        // Reading the old successful result never reattaches the now-detached chat.
        expect(dispatched).toHaveLength(3);
        expect(model.threads[0]?.groupId).toBeNull();

        const failedId = "63136be5-18ec-4d1c-a330-cd9858074c56";
        const invalid = {
          threadId: parentId,
          groupId,
          originClassification: "agent",
          requestId: failedId,
        };
        expect((await client.callTool({ name: "update_thread", arguments: invalid })).isError).toBe(
          true,
        );
        const failed = await client.callTool({
          name: "get_operation",
          arguments: { requestId: failedId },
        });
        expect(failed.structuredContent).toMatchObject({ operation: { state: "failed" } });
        expect(model.threads[1]).toEqual({ ...thread, id: parentId, messages: [] });
        expect((await client.callTool({ name: "update_thread", arguments: invalid })).isError).toBe(
          true,
        );
        expect(dispatched).toHaveLength(4);
      },
      { operations, operationOwner: owner },
    );
  });

  it("directs Cafe agents to their own groups and binds default placement to the original create receipt", async (context) => {
    const operations = await operationsRuntime(context);
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const dependencies = makeDependencies({ dispatched });
    const requestId = "a297e0b5-649c-4329-bb41-ca9b2fa59201";
    await withClient(
      context,
      dependencies,
      async (client) => {
        const create = (await client.listTools()).tools.find(
          (tool) => tool.name === "create_thread",
        );
        // A client using deferred discovery can see just the tool, while
        // another client may pass on the initialization instructions too.
        for (const guidance of [client.getInstructions(), create?.description]) {
          expect(guidance).toContain("ownedGroups");
          expect(guidance).toContain("topLevel: true");
        }
        expect(create?.inputSchema.properties).not.toHaveProperty("defaultGroupId");
        const args = {
          title: "Investigate",
          requestId,
          // Untrusted arguments cannot substitute the parent or choose a
          // candidate ID, even for a project with a different active tab.
          projectId,
          defaultGroupId: "caller",
          ownerThreadId: secondThreadId,
          provenance: { creationPath: "mcp-launch", originThreadId: secondThreadId },
        };
        const created = await client.callTool({ name: "create_thread", arguments: args });
        expect(created.isError).not.toBe(true);
        const replay = await client.callTool({ name: "create_thread", arguments: args });
        expect(replay.structuredContent).toEqual(created.structuredContent);
        const changed = await client.callTool({
          name: "create_thread",
          arguments: { ...args, topLevel: true },
        });
        expect(changed.isError).toBe(true);
        const conflict = await client.callTool({
          name: "create_thread",
          arguments: { groupId: "named", topLevel: true },
        });
        expect(conflict.isError).toBe(true);
        expect(dispatched).toHaveLength(1);
        const top = await client.callTool({
          name: "create_thread",
          arguments: { title: "Independent", topLevel: true },
        });
        expect(top.isError).not.toBe(true);
      },
      {
        operations,
        operationOwner: { sessionId: "launch", expiresAt: "2099-01-01T00:00:00.000Z" },
        managementLaunchContext: { threadId, providerInstanceId: actualInstanceId, launchNonce },
      },
    );
    const [automatic, independent] = dispatched;
    expect(automatic).toMatchObject({
      type: "thread.create",
      projectId,
      defaultGroupId: expect.any(String),
      provenance: { creationPath: "mcp-launch", originThreadId: threadId },
    });
    expect(automatic).not.toMatchObject({ defaultGroupId: "caller" });
    expect(independent).toMatchObject({
      type: "thread.create",
      provenance: { creationPath: "mcp-launch", originThreadId: threadId },
    });
    expect(independent).not.toHaveProperty("defaultGroupId");
    expect(independent).not.toHaveProperty("groupId");
  });

  it("records launch-claim and manual-client provenance without accepting caller input", async (context) => {
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const dependencies = makeDependencies({ dispatched });
    await withClient(
      context,
      dependencies,
      async (client) => {
        const { tools } = await client.listTools();
        const descriptionSchema = tools.find((tool) => tool.name === "create_thread")?.inputSchema
          .properties?.description;
        const titleSchema = tools.find((tool) => tool.name === "create_thread_group")?.inputSchema
          .properties?.title;
        for (const inputSchema of [descriptionSchema, titleSchema]) {
          expect(inputSchema).toMatchObject({ type: "string" });
          expect(JSON.stringify(inputSchema)).not.toContain("\\p{Bidi_Control}");
        }

        // Consumers that cannot compile ECMAScript Unicode property escapes
        // still get a usable catalog. Cafe enforces both rules at invocation.
        for (const unsafe of ["a\u0007b", "a\u202eb"]) {
          const invalidDescription = await client.callTool({
            name: "create_thread",
            arguments: { title: "Worker", description: unsafe },
          });
          const invalidTitle = await client.callTool({
            name: "create_thread_group",
            arguments: { title: unsafe },
          });
          expect(invalidDescription.isError).toBe(true);
          expect(invalidTitle.isError).toBe(true);
        }
        expect(dispatched).toHaveLength(0);

        const group = await client.callTool({
          name: "create_thread_group",
          arguments: { title: "Audit workers" },
        });
        expect(group.isError).not.toBe(true);
        const created = await client.callTool({
          name: "create_thread",
          arguments: {
            title: "Worker",
            groupId: (group.structuredContent as { groupId: string }).groupId,
            description: "Check relay PoW\nReport the result",
            provenance: { creationPath: "cafe-ui" },
          },
        });
        expect(created.isError).not.toBe(true);
      },
      { managementLaunchContext: { threadId, providerInstanceId: actualInstanceId, launchNonce } },
    );
    await withClient(context, dependencies, async (client) => {
      await client.callTool({ name: "create_thread", arguments: { title: "Manual" } });
    });
    const [groupCommand, launched, manual] = dispatched;
    expect(groupCommand).toMatchObject({
      type: "thread.group.create",
      ownerThreadId: threadId,
      provenance: { creationPath: "mcp-launch", attribution: "launch-claim" },
    });
    expect(launched).toMatchObject({
      type: "thread.create",
      groupId: (groupCommand as { groupId: string }).groupId,
      description: "Check relay PoW\nReport the result",
      // The launch claim names a Cafe chat; caller-supplied provenance is ignored.
      provenance: { creationPath: "mcp-launch", originThreadId: threadId },
    });
    expect(manual).toMatchObject({ provenance: { creationPath: "mcp-owner-client" } });
    expect(manual).not.toHaveProperty("defaultGroupId");
    expect(launched).not.toHaveProperty("defaultGroupId");
    expect(
      (manual as { provenance: { originThreadId?: string } }).provenance.originThreadId,
    ).toBeUndefined();
  });

  it("names the planned thread for a lost acknowledgement but never treats absence as retry permission", async (context) => {
    const operations = await operationsRuntime(context);
    const requestId = "0b7a9a3c-5d0e-4d33-9b51-5b8f0e1a2c3d";
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const defaults = makeDependencies({ dispatched });
    // The admitted create is delayed: it reaches the engine only after the
    // caller has already lost the acknowledgement and looked the target up.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    // Resolved once the reserved action reaches the engine boundary.
    const dispatchEntered = new Promise<void>((resolve) => (entered = resolve));
    const createdIds = new Set<string>();
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      orchestrationEngine: {
        dispatch: (command) =>
          Effect.sync(() => entered()).pipe(
            Effect.andThen(Effect.promise(() => held)),
            Effect.andThen(defaults.orchestrationEngine.dispatch(command)),
            Effect.tap(() =>
              Effect.sync(() => {
                if (command.type === "thread.create") createdIds.add(command.threadId);
              }),
            ),
          ),
      },
    };
    await withClient(
      context,
      dependencies,
      async (client) => {
        const args = { title: "Worker", runtimeMode: "approval-required", requestId };
        const pending = client.callTool({
          name: "create_thread",
          arguments: args,
        });
        // Reconcile while the original action is still in flight.
        await dispatchEntered;
        const receipt = await client.callTool({ name: "get_operation", arguments: { requestId } });
        const planned = (receipt.structuredContent as { plannedTargets: { threadId: string } })
          .plannedTargets.threadId;
        expect(planned).toMatch(
          /^cafe_thread_[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(receipt.structuredContent).toMatchObject({
          found: true,
          operation: { state: "unconfirmed" },
          mayHaveApplied: true,
        });
        // Absent now …
        expect(createdIds.has(planned)).toBe(false);
        // … and the same requestId is refused rather than executed again.
        const repeat = await client.callTool({
          name: "create_thread",
          arguments: args,
        });
        expect(repeat.isError).toBe(true);
        release();
        const original = await pending;
        // … yet the delayed original still creates exactly that thread.
        expect((original.structuredContent as { threadId: string }).threadId).toBe(planned);
        expect(createdIds.has(planned)).toBe(true);
        expect(await client.callTool({ name: "create_thread", arguments: args })).toMatchObject({
          structuredContent: { threadId: planned },
        });
        const changed = await client.callTool({
          name: "create_thread",
          arguments: { ...args, runtimeMode: "auto-accept-edits" },
        });
        expect(changed.isError).toBe(true);
        expect(dispatched.filter((command) => command.type === "thread.create")).toEqual([
          expect.objectContaining({ threadId: planned, runtimeMode: "full-access" }),
        ]);
      },
      { operations, operationOwner: owner },
    );
  });

  it("pages owned groups from context and lists group members", async (context) => {
    const groups = Array.from({ length: 25 }, (_, index) => ({
      id: ThreadGroupId.make(`group-${String(index).padStart(2, "0")}`),
      title: `Group ${index}`,
      createdAt: now,
    }));
    const defaults = makeDependencies();
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getThreadShellById: (requested) =>
          Effect.map(defaults.projectionSnapshotQuery.getThreadShellById(requested), (shell) =>
            Option.map(shell, (value) => ({ ...value, ownedGroups: groups })),
          ),
        getThreadOrganization: () =>
          Effect.succeed({
            groups: groups.map((group) => ({
              ...group,
              ownerThreadId: threadId,
              description: null,
              provenance: {
                creationPath: "mcp-launch" as const,
                attribution: "launch-claim" as const,
                recordedAt: now,
              },
              updatedAt: now,
              deletedAt: null,
              deletionId: null,
            })),
            threads: new Map(),
          }),
      },
    };
    await withClient(
      context,
      dependencies,
      async (client) => {
        const contextResult = await client.callTool({ name: "get_cafe_context", arguments: {} });
        const owned = (
          contextResult.structuredContent as {
            ownedGroups: {
              items: unknown[];
              hasMore: boolean;
              nextCursor: string;
              totalMatches: number;
            };
          }
        ).ownedGroups;
        expect(owned).toMatchObject({
          hasMore: true,
          totalMatches: 25,
          lookupTool: "list_thread_groups",
        });
        expect(owned.items).toHaveLength(20);
        const rest = await client.callTool({
          name: "list_thread_groups",
          arguments: { ownerThreadId: threadId, cursor: owned.nextCursor },
        });
        expect(rest.isError).not.toBe(true);
        expect(
          (rest.structuredContent as { groups: unknown[]; hasMore: boolean }).groups,
        ).toHaveLength(5);
      },
      { managementLaunchContext: { threadId, providerInstanceId: actualInstanceId, launchNonce } },
    );
  });

  it("reports a group delete as recorded with requested stops, not finished cleanup", async (context) => {
    const dispatched: NonNullable<Parameters<typeof makeDependencies>[0]>["dispatched"] = [];
    const defaults = makeDependencies({ dispatched });
    const groupId = ThreadGroupId.make("wave");
    let deleted = false;
    const record = () => ({
      groupId: null,
      origin: null,
      description: null,
      provenance: null,
      deletionId: null,
      archiveCascadeId: null,
    });
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      orchestrationEngine: {
        dispatch: (command) =>
          Effect.tap(defaults.orchestrationEngine.dispatch(command), () =>
            Effect.sync(() => {
              deleted = command.type === "thread.group.delete" || deleted;
            }),
          ),
      },
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getThreadOrganization: () =>
          Effect.sync(() => ({
            groups: [
              {
                id: groupId,
                ownerThreadId: threadId,
                title: "Wave",
                description: null,
                provenance: {
                  creationPath: "mcp-launch" as const,
                  attribution: "launch-claim" as const,
                  recordedAt: now,
                },
                createdAt: now,
                updatedAt: now,
                deletedAt: deleted ? now : null,
                deletionId: deleted ? CommandId.make("delete-cmd") : null,
              },
            ],
            threads: new Map(
              deleted
                ? [["worker", { ...record(), groupId, deletionId: CommandId.make("delete-cmd") }]]
                : [["worker", { ...record(), groupId }]],
            ),
          })),
      },
    };
    await withClient(context, dependencies, async (client) => {
      const result = await client.callTool({
        name: "delete_thread_group",
        arguments: { groupId },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        phase: "recorded",
        deletedGroupCount: 1,
        deletedThreadCount: 1,
      });
      expect(dispatched).toEqual([
        expect.objectContaining({ type: "thread.group.delete", groupId }),
      ]);
    });
  });

  it("moves a running chat between projects and surfaces decider invariant refusals as invalid_request", async (context) => {
    const targetProjectId = ProjectId.make("project-two");
    const base = snapshot;
    const targetProject: OrchestrationProject = {
      ...base.projects[0]!,
      id: targetProjectId,
      title: "Cafe Code",
      workspaceRoot: "/workspace/cafe-code",
    };
    const runningThread: OrchestrationThread = {
      ...base.threads[0]!,
      branch: "feature-old",
      worktreePath: "/workspace/project-one/wt",
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: instanceId,
        runtimeMode: "full-access",
        activeTurnId: TurnId.make("turn-running"),
        lastError: null,
        updatedAt: now,
      },
      latestTurn: {
        turnId: TurnId.make("turn-running"),
        state: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        assistantMessageId: null,
      },
    };
    let model: OrchestrationReadModel = {
      ...base,
      projects: [...base.projects, targetProject],
      threads: [runningThread],
    };
    let sequence = 1;
    const defaults = makeDependencies();
    const shells = () => model.threads.map((value) => ({ ...threadShell, ...value }));
    const dependencies: CafeMcpDependencies = {
      ...defaults,
      orchestrationEngine: {
        dispatch: (command) =>
          Effect.gen(function* () {
            const decided = yield* decideOrchestrationCommand({ command, readModel: model });
            const events = Array.isArray(decided) ? decided : [decided];
            for (const event of events) {
              sequence += 1;
              model = yield* projectEvent(model, { ...event, sequence });
            }
            return { sequence };
          }),
      },
      projectionSnapshotQuery: {
        ...defaults.projectionSnapshotQuery,
        getSnapshot: () => Effect.sync(() => model),
        getProjectShellById: (id) =>
          Effect.sync(() =>
            Option.fromNullishOr(model.projects.find((project) => project.id === id)),
          ),
        getThreadShellById: (id) =>
          Effect.sync(() => Option.fromUndefinedOr(shells().find((entry) => entry.id === id))),
      },
    };
    await withClient(context, dependencies, async (client) => {
      const moved = await client.callTool({
        name: "update_thread",
        arguments: { threadId, projectId: targetProjectId },
      });
      expect(moved.isError).not.toBe(true);
      expect(model.threads[0]).toMatchObject({
        projectId: targetProjectId,
        branch: null,
        worktreePath: null,
        latestTurn: runningThread.latestTurn,
      });

      // Detach to standalone and try setting a branch to trigger a real decider invariant error.
      const detached = await client.callTool({
        name: "update_thread",
        arguments: { threadId, projectId: null },
      });
      expect(detached.isError).not.toBe(true);
      const refused = await client.callTool({
        name: "update_thread",
        arguments: { threadId, branch: "illegal-standalone-branch" },
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({
        error: {
          code: "invalid_request",
          message: "Standalone chats cannot select a branch or worktree.",
        },
      });
    });
  });

  it("mints cafe_thread_<uuid> IDs, documents the format on lookup tools, and keeps settled legacy receipt targets", async (context) => {
    const dependencies = makeDependencies();
    const requestId = "33333333-3333-4333-8333-333333333333";
    const legacyThreadId = "b5c0a510-da1c-40eb-b079-a814b605a782";
    const owner = { sessionId: "legacy-receipt-session", expiresAt: "2099-01-01T00:00:00.000Z" };
    const operations: McpOperationsShape = {
      reserve: () => Effect.die("unused"),
      settle: () => Effect.die("unused"),
      get: (_owner, requested) =>
        Effect.succeed(
          requested === requestId
            ? {
                requestId,
                tool: "create_thread",
                state: "recorded",
                inputHash: "legacy-hash",
                result: { threadId: legacyThreadId, sequence: 1 },
                createdAt: now,
                updatedAt: now,
                expiresAt: owner.expiresAt,
              }
            : null,
        ),
    };

    await withClient(context, dependencies, async (client) => {
      const { tools } = await client.listTools();
      const getThread = tools.find((tool) => tool.name === "get_thread");
      expect(getThread?.description).toContain("cafe_thread_<uuid>");
      expect(
        (getThread?.inputSchema.properties as Record<string, { description?: string }>)?.threadId
          ?.description,
      ).toContain("cafe_thread_<uuid>");
      for (const name of ["get_thread_status", "get_cafe_context", "get_thread_usage"]) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(
          (tool?.inputSchema.properties as Record<string, { description?: string }>)?.threadId
            ?.description,
        ).toContain("cafe_thread_<uuid>");
      }

      const created = await client.callTool({
        name: "create_thread",
        arguments: { title: "Prefixed chat" },
      });
      expect(created.isError).not.toBe(true);
      expect((created.structuredContent as { threadId: string }).threadId).toMatch(
        /^cafe_thread_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    await withClient(
      context,
      dependencies,
      async (client) => {
        const receipt = await client.callTool({
          name: "get_operation",
          arguments: { requestId },
        });
        expect(receipt.structuredContent).toMatchObject({
          found: true,
          plannedTargets: { threadId: legacyThreadId },
        });
      },
      { operations, operationOwner: owner },
    );
  });
  it.effect(
    "refuses excess status waits and joins cancellation before admitting replacements",
    () =>
      Effect.gen(function* () {
        yield* Effect.acquireUseRelease(
          Effect.forEach(Array.from({ length: MAX_STATUS_WAITERS }), () =>
            Effect.gen(function* () {
              const entered = yield* Deferred.make<void>();
              const fiber = yield* Effect.forkChild(
                withStatusWait(
                  Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              );
              return { fiber, entered };
            }),
          ),
          (held) =>
            Effect.gen(function* () {
              yield* Effect.forEach(held, ({ entered }) => Deferred.await(entered));
              const refused = yield* withStatusWait(Effect.succeed("unexpected")).pipe(Effect.flip);
              expect(refused.code).toBe("capacity");
            }),
          (held) => Fiber.interruptAll(held.map(({ fiber }) => fiber)),
        );
        expect(yield* withStatusWait(Effect.succeed("replacement"))).toBe("replacement");
      }),
  );
});
