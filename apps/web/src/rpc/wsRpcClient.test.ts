import { CommandId, ThreadGroupId, ORCHESTRATION_WS_METHODS, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vitest";

vi.mock("./wsTransport", () => ({
  WsTransport: class WsTransport {
    dispose = vi.fn(async () => undefined);
    reconnect = vi.fn(async () => undefined);
    resetReconnectBackoff = vi.fn();
    request = vi.fn();
    subscribe = vi.fn(() => () => undefined);
  },
}));

import { createWsRpcClient } from "./wsRpcClient";
import type { WsRpcProtocolClient } from "./protocol";
import { type WsTransport } from "./wsTransport";

describe("wsRpcClient", () => {
  it("delegates manual Retry backoff reset to the owning transport", async () => {
    const resetReconnectBackoff = vi.fn();
    const reconnect = vi.fn(async () => undefined);
    const transport = { resetReconnectBackoff, reconnect } as unknown as WsTransport;
    const client = createWsRpcClient(transport);
    await client.reconnect();
    expect(resetReconnectBackoff).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(resetReconnectBackoff.mock.invocationCallOrder[0]).toBeLessThan(
      reconnect.mock.invocationCallOrder[0]!,
    );
  });
  it("opts nullable-aware clients into every chat catalog and detail read", async () => {
    const emptyCatalog = {
      snapshotSequence: 0,
      projects: [],
      threads: [],
      updatedAt: "2026-10-03T04:00:00.000Z",
    };
    const archived = vi.fn(() => Effect.succeed(emptyCatalog));
    const deleted = vi.fn(() => Effect.succeed(emptyCatalog));
    const shell = vi.fn(() => Stream.empty);
    const thread = vi.fn(() => Stream.empty);
    const protocol = {
      [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: archived,
      [ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot]: deleted,
      [ORCHESTRATION_WS_METHODS.subscribeShell]: shell,
      [ORCHESTRATION_WS_METHODS.subscribeThread]: thread,
    } as unknown as WsRpcProtocolClient;
    const transport = {
      dispose: vi.fn(async () => undefined),
      reconnect: vi.fn(async () => undefined),
      request: vi.fn(
        async (execute: (client: WsRpcProtocolClient) => Effect.Effect<unknown, Error>) =>
          Effect.runPromise(execute(protocol)),
      ) as unknown as WsTransport["request"],
      subscribe: vi.fn((execute: (client: WsRpcProtocolClient) => unknown) => {
        execute(protocol);
        return () => undefined;
      }) as unknown as WsTransport["subscribe"],
    } satisfies Pick<WsTransport, "dispose" | "reconnect" | "request" | "subscribe">;
    const client = createWsRpcClient(transport as unknown as WsTransport);
    await client.orchestration.getArchivedShellSnapshot();
    await client.orchestration.getDeletedShellSnapshot();
    client.orchestration.subscribeShell(() => undefined);
    client.orchestration.subscribeThread(
      { threadId: ThreadId.make("standalone-chat") },
      () => undefined,
    );
    expect(archived).toHaveBeenCalledWith({ includeStandaloneChats: true });
    expect(deleted).toHaveBeenCalledWith({ includeStandaloneChats: true });
    expect(shell).toHaveBeenCalledWith({ includeStandaloneChats: true });
    expect(thread).toHaveBeenCalledWith({
      threadId: "standalone-chat",
      includeStandaloneChats: true,
    });
  });

  it("keeps reviewed group actions on guarded RPCs and never replays a lost acknowledgement", async () => {
    const groupId = ThreadGroupId.make("group");
    const commandId = CommandId.make("deletion");
    const threadId = ThreadId.make("member");
    const expectedMembership = {
      groupId,
      ownerThreadId: ThreadId.make("parent"),
      title: "Team",
      threadIds: [threadId],
      groupIds: [groupId],
      runningCount: 0,
      archivedCount: 0,
    };
    const trash = { type: "thread.group.delete", groupId, commandId, expectedMembership } as const;
    const undo = {
      type: "thread.group.restore",
      groupId,
      commandId: CommandId.make("undo"),
      expectedDeletionId: commandId,
    } as const;
    const purge = {
      type: "thread.group.purge",
      groupId,
      commandId: CommandId.make("purge"),
      expectedDeletionId: commandId,
    } as const;
    const member = { threadId, expectedDeletionId: commandId };
    const interrupted = new Error("All fibers interrupted without error");
    const reviewed = vi.fn(() => Effect.fail(interrupted));
    const remove = vi.fn(() => Effect.fail(interrupted));
    const ordinary = vi.fn(() => Effect.fail(interrupted));
    const protocol = {
      [ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand]: reviewed,
      [ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace]: remove,
      [ORCHESTRATION_WS_METHODS.dispatchCommand]: ordinary,
    } as unknown as WsRpcProtocolClient;
    const { orchestration } = createWsRpcClient({
      request: (execute: (client: WsRpcProtocolClient) => Effect.Effect<unknown, Error>) =>
        Effect.runPromise(execute(protocol)),
    } as unknown as WsTransport);
    for (const command of [trash, undo, purge])
      await expect(orchestration.dispatchCommand(command)).rejects.toThrow(interrupted.message);
    await expect(orchestration.hardDeleteThread(member)).rejects.toThrow(interrupted.message);
    expect(reviewed.mock.calls).toEqual([[trash], [undo]]);
    expect(remove).toHaveBeenCalledExactlyOnceWith(member);
    expect(ordinary).toHaveBeenCalledExactlyOnceWith(purge);
  });

  it("requires workspace retention for individual and group purges, even on old hosts", async () => {
    const threadId = ThreadId.make("standalone");
    const legacyPurge = vi.fn(() => Effect.succeed({ deleted: true }));
    const keepFiles = vi.fn(() => Effect.fail(new Error("Unsupported method")));
    const protocol = {
      [ORCHESTRATION_WS_METHODS.hardDeleteThread]: legacyPurge,
      [ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread]: legacyPurge,
      [ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace]: keepFiles,
    } as unknown as WsRpcProtocolClient;
    const { orchestration } = createWsRpcClient({
      request: (execute: (client: WsRpcProtocolClient) => Effect.Effect<unknown, Error>) =>
        Effect.runPromise(execute(protocol)),
    } as unknown as WsTransport);
    const individual = { threadId, expectedDeletedAt: "2026-10-01T00:00:00.000Z" };
    const group = { threadId, expectedDeletionId: CommandId.make("review") };
    for (const input of [individual, group]) {
      await expect(orchestration.hardDeleteThread(input)).rejects.toThrow("Unsupported method");
    }
    expect(keepFiles.mock.calls).toEqual([[{ ...individual, expectedDeletionId: null }], [group]]);
    expect(legacyPurge).not.toHaveBeenCalled();
  });

  it("retries an interrupted durable command with the same command id", async () => {
    const rpcMethod = vi.fn(() => Effect.succeed({ sequence: 99 }));
    let requestAttempt = 0;
    const requestMock = vi.fn(
      async <TSuccess>(
        execute: (client: WsRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
      ) => {
        const result = await Effect.runPromise(
          execute({
            [ORCHESTRATION_WS_METHODS.dispatchCommand]: rpcMethod,
          } as unknown as WsRpcProtocolClient),
        );
        requestAttempt += 1;
        if (requestAttempt === 1) {
          // The server result exists, but reconnect closes the old request
          // scope before that result reaches the renderer.
          throw new Error("All fibers interrupted without error");
        }
        return result;
      },
    );
    const transport = {
      dispose: vi.fn(async () => undefined),
      reconnect: vi.fn(async () => undefined),
      request: requestMock as unknown as WsTransport["request"],
      subscribe: vi.fn(() => () => undefined),
    } satisfies Pick<WsTransport, "dispose" | "reconnect" | "request" | "subscribe">;
    const command = {
      type: "thread.turn.steer" as const,
      commandId: "command-steer-1" as never,
      threadId: "thread-1" as never,
      message: {
        messageId: "message-1" as never,
        role: "user" as const,
        text: "steer once",
        attachments: [],
      },
      createdAt: "2026-07-11T07:32:35.000Z" as never,
    };

    const client = createWsRpcClient(transport as unknown as WsTransport);
    vi.useFakeTimers();
    try {
      const dispatchPromise = client.orchestration.dispatchCommand(command);
      await vi.advanceTimersByTimeAsync(250);
      await expect(dispatchPromise).resolves.toEqual({ sequence: 99 });
    } finally {
      vi.useRealTimers();
    }

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(rpcMethod).toHaveBeenCalledTimes(2);
    expect(rpcMethod).toHaveBeenNthCalledWith(1, command);
    expect(rpcMethod).toHaveBeenNthCalledWith(2, command);
  });

  it("routes provider journal repair requests through the orchestration RPC method", async () => {
    const rpcMethod = vi.fn(() =>
      Effect.succeed({
        status: "source-not-found" as const,
        threadId: "thread-1" as never,
        messageId: "assistant:item-1" as never,
      }),
    );
    const requestMock = vi.fn(
      async <TSuccess>(
        execute: (client: WsRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
      ) =>
        Effect.runPromise(
          execute({
            [ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal]: rpcMethod,
          } as unknown as WsRpcProtocolClient),
        ),
    );
    const transport = {
      dispose: vi.fn(async () => undefined),
      reconnect: vi.fn(async () => undefined),
      request: requestMock as unknown as WsTransport["request"],
      subscribe: vi.fn(() => () => undefined),
    } satisfies Pick<WsTransport, "dispose" | "reconnect" | "request" | "subscribe">;

    const client = createWsRpcClient(transport as unknown as WsTransport);
    await client.orchestration.repairAssistantMessageFromProviderJournal({
      threadId: "thread-1" as never,
      messageId: "assistant:item-1" as never,
    });

    expect(requestMock).toHaveBeenCalledOnce();
    expect(rpcMethod).toHaveBeenCalledWith({
      threadId: "thread-1",
      messageId: "assistant:item-1",
    });
  });

  it("routes thread assistant repair requests through the orchestration RPC method", async () => {
    const rpcMethod = vi.fn(() =>
      Effect.succeed({
        threadId: "thread-1" as never,
        sourcePolicy: "local-then-upstream" as const,
        counts: {
          totalMessages: 0,
          eligibleMessages: 0,
          localAttempts: 0,
          upstreamAttempts: 0,
          repaired: 0,
          unchanged: 0,
          notEligible: 0,
          sourceNotFound: 0,
          ambiguousSource: 0,
          diverged: 0,
          upstreamUnavailable: 0,
          failed: 0,
        },
        results: [],
      }),
    );
    const requestMock = vi.fn(
      async <TSuccess>(
        execute: (client: WsRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
      ) =>
        Effect.runPromise(
          execute({
            [ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages]: rpcMethod,
          } as unknown as WsRpcProtocolClient),
        ),
    );
    const transport = {
      dispose: vi.fn(async () => undefined),
      reconnect: vi.fn(async () => undefined),
      request: requestMock as unknown as WsTransport["request"],
      subscribe: vi.fn(() => () => undefined),
    } satisfies Pick<WsTransport, "dispose" | "reconnect" | "request" | "subscribe">;

    const client = createWsRpcClient(transport as unknown as WsTransport);
    await client.orchestration.repairThreadAssistantMessages({
      threadId: "thread-1" as never,
      sourcePolicy: "local-then-upstream",
    });

    expect(requestMock).toHaveBeenCalledOnce();
    expect(rpcMethod).toHaveBeenCalledWith({
      threadId: "thread-1",
      sourcePolicy: "local-then-upstream",
    });
  });
});
