import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import type { CommandId, ThreadGroupDeletionPreview } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useUiLocale } from "~/i18n";
import { onEnvironmentReconnect, readEnvironmentApi } from "../../environmentApi";
import type { useThreadActions } from "../../hooks/useThreadActions";
import { THREAD_REMOVAL_UNDO_TOAST_MS } from "../../lib/deletedThreadGroups";
import { requestInAppConfirm } from "../../lib/confirmDialog";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { deleteThreadGroupForever } from "../../lib/deleteThreadGroupForever";
import { refreshDeletedThreadsForEnvironment } from "../../lib/deletedThreadsState";
import { newCommandId } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { SidebarThreadGroupNode } from "./threadGroups.logic";

export type ThreadGroupActions = Pick<
  ReturnType<typeof useThreadActions>,
  "deleteThreadGroup" | "restoreThreadGroup" | "hardDeleteThread"
>;

export interface SidebarMenuOwnership {
  readonly claim: () => symbol;
  readonly owns: (owner: symbol | null) => boolean;
  readonly revoke: (owner: symbol | null) => void;
}

type Locale = ReturnType<typeof useUiLocale>;

// The same group may appear in several Desk panes. Hold only its scoped key
// while a review or mutation is pending, including across row remounts.
const pendingGroups = new Set<string>();

function describeScope(review: ThreadGroupDeletionPreview, locale: Locale) {
  const lines: string[] = [];
  if (review.groupIds.length > 1)
    lines.push(
      uiText(
        "This includes {count, plural, one {# nested group} other {# nested groups}}.",
        { count: review.groupIds.length - 1 },
        undefined,
        locale,
      ),
    );
  if (review.archivedCount)
    lines.push(
      uiText(
        "{count, plural, one {# archived chat is included.} other {# archived chats are included.}}",
        { count: review.archivedCount },
        undefined,
        locale,
      ),
    );
  if (review.runningCount)
    lines.push(
      uiText(
        "Cafe Code will request a stop in {count, plural, one {# running chat} other {# running chats}}.",
        { count: review.runningCount },
        undefined,
        locale,
      ),
    );
  lines.push(
    uiText(
      "The parent chat, other groups and worktrees stay in place.",
      undefined,
      undefined,
      locale,
    ),
  );
  return lines.join("\n");
}

function reportError(title: string, locale: Locale) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: uiText(
        "Check the group and Trash before trying again.",
        undefined,
        undefined,
        locale,
      ),
      data: { hideCopyButton: true },
    }),
  );
}

function offerUndo(
  node: SidebarThreadGroupNode,
  commandId: CommandId,
  count: number,
  restore: ThreadGroupActions["restoreThreadGroup"],
  locale: Locale,
) {
  // Only a successful group ACK earns Undo. Never restore chats individually:
  // a later restore and re-delete must be independent of this toast.
  let used = false;
  const toastId = toastManager.add({
    title: uiText(
      "Group and {count, plural, one {# chat} other {# chats}} moved to Trash",
      { count },
      undefined,
      locale,
    ),
    timeout: THREAD_REMOVAL_UNDO_TOAST_MS,
    actionProps: {
      children: uiText("Undo", undefined, undefined, locale),
      className: "text-primary",
      onClick: () => {
        if (used) return;
        used = true;
        toastManager.close(toastId);
        void restore(node.environmentId, node.groupId, commandId).catch(() =>
          reportError(uiText("Could not restore group", undefined, undefined, locale), locale),
        );
      },
    },
    data: { actionVariant: "link" },
  });
}

export function useThreadGroupMenu(
  node: SidebarThreadGroupNode,
  actions: ThreadGroupActions | undefined,
  ownership?: SidebarMenuOwnership,
) {
  const locale = useUiLocale();
  const token = useRef<symbol | null>(null);

  const { environmentId, groupId, ownerThreadId, key, title } = node;

  // Keep the open state attached to this incarnation of the row. A rename,
  // reparent or a new Desk menu owner retires the previous selection without
  // scheduling a second render to clear a stale "open" flag.
  const row = useMemo(
    () => ({ key, ownerThreadId, title, ownership }),
    [key, ownerThreadId, title, ownership],
  );
  const [openRow, setOpenRow] = useState<typeof row | null>(null);
  useLayoutEffect(
    () => () => {
      row.ownership?.revoke(token.current);
      token.current = null;
    },
    [row],
  );

  async function show(position: { x: number; y: number }, expanded: boolean, toggle: () => void) {
    const local = readLocalApi();
    if (!local || !actions || pendingGroups.has(key)) return;
    const current = ownership?.claim() ?? Symbol();
    token.current = current;
    const active = () => token.current === current && (!ownership || ownership.owns(current));
    setOpenRow(row);
    try {
      const selected = await local.contextMenu.show(
        [
          {
            id: "toggle-group",
            label: expanded
              ? uiText("Collapse group", undefined, undefined, locale)
              : uiText("Expand group", undefined, undefined, locale),
          },
          { id: "copy-group-id", label: uiText("Copy group ID", undefined, undefined, locale) },
          {
            id: "delete-group",
            label: uiText("Move group to Trash…", undefined, undefined, locale),
            destructive: true,
          },
          {
            id: "delete-group-permanently",
            label: uiText("Delete permanently…", undefined, undefined, locale),
            destructive: true,
          },
        ],
        position,
      );
      if (!active()) return;
      if (selected === "toggle-group") return toggle();
      if (selected === "copy-group-id") {
        await copyTextToClipboard(groupId).catch(() => undefined);
        return;
      }
      if (
        (selected !== "delete-group" && selected !== "delete-group-permanently") ||
        pendingGroups.has(key)
      )
        return;
      pendingGroups.add(key);
      let unsubscribe: (() => void) | undefined;
      try {
        // The visible sidebar excludes archived members and may be filtered.
        // Only the backend's full tree can establish the confirmation count.
        const api = readEnvironmentApi(environmentId);
        if (!api) throw new Error("Group unavailable");
        let reconnected = false;
        unsubscribe = onEnvironmentReconnect(environmentId, () => {
          reconnected = true;
        });
        const ownsReview = () =>
          active() && !reconnected && readEnvironmentApi(environmentId) === api;
        const review = await api.orchestration.previewThreadGroupDeletion({ groupId });
        if (!active()) return;
        if (
          !ownsReview() ||
          review.groupId !== groupId ||
          review.ownerThreadId !== ownerThreadId ||
          review.title !== title ||
          !review.threadIds.length ||
          review.threadIds.includes(ownerThreadId) ||
          !review.groupIds.includes(groupId)
        )
          throw new Error("Stale group");
        const count = review.threadIds.length;
        const detail = describeScope(review, locale);
        const moveToTrash = async (commandId: CommandId) => {
          if (!ownsReview()) throw new Error("Stale group review");
          await actions.deleteThreadGroup({
            environmentId,
            groupId,
            ownerThreadId,
            commandId,
            expectedMembership: review,
            memberThreadKeys: new Set(
              review.threadIds.map((id) => scopedThreadKey(scopeThreadRef(environmentId, id))),
            ),
          });
        };
        if (selected === "delete-group-permanently") {
          const result = await deleteThreadGroupForever({
            environmentId,
            groupId,
            ownerThreadId,
            title,
            threadIds: review.threadIds,
            locale,
            detail,
            hardDeleteThread: actions.hardDeleteThread,
            moveToTrash,
            ownsReview,
            confirm: (message) =>
              requestInAppConfirm(message, undefined, {
                title: uiText("Delete group forever", undefined, undefined, locale),
                confirmLabel: uiText("Delete permanently", undefined, undefined, locale),
              }),
          });
          if (result !== "cancelled") refreshDeletedThreadsForEnvironment(environmentId);
          return;
        }
        const message = [
          uiText(
            'Move group "{title}" and its {count, plural, one {# chat} other {# chats}} to Trash?',
            { title, count },
            undefined,
            locale,
          ),
          detail,
          uiText("You can restore this group from Trash.", undefined, undefined, locale),
        ].join("\n\n");
        if (
          !(await requestInAppConfirm(message, undefined, {
            title: uiText("Move group to Trash?", undefined, undefined, locale),
            confirmLabel: uiText(
              "Move {count, plural, one {# chat} other {# chats}} to Trash",
              { count },
              undefined,
              locale,
            ),
          }))
        )
          return;
        const commandId = newCommandId();
        await moveToTrash(commandId);
        offerUndo(node, commandId, count, actions.restoreThreadGroup, locale);
      } finally {
        unsubscribe?.();
        pendingGroups.delete(key);
      }
    } catch {
      // Backend diagnostics can contain private chat or provider details.
      reportError(uiText("Could not delete group", undefined, undefined, locale), locale);
    } finally {
      ownership?.revoke(current);
      if (token.current === current) {
        token.current = null;
        setOpenRow(null);
      }
    }
  }
  return { open: openRow === row, show };
}
