import { EnvironmentId, ProjectId, ProviderDriverKind, ThreadId } from "@cafecode/contracts";
import { describe, expect, it, vi } from "vitest";

import type { Project, SidebarThreadSummary } from "../types";
import { canMoveThread, threadMoveCandidates } from "./threadMove";
import { openThreadMoveDialog, useThreadMoveDialogStore } from "../threadMoveDialogStore";

const environmentId = EnvironmentId.make("local");
const source: SidebarThreadSummary = {
  environmentId,
  id: ThreadId.make("chat"),
  projectId: null,
  title: "Chat",
  interactionMode: "default",
  session: null,
  createdAt: "2026-11-14T00:00:00Z",
  archivedAt: null,
  latestTurn: null,
  branch: null,
  worktreePath: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};
const session: NonNullable<SidebarThreadSummary["session"]> = {
  provider: ProviderDriverKind.make("codex"),
  status: "ready",
  orchestrationStatus: "ready",
  createdAt: source.createdAt,
  updatedAt: source.createdAt,
  subagentRuntimeId: "runtime",
};
function project(id: string, name: string, owner = environmentId): Project {
  return {
    id: ProjectId.make(id),
    environmentId: owner,
    name,
    cwd: `/fixture/${id}`,
    defaultModelSelection: null,
    scripts: [],
  };
}

describe("chat project moves", () => {
  it("admits saved unarchived chats with or without an initialized provider, project, or active work", () => {
    expect(canMoveThread(source)).toBe(true);
    expect(canMoveThread({ ...source, session })).toBe(true);
    expect(canMoveThread({ ...source, projectId: ProjectId.make("old") })).toBe(true);
    expect(canMoveThread(undefined)).toBe(false);
  });

  it("refuses an archived source", () => {
    expect(canMoveThread({ ...source, archivedAt: source.createdAt })).toBe(false);
  });

  it("offers only other projects in the exact owning environment in stable name order", () => {
    const alpha = project("a", "Alpha"),
      beta = project("b", "Beta");
    const foreign = project("a", "Foreign", EnvironmentId.make("remote"));
    expect(threadMoveCandidates([beta, foreign, alpha], source)).toEqual([alpha, beta]);
    expect(
      threadMoveCandidates([beta, foreign, alpha], { ...source, projectId: alpha.id }),
    ).toEqual([beta]);
  });

  it("does not let an old chooser acknowledgement close its replacement", () => {
    const ref = { environmentId, threadId: source.id };
    openThreadMoveDialog(ref);
    const previous = useThreadMoveDialogStore.getState().target!;
    openThreadMoveDialog(ref);
    const current = useThreadMoveDialogStore.getState().target!;
    expect(previous.id).not.toBe(current.id);
    useThreadMoveDialogStore.getState().close(previous);
    expect(useThreadMoveDialogStore.getState().target).toBe(current);
    useThreadMoveDialogStore.getState().close(current);
    expect(useThreadMoveDialogStore.getState().target).toBeNull();
  });

  it("opens a chooser when crypto.randomUUID is unavailable in a non-secure HTTP context", () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    });
    try {
      const ref = { environmentId, threadId: source.id };
      openThreadMoveDialog(ref);
      const first = useThreadMoveDialogStore.getState().target!;
      openThreadMoveDialog(ref);
      const second = useThreadMoveDialogStore.getState().target!;
      expect(first.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(second.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(first.id).not.toBe(second.id);
      useThreadMoveDialogStore.getState().close(second);
      expect(useThreadMoveDialogStore.getState().target).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
