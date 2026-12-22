import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";

import { cn } from "~/lib/utils";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "~/lib/contextWindow";
import { formatTokensPerSecond } from "~/lib/generationRate";
import { formatCodexRateLimitPresentation, type AccountQuotaStatus } from "~/lib/codexRateLimits";
import { useUiStateStore } from "../../uiStateStore";
import { ProviderAccountQuotaDetails, UsageMeterBar } from "../ProviderAccountQuotaDetails";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import type { ProviderQuotaState } from "./useProviderQuota";
import type { GeminiQuotaTarget } from "./useGeminiQuotaRefresh";
import { SubagentConcurrencyDetails } from "./SubagentConcurrencyControl";
import { CodexContextWindowDetails } from "./CodexContextWindowControl";
import {
  formatCodexContextWindowOverride,
  type CodexContextWindowPresentation,
} from "../../codexContextWindow";
import {
  formatSubagentConcurrencyLimit,
  type SubagentConcurrencyPresentation,
} from "../../subagentConcurrency";

/** Section label in the docked rail, matching its "Scheduled" heading. */
const PANEL_SECTION_LABEL_CLASS_NAME = "text-xs font-medium text-muted-foreground";
type ContextWindowLayout = "popover" | "panel";

function formatPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

/** Keep the capacity phrase's existing span while the complete context summary
 * remains reorderable. This pure, code-owned wrapper has no action authority. */
function renderContextCapacity(parts: (string | ReactNode)[]): ReactNode {
  return <span>{parts}</span>;
}

export function ContextWindowDetails(props: {
  readonly usage: ContextWindowSnapshot | null | undefined;
  readonly rateLimits?: ServerProviderAccountRateLimits | null | undefined;
  readonly quotaStatus?: AccountQuotaStatus | undefined;
  readonly sessionQuota?: ProviderQuotaState | undefined;
  readonly geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  readonly selectedModel?: string | null | undefined;
  readonly layout?: ContextWindowLayout;
  readonly headerAction?: ReactNode;
  readonly usageResetAction?: ReactNode;
  readonly subagentConcurrency?: SubagentConcurrencyPresentation | null | undefined;
  readonly codexContextWindow?: CodexContextWindowPresentation | null | undefined;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const contextWindowCollapsed = useUiStateStore((state) => state.contextWindowCollapsed);
  const setContextWindowCollapsed = useUiStateStore((state) => state.setContextWindowCollapsed);

  const usage = props.usage ?? null;
  const layout = props.layout ?? "popover";
  const quota = uiPresentation.formatCodexRateLimitPresentation(props.rateLimits, {
    compactDetails: true,
    trackQuotaAge: props.quotaStatus !== undefined,
  });
  const useUsageHeading = props.sessionQuota !== undefined || props.quotaStatus === "muse";
  const hasAccountQuota =
    quota !== null || props.sessionQuota !== undefined || props.quotaStatus !== undefined;
  const hasSubagentLimit = formatSubagentConcurrencyLimit(props.subagentConcurrency) !== null;
  const hasContextOverride =
    formatCodexContextWindowOverride(props.codexContextWindow, uiLocale) !== null;

  if (!usage && !hasAccountQuota && !hasSubagentLimit && !hasContextOverride) {
    return (
      <p className="text-ui text-subtle-foreground">
        {uiText("Waiting for usage from this chat.", undefined, undefined, uiLocale)}
      </p>
    );
  }

  const contextLabel = uiText("Context window", undefined, undefined, uiLocale);
  return (
    <div
      className={cn(
        "leading-tight",
        layout === "panel" ? "flex min-h-0 flex-col gap-2.5" : "space-y-1.5",
      )}
    >
      {usage ? (
        <Collapsible
          className="min-w-0 shrink-0"
          open={!contextWindowCollapsed}
          onOpenChange={(open) => setContextWindowCollapsed(!open)}
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <CollapsibleTrigger className="focus-ring group flex w-full min-w-0 items-center gap-1 rounded-sm text-left text-xs font-medium text-foreground hover:text-foreground/85">
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground transition-transform duration-(--duration-fast) group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">{contextLabel}</span>
            </CollapsibleTrigger>
            {layout === "popover" ? props.headerAction : null}
          </div>
          <CollapsiblePanel className="h-auto overflow-visible transition-none duration-0">
            <ContextWindowUsage usage={usage} layout={layout} />
          </CollapsiblePanel>
        </Collapsible>
      ) : layout === "popover" && (!useUsageHeading || props.headerAction) ? (
        <div className="flex items-center justify-between gap-2">
          <div className="label-overline">
            {useUsageHeading ? uiText("Usage", undefined, undefined, uiLocale) : contextLabel}
          </div>
          {props.headerAction}
        </div>
      ) : !useUsageHeading ? (
        <div className={PANEL_SECTION_LABEL_CLASS_NAME}>{contextLabel}</div>
      ) : null}

      {hasAccountQuota ? (
        <div
          className={cn(
            "text-xs",
            layout === "panel" ? "flex min-h-0 flex-col" : "space-y-1",
            usage && "border-t border-border-subtle pt-2",
            layout === "panel" && usage && "mt-1",
          )}
        >
          <ProviderAccountQuotaDetails
            presentation={quota}
            quotaStatus={props.quotaStatus}
            sessionQuota={props.sessionQuota}
            geminiQuotaTarget={props.geminiQuotaTarget}
            selectedModel={props.selectedModel}
            layout={layout}
            action={props.usageResetAction}
          />
        </div>
      ) : null}
      {hasSubagentLimit || hasContextOverride ? (
        // These are adjacent policy summaries, not separate usage sections.
        // One shared divider preserves the single-row boundary while keeping
        // the outer usage/quota section gap out of the space between policies.
        <div className="flex flex-col gap-1 border-t border-border-subtle pt-2">
          {hasSubagentLimit ? (
            <SubagentConcurrencyDetails presentation={props.subagentConcurrency} />
          ) : null}
          {hasContextOverride ? (
            <CodexContextWindowDetails presentation={props.codexContextWindow} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ContextWindowUsage({
  usage,
  layout,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly layout: ContextWindowLayout;
}) {
  const uiLocale = useUiLocale();
  const usedPercentage = formatPercentage(usage.usedPercentage);
  const hasProcessed = (usage.totalProcessedTokens ?? 0) > usage.usedTokens;
  const generationRate = usage.generationRate;

  return (
    <div className={cn("animate-enter-rise", layout === "panel" ? "space-y-2.5 pt-2.5" : "pt-1.5")}>
      {layout === "panel" ? (
        <UsageMeterBar percent={usage.usedPercentage ?? 0} testId="context" />
      ) : null}
      <div data-context-window-facts className="flex min-w-0 flex-col gap-1 leading-tight">
        {usage.maxTokens !== null && usedPercentage ? (
          <div
            className={cn(
              "text-foreground",
              layout === "panel"
                ? "text-ui font-medium tabular-nums"
                : "whitespace-nowrap text-xs font-medium tabular-nums",
              "leading-tight",
            )}
          >
            <UiMessage
              message={
                "<percentage></percentage><separator></separator><used></used><divider></divider><capacity>{maximum} context used</capacity>"
              }
              values={{
                maximum: formatContextWindowTokens(usage.maxTokens ?? null),
                capacity: renderContextCapacity,
              }}
              slots={{
                percentage: <span>{usedPercentage}</span>,
                separator: <span className="mx-1">⋅</span>,
                used: <span>{formatContextWindowTokens(usage.usedTokens)}</span>,
                divider: <span>/</span>,
              }}
            />
          </div>
        ) : (
          <div
            className={
              layout === "panel"
                ? "text-ui leading-tight text-foreground tabular-nums"
                : "text-sm leading-tight text-foreground"
            }
          >
            {uiText(
              "{tokens} tokens used so far",
              { tokens: formatContextWindowTokens(usage.usedTokens) },
              undefined,
              uiLocale,
            )}
          </div>
        )}

        {hasProcessed || generationRate ? (
          <div
            className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs leading-tight text-muted-foreground tabular-nums"
            data-context-window-statistics
          >
            {hasProcessed ? (
              <span
                className="min-w-0 max-w-full"
                title={uiText(
                  "Total processed: {tokens} tokens",
                  { tokens: formatContextWindowTokens(usage.totalProcessedTokens ?? null) },
                  undefined,
                  uiLocale,
                )}
              >
                {uiText(
                  "Processed: {tokens}",
                  { tokens: formatContextWindowTokens(usage.totalProcessedTokens ?? null) },
                  undefined,
                  uiLocale,
                )}
              </span>
            ) : null}
            {generationRate ? (
              <span className="min-w-0 max-w-full">
                {uiText(
                  "Speed: {rate} tok/s",
                  { rate: formatTokensPerSecond(generationRate) },
                  undefined,
                  uiLocale,
                )}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { formatCodexRateLimitPresentation };
