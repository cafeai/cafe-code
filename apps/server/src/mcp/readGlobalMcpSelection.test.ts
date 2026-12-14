import {
  GlobalMcpServerId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderSession,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect, it } from "vitest";
import { readGlobalMcpSelection } from "./readGlobalMcpSelection.ts";

const at = "2026-11-01T00:00:00.000Z";
const target = {
  threadId: ThreadId.make("thread-1"),
  instanceId: ProviderInstanceId.make("codex"),
  runtimeId: "00da3e48-58d5-4c6c-b704-2f631f8e4a21",
};
const session: ProviderSession = {
  threadId: target.threadId,
  provider: ProviderDriverKind.make("codex"),
  providerInstanceId: target.instanceId,
  subagentRuntimeId: target.runtimeId,
  status: "ready",
  runtimeMode: "full-access",
  createdAt: at,
  updatedAt: at,
  globalMcpSelection: [{ id: GlobalMcpServerId.make("srv_a"), updatedAt: at }],
};

it("reads one thread and treats provider inventory outages as unknown", async () => {
  const listSessions = () => Effect.die(new Error("unexpected inventory read"));
  const direct = await Effect.runPromise(
    readGlobalMcpSelection(
      {
        listSessions,
        getSession: (threadId) =>
          Effect.succeed(threadId === target.threadId ? Option.some(session) : Option.none()),
      },
      target,
    ),
  );
  expect(direct).toEqual(session.globalMcpSelection);
  const missing = await Effect.runPromise(
    readGlobalMcpSelection(
      {
        listSessions: () => Effect.succeed([session]),
        getSession: () => Effect.die(new Error("daemon unavailable")),
      },
      target,
    ),
  );
  expect(missing).toBeUndefined();
});
it("distinguishes confirmed empty supply from ambiguous, foreign or retired sessions", async () => {
  const read = (rows: ProviderSession[]) =>
    Effect.runPromise(readGlobalMcpSelection({ listSessions: () => Effect.succeed(rows) }, target));
  expect(await read([{ ...session, globalMcpSelection: [] }])).toEqual([]);
  expect(await read([session, session])).toBeUndefined();
  for (const change of [
    { status: "closed" as const },
    { providerInstanceId: ProviderInstanceId.make("other") },
    { threadId: ThreadId.make("other") },
    { subagentRuntimeId: "00da3e48-58d5-4c6c-b704-2f631f8e4a22" },
    { globalMcpSelection: undefined },
  ]) {
    expect(await read([{ ...session, ...change }])).toBeUndefined();
  }
});
