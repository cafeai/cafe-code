import type {
  AstreaMigrationInput,
  AstreaMigrationResult,
  EnvironmentId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useState } from "react";
import { useUiLocale } from "~/i18n";
import { Button } from "../ui/button";

export type AstreaMigrationTarget = Pick<
  AstreaMigrationInput,
  "instanceId" | "threadId" | "contentScope"
>;

/** Only an explicit review reads the local inventory. The server binds its
 * short-lived confirmation to that account and inventory and rejects changes. */
export function AstreaMigrationReview({
  environmentId,
  target,
  enabled,
  onMigrated,
}: {
  environmentId: EnvironmentId;
  target: AstreaMigrationTarget;
  enabled: boolean;
  onMigrated?: () => void;
}) {
  const locale = useUiLocale();
  const [review, setReview] = useState<AstreaMigrationResult>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const run = async (action: AstreaMigrationInput["action"]) => {
    const confirmation = action === "migrate" ? review?.confirmation : undefined;
    if (
      !enabled ||
      pending ||
      (action === "migrate" && (!confirmed || !confirmation || review?.state !== "ready"))
    )
      return;
    setPending(true);
    setConfirmed(false);
    setFailed(false);
    try {
      const { requireEnvironmentConnection } = await import("../../environments/runtime");
      const result = await requireEnvironmentConnection(
        environmentId,
      ).client.orchestration.astreaMigration({
        ...target,
        action,
        ...(confirmation ? { confirmation } : {}),
      });
      setReview(result);
      if (result.state === "migrated" || result.state === "native") onMigrated?.();
    } catch {
      setReview(undefined);
      setFailed(true);
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">
        {uiText("Local history", undefined, undefined, locale)}
      </h3>
      <div className="space-y-2 text-xs text-muted-foreground" aria-live="polite">
        {review?.state === "native" ? (
          <p>
            {uiText(
              "Cafe Code found no local history for this chat.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        ) : null}
        {review?.state === "migrated" ? (
          <p>
            {uiText(
              "AstreaAI saved this chat. Cafe Code removed the reviewed local history.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        ) : null}
        {review?.state === "blocked" ? (
          <p>
            {uiText(
              "Stop the provider before trying again. Some local records may not support migration.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        ) : null}
        {failed ? (
          <p role="alert">
            {uiText(
              "Check your AstreaAI account and review this chat on the host device.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        ) : null}
        {review?.state === "ready" ? (
          <>
            <p>
              {uiText(
                "This chat contains {messages} messages, {events} events and {attachments} attachments.",
                {
                  messages: review.messageCount,
                  events: review.eventCount,
                  attachments: review.attachmentCount,
                },
                undefined,
                locale,
              )}
            </p>
            <p>
              {uiText(
                "This removes the reviewed local history after AstreaAI saves it. Earlier browser drafts, queues and backups may remain.",
                undefined,
                undefined,
                locale,
              )}
            </p>
            <label className="flex items-start gap-2 text-foreground">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={!enabled || pending}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span>
                {uiText(
                  "I agree to remove the reviewed Cafe Code history for this chat.",
                  undefined,
                  undefined,
                  locale,
                )}
              </span>
            </label>
          </>
        ) : null}
      </div>
      {review?.state !== "native" && review?.state !== "migrated" ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!enabled || pending}
            onClick={() => void run("preview")}
          >
            {uiText("Review local history", undefined, undefined, locale)}
          </Button>
          {review?.state === "ready" ? (
            <Button
              type="button"
              size="sm"
              disabled={!enabled || pending || !confirmed || !review.confirmation}
              onClick={() => void run("migrate")}
            >
              {uiText("Move to AstreaAI", undefined, undefined, locale)}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
