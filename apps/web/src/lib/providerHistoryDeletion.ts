import { scopedThreadKey } from "@cafecode/client-runtime";
import type {
  CommandId,
  ScopedThreadRef,
  ThreadDeletionPreview,
  ThreadHistoryOutcome,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import type { useUiLocale } from "~/i18n";
import { readEnvironmentApi } from "../environmentApi";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestInAppConfirm } from "./confirmDialog";

type Locale = ReturnType<typeof useUiLocale>;

// Each review belongs to one server. Retain ticket -> chat bindings in memory
// only for this action, even if the user navigates while a bulk purge is live.
export async function reviewPermanentDeletion(
  targets: readonly ScopedThreadRef[],
  summary: string,
  locale: Locale,
  confirm: (text: string) => Promise<boolean>,
  trashCommandId?: CommandId,
  requireCurrentReview?: () => void,
): Promise<ReadonlyMap<string, string> | null> {
  // Individual, group and Empty Trash confirmations share this disclosure.
  // A provider ticket authorizes history cleanup only. Workspace files stay
  // on the server even when provider preview fails or no tickets are needed.
  const message = [
    summary,
    uiText(
      "Standalone workspace files will be kept. Review them in Settings → Storage on the host computer.",
      undefined,
      undefined,
      locale,
    ),
  ].join("\n\n");
  const tickets = new Map<string, string>();
  const providers = new Map<string, number>();
  let enabled = true,
    remote = false,
    descendants = false,
    unverified = 0;
  for (const target of targets) {
    // Never send the next member's identity to a replacement connection.
    requireCurrentReview?.();
    const preview = readEnvironmentApi(target.environmentId)?.orchestration?.previewThreadDeletion;
    if (!preview) {
      // Only a local purge is possible for a client without preview support.
      return (await confirm(message)) ? new Map() : null;
    }
    let plan: ThreadDeletionPreview;
    try {
      plan = await preview({
        threadId: target.threadId,
        ...(trashCommandId ? { trashCommandId } : {}),
      });
    } catch {
      requireCurrentReview?.();
      // Network uncertainty never opts a chat into a wider destructive scope.
      const warning = uiText(
        "Provider history could not be verified. Only the Cafe copy will be deleted.",
        undefined,
        undefined,
        locale,
      );
      return (await confirm(message + "\n\n" + warning)) ? new Map() : null;
    }
    requireCurrentReview?.();
    enabled &&= plan.enabled;
    unverified += plan.unverified;
    if (plan.providers.length) tickets.set(scopedThreadKey(target), plan.ticket);
    for (const group of plan.providers) {
      providers.set(group.name, (providers.get(group.name) ?? 0) + group.count);
      remote ||= group.remote;
      descendants ||= group.descendants;
    }
  }
  const kept = unverified
    ? uiText("Shared or unverified provider sessions will be kept.", undefined, undefined, locale)
    : "";
  if (!tickets.size)
    return (await confirm([message, kept].filter(Boolean).join("\n\n"))) ? tickets : null;
  let include = enabled;
  const description = [
    ...Array.from(providers, ([name, count]) =>
      uiText(
        "{name} · {count, plural, one {# session} other {# sessions}}",
        { name, count },
        undefined,
        locale,
      ),
    ),
    remote ? uiText("This can also erase remote history.", undefined, undefined, locale) : "",
    descendants
      ? uiText("Includes nested agent history where supported.", undefined, undefined, locale)
      : "",
    kept,
  ]
    .filter(Boolean)
    .join("\n");
  const approved = await requestInAppConfirm(message, {
    checked: enabled,
    onChange: (checked) => {
      include = checked;
    },
    label: uiText("Also delete provider history", undefined, undefined, locale),
    description,
    confirmLabel: uiText("Delete permanently", undefined, undefined, locale),
  });
  return approved ? (include ? tickets : new Map()) : null;
}

export function reportHistoryDeletion(outcomes: readonly ThreadHistoryOutcome[], locale: Locale) {
  if (!outcomes.length) return;
  let removed = 0,
    retained = 0,
    unconfirmed = 0;
  const names = new Set<string>();
  for (const result of outcomes) {
    removed += result.removed;
    retained += result.retained;
    unconfirmed += result.unconfirmed;
    for (const detail of result.details) names.add(detail.name);
  }
  const warning = retained + unconfirmed > 0;
  toastManager.add(
    stackedThreadToast({
      type: warning ? "warning" : "success",
      title: warning
        ? uiText("Some provider history may remain", undefined, undefined, locale)
        : uiText("Provider history deleted", undefined, undefined, locale),
      description: [
        uiText(
          "{removed} removed · {retained} kept · {unconfirmed} unconfirmed",
          { removed, retained, unconfirmed },
          undefined,
          locale,
        ),
        Array.from(names).join(", "),
        unconfirmed
          ? uiText("Check the provider before trying again.", undefined, undefined, locale)
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
      data: { hideCopyButton: true },
    }),
  );
}
