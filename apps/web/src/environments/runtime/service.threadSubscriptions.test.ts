import { windowMessageById } from "../../messageWindow";
import { QueryClient } from "@tanstack/react-query";
import {
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationThreadDetailSnapshot,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  type OrchestrationThreadDetailSnapshot as OrchestrationThreadDetailSnapshotType,
  type OrchestrationThreadDetailSnapshotChunk,
  type OrchestrationThreadStreamItem,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as environmentService from "./service";
import type { SavedEnvironmentRecord } from "./catalog";

// Collect the real service as a module dependency rather than spending a test
// lifecycle hook on its import graph. Its mock factories run before ordinary
// module initializers, so every factory-referenced identity must be hoisted.
// Connection/subscription activation still belongs to each test after setup.
const {
  mockSubscribeThread,
  mockThreadUnsubscribe,
  mockCreateEnvironmentConnection,
  mockCreateWsRpcClient,
  mockWaitForSavedEnvironmentRegistryHydration,
  mockListSavedEnvironmentRecords,
  mockGetSavedEnvironmentRecord,
  mockReadSavedEnvironmentBearerToken,
  mockSavedEnvironmentRegistrySubscribe,
  mockGetPrimaryKnownEnvironment,
  mockFetchRemoteSessionState,
  MockWsTransport,
} = vi.hoisted(() => ({
  mockSubscribeThread: vi.fn(),
  mockThreadUnsubscribe: vi.fn(),
  mockCreateEnvironmentConnection: vi.fn(),
  mockCreateWsRpcClient: vi.fn(),
  mockWaitForSavedEnvironmentRegistryHydration: vi.fn(),
  mockListSavedEnvironmentRecords: vi.fn(),
  mockGetSavedEnvironmentRecord: vi.fn(),
  mockReadSavedEnvironmentBearerToken: vi.fn(),
  mockSavedEnvironmentRegistrySubscribe: vi.fn(),
  mockGetPrimaryKnownEnvironment: vi.fn(),
  mockFetchRemoteSessionState: vi.fn(),
  MockWsTransport: function MockWsTransport() {
    return undefined;
  },
}));
const mockConnectionReconnects: Array<ReturnType<typeof vi.fn>> = [];
type RegistrySnapshot = { byId: Record<EnvironmentId, SavedEnvironmentRecord> };
type RegistryListener = (state: RegistrySnapshot, previous: RegistrySnapshot) => unknown;
let savedEnvironmentRegistryListener: RegistryListener | null = null;

const encodeThreadDetailSnapshotJson = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationThreadDetailSnapshot),
);

vi.mock("../primary", () => ({
  getPrimaryKnownEnvironment: mockGetPrimaryKnownEnvironment,
}));

vi.mock("../remote/api", () => ({
  bootstrapRemoteBearerSession: vi.fn(),
  fetchRemoteEnvironmentDescriptor: vi.fn(),
  fetchRemoteSessionState: mockFetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError: vi.fn(() => false),
  isRetryableRemoteWebSocketUrlError: vi.fn(() => false),
  resolveRemoteWebSocketConnectionUrl: vi.fn(async () => "ws://remote.example.test/ws"),
}));

vi.mock("./catalog", () => ({
  getSavedEnvironmentRecord: mockGetSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated: vi.fn(() => true),
  listSavedEnvironmentRecords: mockListSavedEnvironmentRecords,
  persistSavedEnvironmentRecord: vi.fn(),
  readSavedEnvironmentBearerToken: mockReadSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken: vi.fn(),
  useSavedEnvironmentRegistryStore: {
    subscribe: mockSavedEnvironmentRegistrySubscribe,
    getState: () => ({
      upsert: vi.fn(),
      remove: vi.fn(),
      markConnected: vi.fn(),
      rename: vi.fn(),
    }),
  },
  useSavedEnvironmentRuntimeStore: {
    subscribe: () => () => {},
    getState: () => ({
      byId: {},
      ensure: vi.fn(),
      patch: vi.fn(),
      clear: vi.fn(),
    }),
  },
  waitForSavedEnvironmentRegistryHydration: mockWaitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken: vi.fn(),
}));

vi.mock("./connection", () => ({
  createEnvironmentConnection: mockCreateEnvironmentConnection,
}));

vi.mock("../../rpc/wsRpcClient", () => ({
  createWsRpcClient: mockCreateWsRpcClient,
}));

vi.mock("../../rpc/wsTransport", () => ({
  WsTransport: MockWsTransport,
}));

function makeThreadShellSnapshot(params: {
  readonly threadId: ThreadId;
  readonly sessionStatus?:
    | "idle"
    | "starting"
    | "running"
    | "ready"
    | "interrupted"
    | "stopped"
    | "error";
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly hasActionableProposedPlan?: boolean;
  readonly subagentRuntimeId?: string;
  readonly liveWork?: {
    readonly runtimeId: string;
    readonly taskCount: number;
    readonly agentCount: number;
    readonly unconfirmedAgentIds?: readonly string[];
    readonly unconfirmedAgentIdsTruncated?: boolean;
  };
}): OrchestrationShellSnapshot {
  const projectId = ProjectId.make("project-1");
  const turnId = TurnId.make("turn-1");

  return {
    snapshotSequence: 1,
    projects: [],
    updatedAt: "2026-04-13T00:00:00.000Z",
    threads: [
      {
        id: params.threadId,
        projectId,
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        latestTurn:
          params.sessionStatus === "running"
            ? {
                turnId,
                state: "running",
                requestedAt: "2026-04-13T00:00:00.000Z",
                startedAt: "2026-04-13T00:00:01.000Z",
                completedAt: null,
                assistantMessageId: null,
              }
            : null,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
        archivedAt: null,
        deletedAt: null,
        session: params.sessionStatus
          ? {
              threadId: params.threadId,
              status: params.sessionStatus,
              providerName: "codex",
              runtimeMode: "full-access",
              ...(params.subagentRuntimeId !== undefined
                ? { subagentRuntimeId: params.subagentRuntimeId }
                : {}),
              activeTurnId: params.sessionStatus === "running" ? turnId : null,
              lastError: null,
              updatedAt: "2026-04-13T00:00:00.000Z",
            }
          : null,
        latestUserMessageAt: null,
        hasPendingApprovals: params.hasPendingApprovals ?? false,
        hasPendingUserInput: params.hasPendingUserInput ?? false,
        hasActionableProposedPlan: params.hasActionableProposedPlan ?? false,
        ...(params.liveWork !== undefined ? { liveWork: params.liveWork } : {}),
      },
    ],
  };
}

function makeThreadDetail(params: {
  readonly threadId: ThreadId;
  readonly sessionStatus: "ready" | "running";
}): OrchestrationThread {
  const projectId = ProjectId.make("project-1");
  const turnId = TurnId.make("turn-1");
  const now = "2026-04-13T00:00:00.000Z";

  return {
    id: params.threadId,
    projectId,
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn:
      params.sessionStatus === "running"
        ? {
            turnId,
            state: "running",
            requestedAt: now,
            startedAt: "2026-04-13T00:00:01.000Z",
            completedAt: null,
            assistantMessageId: null,
          }
        : {
            turnId,
            state: "completed",
            requestedAt: now,
            startedAt: "2026-04-13T00:00:01.000Z",
            completedAt: "2026-04-13T00:00:02.000Z",
            assistantMessageId: null,
          },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    session: {
      threadId: params.threadId,
      status: params.sessionStatus,
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: params.sessionStatus === "running" ? turnId : null,
      lastError: null,
      updatedAt: now,
    },
    messages: [],
    activities: [],
    proposedPlans: [],
    checkpoints: [],
  };
}

function makeThreadSessionSetEvent(params: {
  readonly threadId: ThreadId;
  readonly sequence: number;
  readonly sessionStatus: "ready" | "running";
}): OrchestrationEvent {
  const turnId = TurnId.make("turn-1");
  const now = "2026-04-13T00:00:00.000Z";

  return {
    sequence: params.sequence,
    eventId: EventId.make(`event-thread-session-${params.sequence}`),
    aggregateKind: "thread",
    aggregateId: params.threadId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.session-set",
    payload: {
      threadId: params.threadId,
      session: {
        threadId: params.threadId,
        status: params.sessionStatus,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: params.sessionStatus === "running" ? turnId : null,
        lastError: null,
        updatedAt: now,
      },
    },
  };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary);
}

async function makeThreadDetailSnapshotChunks(
  snapshot: OrchestrationThreadDetailSnapshotType,
): Promise<OrchestrationThreadDetailSnapshotChunk[]> {
  const bytes = new TextEncoder().encode(encodeThreadDetailSnapshotJson(snapshot));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const chunkCount = Math.ceil(bytes.byteLength / THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES);
  return Array.from({ length: chunkCount }, (_, chunkIndex) => {
    const start = chunkIndex * THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES;
    const end = Math.min(start + THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES, bytes.byteLength);
    return {
      kind: "snapshot-chunk" as const,
      snapshotSequence: snapshot.snapshotSequence,
      sha256,
      chunkIndex,
      chunkCount,
      encodedBytes: bytes.byteLength,
      data: encodeBase64(bytes.subarray(start, end)),
    };
  });
}

describe("retainThreadDetailSubscription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockGetPrimaryKnownEnvironment.mockReturnValue({
      id: "env-1",
      label: "Primary environment",
      source: "window-origin",
      target: {
        httpBaseUrl: "http://127.0.0.1:3000/",
        wsBaseUrl: "ws://127.0.0.1:3000/",
      },
      environmentId: EnvironmentId.make("env-1"),
    });

    mockThreadUnsubscribe.mockImplementation(() => undefined);
    mockSubscribeThread.mockImplementation(() => mockThreadUnsubscribe);
    mockCreateWsRpcClient.mockReturnValue({
      server: {
        getConfig: vi.fn(async () => ({
          environment: {
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote env",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        })),
      },
      isHeartbeatFresh: vi.fn(() => true),
      orchestration: {
        subscribeThread: mockSubscribeThread,
      },
    });
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      const reconnect = vi.fn(async () => undefined);
      mockConnectionReconnects.push(reconnect);
      if (input.kind === "saved") {
        queueMicrotask(async () => {
          input.onConfigSnapshot?.(await input.client.server.getConfig());
        });
      }
      return {
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect,
        dispose: vi.fn(async () => undefined),
      };
    });
    savedEnvironmentRegistryListener = null;
    mockSavedEnvironmentRegistrySubscribe.mockImplementation((listener: RegistryListener) => {
      savedEnvironmentRegistryListener = listener;
      return () => {
        if (savedEnvironmentRegistryListener === listener) {
          savedEnvironmentRegistryListener = null;
        }
      };
    });
    mockWaitForSavedEnvironmentRegistryHydration.mockResolvedValue(undefined);
    mockListSavedEnvironmentRecords.mockReturnValue([]);
    mockGetSavedEnvironmentRecord.mockReturnValue(null);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue(null);
    mockFetchRemoteSessionState.mockResolvedValue({
      authenticated: true,
      role: "client",
    });
    mockConnectionReconnects.length = 0;
  });

  afterEach(async () => {
    const { useStore } = await import("../../store");
    await environmentService.resetEnvironmentServiceForTests();
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("retires private AstreaAI transcripts and rejects old callbacks after account changes", async () => {
    const { useStore } = await import("../../store");
    const { applyProvidersUpdated } = await import("../../rpc/serverState");
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("private");
    const instanceId = ProviderInstanceId.make("private-account");
    const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
    const connection = mockCreateEnvironmentConnection.mock.calls[0]![0];
    const shell = makeThreadShellSnapshot({ threadId });
    const selection = { instanceId, model: "native" };
    const selected = { ...shell.threads[0]!, title: "private-title", modelSelection: selection };
    const provider = {
      driver: ProviderDriverKind.make("axiom"),
      instanceId,
      enabled: true,
      installed: true,
      status: "ready",
      version: "test",
      checkedAt: "2026-04-13T00:00:00.000Z",
      models: [],
      skills: [],
      slashCommands: [],
      auth: { status: "authenticated" },
      contentStorage: "astrea-native",
      contentScope: "scope-one",
    } as const;
    applyProvidersUpdated({ providers: [provider] });
    connection.syncShellSnapshot({ ...shell, threads: [selected] }, environmentId);
    const release = environmentService.retainThreadDetailSubscription(environmentId, threadId);
    const emit = mockSubscribeThread.mock.calls[0]![1];
    const detail = {
      ...makeThreadDetail({ threadId, sessionStatus: "ready" }),
      session: null,
      modelSelection: selection,
      title: "private-title",
    };
    const state = () => useStore.getState().environmentStateById[environmentId]!;
    try {
      emit({ kind: "snapshot", snapshot: { snapshotSequence: 2, thread: detail } });
      expect(state().messageWindowByThreadId[threadId]).toBeDefined();
      applyProvidersUpdated({ providers: [{ ...provider, auth: { status: "unauthenticated" } }] });
      expect(state().messageWindowByThreadId[threadId]).toBeUndefined();
      expect(state().threadShellById[threadId]?.title).toBe("AstreaAI");
      expect(state().sidebarThreadSummaryById[threadId]?.title).toBe("AstreaAI");
      emit({ kind: "snapshot", snapshot: { snapshotSequence: 3, thread: detail } });
      expect(state().messageWindowByThreadId[threadId]).toBeUndefined();
      applyProvidersUpdated({ providers: [{ ...provider, contentScope: "scope-two" }] });
      expect(mockSubscribeThread).toHaveBeenCalledTimes(2);
    } finally {
      release();
      stop();
    }
  });

  it("preserves a parked composer and queue edit when archive or Trash removes the shell", async () => {
    const { useComposerDraftStore } = await import("../../composerDraftStore");
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("reversible-removal");
    const ref = { environmentId, threadId };
    const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
    const connection = mockCreateEnvironmentConnection.mock.calls[0]![0];
    const shell = makeThreadShellSnapshot({ threadId, sessionStatus: "idle" });
    const drafts = useComposerDraftStore.getState();
    try {
      connection.syncShellSnapshot(shell, environmentId);
      drafts.setPrompt(ref, "unsent work");
      expect(
        drafts.beginQueueEdit(ref, "pending", {
          prompt: "editing",
          images: [],
          files: [],
          modelSelection: shell.threads[0]!.modelSelection,
        }),
      ).toBe(true);
      connection.applyShellEvent({ kind: "thread-removed", threadId, sequence: 2 }, environmentId);
      connection.applyShellEvent(
        { kind: "thread-upserted", thread: shell.threads[0]!, sequence: 3 },
        environmentId,
      );
      expect(drafts.getComposerDraft(ref)?.prompt).toBe("editing");
      drafts.finishQueueEdit(ref);
      expect(drafts.getComposerDraft(ref)?.prompt).toBe("unsent work");
    } finally {
      drafts.clearDraftThread(ref);
      stop();
    }
  });

  it("keeps thread detail subscriptions warm across releases until idle eviction", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");

    const releaseFirst = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);
    expect(mockSubscribeThread).toHaveBeenLastCalledWith({ threadId }, expect.any(Function), {
      retryNonTransportErrors: true,
    });

    releaseFirst();
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    const releaseSecond = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    releaseSecond();
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(28 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("ignores stale thread detail events already covered by the snapshot", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-stale-detail");

    const release = retainThreadDetailSubscription(environmentId, threadId);
    const callback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    expect(callback).toBeDefined();
    if (!callback) {
      throw new Error("Expected thread subscription callback.");
    }

    callback({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 20,
        thread: makeThreadDetail({ threadId, sessionStatus: "ready" }),
      },
    });
    callback({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 19,
        sessionStatus: "running",
      }),
    });

    const session =
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId];
    const turnState =
      useStore.getState().environmentStateById[environmentId]?.threadTurnStateById[threadId];
    expect(session?.status).toBe("ready");
    expect(session?.activeTurnId).toBeUndefined();
    expect(turnState?.latestTurn?.state).toBe("completed");

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("publishes a verified snapshot and the events received during hydration together", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-chunked-detail");
    const thread = makeThreadDetail({ threadId, sessionStatus: "running" });
    const largeText = `prefix🙂${"x".repeat(THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES + 128)}`;
    const messageId = MessageId.make("message-chunked-detail");
    const snapshot: OrchestrationThreadDetailSnapshotType = {
      snapshotSequence: 20,
      thread: {
        ...thread,
        messages: [
          {
            id: messageId,
            role: "assistant",
            text: largeText,
            turnId: TurnId.make("turn-1"),
            streaming: false,
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
      },
    };
    const chunks = await makeThreadDetailSnapshotChunks(snapshot);
    expect(chunks.length).toBeGreaterThan(1);

    const release = retainThreadDetailSubscription(environmentId, threadId);
    const observed: string[] = [];
    const unsubscribe = useStore.subscribe((state) => {
      const env = state.environmentStateById[environmentId];
      if (env?.messageWindowByThreadId[threadId]) {
        observed.push(env.threadSessionById[threadId]?.status ?? "unknown");
      }
    });
    const callback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    if (!callback) {
      throw new Error("Expected thread subscription callback.");
    }

    callback(chunks[0]!);
    callback({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 21,
        sessionStatus: "ready",
      }),
    });
    expect(
      useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[threadId],
    ).toBe(undefined);

    for (const chunk of chunks.slice(1)) {
      callback(chunk);
    }
    try {
      await vi.waitFor(() => expect(observed.length).toBeGreaterThan(0));
      await vi.runOnlyPendingTimersAsync();
      expect(observed).toEqual(["ready"]);
    } finally {
      unsubscribe();
    }
    expect(
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId]?.status,
    ).toBe("ready");
    expect(
      windowMessageById(
        useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[threadId],
        messageId,
      )?.text,
    ).toBe(largeText);

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it.each(["idle cache", "background observer"] as const)(
    "batches a busy chat on return from %s without slowing another pane or losing the tail",
    async (retention) => {
      const { useStore } = await import("../../store");
      const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
      const environmentId = EnvironmentId.make("env-1");
      const threadId = ThreadId.make("returning");
      const neighbor = ThreadId.make("still-visible");
      const messageId = MessageId.make("assistant-1");
      const retain = (id: ThreadId) =>
        environmentService.retainThreadDetailSubscription(environmentId, id, "timeline");
      const leave = retain(threadId);
      const leaveOther = retain(neighbor);
      // A pending follow-up can keep the transport retained even when no
      // timeline has been mounted for a long time.
      const stopObserving =
        retention === "background observer"
          ? environmentService.retainThreadDetailSubscription(environmentId, threadId)
          : undefined;
      const callbacks = mockSubscribeThread.mock.calls.map(
        (call) => call[1] as (item: OrchestrationThreadStreamItem) => void,
      );
      for (const [index, id] of [threadId, neighbor].entries()) {
        callbacks[index]!({
          kind: "snapshot",
          snapshot: {
            snapshotSequence: 1,
            thread: makeThreadDetail({ threadId: id, sessionStatus: "running" }),
          },
        });
      }
      leave();
      await vi.advanceTimersByTimeAsync(60_000);
      const leaveAgain = retain(threadId);
      expect(mockSubscribeThread).toHaveBeenCalledTimes(2);
      const send = (sequence: number, id = threadId) => {
        callbacks[id === threadId ? 0 : 1]!({
          kind: "event",
          event: makeRuntimeThreadMessageEvent(sequence, {
            threadId: id,
            messageId,
            role: "assistant",
            turnId: TurnId.make("turn-1"),
            text: String(sequence) + " ",
            streaming: true,
            createdAt: "2026-05-27T00:00:01.000Z",
            updatedAt: "2026-05-27T00:00:01.000Z",
          }),
        });
      };
      const text = (id: ThreadId) =>
        windowMessageById(
          useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[id],
          messageId,
        )?.text;
      const publications: string[] = [];
      const unsubscribe = useStore.subscribe(() => {
        const value = text(threadId);
        if (value && publications.at(-1) !== value) publications.push(value);
      });
      try {
        // Each delivery gets its own task. A synchronous loop alone would
        // already fit in the ordinary 16 ms batch and miss the regression.
        send(2, neighbor);
        let expected = "";
        for (let sequence = 3; sequence < 27; sequence++) {
          send(sequence);
          send(sequence); // repeated sequence while the rest is still pending
          expected += String(sequence) + " ";
          await vi.advanceTimersByTimeAsync(4);
          if (sequence === 6) expect(text(neighbor)).toBe("2 ");
          if (sequence === 18) expect(text(threadId)).toBe(expected);
        }
        await vi.advanceTimersByTimeAsync(64);
        expect(text(threadId)).toBe(expected);
        expect(publications).toHaveLength(2);

        // A lifecycle event must drain its preceding deltas in order on
        // the ordinary tick, even with an active catch-up batch.
        send(27);
        send(28);
        send(29);
        await vi.advanceTimersByTimeAsync(16);
        expect(text(threadId)).toBe(expected);
        callbacks[0]!({
          kind: "event",
          event: makeThreadSessionSetEvent({
            threadId,
            sequence: 30,
            sessionStatus: "ready",
          }),
        });
        await vi.advanceTimersByTimeAsync(16);
        expect(text(threadId)).toBe(expected + "27 28 29 ");
        expect(
          useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId]
            ?.status,
        ).toBe("ready");
        await vi.advanceTimersByTimeAsync(2_000);
        send(31);
        send(32);
        send(33);
        await vi.advanceTimersByTimeAsync(16);
        expect(text(threadId)).toBe(expected + "27 28 29 31 32 33 ");
      } finally {
        unsubscribe();
        leaveAgain();
        leaveOther();
        stopObserving?.();
        stop();
      }
    },
  );

  it("drains a full catch-up queue even when the timer has not fired", async () => {
    const { useStore } = await import("../../store");
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("returning-burst");
    const messageId = MessageId.make("full-batch");
    const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
    const release = environmentService.retainThreadDetailSubscription(
      environmentId,
      threadId,
      "timeline",
    );
    const receive = mockSubscribeThread.mock.calls[0]![1] as (
      item: OrchestrationThreadStreamItem,
    ) => void;
    const limit = PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxEvents;
    const text = () =>
      windowMessageById(
        useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[threadId],
        messageId,
      )?.text;
    try {
      receive({
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 1,
          thread: makeThreadDetail({ threadId, sessionStatus: "running" }),
        },
      });
      // No time advances during this delivery. It must release a full
      // batch and preserve the final delta for the ordinary short tick.
      for (let i = 0; i <= limit; i++) {
        receive({
          kind: "event",
          event: makeRuntimeThreadMessageEvent(i + 2, {
            threadId,
            messageId,
            role: "assistant",
            turnId: TurnId.make("turn-1"),
            text: i === limit ? "!" : "x",
            streaming: true,
            createdAt: "2026-05-27T00:00:01.000Z",
            updatedAt: "2026-05-27T00:00:01.000Z",
          }),
        });
      }
      expect(text()).toBe("x".repeat(limit));
      await vi.advanceTimersByTimeAsync(16);
      expect(text()).toBe("x".repeat(limit) + "!");
    } finally {
      release();
      stop();
    }
  });

  it("rejects a misrouted frame and retires the listener even during synchronous admission", async () => {
    const { useStore } = await import("../../store");
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("selected-chat");
    const foreignId = ThreadId.make("unrelated-chat");
    const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const baseline: OrchestrationThreadStreamItem = {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 10,
        thread: makeThreadDetail({ threadId, sessionStatus: "running" }),
      },
    };
    mockSubscribeThread.mockImplementationOnce(
      (_, receive: (item: OrchestrationThreadStreamItem) => void) => {
        // The envelope belongs to this pane, but the payload does not.
        const event = makeThreadSessionSetEvent({
          threadId: foreignId,
          sequence: 20,
          sessionStatus: "ready",
        });
        receive({ kind: "event", event: { ...event, aggregateId: threadId } });
        receive(baseline);
        return mockThreadUnsubscribe;
      },
    );
    const release = environmentService.retainThreadDetailSubscription(
      environmentId,
      threadId,
      "timeline",
    );
    const session = (id: ThreadId) =>
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[id];
    try {
      expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(session(threadId)).toBeUndefined();
      expect(session(foreignId)).toBeUndefined();
      expect(mockSubscribeThread).toHaveBeenCalledTimes(2);
      const fresh = mockSubscribeThread.mock.calls[1]![1] as (
        item: OrchestrationThreadStreamItem,
      ) => void;
      fresh(baseline);
      expect(session(threadId)?.status).toBe("running");
    } finally {
      warn.mockRestore();
      release();
      stop();
    }
  });

  it("merges only newer pending tool calls into a replacement snapshot, exactly once", async () => {
    const { useStore } = await import("../../store");
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("tool-catch-up");
    const stop = environmentService.startEnvironmentConnectionService(new QueryClient());
    const release = environmentService.retainThreadDetailSubscription(
      environmentId,
      threadId,
      "timeline",
    );
    const receive = mockSubscribeThread.mock.calls[0]![1] as (
      item: OrchestrationThreadStreamItem,
    ) => void;
    const thread = makeThreadDetail({ threadId, sessionStatus: "running" });
    const snapshot = (snapshotSequence: number) =>
      receive({ kind: "snapshot", snapshot: { thread, snapshotSequence } });
    const tool = (sequence: number) => {
      const base = makeThreadSessionSetEvent({ threadId, sequence, sessionStatus: "running" });
      receive({
        kind: "event",
        event: {
          ...base,
          type: "thread.activity-appended",
          payload: {
            threadId,
            activity: {
              id: EventId.make("tool-" + sequence),
              createdAt: base.occurredAt,
              kind: "tool.completed",
              turnId: TurnId.make("turn-1"),
              tone: "tool",
              summary: "Completed",
              payload: {},
            },
          },
        },
      });
    };
    const activityIds = () =>
      Object.keys(
        useStore.getState().environmentStateById[environmentId]?.activityByThreadId[threadId] ?? {},
      );
    try {
      snapshot(1);
      for (const seq of [2, 3, 4, 5]) tool(seq);
      await vi.advanceTimersByTimeAsync(16);
      expect(activityIds()).toEqual([]);
      // The replacement is authoritative through 3. The late duplicate
      // and the original timer must both respect the new watermark of 5.
      snapshot(3);
      expect(activityIds()).toEqual(["tool-4", "tool-5"]);
      tool(3);
      snapshot(4);
      await vi.advanceTimersByTimeAsync(64);
      expect(activityIds()).toEqual(["tool-4", "tool-5"]);
    } finally {
      release();
      stop();
    }
  });

  it("does not start the primary connection until the known environment has an id", async () => {
    mockGetPrimaryKnownEnvironment.mockReturnValue({
      id: "env-1",
      label: "Primary environment",
      source: "window-origin",
      target: {
        httpBaseUrl: "http://127.0.0.1:3000/",
        wsBaseUrl: "ws://127.0.0.1:3000/",
      },
    });
    const {
      listEnvironmentConnections,
      resetEnvironmentServiceForTests,
      startEnvironmentConnectionService,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());

    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    expect(listEnvironmentConnections()).toEqual([]);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps non-idle thread detail subscriptions attached until the thread becomes idle", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-active");

    const connectionInput = mockCreateEnvironmentConnection.mock.calls[0]?.[0];
    expect(connectionInput).toBeDefined();

    connectionInput.syncShellSnapshot(
      makeThreadShellSnapshot({
        threadId,
        sessionStatus: "ready",
        hasPendingApprovals: true,
      }),
      environmentId,
    );

    const release = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    connectionInput.applyShellEvent(
      {
        kind: "thread-upserted",
        sequence: 2,
        thread: makeThreadShellSnapshot({
          threadId,
          sessionStatus: "idle",
        }).threads[0]!,
      },
      environmentId,
    );

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("evicts quiet ready thread subscriptions once idle while keeping live background work sticky", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-ready-background");

    const connectionInput = mockCreateEnvironmentConnection.mock.calls[0]?.[0];
    expect(connectionInput).toBeDefined();

    // A "ready" session with active liveWork must remain subscribed after blur.
    connectionInput.syncShellSnapshot(
      makeThreadShellSnapshot({
        threadId,
        sessionStatus: "ready",
        subagentRuntimeId: "runtime-1",
        liveWork: { runtimeId: "runtime-1", taskCount: 0, agentCount: 1 },
      }),
      environmentId,
    );

    const release = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    // Once background liveWork finishes on the quiet "ready" session, the
    // subscription must evict after the 15-minute idle window so backend
    // Codex reaping can reclaim the idle process.
    connectionInput.applyShellEvent(
      {
        kind: "thread-upserted",
        sequence: 2,
        thread: makeThreadShellSnapshot({
          threadId,
          sessionStatus: "ready",
          subagentRuntimeId: "runtime-1",
          liveWork: { runtimeId: "runtime-1", taskCount: 0, agentCount: 0 },
        }).threads[0]!,
      },
      environmentId,
    );

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps quiet ready thread subscriptions sticky when native agent liveness is unconfirmed or truncated", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const unconfirmedThreadId = ThreadId.make("thread-ready-unconfirmed-agent");
    const truncatedThreadId = ThreadId.make("thread-ready-truncated-agents");

    const connectionInput = mockCreateEnvironmentConnection.mock.calls[0]?.[0];
    expect(connectionInput).toBeDefined();

    connectionInput.syncShellSnapshot(
      {
        ...makeThreadShellSnapshot({
          threadId: unconfirmedThreadId,
          sessionStatus: "ready",
          subagentRuntimeId: "runtime-1",
          liveWork: {
            runtimeId: "runtime-1",
            taskCount: 0,
            agentCount: 0,
            unconfirmedAgentIds: ["agent-unknown-1"],
          },
        }),
        threads: [
          makeThreadShellSnapshot({
            threadId: unconfirmedThreadId,
            sessionStatus: "ready",
            subagentRuntimeId: "runtime-1",
            liveWork: {
              runtimeId: "runtime-1",
              taskCount: 0,
              agentCount: 0,
              unconfirmedAgentIds: ["agent-unknown-1"],
            },
          }).threads[0]!,
          makeThreadShellSnapshot({
            threadId: truncatedThreadId,
            sessionStatus: "ready",
            subagentRuntimeId: "runtime-2",
            liveWork: {
              runtimeId: "runtime-2",
              taskCount: 0,
              agentCount: 0,
              unconfirmedAgentIdsTruncated: true,
            },
          }).threads[0]!,
        ],
      },
      environmentId,
    );

    const releaseUnconfirmed = retainThreadDetailSubscription(environmentId, unconfirmedThreadId);
    const releaseTruncated = retainThreadDetailSubscription(environmentId, truncatedThreadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(2);

    releaseUnconfirmed();
    releaseTruncated();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("reattaches retained thread detail subscriptions after a saved environment reconnect replaces the client", async () => {
    const environmentId = EnvironmentId.make("env-remote");
    const threadId = ThreadId.make("thread-reconnect");
    const record = {
      environmentId,
      label: "Remote env",
      httpBaseUrl: "http://remote.example.test",
      wsBaseUrl: "ws://remote.example.test",
      createdAt: "2026-05-01T00:00:00.000Z",
      lastConnectedAt: "2026-05-01T00:00:00.000Z",
    };
    mockListSavedEnvironmentRecords.mockReturnValue([record]);
    mockGetSavedEnvironmentRecord.mockReturnValue(record);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("bearer-token");

    const {
      disconnectSavedEnvironment,
      listEnvironmentConnections,
      reconnectSavedEnvironment,
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    savedEnvironmentRegistryListener?.({ byId: { [environmentId]: record } }, { byId: {} });
    await vi.waitFor(() => {
      expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(2);
      expect(
        listEnvironmentConnections().some(
          (connection) => connection.environmentId === environmentId,
        ),
      ).toBe(true);
    });

    const release = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(1);

    await disconnectSavedEnvironment(environmentId);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    expect(
      listEnvironmentConnections().some((connection) => connection.environmentId === environmentId),
    ).toBe(false);

    const reconnectPromise = reconnectSavedEnvironment(environmentId);
    await reconnectPromise;
    expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(3);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(2);

    // A replaced connection may deliver an already queued callback. It must
    // not overwrite the fresh owner's snapshot or advance its watermark.
    const { useStore } = await import("../../store");
    const [oldListener, newListener] = mockSubscribeThread.mock.calls.map(
      (call) => call[1] as (item: OrchestrationThreadStreamItem) => void,
    );
    newListener!({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 10,
        thread: makeThreadDetail({ threadId, sessionStatus: "running" }),
      },
    });
    oldListener!({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 20,
        sessionStatus: "ready",
      }),
    });
    await vi.advanceTimersByTimeAsync(64);
    expect(
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId]?.status,
    ).toBe("running");
    newListener!({
      kind: "event",
      event: makeThreadSessionSetEvent({
        threadId,
        sequence: 11,
        sessionStatus: "ready",
      }),
    });
    await vi.advanceTimersByTimeAsync(16);
    expect(
      useStore.getState().environmentStateById[environmentId]?.threadSessionById[threadId]?.status,
    ).toBe("ready");

    release();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps healthy environment streams connected when the browser resumes from the background", async () => {
    let visibilityState: DocumentVisibilityState = "visible";
    const documentTarget = new EventTarget();
    const windowTarget = new EventTarget();
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    });

    const { resetEnvironmentServiceForTests, startEnvironmentConnectionService } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    expect(mockConnectionReconnects).toHaveLength(1);

    visibilityState = "hidden";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

    visibilityState = "visible";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it.each(["transient", "terminal", "waiting", "attempting"] as const)(
    "handles %s stale primary streams when the browser resumes",
    async (failure) => {
      let visibilityState: DocumentVisibilityState = "visible";
      const documentTarget = new EventTarget();
      const windowTarget = new EventTarget();
      vi.stubGlobal("document", {
        addEventListener: documentTarget.addEventListener.bind(documentTarget),
        removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
        get visibilityState() {
          return visibilityState;
        },
      });
      vi.stubGlobal("window", {
        addEventListener: windowTarget.addEventListener.bind(windowTarget),
        removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      });
      mockCreateWsRpcClient.mockReturnValue({
        server: {
          getConfig: vi.fn(async () => ({
            environment: {
              environmentId: EnvironmentId.make("env-remote"),
              label: "Remote env",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            },
          })),
        },
        isHeartbeatFresh: vi.fn(() => false),
        orchestration: {
          subscribeThread: mockSubscribeThread,
        },
      });

      const { resetEnvironmentServiceForTests, startEnvironmentConnectionService } =
        await import("./service");

      const stop = startEnvironmentConnectionService(new QueryClient());
      expect(mockConnectionReconnects).toHaveLength(1);

      const {
        recordWsConnectionTerminalError,
        recordWsRetryScheduled,
        recordWsConnectionAttempt,
        resetWsConnectionStateForTests,
      } = await import("../../rpc/wsConnectionState");
      resetWsConnectionStateForTests();
      if (failure === "terminal") recordWsConnectionTerminalError("Connection admission rejected.");
      if (failure === "waiting")
        recordWsRetryScheduled({
          retryIndex: 9,
          delayMs: 64_000,
          nextRetryAt: new Date(Date.now() + 64_000).toISOString(),
        });
      if (failure === "attempting") recordWsConnectionAttempt("ws://127.0.0.1:3000/ws");

      visibilityState = "hidden";
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      expect(mockConnectionReconnects[0]).not.toHaveBeenCalled();

      visibilityState = "visible";
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      expect(mockConnectionReconnects[0]).toHaveBeenCalledTimes(failure === "transient" ? 1 : 0);

      stop();
      await resetEnvironmentServiceForTests();
      resetWsConnectionStateForTests();
    },
  );

  it("allows a larger idle cache before capacity eviction starts", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");

    for (let index = 0; index < 32; index += 1) {
      const release = retainThreadDetailSubscription(
        environmentId,
        ThreadId.make(`thread-${index + 1}`),
      );
      release();
    }

    expect(mockThreadUnsubscribe).not.toHaveBeenCalled();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("disposes cached thread detail subscriptions when the environment service resets", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-2");

    const release = retainThreadDetailSubscription(environmentId, threadId);
    release();

    await resetEnvironmentServiceForTests();
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);

    stop();
  });

  it("evicts detail slices from the store on idle disposal and rehydrates cleanly on reopen", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore, selectThreadDetailHydratedByRef } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-evict-reopen");
    const ref = { environmentId, threadId };
    const messageId = MessageId.make("msg-evict-reopen");

    const releaseFirst = retainThreadDetailSubscription(environmentId, threadId);
    const firstCallback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    expect(firstCallback).toBeDefined();
    firstCallback?.({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 42,
        thread: {
          ...makeThreadDetail({ threadId, sessionStatus: "ready" }),
          messages: [
            {
              id: messageId,
              role: "assistant",
              text: "Retained history",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: "2026-04-13T00:00:00.000Z",
              updatedAt: "2026-04-13T00:00:00.000Z",
            },
          ],
        },
      },
    });
    expect(selectThreadDetailHydratedByRef(useStore.getState(), ref)).toBe(true);

    // Release and advance past the 3-minute idle eviction TTL.
    releaseFirst();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 100);
    expect(mockThreadUnsubscribe).toHaveBeenCalledTimes(1);
    expect(selectThreadDetailHydratedByRef(useStore.getState(), ref)).toBe(false);
    expect(
      useStore.getState().environmentStateById[environmentId]?.threadShellById[threadId],
    ).toBeDefined();

    // Reopening the thread accepts a fresh snapshot at the same snapshotSequence (42).
    const releaseSecond = retainThreadDetailSubscription(environmentId, threadId);
    expect(mockSubscribeThread).toHaveBeenCalledTimes(2);
    const secondCallback = mockSubscribeThread.mock.calls[1]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    secondCallback?.({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 42,
        thread: {
          ...makeThreadDetail({ threadId, sessionStatus: "ready" }),
          messages: [
            {
              id: messageId,
              role: "assistant",
              text: "Retained history",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: "2026-04-13T00:00:00.000Z",
              updatedAt: "2026-04-13T00:00:00.000Z",
            },
          ],
        },
      },
    });
    expect(selectThreadDetailHydratedByRef(useStore.getState(), ref)).toBe(true);
    expect(
      windowMessageById(
        useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[threadId],
        messageId,
      )?.text,
    ).toBe("Retained history");

    releaseSecond();
    stop();
    await resetEnvironmentServiceForTests();
  });

  it("does not re-seed the sequence watermark when a flushed batch evicts an idle thread past cache capacity", async () => {
    const {
      retainThreadDetailSubscription,
      startEnvironmentConnectionService,
      resetEnvironmentServiceForTests,
    } = await import("./service");
    const { useStore, selectThreadDetailHydratedByRef } = await import("../../store");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const environmentId = EnvironmentId.make("env-1");
    const victimId = ThreadId.make("thread-batch-evict-victim");
    const victimRef = { environmentId, threadId: victimId };
    const messageId = MessageId.make("msg-batch-evict-victim");

    // 1. Open victim while running, hydrate at sequence 10, then release it so it is the
    // oldest unretained subscription (protected from eviction only while running).
    const releaseVictim = retainThreadDetailSubscription(environmentId, victimId);
    const victimFirstCallback = mockSubscribeThread.mock.calls[0]?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    expect(victimFirstCallback).toBeDefined();
    victimFirstCallback?.({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 10,
        thread: {
          ...makeThreadDetail({ threadId: victimId, sessionStatus: "running" }),
          messages: [
            {
              id: messageId,
              role: "assistant",
              text: "Before batch eviction",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: "2026-04-13T00:00:00.000Z",
              updatedAt: "2026-04-13T00:00:00.000Z",
            },
          ],
        },
      },
    });
    releaseVictim();

    // 2. Fill all 32 cache slots with newer retained threads so total subscriptions = 33 > 32.
    const releasePeers: Array<() => void> = [];
    for (let index = 0; index < 32; index += 1) {
      await vi.advanceTimersByTimeAsync(1);
      const peerId = ThreadId.make(`thread-batch-evict-peer-${index}`);
      releasePeers.push(retainThreadDetailSubscription(environmentId, peerId));
      const peerCallback = mockSubscribeThread.mock.calls[index + 1]?.[1] as
        | ((item: OrchestrationThreadStreamItem) => void)
        | undefined;
      peerCallback?.({
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 10,
          thread: makeThreadDetail({ threadId: peerId, sessionStatus: "ready" }),
        },
      });
    }
    expect(selectThreadDetailHydratedByRef(useStore.getState(), victimRef)).toBe(true);

    // 3. Deliver a batched event at sequence 11 that transitions victim to ready, causing
    // flushPendingThreadDetailEvents -> applyRecoveredEventBatch to evict victim immediately.
    const settleEvent: OrchestrationEvent = {
      sequence: 11,
      eventId: EventId.make("evt-victim-ready"),
      aggregateKind: "thread",
      aggregateId: victimId,
      occurredAt: "2026-04-13T00:01:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "thread.session-set",
      payload: {
        threadId: victimId,
        session: {
          threadId: victimId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-04-13T00:01:00.000Z",
        },
      },
    };
    victimFirstCallback?.({ kind: "event", event: settleEvent });
    await vi.advanceTimersByTimeAsync(20);
    expect(selectThreadDetailHydratedByRef(useStore.getState(), victimRef)).toBe(false);

    // 4. Reopen victim before any further server events advance the sequence (snapshotSequence = 11).
    // It must accept the fresh snapshot and hydrate cleanly instead of staying stuck loading.
    const releaseVictimReopen = retainThreadDetailSubscription(environmentId, victimId);
    const victimReopenCallback = mockSubscribeThread.mock.calls.at(-1)?.[1] as
      | ((item: OrchestrationThreadStreamItem) => void)
      | undefined;
    expect(victimReopenCallback).toBeDefined();
    victimReopenCallback?.({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 11,
        thread: {
          ...makeThreadDetail({ threadId: victimId, sessionStatus: "ready" }),
          messages: [
            {
              id: messageId,
              role: "assistant",
              text: "Rehydrated at same sequence",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: "2026-04-13T00:00:00.000Z",
              updatedAt: "2026-04-13T00:01:00.000Z",
            },
          ],
        },
      },
    });
    expect(selectThreadDetailHydratedByRef(useStore.getState(), victimRef)).toBe(true);
    expect(
      windowMessageById(
        useStore.getState().environmentStateById[environmentId]?.messageWindowByThreadId[victimId],
        messageId,
      )?.text,
    ).toBe("Rehydrated at same sequence");

    releaseVictimReopen();
    for (const release of releasePeers) release();
    stop();
    await resetEnvironmentServiceForTests();
  });
});

function makeRuntimeThreadMessageEvent(
  sequence: number,
  payload: Extract<OrchestrationEvent, { type: "thread.message-sent" }>["payload"],
): Extract<OrchestrationEvent, { type: "thread.message-sent" }> {
  return {
    sequence,
    eventId: EventId.make(`event-${sequence}`),
    aggregateKind: "thread",
    aggregateId: payload.threadId,
    occurredAt: payload.updatedAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.message-sent",
    payload,
  };
}

function selectRuntimeThreadMessageEvents(
  events: ReadonlyArray<OrchestrationEvent>,
): Extract<OrchestrationEvent, { type: "thread.message-sent" }>[] {
  return events.filter(
    (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
      event.type === "thread.message-sent",
  );
}

describe("shouldApplyProjectionSnapshot", () => {
  it("accepts the first snapshot for an environment", () => {
    expect(
      environmentService.shouldApplyProjectionSnapshot({
        current: null,
        next: {
          snapshotSequence: 1,
          updatedAt: "2026-04-22T10:00:00.000Z",
        },
      }),
    ).toBe(true);
  });

  it("drops snapshots with an older sequence", () => {
    expect(
      environmentService.shouldApplyProjectionSnapshot({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        next: {
          snapshotSequence: 4,
          updatedAt: "2026-04-22T10:06:00.000Z",
        },
      }),
    ).toBe(false);
  });

  it("drops snapshots with the same sequence and older timestamp", () => {
    expect(
      environmentService.shouldApplyProjectionSnapshot({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        next: {
          snapshotSequence: 5,
          updatedAt: "2026-04-22T10:04:59.000Z",
        },
      }),
    ).toBe(false);
  });

  it("accepts snapshots with the same sequence and a newer timestamp", () => {
    expect(
      environmentService.shouldApplyProjectionSnapshot({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        next: {
          snapshotSequence: 5,
          updatedAt: "2026-04-22T10:05:01.000Z",
        },
      }),
    ).toBe(true);
  });
});

describe("shouldApplyProjectionEvent", () => {
  it("accepts the first event for an environment", () => {
    expect(
      environmentService.shouldApplyProjectionEvent({
        current: null,
        sequence: 1,
      }),
    ).toBe(true);
  });

  it("drops stale or duplicate events", () => {
    expect(
      environmentService.shouldApplyProjectionEvent({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        sequence: 5,
      }),
    ).toBe(false);
    expect(
      environmentService.shouldApplyProjectionEvent({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        sequence: 4,
      }),
    ).toBe(false);
  });

  it("accepts newer events", () => {
    expect(
      environmentService.shouldApplyProjectionEvent({
        current: {
          sequence: 5,
          updatedAt: "2026-04-22T10:05:00.000Z",
        },
        sequence: 6,
      }),
    ).toBe(true);
  });
});

describe("coalesceOrchestrationUiEvents", () => {
  const threadId = ThreadId.make("thread-1");
  const turnId = TurnId.make("turn-1");
  const messageId = MessageId.make("assistant-1");

  it("coalesces adjacent streaming deltas for the same message", () => {
    const coalesced = environmentService.coalesceOrchestrationUiEvents([
      makeRuntimeThreadMessageEvent(1, {
        threadId,
        messageId,
        role: "assistant",
        text: "That makes ",
        turnId,
        streaming: true,
        createdAt: "2026-05-27T00:00:01.000Z",
        updatedAt: "2026-05-27T00:00:01.000Z",
      }),
      makeRuntimeThreadMessageEvent(2, {
        threadId,
        messageId,
        role: "assistant",
        text: "sense",
        turnId,
        streaming: true,
        createdAt: "2026-05-27T00:00:02.000Z",
        updatedAt: "2026-05-27T00:00:02.000Z",
      }),
    ]);

    const messages = selectRuntimeThreadMessageEvents(coalesced);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.payload.text).toBe("That makes sense");
    expect(messages[0]?.payload.streaming).toBe(true);
    expect(messages[0]?.payload.createdAt).toBe("2026-05-27T00:00:01.000Z");
    expect(messages[0]?.payload.updatedAt).toBe("2026-05-27T00:00:02.000Z");
  });

  it("keeps assistant completion separate from streamed text", () => {
    const coalesced = environmentService.coalesceOrchestrationUiEvents([
      makeRuntimeThreadMessageEvent(1, {
        threadId,
        messageId,
        role: "assistant",
        text: "That makes sense",
        turnId,
        streaming: true,
        createdAt: "2026-05-27T00:00:01.000Z",
        updatedAt: "2026-05-27T00:00:01.000Z",
      }),
      makeRuntimeThreadMessageEvent(2, {
        threadId,
        messageId,
        role: "assistant",
        text: "",
        turnId,
        streaming: false,
        createdAt: "2026-05-27T00:00:02.000Z",
        updatedAt: "2026-05-27T00:00:02.000Z",
      }),
    ]);

    const messages = selectRuntimeThreadMessageEvents(coalesced);
    expect(messages.map((event) => event.payload.streaming)).toEqual([true, false]);
    expect(messages.map((event) => event.payload.text)).toEqual(["That makes sense", ""]);
  });
});
