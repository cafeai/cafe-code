import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { CircleCheckIcon, CircleIcon } from "lucide-react";
import { memo } from "react";

import type { WorkLogEntry } from "../../session-logic";
import { cn } from "~/lib/utils";
import { Spinner } from "../ui/spinner";
import {
  isLiveSubagentStatus,
  SubagentRosterRow,
  type SubagentRosterEntry,
} from "../subagents/SubagentRosterRow";
import {
  displayTaskProgressSteps,
  sanitizePlanText,
  TASK_PROGRESS_STATUS_LABELS,
  type ComposerTaskProgressPlan,
} from "./taskProgressPresentation";

export const TaskProgressDetails = memo(function TaskProgressDetails(props: {
  readonly plan: ComposerTaskProgressPlan | null | undefined;
  readonly subagents?: ReadonlyArray<WorkLogEntry>;
  readonly onOpenSubagentDetail?:
    | ((workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void)
    | undefined;
}) {
  const uiLocale = useUiLocale();

  const plan = props.plan;
  const hasPlan = Boolean(plan && plan.steps.length > 0);
  const subagents = (props.subagents ?? []).filter(
    // Tasks is the current-work surface; Atrium owns the historical roster.
    // Reuse the canonical derived status, never elapsed time or label text.
    (entry): entry is SubagentRosterEntry =>
      entry.subagent !== undefined && isLiveSubagentStatus(entry.subagent.status),
  );
  const displaySteps = plan ? displayTaskProgressSteps(plan) : [];

  return (
    <>
      {subagents.length > 0 ? (
        <section
          aria-label={uiText("Active subagents", undefined, undefined, uiLocale)}
          className={cn(hasPlan && "mb-3 border-border-subtle border-b pb-3")}
          data-composer-subagent-list="true"
        >
          <p className="mb-1 text-xs font-medium text-muted-foreground">
            {uiText("Active subagents", undefined, undefined, uiLocale)}
          </p>
          <div className="space-y-0.5">
            {subagents.map((entry) => (
              <SubagentRosterRow
                key={`task-progress-subagent:${entry.id}`}
                entry={entry}
                compact
                onOpen={(selectedEntry, rowTrigger) => {
                  props.onOpenSubagentDetail?.(selectedEntry, rowTrigger);
                }}
              />
            ))}
          </div>
        </section>
      ) : null}

      {plan?.explanation ? (
        <p className="mb-3 whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">
          {sanitizePlanText(plan.explanation)}
        </p>
      ) : null}

      {hasPlan ? (
        <ol
          aria-label={uiText("Task list", undefined, undefined, uiLocale)}
          className="space-y-3"
          data-composer-task-progress-list="true"
        >
          {displaySteps.map((step) => {
            const { status } = step;
            const label = TASK_PROGRESS_STATUS_LABELS[status];

            return (
              <li
                // Provider plans do not currently carry durable step ids. The
                // printable description plus its duplicate occurrence stays
                // stable across status updates and remains unique when a plan
                // intentionally repeats the same task.
                key={step.key}
                aria-current={status === "current" ? "step" : undefined}
                className="flex min-w-0 items-start gap-2.5"
                data-composer-task-progress-step="true"
                data-task-status={status}
              >
                <span
                  className={cn(
                    "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center",
                    status === "completed" && "text-status-done",
                    status === "current" && "text-status-running",
                    status === "pending" && "text-subtle-foreground",
                  )}
                  aria-hidden="true"
                >
                  {status === "completed" ? (
                    <CircleCheckIcon className="size-4" strokeWidth={2} />
                  ) : status === "current" ? (
                    <Spinner
                      aria-hidden="true"
                      className="size-4 motion-reduce:animate-none"
                      strokeWidth={2}
                    />
                  ) : (
                    <CircleIcon className="size-4" strokeWidth={1.75} />
                  )}
                </span>

                <div
                  className={cn(
                    "min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-5 [overflow-wrap:anywhere]",
                    status === "current" && "font-medium text-foreground",
                    status !== "current" && "text-muted-foreground",
                  )}
                >
                  <span className="sr-only">{label}: </span>
                  {step.text}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </>
  );
});
