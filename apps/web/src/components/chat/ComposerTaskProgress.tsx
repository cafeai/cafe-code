import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { BotIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

import type { WorkLogEntry } from "../../session-logic";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "../subagents/SubagentRosterRow";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { Button } from "../ui/button";
import {
  Drawer,
  DrawerDescription,
  DrawerHeader,
  DrawerPopup,
  DrawerTitle,
  DrawerTrigger,
} from "../ui/drawer";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SessionPlacementButton } from "./SessionRail";
import { TaskProgressDetails } from "./TaskProgressDetails";
import { ScheduledFollowups, type ScheduledFollowupsContext } from "./ScheduledFollowups";
import { deriveWorkflowTasks } from "../../workflowTaskActivity";
import {
  ProviderTasks,
  deriveActiveProviderTasks,
  type ProviderTasksContext,
} from "./ProviderTasks";
import {
  deriveTaskProgressPresentation,
  type ComposerTaskProgressPlan,
} from "./taskProgressPresentation";

export type {
  ComposerTaskProgressPlan,
  ComposerTaskProgressStepStatus,
} from "./taskProgressPresentation";

/**
 * Compact task progress for the composer footer. The trigger intentionally uses
 * Base UI's unified hover/press interaction model: mouse users can inspect the
 * list without clicking, while touch users press and keyboard users focus the
 * native button before activating it with Enter or Space.
 *
 * When the optional session rail is docked, this control is hidden so the
 * checklist is not shown twice.
 */
export const ComposerTaskProgress = memo(function ComposerTaskProgress(props: {
  readonly plan: ComposerTaskProgressPlan | null | undefined;
  readonly subagents?: ReadonlyArray<WorkLogEntry>;
  readonly onOpenSubagentDetail?:
    | ((workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void)
    | undefined;
  readonly sessionRailVisible?: boolean;
  readonly onShowOnSide?: () => void;
  readonly scheduledFollowups?: ScheduledFollowupsContext | undefined;
  readonly providerTasks?: ProviderTasksContext | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly activeTaskCount?: number | undefined;
  readonly activeAgentCount?: number | undefined;
}) {
  const uiLocale = useUiLocale();

  const { plan } = props;
  const [internalOpen, setInternalOpen] = useState(false);
  const open = props.open ?? internalOpen;
  const setOpen = (value: boolean) => {
    if (props.onOpenChange) props.onOpenChange(value);
    else setInternalOpen(value);
  };
  const openModeRef = useRef<"hover" | "press" | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const useBottomDrawer = useHasOnScreenKeyboard();
  const subagents = (props.subagents ?? []).filter(
    (entry): entry is SubagentRosterEntry =>
      entry.subagent !== undefined && isLiveSubagentStatus(entry.subagent.status),
  );
  const hasPlan = Boolean(plan && plan.steps.length > 0);
  const hasSubagents = subagents.length > 0;
  const taskCount = Math.max(
    props.activeTaskCount ?? 0,
    props.providerTasks
      ? deriveActiveProviderTasks(props.providerTasks).length +
          deriveWorkflowTasks(props.providerTasks).filter((task) => task.status === "running")
            .length
      : 0,
  );
  const agentCount = Math.max(props.activeAgentCount ?? 0, subagents.length);
  const activeCount = taskCount + agentCount;
  if (
    props.sessionRailVisible ||
    (!hasPlan && !hasSubagents && !props.scheduledFollowups && !props.providerTasks)
  )
    return null;

  const handleOpenChange = (nextOpen: boolean, details: { readonly reason: string }) => {
    if (details.reason === "trigger-press") {
      // Pointer entry/focus can open the preview immediately before the same
      // user's click/Enter is delivered. Treat that first press as pinning the
      // preview instead of toggling it closed; a later press still toggles it.
      if (!nextOpen && openModeRef.current === "hover") {
        openModeRef.current = "press";
        setOpen(true);
        return;
      }
      openModeRef.current = nextOpen ? "press" : null;
      setOpen(nextOpen);
      return;
    }
    if (details.reason === "trigger-hover" || details.reason === "trigger-focus") {
      if (!nextOpen && props.open && openModeRef.current === null) return;
      // Once pinned by click/tap/keyboard, leaving the hover corridor or moving
      // focus into the scroll region must not close the popover.
      if (!nextOpen && openModeRef.current === "press") return;
      openModeRef.current = nextOpen ? "hover" : null;
      setOpen(nextOpen);
      return;
    }
    if (!nextOpen) openModeRef.current = null;
    setOpen(nextOpen);
  };

  const total = plan?.steps.length ?? 0;
  const { completedCount, currentIndex } = plan
    ? deriveTaskProgressPresentation(plan)
    : { completedCount: 0, currentIndex: 0 };
  const completionPercentage = total > 0 ? (completedCount / total) * 100 : 0;
  const liveLabel = hasPlan
    ? hasSubagents
      ? uiText(
          "Task progress: step {step} of {total}, {count, plural, one {# active subagent} other {# active subagents}}",
          { step: currentIndex, total, count: subagents.length },
          undefined,
          uiLocale,
        )
      : uiText(
          "Task progress: step {step} of {total}",
          { step: currentIndex, total },
          undefined,
          uiLocale,
        )
    : hasSubagents
      ? uiText(
          "{count, plural, one {# active subagent} other {# active subagents}}",
          {
            count: subagents.length,
          },
          undefined,
          uiLocale,
        )
      : activeCount
        ? uiText(
            "{count, plural, one {# active task} other {# active tasks}}",
            {
              count: activeCount,
            },
            undefined,
            uiLocale,
          )
        : uiText("Tasks and scheduled follow-ups", undefined, undefined, uiLocale);

  const triggerContent = (
    <>
      {hasPlan ? (
        <span className="relative size-3 shrink-0" aria-hidden="true">
          <svg className="-rotate-90 size-full" viewBox="0 0 12 12">
            <circle
              cx="6"
              cy="6"
              r="4.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="opacity-20"
            />
            <circle
              cx="6"
              cy="6"
              r="4.5"
              fill="none"
              pathLength="100"
              stroke="currentColor"
              strokeDasharray="100"
              strokeDashoffset={100 - completionPercentage}
              strokeLinecap="round"
              strokeWidth="2"
              className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
              data-completed={completedCount}
              data-task-progress-ring="true"
              data-total={total}
            />
          </svg>
        </span>
      ) : (
        <BotIcon className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      <span aria-live="polite">
        {hasPlan
          ? uiText(
              "Step {value0} / {value1}",
              { value0: currentIndex, value1: total },
              undefined,
              uiLocale,
            )
          : null}
        {hasPlan && hasSubagents ? " · " : null}
        {hasSubagents
          ? uiText(
              "{count, plural, one {# agent} other {# agents}}",
              { count: subagents.length },
              undefined,
              uiLocale,
            )
          : null}
        {!hasPlan && !hasSubagents
          ? uiText(
              "Tasks{value0}",
              { value0: activeCount ? ` · ${activeCount}` : "" },
              undefined,
              uiLocale,
            )
          : null}
        {(hasPlan || hasSubagents) && taskCount
          ? uiText(
              " · {count, plural, one {# task} other {# tasks}}",
              { count: taskCount },
              undefined,
              uiLocale,
            )
          : null}
      </span>
    </>
  );

  const triggerClassName =
    "h-6 shrink-0 gap-1.5 rounded-full border-border bg-muted px-2 text-muted-foreground text-xs tabular-nums before:rounded-full hover:bg-accent hover:text-foreground";

  const taskHeaderStats = (
    <span className="text-muted-foreground text-xs tabular-nums">
      {hasPlan
        ? uiText(
            "{value0} of {value1} completed",
            {
              value0: completedCount,
              value1: total,
            },
            undefined,
            uiLocale,
          )
        : null}
      {hasPlan && hasSubagents ? " · " : null}
      {hasSubagents
        ? uiText("{value0} active", { value0: subagents.length }, undefined, uiLocale)
        : null}
    </span>
  );

  const taskScrollBody = (
    <div
      aria-label={uiText("Task details", undefined, undefined, uiLocale)}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-task-list-scroll="true"
      role="region"
      tabIndex={0}
    >
      {props.providerTasks ? (
        <ProviderTasks context={props.providerTasks} section="workflows" />
      ) : null}
      <TaskProgressDetails
        plan={plan}
        subagents={subagents}
        onOpenSubagentDetail={(selectedEntry, rowTrigger) => {
          openModeRef.current = null;
          setOpen(false);
          props.onOpenSubagentDetail?.(selectedEntry, triggerRef.current ?? rowTrigger);
        }}
      />
      {open && props.scheduledFollowups ? (
        <ScheduledFollowups
          key={`${props.scheduledFollowups.environmentId}:${props.scheduledFollowups.threadId}:${props.scheduledFollowups.modelSelection.instanceId}`}
          context={props.scheduledFollowups}
        />
      ) : null}
      {/* Keep transient ordinary tasks below stable task sections;
          workflow cards retain their original position above the plan. */}
      {props.providerTasks ? <ProviderTasks context={props.providerTasks} section="tasks" /> : null}
    </div>
  );

  if (useBottomDrawer) {
    return (
      <Drawer
        side="bottom"
        snapPoints={[0.6, 0.9]}
        open={open}
        onOpenChange={(nextOpen) => setOpen(nextOpen)}
      >
        <DrawerTrigger
          render={
            <Button
              ref={triggerRef}
              type="button"
              size="xs"
              variant="ghost"
              className={triggerClassName}
              aria-label={uiText(
                "{value0}. Show task list",
                { value0: liveLabel },
                undefined,
                uiLocale,
              )}
              data-composer-task-progress="true"
              data-composer-task-progress-trigger="true"
            />
          }
        >
          {triggerContent}
        </DrawerTrigger>
        <DrawerPopup
          side="bottom"
          showCloseButton={false}
          className="h-[88dvh] max-h-[90dvh] p-0 pb-safe"
          data-composer-task-progress-popup="true"
        >
          <DrawerHeader className="shrink-0 border-b border-border-subtle px-4 pt-1 pb-3">
            <div className="flex items-baseline justify-between gap-3">
              <DrawerTitle className="font-sans text-sm font-semibold leading-5">
                {uiText("Tasks", undefined, undefined, uiLocale)}
              </DrawerTitle>
              <DrawerDescription className="sr-only">
                {uiText("Task details", undefined, undefined, uiLocale)}
              </DrawerDescription>
              <div className="flex shrink-0 items-center gap-1">{taskHeaderStats}</div>
            </div>
          </DrawerHeader>
          {taskScrollBody}
        </DrawerPopup>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        openOnHover
        delay={0}
        closeDelay={100}
        render={
          <Button
            ref={triggerRef}
            type="button"
            size="xs"
            variant="ghost"
            className={triggerClassName}
            aria-label={uiText(
              "{value0}. Show task list",
              { value0: liveLabel },
              undefined,
              uiLocale,
            )}
            data-composer-task-progress="true"
            data-composer-task-progress-trigger="true"
          />
        }
      >
        {triggerContent}
      </PopoverTrigger>

      <PopoverPopup
        side="top"
        align="start"
        sideOffset={8}
        collisionAvoidance={{ fallbackAxisSide: "none" }}
        initialFocus={false}
        className="w-[min(22rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] p-0"
        viewportClassName="overflow-y-hidden p-0 [--viewport-inline-padding:0] not-data-transitioning:overflow-y-hidden"
        data-composer-task-progress-popup="true"
      >
        {/* Base UI temporarily assigns `--available-height: max-content` while
            measuring animated popovers. Combining that intrinsic keyword with
            CSS `min()` invalidates max-height and makes a long task history
            measure at its full natural height. Floating UI then abandons the
            requested top/bottom axis and can strand the popup at the viewport
            edge. Keep measurement bounded by the dynamic viewport. The extra
            rem below the usual page gutter reserves the trigger gap and
            collision clearance that Base UI removes from the final viewport;
            without it, Linux Chromium can leave the last task row clipped by
            the outer popover even though the inner list itself scrolls. */}
        <div className="flex max-h-[min(28rem,calc(100dvh-3rem))] min-h-0 w-full flex-col">
          <div className="shrink-0 border-border-subtle border-b px-4 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <PopoverTitle className="text-sm leading-5">
                {uiText("Tasks", undefined, undefined, uiLocale)}
              </PopoverTitle>
              <div className="flex shrink-0 items-center gap-1">
                {taskHeaderStats}
                {props.onShowOnSide ? (
                  <SessionPlacementButton
                    placement="side"
                    onClick={() => {
                      // Docking hides this component's output without unmounting
                      // its state. Close before handing placement to the parent
                      // so undocking cannot restore a press-open popup and make
                      // the user's first click unexpectedly toggle it closed.
                      openModeRef.current = null;
                      setOpen(false);
                      props.onShowOnSide?.();
                    }}
                  />
                ) : null}
              </div>
            </div>
          </div>

          {taskScrollBody}
        </div>
      </PopoverPopup>
    </Popover>
  );
});
