import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import type { ContextMenuItem, ScopedThreadRef } from "@cafecode/contracts";
import { create } from "zustand";
import { scopedThreadKey } from "@cafecode/client-runtime";
import { newCommandId } from "../../lib/utils";
import { reviewPermanentDeletion } from "../../lib/providerHistoryDeletion";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readLocalApi } from "../../localApi";
import type { ThreadRouteTarget } from "../../threadRoutes";
import { deskTabKey } from "../../deskModel";
import { useUiStateStore } from "../../uiStateStore";
import { useDeskStore } from "../../deskStore";
import { isThreadDuplicationPending } from "../../lib/threadDuplication";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { copyThreadIdToClipboard } from "../threadClipboard";
import { openThreadSecretsDialog } from "../../cafeSecrets/threadSecretsDialogStore";
import { openThreadMoveDialog } from "../../threadMoveDialogStore";
import { readDeskTabMetadata } from "./useDeskTabMetadata";
import { threadTrashMenuLabel } from "../Sidebar.logic";

// A row and its top tab can represent the same chat. Share only pending action
// identity, never provider state, so reopening the other menu cannot duplicate
// a confirmed destructive operation while its acknowledgement is pending.
type ActionPhase = "pending" | "deleting";
const usePendingActions = create<ReadonlyMap<string, ActionPhase>>(() => new Map());

function actionKey(ref: ScopedThreadRef) {
  return JSON.stringify([ref.environmentId, ref.threadId]);
}

function setActionPhase(key: string, phase: ActionPhase | null) {
  // Always read the latest snapshot. Independent chats may finish out of order
  // or their sidebar and tab may remount while a native dialog is open.
  const next = new Map(usePendingActions.getState());
  if (phase === null) next.delete(key);
  else next.set(key, phase);
  usePendingActions.setState(next, true);
}

export function useDeskDeletionLabel(ref: ScopedThreadRef | null) {
  const uiLocale = useUiLocale();
  const key = ref ? actionKey(ref) : null;
  const deleting = usePendingActions((actions) => key !== null && actions.get(key) === "deleting");
  return deleting ? uiText("Deleting chat…", undefined, undefined, uiLocale) : undefined;
}

function addItems(target: ThreadRouteTarget, items: ContextMenuItem[]): void {
  const metadata = readDeskTabMetadata(target);
  if (!metadata.threadRef || !metadata.exists) return;
  const phase = usePendingActions.getState().get(actionKey(metadata.threadRef));
  const pending = phase !== undefined;
  items.unshift({ id: "copy-thread-id", label: uiText("Copy chat reference") });
  const pinned = useUiStateStore
    .getState()
    .pinnedThreadKeys.has(scopedThreadKey(metadata.threadRef));
  items.push(
    pinned
      ? { id: "unpin", label: uiText("Unpin chat") }
      : { id: "pin", label: uiText("Pin chat") },
    {
      id: "duplicate",
      label: uiText("Duplicate chat"),
      disabled: pending || isThreadDuplicationPending(metadata.threadRef) || !metadata.canDuplicate,
    },
    { id: "move", label: uiText("Move to project…"), disabled: pending || !metadata.canMove },
    { id: "secrets", label: uiText("Secrets…") },
    { id: "archive", label: uiText("Archive chat"), disabled: pending || metadata.working },
    {
      id: "delete",
      label: threadTrashMenuLabel(metadata.ownsGroups),
      destructive: true,
      disabled: pending,
    },
    {
      id: "delete-forever",
      label: phase === "deleting" ? uiText("Deleting chat…") : uiText("Delete permanently…"),
      destructive: true,
      disabled: pending,
    },
  );
}

export function useDeskChatActions() {
  const uiLocale = useUiLocale();

  const {
    archiveThreadWithUndo,
    moveThreadToTrash,
    deleteThread,
    hardDeleteThread,
    duplicateThread,
  } = useThreadActions();

  const run = async (action: string, target: ThreadRouteTarget): Promise<boolean> => {
    if (action === "pin" || action === "unpin") {
      const metadata = readDeskTabMetadata(target);
      if (metadata.threadRef && metadata.exists)
        useUiStateStore
          .getState()
          .setThreadPinned(scopedThreadKey(metadata.threadRef), action === "pin");
      return true;
    }
    if (action === "move") {
      const metadata = readDeskTabMetadata(target);
      if (metadata.threadRef && metadata.exists && metadata.canMove)
        openThreadMoveDialog(metadata.threadRef);
      return true;
    }
    if (action === "secrets") {
      // View-only: resolve the exact captured chat again after the menu closes.
      const metadata = readDeskTabMetadata(target);
      if (metadata.threadRef && metadata.exists)
        openThreadSecretsDialog(metadata.threadRef, metadata.title);
      return true;
    }
    if (action === "copy-thread-id") {
      const metadata = readDeskTabMetadata(target);
      if (metadata.threadRef && metadata.exists) {
        await copyThreadIdToClipboard(metadata.threadRef.threadId, uiLocale);
      }
      return true;
    }
    if (
      action !== "duplicate" &&
      action !== "archive" &&
      action !== "delete" &&
      action !== "delete-forever"
    )
      return false;
    // Resolve the exact captured target again after the menu closes. A removed
    // shell or unpromoted draft cannot authorize a mutation of a selected peer.
    const metadata = readDeskTabMetadata(target);
    const ref = metadata.threadRef;
    const api = readLocalApi();
    if (!ref || !metadata.exists || !api) return true;
    const key = actionKey(ref);
    if (usePendingActions.getState().has(key)) return true;
    setActionPhase(key, "pending");
    try {
      if (action === "duplicate") {
        if (metadata.canDuplicate) await duplicateThread(ref);
        // A copy opens separately; the source's tab, draft and provider work
        // remain owned by their existing view and lifecycle controllers.
        return true;
      } else if (action === "archive") {
        // Archive acts at once and offers Undo in a toast. Never archive a
        // busy chat; the menu item is disabled while it works.
        if (metadata.working) return true;
        await archiveThreadWithUndo(ref);
      } else if (action === "delete") {
        // Moving to Trash acts at once and offers Undo. The shared action
        // handles the exact session stop and leaves worktree files in place.
        await moveThreadToTrash(ref);
        return true;
      } else {
        // Permanent deletion always asks; it is the one chat removal without
        // Undo. No stop, soft deletion or filesystem work precedes consent.
        const trashCommandId = newCommandId();
        const tickets = await reviewPermanentDeletion(
          [ref],
          [
            uiText(
              'Delete chat "{title}" permanently?',
              { title: metadata.title },
              undefined,
              uiLocale,
            ),
            uiText(
              "This removes local chat history, activity, provider session mappings, attachments, and checkpoint metadata.",
              undefined,
              undefined,
              uiLocale,
            ),
            uiText("This cannot be undone.", undefined, undefined, uiLocale),
            // Only this chat is being purged. The preceding soft deletion
            // also moves grouped chats to Trash and requests a stop for them.
            ...(metadata.ownsGroups
              ? [
                  uiText(
                    "Chats in its groups, including nested chats, will move to Trash. Cafe will ask running agents in those chats to stop.",
                    undefined,
                    undefined,
                    uiLocale,
                  ),
                ]
              : []),
          ].join("\n"),
          uiLocale,
          api.dialogs.confirm,
          trashCommandId,
        );
        if (!tickets) return true;
        // Consent can be declined. Show progress only after a positive answer,
        // and retain it through the stop, soft deletion and purge acknowledgement.
        setActionPhase(key, "deleting");
        // Retain the established soft-delete navigation and session stop.
        // If final purge fails, recovery evidence remains in Trash;
        // do not silently retry an indeterminate destructive acknowledgement.
        const historyTicket = tickets.get(scopedThreadKey(ref));
        if (historyTicket) await deleteThread(ref, { trashCommandId });
        else await deleteThread(ref);
        await hardDeleteThread(ref, {
          confirm: false,
          ...(historyTicket ? { historyTicket } : {}),
        });
      }
      const desk = useDeskStore.getState().desk;
      if (desk.environmentId === ref.environmentId) {
        useDeskStore.getState().dispatch({ type: "close", tabKey: deskTabKey(target) });
      }
    } catch {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText("Could not finish the chat action", undefined, undefined, uiLocale),
          description:
            action === "delete-forever"
              ? uiText(
                  "Check the connection and Trash before trying again. The action was not automatically repeated.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "Check the chat's connection and current activity before trying again.",
                  undefined,
                  undefined,
                  uiLocale,
                ),
        }),
      );
    } finally {
      setActionPhase(key, null);
    }
    return true;
  };
  return { addItems, run };
}

// Finite source-owned labels/helpers only; no received or user data.
