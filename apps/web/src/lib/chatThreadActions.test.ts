import { scopeProjectRef } from "@cafecode/client-runtime";
import { EnvironmentId, ProjectId, ThreadId } from "@cafecode/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  startNewThreadFromContext,
  startNewThreadInProjectFromContext,
  type ChatThreadActionContext,
} from "./chatThreadActions";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");

describe("startNewThreadInProjectFromContext", () => {
  beforeEach(() => {
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState());
  });

  it("clears branch and worktree when starting a new chat in a different project on the same environment", async () => {
    const handleNewThread = vi.fn<ChatThreadActionContext["handleNewThread"]>(async () => {});
    const targetRef = scopeProjectRef(ENV_LOCAL, PROJECT_B);

    await startNewThreadInProjectFromContext(
      {
        activeThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "feat/project-a",
          worktreePath: "/tmp/worktrees/project-a",
        },
        activeDraftThread: null,
        defaultProjectRef: scopeProjectRef(ENV_LOCAL, PROJECT_A),
        handleNewThread,
      },
      targetRef,
    );

    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(targetRef, {
      branch: null,
      worktreePath: null,
    });
  });

  it("clears branch and worktree when the target shares a projectId on another environment", async () => {
    const handleNewThread = vi.fn<ChatThreadActionContext["handleNewThread"]>(async () => {});
    const targetRef = scopeProjectRef(ENV_REMOTE, PROJECT_A);

    await startNewThreadInProjectFromContext(
      {
        activeThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "feat/local-a",
          worktreePath: "/tmp/worktrees/local-a",
        },
        activeDraftThread: null,
        defaultProjectRef: scopeProjectRef(ENV_LOCAL, PROJECT_A),
        handleNewThread,
      },
      targetRef,
    );

    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(targetRef, {
      branch: null,
      worktreePath: null,
    });
  });

  it("carries over branch and worktree when starting a new chat in the same project on the same environment", async () => {
    const handleNewThread = vi.fn<ChatThreadActionContext["handleNewThread"]>(async () => {});
    const targetRef = scopeProjectRef(ENV_LOCAL, PROJECT_A);

    await startNewThreadInProjectFromContext(
      {
        activeThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "feat/same-project",
          worktreePath: "/tmp/worktrees/same-project",
        },
        activeDraftThread: null,
        defaultProjectRef: targetRef,
        handleNewThread,
      },
      targetRef,
    );

    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(targetRef, {
      branch: "feat/same-project",
      worktreePath: "/tmp/worktrees/same-project",
    });

    handleNewThread.mockClear();

    await startNewThreadFromContext({
      activeThread: undefined,
      activeDraftThread: {
        environmentId: ENV_LOCAL,
        projectId: PROJECT_A,
        branch: "feat/same-draft",
        worktreePath: "/tmp/worktrees/same-draft",
      },
      defaultProjectRef: scopeProjectRef(ENV_LOCAL, PROJECT_B),
      handleNewThread,
    });

    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(targetRef, {
      branch: "feat/same-draft",
      worktreePath: "/tmp/worktrees/same-draft",
    });
  });

  it("does not fill a missing active-chat worktree from an unrelated draft", async () => {
    const handleNewThread = vi.fn<ChatThreadActionContext["handleNewThread"]>(async () => {});
    const targetRef = scopeProjectRef(ENV_LOCAL, PROJECT_A);

    await startNewThreadInProjectFromContext(
      {
        activeThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "main",
          worktreePath: null,
        },
        activeDraftThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "feat/unrelated-draft",
          worktreePath: "/tmp/worktrees/unrelated-draft",
        },
        defaultProjectRef: targetRef,
        handleNewThread,
      },
      targetRef,
    );

    expect(handleNewThread).toHaveBeenCalledExactlyOnceWith(targetRef, {
      branch: "main",
      worktreePath: null,
    });
  });

  it("passes explicit nulls so an existing project B draft clears a stale worktree from project A", async () => {
    const projectBRef = scopeProjectRef(ENV_LOCAL, PROJECT_B);
    const existingDraftId = DraftId.make("draft-project-b");
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId("logical:project-b", projectBRef, existingDraftId, {
        threadId: ThreadId.make("thread-project-b"),
        branch: "feat/project-a",
        worktreePath: "/tmp/worktrees/project-a",
      });

    await startNewThreadInProjectFromContext(
      {
        activeThread: {
          environmentId: ENV_LOCAL,
          projectId: PROJECT_A,
          branch: "feat/project-a",
          worktreePath: "/tmp/worktrees/project-a",
        },
        activeDraftThread: null,
        defaultProjectRef: scopeProjectRef(ENV_LOCAL, PROJECT_A),
        handleNewThread: applyOptionsToExistingDraft,
      },
      projectBRef,
    );

    const updatedDraft = useComposerDraftStore.getState().getDraftSession(existingDraftId);
    expect(updatedDraft?.branch).toBeNull();
    expect(updatedDraft?.worktreePath).toBeNull();
  });
});

const applyOptionsToExistingDraft: ChatThreadActionContext["handleNewThread"] = async (
  projectRef,
  options,
) => {
  const store = useComposerDraftStore.getState();
  const existing = store.getDraftSessionByProjectRef(projectRef);
  if (!existing) return;
  const hasBranchOption = options?.branch !== undefined;
  const hasWorktreePathOption = options?.worktreePath !== undefined;
  if (hasBranchOption || hasWorktreePathOption) {
    store.setDraftThreadContext(existing.draftId, {
      ...(hasBranchOption ? { branch: options?.branch ?? null } : {}),
      ...(hasWorktreePathOption ? { worktreePath: options?.worktreePath ?? null } : {}),
    });
  }
};
