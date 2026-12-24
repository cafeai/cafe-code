import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { CafeMcpDependencies } from "./CafeMcpServer.ts";

// Shared, read-only Cafe catalog fixture. All mutations and native queries are forbidden.
export const threadId = ThreadId.make("http-launch-chat");
export const otherThreadId = ThreadId.make("http-other-chat");
export const instanceId = ProviderInstanceId.make("codex_http");
export const now = "2026-10-31T00:00:00.000Z";

export function shell(id: ThreadId): OrchestrationThreadShell {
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

export const dependencies = {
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
