import { scopeProjectRef } from "@cafecode/client-runtime";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@cafecode/contracts";

interface ThreadContextLike {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  branch: string | null;
  worktreePath: string | null;
}

interface NewThreadHandler {
  (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
    },
  ): Promise<void>;
}

type NewThreadOptions = NonNullable<Parameters<NewThreadHandler>[1]>;

export interface ChatThreadActionContext {
  readonly activeDraftThread: ThreadContextLike | null;
  readonly activeThread: ThreadContextLike | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
}

export function resolveThreadActionProjectRef(
  context: ChatThreadActionContext,
): ScopedProjectRef | null {
  if (context.activeThread?.projectId) {
    return scopeProjectRef(context.activeThread.environmentId, context.activeThread.projectId);
  }
  if (context.activeDraftThread?.projectId) {
    return scopeProjectRef(
      context.activeDraftThread.environmentId,
      context.activeDraftThread.projectId,
    );
  }
  return context.defaultProjectRef;
}

function resolveMatchingContextSource(
  context: ChatThreadActionContext,
  projectRef: ScopedProjectRef,
): ThreadContextLike | null {
  const source = context.activeThread ?? context.activeDraftThread;
  if (
    !source ||
    source.environmentId !== projectRef.environmentId ||
    source.projectId !== projectRef.projectId
  ) {
    return null;
  }
  return source;
}

function buildContextualThreadOptions(
  context: ChatThreadActionContext,
  projectRef: ScopedProjectRef,
): NewThreadOptions {
  const source = resolveMatchingContextSource(context, projectRef);
  // Always return explicit nulls when no matching source exists so handleNewThread
  // clears any stale cross-project branch/worktree on an existing project draft.
  return {
    branch: source?.branch ?? null,
    worktreePath: source?.worktreePath ?? null,
  };
}

export async function startNewThreadInProjectFromContext(
  context: ChatThreadActionContext,
  projectRef: ScopedProjectRef,
): Promise<void> {
  await context.handleNewThread(projectRef, buildContextualThreadOptions(context, projectRef));
}

export async function startNewThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const projectRef = resolveThreadActionProjectRef(context);
  if (!projectRef) {
    return false;
  }

  await startNewThreadInProjectFromContext(context, projectRef);
  return true;
}

export async function startNewLocalThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const projectRef = resolveThreadActionProjectRef(context);
  if (!projectRef) {
    return false;
  }

  await context.handleNewThread(projectRef);
  return true;
}
