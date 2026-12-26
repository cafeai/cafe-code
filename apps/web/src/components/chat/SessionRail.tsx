import type { AccountQuotaStatus } from "~/lib/codexRateLimits";
import { useIsTouchOrMobile } from "~/hooks/useMediaQuery";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";
import {
  PanelBottomIcon,
  PanelRightIcon,
  PanelLeftIcon,
  PanelTopIcon,
  SquareIcon,
} from "lucide-react";
import { forwardRef, memo, useEffect, useState, type ReactNode } from "react";

import type { ContextWindowSnapshot } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { PluginViews } from "~/renderPlugins/PluginViews";
import { RailCompanion, usePluginLayout } from "~/renderPlugins/useRenderSlot";
import type { WorkLogEntry } from "../../session-logic";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "../subagents/SubagentRosterRow";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { ContextWindowDetails } from "./ContextWindowDetails";
import {
  useProviderQuota,
  type ProviderQuotaContext,
  type ProviderQuotaState,
} from "./useProviderQuota";
import type { GeminiQuotaTarget } from "./useGeminiQuotaRefresh";
import type { SubagentConcurrencyPresentation } from "../../subagentConcurrency";
import type { CodexContextWindowPresentation } from "../../codexContextWindow";
import { codexRecoveryLabel, type CodexRecoveryPresentation } from "../../codexRecovery";
import { TaskProgressDetails } from "./TaskProgressDetails";
import { ScheduledFollowups, type ScheduledFollowupsContext } from "./ScheduledFollowups";
import { ProviderTasks, hasProviderTaskContent, type ProviderTasksContext } from "./ProviderTasks";
import {
  deriveTaskProgressPresentation,
  type ComposerTaskProgressPlan,
} from "./taskProgressPresentation";

export function SessionPlacementButton(props: {
  readonly placement: "side" | "composer";
  readonly onClick: () => void;
}) {
  const uiLocale = useUiLocale();

  const label =
    props.placement === "side"
      ? uiText("Show on the side", undefined, undefined, uiLocale)
      : uiText("Show in composer", undefined, undefined, uiLocale);
  const layout = usePluginLayout();
  const compact = useIsTouchOrMobile();
  const Icon =
    props.placement === "side"
      ? layout.rail === "left"
        ? PanelLeftIcon
        : PanelRightIcon
      : !compact && layout.composer === "top"
        ? PanelTopIcon
        : PanelBottomIcon;

  return (
    <Button
      size="icon-xs"
      variant="ghost"
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onClick();
      }}
      aria-label={label}
      title={label}
      data-session-rail-dock={props.placement === "side" ? "true" : undefined}
      data-session-rail-undock={props.placement === "composer" ? "true" : undefined}
      className="text-subtle-foreground hover:text-foreground"
    >
      <Icon className="size-3.5" />
    </Button>
  );
}

/**
 * The failed root and still-live children are deliberately separate facts. This
 * compact notice is shared by the Tasks rail and undocked composer. Its clock
 * renders only a received server deadline; reaching zero does not claim that a
 * retry started. Stop is a separate explicit action, so typing/sending a new
 * instruction remains available while the parent is terminal.
 */
export function CodexRecoveryNotice(props: {
  readonly presentation: CodexRecoveryPresentation;
  readonly onStop: () => void;
  readonly disabled?: boolean | undefined;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [nowMs, setNowMs] = useState(Date.now);
  const retryAtMs = props.presentation.retryAtMs;
  useEffect(() => {
    setNowMs(Date.now());
    if (retryAtMs === null || retryAtMs <= Date.now()) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= retryAtMs) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [retryAtMs]);
  const label = uiPresentation.codexRecoveryLabel(props.presentation, nowMs);
  const count = props.presentation.activeAgentCount;
  // Lead with the current whole-chat operation, not the historical failed root.
  // The work log retains that terminal fact; a tooltip explains it without
  // implying that live children or an owned recovery wait have stopped. A local
  // countdown never upgrades received waiting metadata into a running turn.
  const heading =
    props.presentation.stage === "backoff" || props.presentation.stage === "reconnecting"
      ? uiText("Reconnecting", undefined, undefined, uiLocale)
      : props.presentation.stage === "reconciling"
        ? uiText("Checking recovery", undefined, undefined, uiLocale)
        : props.presentation.stage === "uncertain"
          ? uiText("Needs reconciliation", undefined, undefined, uiLocale)
          : uiText("Agents running", undefined, undefined, uiLocale);

  return (
    <div
      data-codex-recovery-notice="true"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border-subtle bg-raised/60 px-3 py-2"
    >
      <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground" role="status">
        <span
          className="font-medium text-foreground"
          title={uiText(
            "The root response failed; this chat still has pending recovery or running agents. Retry numbers count Cafe continuation attempts, separately from provider-managed retries. A + means only a lower bound is known.",
            undefined,
            undefined,
            uiLocale,
          )}
        >
          {heading}
        </span>
        {label && label !== heading ? <span> · {label}</span> : null}
        {count > 0 ? (
          <span>
            {" "}
            ·{" "}
            {uiText(
              "{count, plural, one {{count} agent active} other {{count} agents active}}",
              {
                count,
              },
              undefined,
              uiLocale,
            )}
          </span>
        ) : null}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 shrink-0 gap-1.5 px-2 text-muted-foreground hover:text-foreground"
        disabled={props.disabled}
        onClick={props.onStop}
        aria-label={uiText("Stop recovery and running agents", undefined, undefined, uiLocale)}
        title={uiText(
          "Stop pending recovery and all running agents in this chat",
          undefined,
          undefined,
          uiLocale,
        )}
      >
        <SquareIcon aria-hidden="true" className="size-3" />
        {uiText("Stop", undefined, undefined, uiLocale)}
      </Button>
    </div>
  );
}

interface SessionRailProps {
  readonly isTurnRunning?: boolean;
  readonly visualState?: string | undefined;
  readonly plan: ComposerTaskProgressPlan | null | undefined;
  readonly subagents?: ReadonlyArray<WorkLogEntry>;
  readonly onOpenSubagentDetail?:
    | ((workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void)
    | undefined;
  readonly usage: ContextWindowSnapshot | null;
  readonly rateLimits?: ServerProviderAccountRateLimits | null | undefined;
  readonly quotaStatus?: AccountQuotaStatus | undefined;
  readonly quotaContext?: ProviderQuotaContext | undefined;
  readonly sessionQuota?: ProviderQuotaState | undefined;
  readonly geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  readonly usageResetAction?: ReactNode;
  readonly subagentConcurrency?: SubagentConcurrencyPresentation | null;
  readonly codexContextWindow?: CodexContextWindowPresentation | null;
  readonly onShowInComposer: () => void;
  readonly scheduledFollowups?: ScheduledFollowupsContext | undefined;
  readonly providerTasks?: ProviderTasksContext | undefined;
  readonly codexRecovery?: CodexRecoveryPresentation | null | undefined;
  readonly onStopCodexRecovery?: (() => void) | undefined;
  readonly codexRecoveryStopDisabled?: boolean;
  readonly active?: boolean;
  readonly docked?: boolean;
  readonly className?: string;
}

export const SessionRail = memo(
  forwardRef<HTMLDivElement, SessionRailProps>(function SessionRail(props, ref) {
    const uiLocale = useUiLocale();
    const { rail } = usePluginLayout();

    // A standalone rail owns its subscription. A chat supplies the very same
    // observation to the rail and the pane, including a portaled mobile rail.
    const localQuota = useProviderQuota(
      props.sessionQuota ? undefined : props.quotaContext,
      props.active ?? true,
    );
    const sessionQuota = props.active === false ? localQuota : (props.sessionQuota ?? localQuota);
    const plan = props.plan;
    const hasPlan = Boolean(plan && plan.steps.length > 0);
    const subagents = (props.subagents ?? []).filter(
      (entry): entry is SubagentRosterEntry =>
        entry.subagent !== undefined && isLiveSubagentStatus(entry.subagent.status),
    );
    const hasSubagents = subagents.length > 0;
    const hasProviderTasks = props.providerTasks && hasProviderTaskContent(props.providerTasks);
    const { completedCount } = plan ? deriveTaskProgressPresentation(plan) : { completedCount: 0 };
    const total = plan?.steps.length ?? 0;

    return (
      <div
        ref={ref}
        tabIndex={-1}
        data-session-rail="true"
        data-visual-running={props.isTurnRunning ?? false}
        data-visual-state={props.visualState}
        className={cn(
          // Docking slides the rail in from its edge (docs/style-guide.md §8).
          "flex min-h-0 w-full flex-1 flex-col outline-none",
          rail === "left" && props.docked ? "animate-enter-from-start" : "animate-enter-from-end",
          props.className,
        )}
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border-subtle px-3">
          <div data-session-rail-summary="" className="flex min-w-0 items-baseline gap-2">
            <h2 className="text-sm font-medium leading-5">
              {uiText("Tasks", undefined, undefined, uiLocale)}
            </h2>
            {hasPlan || hasSubagents ? (
              <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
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
            ) : null}
          </div>
          <SessionPlacementButton placement="composer" onClick={props.onShowInComposer} />
        </div>

        <PluginViews placement="rail" running={props.isTurnRunning ?? false} />
        <ScrollArea data-session-rail-scroll="" className="min-h-0 flex-1">
          <div
            aria-label={uiText("Task details", undefined, undefined, uiLocale)}
            className="p-3"
            data-session-rail-tasks="true"
            data-task-list-scroll="true"
          >
            {props.codexRecovery && props.onStopCodexRecovery ? (
              <div className="mb-3">
                <CodexRecoveryNotice
                  presentation={props.codexRecovery}
                  onStop={props.onStopCodexRecovery}
                  disabled={props.codexRecoveryStopDisabled}
                />
              </div>
            ) : null}
            {props.providerTasks ? (
              <ProviderTasks context={props.providerTasks} section="workflows" />
            ) : null}
            {hasPlan || hasSubagents ? (
              <TaskProgressDetails
                plan={plan}
                subagents={subagents}
                onOpenSubagentDetail={props.onOpenSubagentDetail}
              />
            ) : !hasProviderTasks && !props.scheduledFollowups ? (
              <p className="text-ui text-subtle-foreground">
                {uiText("No tasks yet.", undefined, undefined, uiLocale)}
              </p>
            ) : null}
            {props.scheduledFollowups ? (
              <ScheduledFollowups
                key={`${props.scheduledFollowups.environmentId}:${props.scheduledFollowups.threadId}:${props.scheduledFollowups.modelSelection.instanceId}`}
                context={props.scheduledFollowups}
              />
            ) : null}
            {/* Short-lived task rows stay last so their arrival/retirement
                cannot move the existing checklist or Scheduled section. */}
            {props.providerTasks ? (
              <ProviderTasks context={props.providerTasks} section="tasks" />
            ) : null}
          </div>
        </ScrollArea>
        <RailCompanion running={props.isTurnRunning ?? false} />

        {/* Reserve part of this rail's actual allocation for its header/tasks,
            even when a plan shares the side column. The min-height flex chain
            shrinks only the quota list; reset availability stays below it. */}
        <div
          className="flex max-h-[70%] min-h-0 shrink-0 flex-col border-t border-border-subtle px-3 py-3"
          data-session-rail-usage="true"
        >
          <ContextWindowDetails
            usage={props.usage}
            rateLimits={props.rateLimits}
            quotaStatus={props.quotaStatus}
            sessionQuota={sessionQuota}
            geminiQuotaTarget={props.geminiQuotaTarget}
            selectedModel={props.quotaContext?.selectedModel}
            usageResetAction={props.usageResetAction}
            layout="panel"
            subagentConcurrency={props.subagentConcurrency}
            codexContextWindow={props.codexContextWindow}
          />
        </div>
      </div>
    );
  }),
);

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { codexRecoveryLabel };
