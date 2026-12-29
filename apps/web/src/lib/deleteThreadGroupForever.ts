import { scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import type {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  LocalApi,
  ThreadGroupDeletionPreview,
  ThreadHistoryOutcome,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import type { useUiLocale } from "~/i18n";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { onEnvironmentReconnect, readEnvironmentApi } from "../environmentApi";
import type { useThreadActions } from "../hooks/useThreadActions";
import { reportHistoryDeletion, reviewPermanentDeletion } from "./providerHistoryDeletion";
import { newCommandId } from "./utils";

type GroupDeletion = Pick<
  ThreadGroupDeletionPreview,
  "groupId" | "ownerThreadId" | "title" | "threadIds"
> & {
  readonly environmentId: EnvironmentId;
  readonly locale: ReturnType<typeof useUiLocale>;
  readonly confirm: LocalApi["dialogs"]["confirm"];
  readonly ownsReview: () => boolean;
  readonly hardDeleteThread: ReturnType<typeof useThreadActions>["hardDeleteThread"];
} & (
    | { readonly deletedAt: IsoDateTime; readonly deletionId?: CommandId | undefined }
    | {
        /** Dispatch the exact reviewed group membership only after consent. */
        readonly moveToTrash: (trashCommandId: CommandId) => Promise<void>;
        readonly detail?: string;
      }
  );

// A menu and Trash can be mounted independently. A second gesture for the same
// group must not queue another confirmation during review or an uncertain ACK.
const pendingGroups = new Set<string>();

/**
 * Review one parent-first subtree once. The same command ID binds live provider
 * previews, the server's guarded move to Trash and every permanent deletion,
 * even when provider history is declined. Trash already has its deletion time.
 * The caller refreshes the captured environment once after a non-cancelled run.
 */
export async function deleteThreadGroupForever(
  input: GroupDeletion,
): Promise<"cancelled" | "completed" | "skipped" | "failed"> {
  const {
    environmentId,
    groupId,
    ownerThreadId,
    title,
    threadIds,
    locale,
    confirm,
    hardDeleteThread,
  } = input;
  const key = JSON.stringify([environmentId, groupId]);
  if (pendingGroups.has(key)) return "cancelled";
  pendingGroups.add(key);
  const outcomes: ThreadHistoryOutcome[] = [];
  let deleted = 0;
  const count = threadIds.length;
  let unsubscribe: (() => void) | undefined;
  try {
    const api = readEnvironmentApi(environmentId);
    if (!api || !count || threadIds.includes(ownerThreadId) || new Set(threadIds).size !== count)
      throw new Error("Invalid group deletion target");

    // Capture the environment and members before the first await. Neither a
    // changing shell nor a replacement connection can redirect this review.
    const targets = threadIds.map((id) => scopeThreadRef(environmentId, id));
    const source =
      "moveToTrash" in input
        ? { moveToTrash: input.moveToTrash, commandId: newCommandId(), detail: input.detail }
        : { deletedAt: input.deletedAt, deletionId: input.deletionId };
    if (!source.commandId && !source.deletedAt) throw new Error("Missing group deletion identity");
    const expectedDeletionId = source.commandId ?? source.deletionId;
    let reconnected = false;
    unsubscribe = onEnvironmentReconnect(environmentId, () => {
      reconnected = true;
    });
    const requireConnection = () => {
      if (reconnected || readEnvironmentApi(environmentId) !== api)
        throw new Error("Group connection changed");
    };
    // The row may unmount as a result of the approved move. Check its
    // continued ownership only until that move, then rely on the server's
    // exact deletion ID and keep checking the initiating transport.
    const requireCurrentReview = () => {
      requireConnection();
      if (!input.ownsReview()) throw new Error("Group review retired");
    };
    const question = uiText(
      'Permanently delete group "{title}" and its {count, plural, one {# chat} other {# chats}}? This cannot be undone.',
      { title, count },
      undefined,
      locale,
    );
    const tickets = await reviewPermanentDeletion(
      targets,
      source.detail ? [question, source.detail].join("\n") : question,
      locale,
      confirm,
      source.commandId,
      requireCurrentReview,
    );
    if (!tickets) return "cancelled";
    requireCurrentReview();
    if (source.moveToTrash) {
      await source.moveToTrash(source.commandId);
    }
    // Purging an owner detaches surviving members of its nested groups. Work
    // from leaves upward so a failure preserves the remaining hierarchy in
    // Trash. A restored chat is a safe skip, never grounds for an unguarded retry.
    for (const ref of targets.toReversed()) {
      requireConnection();
      const historyTicket = tickets.get(scopedThreadKey(ref));
      const result = await hardDeleteThread(ref, {
        confirm: false,
        refresh: false,
        ...(expectedDeletionId ? { expectedDeletionId } : {}),
        ...(source.deletedAt ? { expectedDeletedAt: source.deletedAt } : {}),
        ...(historyTicket
          ? {
              historyTicket,
              collectHistory: (outcome: ThreadHistoryOutcome) => outcomes.push(outcome),
            }
          : {}),
      });
      if (!result) throw new Error("Unconfirmed group member deletion");
      if (result.deleted) deleted += 1;
    }
    if (deleted !== count) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: uiText("Some chats were kept", undefined, undefined, locale),
          description: uiText(
            "Deleted {deleted} of {count} {count, plural, one {chat} other {chats}}. Chats that changed in Trash were skipped.",
            { deleted, count },
            undefined,
            locale,
          ),
          data: { hideCopyButton: true },
        }),
      );
      return "skipped";
    }
    // The retained parent owns the root group. Purging the last child does
    // not remove that record. Older Trash snapshots lack this authority and
    // keep their existing timestamp-only member cleanup.
    if (expectedDeletionId) {
      requireConnection();
      await api.orchestration.dispatchCommand({
        type: "thread.group.purge",
        groupId,
        commandId: newCommandId(),
        expectedDeletionId,
      });
      toastManager.add({
        type: "success",
        title: uiText(
          "Group and {count, plural, one {# chat} other {# chats}} permanently deleted",
          { count },
          undefined,
          locale,
        ),
      });
    }
    return "completed";
  } catch {
    // Never replay an ambiguous mutation or expose received error text.
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: uiText("Could not delete group", undefined, undefined, locale),
        description: deleted
          ? uiText(
              "Deleted {deleted} of {count} {count, plural, one {chat} other {chats}}. Check the connection and try again.",
              { deleted, count },
              undefined,
              locale,
            )
          : uiText(
              "Check the connection and Trash before trying again. The action was not automatically repeated.",
              undefined,
              undefined,
              locale,
            ),
        data: { hideCopyButton: true },
      }),
    );
    return "failed";
  } finally {
    unsubscribe?.();
    pendingGroups.delete(key);
    reportHistoryDeletion(outcomes, locale);
  }
}
