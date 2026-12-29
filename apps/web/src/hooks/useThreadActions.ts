import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cafecode/client-runtime";
import {
  type CommandId,
  type IsoDateTime,
  type ThreadGroupDeletionPreview,
  type ClientOrchestrationCommand,
  type ScopedThreadRef,
  ThreadId,
  type ThreadGroupId,
  type ThreadOriginClassification,
} from "@cafecode/contracts";
import { isCodexHistoryRecoveryRequiredError } from "@cafecode/shared/codexHistorySafety";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useLayoutEffect, useRef } from "react";

import { chatIsWorking } from "../lib/threadWork";
import { getFallbackThreadIdAfterDelete } from "../components/Sidebar.logic";
import { useComposerDraftStore } from "../composerDraftStore";
import { retireComposerOutbox } from "../composerOutbox";
import { useDeskStore } from "../deskStore";
import { useNewThreadHandler } from "./useHandleNewThread";
import { ensureEnvironmentApi, readEnvironmentApi } from "../environmentApi";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { refreshDeletedThreadsForEnvironment } from "../lib/deletedThreadsState";
import { newCommandId, newThreadId } from "../lib/utils";
import {
  canDuplicateThread,
  claimThreadDuplication,
  isThreadDuplicationPending,
} from "../lib/threadDuplication";
import { readWorkspaceEnvironmentId, useWorkspaceSelection } from "../environments/workspace";
import { reportHistoryDeletion, reviewPermanentDeletion } from "../lib/providerHistoryDeletion";
import { readLocalApi } from "../localApi";
import {
  selectSidebarThreadSummaryByRef,
  selectThreadByRef,
  selectThreadsForEnvironment,
  useStore,
} from "../store";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useSettings } from "./useSettings";
import { THREAD_REMOVAL_UNDO_TOAST_MS } from "../lib/deletedThreadGroups";

// A second mounted pane must not admit a second copy while the first pane's
// confirmation or command is unresolved. This is UI admission only; the stable
// command/target identities below remain the server's idempotency boundary.
const pendingHistoryRecoveries = new Set<string>();

type ThreadRemovalKind = "archive" | "trash";

export function useThreadActions() {
  const uiLocale = useUiLocale();

  const sidebarThreadSortOrder = useSettings((settings) => settings.sidebarThreadSortOrder);
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const router = useRouter();
  // A completed destructive command owns its captured chat, not later route
  // intent or a replacement mounted action surface. Retire navigation authority
  // synchronously on unmount without cancelling the already accepted mutation.
  const navigationOwner = useRef<object | null>(null);
  useLayoutEffect(() => {
    const owner = {};
    navigationOwner.current = owner;
    return () => {
      if (navigationOwner.current === owner) navigationOwner.current = null;
    };
  }, []);
  const { handleNewThread, handleNewStandaloneChat } = useNewThreadHandler();
  // Keep a ref so archiveThread can call handleNewThread without appearing in
  // its dependency array — handleNewThread is inherently unstable (depends on
  // the projects list) and would otherwise cascade new references into every
  // sidebar row via archiveThread → attemptArchiveThread.
  const handleNewThreadRef = useRef(handleNewThread);
  handleNewThreadRef.current = handleNewThread;
  const handleNewStandaloneChatRef = useRef(handleNewStandaloneChat);
  handleNewStandaloneChatRef.current = handleNewStandaloneChat;
  const uncertainHistoryRecovery = useRef<{
    key: string;
    command: {
      type: "thread.duplicate";
      commandId: ReturnType<typeof newCommandId>;
      sourceThreadId: ThreadId;
      targetThreadId: ThreadId;
      title: string;
      createdAt: string;
    };
  } | null>(null);

  const resolveThreadTarget = useCallback((target: ScopedThreadRef) => {
    const state = useStore.getState();
    const thread = selectThreadByRef(state, target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  }, []);
  const getCurrentRouteThreadRef = useCallback(() => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  }, [router]);

  const duplicateThread = useCallback(
    async (target: ScopedThreadRef): Promise<void> => {
      // Menu labels and the selected pane are not authority. Re-read the exact
      // clicked shell and its provider configuration without subscribing to or
      // fetching another conversation's transcript.
      const source = resolveThreadTarget(target)?.thread;
      const summary = selectSidebarThreadSummaryByRef(useStore.getState(), target);
      const owner = navigationOwner.current;
      if (!owner || !canDuplicateThread(summary) || !canDuplicateThread(source) || !source) return;
      const api = readEnvironmentApi(target.environmentId);
      if (!api) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not duplicate chat", undefined, undefined, uiLocale),
            description: uiText(
              "Reconnect to the chat''s environment and try again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
        return;
      }
      const location = router.state.location;
      const workspace = useWorkspaceSelection.getState();
      const desk = useDeskStore.getState().desk;
      const selection = source.modelSelection;
      const selectedAccount = source.modelSelection.instanceId;
      const nativeAccount = source.session?.providerInstanceId;
      const nativeRuntime = source.session?.subagentRuntimeId;
      const operation = claimThreadDuplication(
        source,
        uiText("{title} (copy)", { title: source.title.slice(0, 180) }, undefined, uiLocale),
      );
      if (!operation) {
        // A second pending gesture is inert. An unresolved older operation or
        // a full bounded receipt table must not silently mint another branch.
        if (!isThreadDuplicationPending(target)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Could not duplicate chat", undefined, undefined, uiLocale),
              description: uiText(
                "Check the chat list for an earlier copy before trying again.",
                undefined,
                undefined,
                uiLocale,
              ),
            }),
          );
        }
        return;
      }
      let outcome: "acknowledged" | "uncertain" = "uncertain";
      try {
        // This is the established provider-native fork. The visible-history
        // recovery duplicate cannot preserve a resumable provider snapshot and
        // is deliberately never a fallback. No turn or prompt is submitted.
        await api.orchestration.dispatchCommand(operation.command);
        outcome = "acknowledged";
        const current = resolveThreadTarget(target)?.thread;
        if (
          navigationOwner.current === owner &&
          router.state.location === location &&
          useWorkspaceSelection.getState() === workspace &&
          useDeskStore.getState().desk === desk &&
          readEnvironmentApi(target.environmentId) === api &&
          current?.modelSelection === selection &&
          current.modelSelection.instanceId === selectedAccount &&
          current.session?.providerInstanceId === nativeAccount &&
          current.session?.subagentRuntimeId === nativeRuntime
        ) {
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(target.environmentId, operation.command.targetThreadId),
            ),
          });
        }
      } catch {
        if (outcome === "acknowledged") {
          // Navigation is presentation after a proven commit. Never describe
          // an opening failure as uncertain creation or invite another copy.
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: uiText(
                "Chat duplicated, but could not open it",
                undefined,
                undefined,
                uiLocale,
              ),
              description: uiText(
                "Open the copy from the chat list. Do not duplicate it again.",
                undefined,
                undefined,
                uiLocale,
              ),
            }),
          );
          return;
        }
        // A lost response does not prove the native branch was never created.
        // Retain its exact command/target for a deliberate same-source retry;
        // never expose provider diagnostics or automatically repeat the action.
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not duplicate chat", undefined, undefined, uiLocale),
            description: uiText(
              "Check the chat list and connection before trying again. The action was not automatically repeated.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      } finally {
        operation.finish(outcome);
      }
    },
    [resolveThreadTarget, router, uiLocale],
  );

  const continueInNewChat = useCallback(
    async (target: ScopedThreadRef, isCurrentSurface: () => boolean): Promise<void> => {
      const source = resolveThreadTarget(target)?.thread;
      const api = readEnvironmentApi(target.environmentId);
      const localApi = readLocalApi();
      const owner = navigationOwner.current;
      const location = router.state.location;
      const workspace = useWorkspaceSelection.getState();
      const route = getCurrentRouteThreadRef();
      if (
        !source ||
        !api ||
        !localApi ||
        !owner ||
        source.session?.provider !== "codex" ||
        !isCodexHistoryRecoveryRequiredError(source.error ?? "") ||
        source.session.activeTurnId != null ||
        source.session.status === "running" ||
        source.session.status === "connecting" ||
        (source.latestTurn !== null && !source.latestTurn.completedAt) ||
        route?.threadId !== target.threadId ||
        route.environmentId !== target.environmentId ||
        readWorkspaceEnvironmentId() !== target.environmentId ||
        !isCurrentSurface()
      )
        return;

      const pendingKey = JSON.stringify([target.environmentId, target.threadId]);
      const key = JSON.stringify([
        target.environmentId,
        target.threadId,
        source.createdAt,
        source.updatedAt,
        source.modelSelection,
        source.codexThreadId,
        source.session.subagentRuntimeId,
      ]);
      if (pendingHistoryRecoveries.has(pendingKey)) return;
      pendingHistoryRecoveries.add(pendingKey);
      // Never redirect a new route, a replacement pane, or a newly selected
      // account after the owner has spent time reviewing the confirmation.
      const stillCurrent = () => {
        const current = resolveThreadTarget(target)?.thread;
        return (
          navigationOwner.current === owner &&
          router.state.location === location &&
          useWorkspaceSelection.getState() === workspace &&
          isCurrentSurface() &&
          current?.createdAt === source.createdAt &&
          current.error === source.error &&
          current.modelSelection === source.modelSelection &&
          current.latestTurn === source.latestTurn &&
          current.codexThreadId === source.codexThreadId &&
          current.session?.subagentRuntimeId === source.session?.subagentRuntimeId &&
          current.session?.providerInstanceId === source.session?.providerInstanceId &&
          current.session?.activeTurnId == null &&
          current.session?.status !== "running" &&
          current.session?.status !== "connecting" &&
          current.archivedAt === null &&
          current.projectId === source.projectId &&
          current.branch === source.branch &&
          current.worktreePath === source.worktreePath &&
          current.runtimeMode === source.runtimeMode &&
          current.interactionMode === source.interactionMode
        );
      };
      try {
        const confirmed = await localApi.dialogs.confirm(
          [
            uiText("Continue in a new chat?", undefined, undefined, uiLocale),
            uiText(
              "Cafe will copy the visible conversation into a new chat using the same selected account. On your next explicit message, a bounded excerpt of recent visible messages will provide context to a fresh Codex session; hidden native history is not copied.",
              undefined,
              undefined,
              uiLocale,
            ),
            source.projectId === null
              ? uiText(
                  "This standalone chat receives a new empty workspace; existing workspace files are not copied.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "The new chat keeps this project's workspace context.",
                  undefined,
                  undefined,
                  uiLocale,
                ),
            uiText(
              "Your original chat and workspace files remain unchanged. No prompt is sent automatically, and your current draft stays in the original chat.",
              undefined,
              undefined,
              uiLocale,
            ),
          ].join("\n\n"),
        );
        if (!confirmed || !stillCurrent()) return;
        // Retain this exact command after an uncertain transport error. A
        // subsequent explicit retry must resolve the same copy, not create a
        // second chat merely because its first acknowledgement was lost.
        let operation = uncertainHistoryRecovery.current;
        if (operation?.key !== key) {
          operation = {
            key,
            command: {
              type: "thread.duplicate",
              commandId: newCommandId(),
              sourceThreadId: target.threadId,
              targetThreadId: newThreadId(),
              title: `${source.title.slice(0, 180)} (continued)`,
              createdAt: new Date().toISOString(),
            },
          };
          uncertainHistoryRecovery.current = operation;
        }
        await api.orchestration.dispatchCommand(operation.command);
        // Keep the identity after acknowledgement too: failed/stale navigation
        // must not turn a later explicit retry into another copy of this same
        // source revision. A changed source/account gets a new operation key.
        if (stillCurrent()) {
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(target.environmentId, operation.command.targetThreadId),
            ),
          });
        }
      } finally {
        pendingHistoryRecoveries.delete(pendingKey);
      }
    },
    [getCurrentRouteThreadRef, resolveThreadTarget, router, uiLocale],
  );

  const archiveThread = useCallback(
    async (target: ScopedThreadRef) => {
      const api = readEnvironmentApi(target.environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            { environmentId: target.environmentId },
            undefined,
            uiLocale,
          ),
        );
      }
      const resolved = resolveThreadTarget(target);
      if (!resolved) {
        throw new Error(uiText("Could not archive chat", undefined, undefined, uiLocale));
      }
      const { thread, threadRef } = resolved;
      const shell = selectSidebarThreadSummaryByRef(useStore.getState(), threadRef);
      if (chatIsWorking(thread) || (shell && chatIsWorking(shell))) {
        throw new Error(
          uiText("Can't archive a chat while it's running.", undefined, undefined, uiLocale),
        );
      }

      // The acknowledged archive owns this exact chat. Replacement-draft
      // navigation separately belongs to the mounted view and its captured
      // route/workspace incarnation, including a later away-and-back gesture.
      const originalNavigationOwner = navigationOwner.current;
      const originalLocation = router.state.location;
      const originalWorkspace = useWorkspaceSelection.getState();
      const originalRouteThreadRef = getCurrentRouteThreadRef();
      const wasCurrentChat =
        originalRouteThreadRef?.threadId === threadRef.threadId &&
        originalRouteThreadRef.environmentId === threadRef.environmentId &&
        readWorkspaceEnvironmentId() === threadRef.environmentId;
      await api.orchestration.dispatchCommand({
        type: "thread.archive",
        commandId: newCommandId(),
        threadId: threadRef.threadId,
      });
      refreshArchivedThreadsForEnvironment(threadRef.environmentId);

      const currentRouteThreadRef = getCurrentRouteThreadRef();
      if (
        !wasCurrentChat ||
        originalNavigationOwner === null ||
        navigationOwner.current !== originalNavigationOwner ||
        router.state.location !== originalLocation ||
        useWorkspaceSelection.getState() !== originalWorkspace ||
        readWorkspaceEnvironmentId() !== threadRef.environmentId ||
        currentRouteThreadRef?.threadId !== threadRef.threadId ||
        currentRouteThreadRef.environmentId !== threadRef.environmentId
      ) {
        return;
      }
      // The command has committed. A failed draft or route transition must
      // not invite another archive or turn an observed commit into a failure.
      // Mutation rejection above still reaches the caller without replay.
      try {
        if (thread.projectId === null) {
          await handleNewStandaloneChatRef.current();
        } else {
          await handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId));
        }
      } catch {}
    },
    [getCurrentRouteThreadRef, resolveThreadTarget, router, uiLocale],
  );

  const unarchiveThread = useCallback(
    async (target: ScopedThreadRef) => {
      const api = readEnvironmentApi(target.environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            { environmentId: target.environmentId },
            undefined,
            uiLocale,
          ),
        );
      }
      await api.orchestration.dispatchCommand({
        type: "thread.unarchive",
        commandId: newCommandId(),
        threadId: target.threadId,
      });
      refreshArchivedThreadsForEnvironment(target.environmentId);
    },
    [uiLocale],
  );

  const restoreThread = useCallback(
    async (target: ScopedThreadRef) => {
      const api = readEnvironmentApi(target.environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            { environmentId: target.environmentId },
            undefined,
            uiLocale,
          ),
        );
      }
      await api.orchestration.dispatchCommand({
        type: "thread.restore",
        commandId: newCommandId(),
        threadId: target.threadId,
      });
      refreshDeletedThreadsForEnvironment(target.environmentId);
    },
    [uiLocale],
  );

  const hardDeleteThread = useCallback(
    async (
      target: ScopedThreadRef,
      opts: {
        readonly confirm?: boolean;
        readonly refresh?: boolean;
        readonly expectedDeletedAt?: IsoDateTime | undefined;
        readonly expectedDeletionId?: CommandId;
        readonly historyTicket?: string | undefined;
        readonly collectHistory?: (
          history: import("@cafecode/contracts").ThreadHistoryOutcome,
        ) => void;
      } = {},
    ): Promise<
      | { readonly deleted: true }
      | { readonly deleted: false; readonly skippedReason: "restored" }
      | undefined
    > => {
      const api = readEnvironmentApi(target.environmentId);
      // An unavailable exact environment is a refused action, never a completed
      // purge. Callers must retain their view/recovery state on this failure.
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            {
              environmentId: target.environmentId,
            },
            undefined,
            uiLocale,
          ),
        );
      }
      let historyTicket = opts.historyTicket;
      if (opts.confirm !== false) {
        const localApi = readLocalApi();
        if (!localApi) return undefined;
        const tickets = await reviewPermanentDeletion(
          [target],
          [
            uiText("Delete this chat forever?", undefined, undefined, uiLocale),
            uiText(
              "Its history, attachments and checkpoints are removed. This can't be undone.",
              undefined,
              undefined,
              uiLocale,
            ),
          ].join("\n"),
          uiLocale,
          localApi.dialogs.confirm,
        );
        if (!tickets) return undefined;
        historyTicket = tickets.get(scopedThreadKey(target));
      }

      // Only confirmed permanent deletion invalidates an unsent composer.
      const result = await api.orchestration.hardDeleteThread({
        threadId: target.threadId,
        ...(historyTicket ? { historyTicket } : {}),
        ...(opts.expectedDeletionId !== undefined
          ? { expectedDeletionId: opts.expectedDeletionId }
          : {}),
        ...(opts.expectedDeletedAt !== undefined
          ? { expectedDeletedAt: opts.expectedDeletedAt }
          : {}),
      });
      if (!result.deleted) {
        if (result.skippedReason === "restored") {
          if (opts.refresh !== false) {
            refreshDeletedThreadsForEnvironment(target.environmentId);
          }
          return { deleted: false, skippedReason: "restored" } as const;
        }
        throw new Error(
          uiText("Permanent deletion was not confirmed.", undefined, undefined, uiLocale),
        );
      }
      if (result.history) {
        if (opts.collectHistory) opts.collectHistory(result.history);
        else reportHistoryDeletion([result.history], uiLocale);
      }
      retireComposerOutbox(target.environmentId, target.threadId);
      clearComposerDraftForThread(target);
      if (opts.refresh !== false) {
        refreshDeletedThreadsForEnvironment(target.environmentId);
      }
      return { deleted: true } as const;
    },
    [clearComposerDraftForThread, uiLocale],
  );

  /**
   * Deleting a chat gives no authority to remove Git files. The active list omits archived
   * forks, and a sibling selected for Trash can still fail to move. Even the
   * last visible chat may be restored with its original worktree path. Never
   * infer filesystem ownership from these rows or remove the checkout as a
   * side effect of a chat action, including a later permanent purge.
   */
  const deleteThread = useCallback(
    async (
      target: ScopedThreadRef,
      opts: {
        deletedThreadKeys?: ReadonlySet<string>;
        trashCommandId?: ReturnType<typeof newCommandId>;
      } = {},
    ) => {
      const api = readEnvironmentApi(target.environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            {
              environmentId: target.environmentId,
            },
            undefined,
            uiLocale,
          ),
        );
      }
      const resolved = resolveThreadTarget(target);
      if (!resolved) {
        // Thread not in main store (e.g. archived thread) — dispatch delete directly.
        await api.orchestration.dispatchCommand({
          type: "thread.delete",
          commandId: opts.trashCommandId ?? newCommandId(),
          threadId: target.threadId,
        });
        refreshArchivedThreadsForEnvironment(target.environmentId);
        refreshDeletedThreadsForEnvironment(target.environmentId);
        return;
      }
      const { thread, threadRef } = resolved;
      // Capture before waiting for session stop or deletion. Later navigation,
      // including away-and-back to this same URL, must win over this
      // action's eventual delete ACK. Router locations are immutable snapshots.
      const originalNavigationOwner = navigationOwner.current;
      const originalLocation = router.state.location;
      const originalRouteThreadRef = getCurrentRouteThreadRef();
      const wasCurrentChat =
        originalRouteThreadRef?.threadId === threadRef.threadId &&
        originalRouteThreadRef.environmentId === threadRef.environmentId;
      const state = useStore.getState();
      const threads = selectThreadsForEnvironment(state, threadRef.environmentId);
      const deletedIds =
        opts.deletedThreadKeys && opts.deletedThreadKeys.size > 0
          ? new Set<ThreadId>(
              [...opts.deletedThreadKeys].flatMap((threadKey) => {
                const ref = parseScopedThreadKey(threadKey);
                return ref && ref.environmentId === threadRef.environmentId ? [ref.threadId] : [];
              }),
            )
          : undefined;

      if (thread.session && thread.session.status !== "closed") {
        await api.orchestration
          .dispatchCommand({
            type: "thread.session.stop",
            commandId: newCommandId(),
            threadId: threadRef.threadId,
            createdAt: new Date().toISOString(),
          })
          .catch(() => undefined);
      }

      const deletedThreadIds = deletedIds ?? new Set<ThreadId>();
      const fallbackThreadId = getFallbackThreadIdAfterDelete({
        threads,
        deletedThreadId: threadRef.threadId,
        deletedThreadIds,
        sortOrder: sidebarThreadSortOrder,
      });
      await api.orchestration.dispatchCommand({
        type: "thread.delete",
        commandId: opts.trashCommandId ?? newCommandId(),
        threadId: threadRef.threadId,
      });
      refreshArchivedThreadsForEnvironment(threadRef.environmentId);
      refreshDeletedThreadsForEnvironment(threadRef.environmentId);
      // Moving to Trash is reversible. Keep the draft and any parked queue
      // edit available for Undo just as for an archived conversation.
      const currentRouteThreadRef = getCurrentRouteThreadRef();
      if (
        wasCurrentChat &&
        originalNavigationOwner !== null &&
        navigationOwner.current === originalNavigationOwner &&
        router.state.location === originalLocation &&
        currentRouteThreadRef?.threadId === threadRef.threadId &&
        currentRouteThreadRef.environmentId === threadRef.environmentId
      ) {
        // The server has acknowledged deletion. Presentation failure must not
        // prevent the caller's separately confirmed hard purge.
        // Catch only navigation: mutation failures still reject and are never
        // replayed. Keep the owner checks and navigation invocation synchronous
        // with respect to each other, including a synchronous router refusal.
        try {
          if (fallbackThreadId) {
            const fallbackThread = selectThreadByRef(
              useStore.getState(),
              scopeThreadRef(threadRef.environmentId, fallbackThreadId),
            );
            if (fallbackThread) {
              await router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(
                  scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
                ),
                replace: true,
              });
            } else {
              await router.navigate({ to: "/", replace: true });
            }
          } else {
            await router.navigate({
              to: "/",
              replace: true,
            });
          }
        } catch {}
      }
    },
    [getCurrentRouteThreadRef, router, resolveThreadTarget, sidebarThreadSortOrder, uiLocale],
  );

  /**
   * Reverse an acknowledged archive or move to Trash for exactly the captured
   * chats. Each chat gets one fresh unarchive/restore command through its own
   * environment; nothing is retried, and an unavailable environment is never
   * replaced by a peer that happens to reuse the same chat ID. Resolves with
   * how many chats could not be brought back.
   */
  const reverseThreadRemoval = useCallback(
    async (kind: ThreadRemovalKind, targets: readonly ScopedThreadRef[]): Promise<number> => {
      let failed = 0;
      const environmentIds = new Set<ScopedThreadRef["environmentId"]>();
      for (const target of targets) {
        const api = readEnvironmentApi(target.environmentId);
        if (!api) {
          failed += 1;
          continue;
        }
        try {
          await api.orchestration.dispatchCommand({
            type: kind === "archive" ? "thread.unarchive" : "thread.restore",
            commandId: newCommandId(),
            threadId: target.threadId,
          });
          environmentIds.add(target.environmentId);
        } catch {
          failed += 1;
        }
      }
      for (const environmentId of environmentIds) {
        // A restored chat that was archived before deletion returns to the
        // archive, so a Trash undo refreshes both history lists.
        refreshArchivedThreadsForEnvironment(environmentId);
        if (kind === "trash") refreshDeletedThreadsForEnvironment(environmentId);
      }
      return failed;
    },
    [],
  );

  /**
   * Archive and Trash act immediately (they replaced the confirmation dialogs)
   * and offer one Undo for the whole gesture. Undo is bound to the exact
   * environment/chat identities captured here, runs at most once, and reports
   * failure with fixed Cafe copy rather than any received error text.
   */
  const offerThreadRemovalUndo = useCallback(
    (kind: ThreadRemovalKind, targets: readonly ScopedThreadRef[]) => {
      if (targets.length === 0) return;
      const captured = targets.map((target) =>
        scopeThreadRef(target.environmentId, target.threadId),
      );
      const count = captured.length;
      let used = false;
      const toastId = toastManager.add({
        title:
          kind === "archive"
            ? uiText(
                "{count, plural, one {Chat archived} other {# chats archived}}",
                { count },
                undefined,
                uiLocale,
              )
            : uiText(
                "{count, plural, one {Chat moved to Trash} other {# chats moved to Trash}}",
                { count },
                undefined,
                uiLocale,
              ),
        timeout: THREAD_REMOVAL_UNDO_TOAST_MS,
        actionProps: {
          children: uiText("Undo", undefined, undefined, uiLocale),
          className: "text-primary",
          onClick: () => {
            if (used) return;
            used = true;
            toastManager.close(toastId);
            void reverseThreadRemoval(kind, captured).then((failed) => {
              if (failed === 0) return;
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: uiText("Could not undo", undefined, undefined, uiLocale),
                  description:
                    kind === "archive"
                      ? uiText(
                          "{count, plural, one {Restore the chat from Archive instead.} other {Restore the chats from Archive instead.}}",
                          { count: failed },
                          undefined,
                          uiLocale,
                        )
                      : uiText(
                          "{count, plural, one {Restore the chat from Trash instead.} other {Restore the chats from Trash instead.}}",
                          { count: failed },
                          undefined,
                          uiLocale,
                        ),
                  data: { hideCopyButton: true },
                }),
              );
            });
          },
        },
        data: { actionVariant: "link" },
      });
    },
    [reverseThreadRemoval, uiLocale],
  );

  // Process large selections serially. Each dispatch is guarded by both
  // the current client state and the server's expected project/turn.
  // A failed acknowledgement never gets replayed or included in Undo.
  const archiveOlderChats = useCallback(
    async (
      targets: readonly ScopedThreadRef[],
      review: (
        target: ScopedThreadRef,
      ) => Extract<ClientOrchestrationCommand, { type: "thread.archive" }>["cleanup"] | null,
      progress: (finished: number) => void,
    ) => {
      const workspace = useWorkspaceSelection.getState();
      const owner = navigationOwner.current;
      const archived: ScopedThreadRef[] = [];
      const seen = new Set<string>();
      for (const [index, target] of targets.entries()) {
        if (
          !owner ||
          navigationOwner.current !== owner ||
          useWorkspaceSelection.getState() !== workspace ||
          readWorkspaceEnvironmentId() !== target.environmentId
        )
          break;
        const key = scopedThreadKey(target);
        const route = getCurrentRouteThreadRef();
        if (seen.has(key) || (route && scopedThreadKey(route) === key)) continue;
        seen.add(key);
        const cleanup = review(target);
        if (!cleanup) continue;
        const api = readEnvironmentApi(target.environmentId);
        if (!api) break;
        try {
          await api.orchestration.dispatchCommand({
            type: "thread.archive",
            commandId: newCommandId(),
            threadId: target.threadId,
            cleanup,
          });
          archived.push(target);
        } catch {
          // A lost connection can make the outcome ambiguous. Stop issuing
          // commands and let the refreshed list show what still needs review.
          break;
        }
        progress(index + 1);
      }
      for (const id of new Set(targets.map((t) => t.environmentId)))
        refreshArchivedThreadsForEnvironment(id);
      offerThreadRemovalUndo("archive", archived);
      if (archived.length !== targets.length)
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Some chats could not be archived", undefined, undefined, uiLocale),
            description: uiText(
              "Check chat history before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      return archived.length;
    },
    [getCurrentRouteThreadRef, offerThreadRemovalUndo, uiLocale],
  );

  /** Archive one chat immediately, then offer Undo. */
  const archiveThreadWithUndo = useCallback(
    async (target: ScopedThreadRef) => {
      await archiveThread(target);
      offerThreadRemovalUndo("archive", [target]);
    },
    [archiveThread, offerThreadRemovalUndo],
  );

  /**
   * Move chats to Trash (soft delete) immediately, then offer one Undo for
   * every chat that was moved. The exact session stop and navigation stay
   * inside `deleteThread`. A missing environment refuses the whole gesture
   * before anything is mutated. A later failure still offers Undo for the
   * chats already moved, then rejects.
   */
  const moveThreadsToTrash = useCallback(
    async (targets: readonly ScopedThreadRef[]) => {
      if (targets.length === 0) return;
      for (const target of targets) {
        if (!readEnvironmentApi(target.environmentId)) {
          throw new Error(
            uiText(
              "Environment API not found for environment {environmentId}",
              { environmentId: target.environmentId },
              undefined,
              uiLocale,
            ),
          );
        }
      }
      // Exclude batch siblings from fallback navigation only. Until the server
      // acknowledges each operation, a selected chat can still survive.
      const batch =
        targets.length > 1
          ? { deletedThreadKeys: new Set(targets.map((target) => scopedThreadKey(target))) }
          : {};
      const moved: ScopedThreadRef[] = [];
      try {
        for (const target of targets) {
          await deleteThread(target, batch);
          moved.push(target);
        }
      } finally {
        offerThreadRemovalUndo("trash", moved);
      }
    },
    [deleteThread, offerThreadRemovalUndo, uiLocale],
  );

  const moveThreadToTrash = useCallback(
    (target: ScopedThreadRef) => moveThreadsToTrash([target]),
    [moveThreadsToTrash],
  );

  /**
   * Move one agent-created group and its whole subtree to the Recycle Bin.
   * The server computes the exact closure; the parent chat is kept. Active
   * members receive the existing stop request, which is not proof of native
   * cleanup. Drafts stay in place so a restore finds them again.
   */
  const deleteThreadGroup = useCallback(
    async (input: {
      readonly environmentId: ScopedThreadRef["environmentId"];
      readonly groupId: ThreadGroupId;
      readonly ownerThreadId: ThreadId;
      readonly memberThreadKeys: ReadonlySet<string>;
      readonly commandId: CommandId;
      readonly expectedMembership: ThreadGroupDeletionPreview;
    }) => {
      const api = readEnvironmentApi(input.environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            { environmentId: input.environmentId },
            undefined,
            uiLocale,
          ),
        );
      }
      // Captured before the await: a newer navigation wins over this ACK.
      const originalNavigationOwner = navigationOwner.current;
      const originalLocation = router.state.location;
      const routeRef = getCurrentRouteThreadRef();
      const viewingMember =
        routeRef !== null &&
        routeRef !== undefined &&
        routeRef.environmentId === input.environmentId &&
        input.memberThreadKeys.has(scopedThreadKey(routeRef));
      await api.orchestration.dispatchCommand({
        type: "thread.group.delete",
        commandId: input.commandId,
        groupId: input.groupId,
        expectedMembership: input.expectedMembership,
      });
      refreshArchivedThreadsForEnvironment(input.environmentId);
      refreshDeletedThreadsForEnvironment(input.environmentId);
      if (
        viewingMember &&
        originalNavigationOwner !== null &&
        navigationOwner.current === originalNavigationOwner &&
        router.state.location === originalLocation
      ) {
        try {
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(input.environmentId, input.ownerThreadId),
            ),
            replace: true,
          });
        } catch {}
      }
    },
    [getCurrentRouteThreadRef, router, uiLocale],
  );

  const restoreThreadGroup = useCallback(
    async (
      environmentId: ScopedThreadRef["environmentId"],
      groupId: ThreadGroupId,
      expectedDeletionId?: CommandId,
    ) => {
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        throw new Error(
          uiText(
            "Environment API not found for environment {environmentId}",
            { environmentId },
            undefined,
            uiLocale,
          ),
        );
      }
      await api.orchestration.dispatchCommand({
        type: "thread.group.restore",
        commandId: newCommandId(),
        groupId,
        ...(expectedDeletionId !== undefined ? { expectedDeletionId } : {}),
      });
      refreshArchivedThreadsForEnvironment(environmentId);
      refreshDeletedThreadsForEnvironment(environmentId);
    },
    [uiLocale],
  );

  /** Save a person's correction of the origin label and/or description. */
  const updateThreadMetadata = useCallback(
    async (
      target: ScopedThreadRef,
      patch: {
        readonly originClassification?: ThreadOriginClassification;
        readonly description?: string | null;
      },
    ) => {
      const api = ensureEnvironmentApi(target.environmentId);
      await api.orchestration.dispatchCommand({
        type: "thread.metadata.update",
        commandId: newCommandId(),
        threadId: target.threadId,
        ...patch,
      });
    },
    [],
  );

  return {
    deleteThreadGroup,
    restoreThreadGroup,
    updateThreadMetadata,
    archiveThread,
    archiveThreadWithUndo,
    archiveOlderChats,
    unarchiveThread,
    restoreThread,
    deleteThread,
    moveThreadToTrash,
    moveThreadsToTrash,
    hardDeleteThread,
    continueInNewChat,
    duplicateThread,
  };
}
