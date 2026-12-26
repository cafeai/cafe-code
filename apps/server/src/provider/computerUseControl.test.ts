import { randomUUID } from "node:crypto";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ComputerUseOperation,
  type ComputerUseReport,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { computerUseDenied, controlComputerUse } from "./computerUseControl.ts";

const instanceId = ProviderInstanceId.make("codex_work");
const threadId = ThreadId.make("computer-use-chat");
const runtimeId = randomUUID();
const input: ComputerUseOperation = {
  action: "clear",
  instanceId,
  threadId,
  runtimeId,
  revision: randomUUID(),
};
const report: ComputerUseReport = {
  platform: "macos",
  state: "idle",
  canClear: false,
  revision: randomUUID(),
};
const now = "2026-08-12T12:00:00.000Z";
const session = {
  threadId,
  providerName: "codex",
  providerInstanceId: instanceId,
  status: "ready",
  runtimeMode: "full-access",
  subagentRuntimeId: runtimeId,
  activeTurnId: null,
  lastError: null,
  updatedAt: now,
} as const;
const shell: OrchestrationThreadShell = {
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Computer Use",
  modelSelection: { instanceId, model: "gpt-5.6-sol" },
  runtimeMode: "full-access",
  interactionMode: "auto",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  session,
  latestUserMessageAt: now,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};

describe("Computer Use owner controls", () => {
  it("denies an insecure or revoked connection before looking up the thread", async () => {
    const denied = computerUseDenied();
    const result = await Effect.runPromise(
      Effect.flip(
        controlComputerUse(input, {
          owner: Effect.fail(denied),
          getThread: () => {
            throw new Error("unexpected lookup");
          },
          run: () => {
            throw new Error("unexpected action");
          },
        }),
      ),
    );
    expect(result).toBe(denied);
  });

  it("cannot release another account, runtime, session or archived chat", async () => {
    const other = ProviderInstanceId.make("codex_other");
    const changes: Partial<OrchestrationThreadShell>[] = [
      { archivedAt: now },
      { deletedAt: now },
      { session: null },
      { modelSelection: { ...shell.modelSelection, instanceId: other } },
      { session: { ...session, providerInstanceId: other } },
      { session: { ...session, providerName: "claudeAgent" } },
      { session: { ...session, subagentRuntimeId: randomUUID() } },
      { session: { ...session, threadId: ThreadId.make("other") } },
      { session: { ...session, status: "stopped" } },
      { session: { ...session, runtimeMode: "approval-required" } },
    ];
    for (const change of changes) {
      const result = await Effect.runPromise(
        controlComputerUse(input, {
          owner: Effect.void,
          getThread: () => Effect.succeed(Option.some({ ...shell, ...change })),
          run: () => {
            throw new Error("unexpected action");
          },
        }),
      );
      expect(result).toEqual({ report: null });
    }
  });

  it("sends the exact revision once and drops the reply if the session changed in flight", async () => {
    for (const replaced of [false, true]) {
      let current = shell;
      const calls: ComputerUseOperation[] = [];
      const result = await Effect.runPromise(
        controlComputerUse(input, {
          owner: Effect.void,
          getThread: () => Effect.succeed(Option.some(current)),
          run: (operation) =>
            Effect.sync(() => {
              calls.push(operation);
              if (replaced)
                current = { ...shell, session: { ...session, subagentRuntimeId: randomUUID() } };
              return { report };
            }),
        }),
      );
      expect(calls).toEqual([input]);
      expect(result).toEqual({ report: replaced ? null : report });
    }
  });
});
