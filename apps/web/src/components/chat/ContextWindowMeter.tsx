import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "~/lib/contextWindow";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ContextWindowDetails } from "./ContextWindowDetails";
import { SessionPlacementButton } from "./SessionRail";
import type { SubagentConcurrencyPresentation } from "../../subagentConcurrency";
import type { CodexContextWindowPresentation } from "../../codexContextWindow";
import { useProviderQuota, type ProviderQuotaContext } from "./useProviderQuota";
import type { GeminiQuotaTarget } from "./useGeminiQuotaRefresh";

function formatPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

export function ContextWindowMeter(props: {
  usage: ContextWindowSnapshot | null;
  accountRateLimits?: ServerProviderAccountRateLimits | null | undefined;
  showAntigravityQuotaStatus?: boolean | undefined;
  quotaContext?: ProviderQuotaContext | undefined;
  geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  onShowOnSide?: () => void;
  subagentConcurrency?: SubagentConcurrencyPresentation | null | undefined;
  codexContextWindow?: CodexContextWindowPresentation | null | undefined;
}) {
  const uiLocale = useUiLocale();

  const { usage } = props;
  const [open, setOpen] = useState(false);
  const sessionQuota = useProviderQuota(props.quotaContext, open);
  const usedPercentage = formatPercentage(usage?.usedPercentage ?? null);
  const normalizedPercentage = Math.max(0, Math.min(100, usage?.usedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (normalizedPercentage / 100) * circumference;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={0}
        render={
          <button
            type="button"
            className="focus-ring group inline-flex items-center justify-center rounded-full transition-opacity duration-(--duration-fast) hover:opacity-85"
            aria-label={
              !usage
                ? uiText("Usage", undefined, undefined, uiLocale)
                : usage.maxTokens !== null && usedPercentage
                  ? uiText(
                      "Context window {value0} used",
                      { value0: usedPercentage },
                      undefined,
                      uiLocale,
                    )
                  : uiText(
                      "Context window {value0} tokens used",
                      {
                        value0: formatContextWindowTokens(usage.usedTokens),
                      },
                      undefined,
                      uiLocale,
                    )
            }
          >
            <span className="relative flex h-6 w-6 items-center justify-center">
              <svg
                viewBox="0 0 24 24"
                className="-rotate-90 absolute inset-0 h-full w-full transform-gpu"
                aria-hidden="true"
              >
                <circle
                  cx="12"
                  cy="12"
                  r={radius}
                  fill="none"
                  stroke="color-mix(in oklab, var(--color-muted) 70%, transparent)"
                  strokeWidth="3"
                />
                <circle
                  cx="12"
                  cy="12"
                  r={radius}
                  fill="none"
                  stroke="var(--color-muted-foreground)"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  className="transition-[stroke-dashoffset] duration-500 ease-out motion-reduce:transition-none"
                />
              </svg>
              <span
                className={cn(
                  // The gauge numeral is a glyph inside a 24px ring, a deliberate
                  // exception to the 11px text floor. Rem units keep it scaling
                  // with the ring at every interface size.
                  "relative flex size-[0.9375rem] items-center justify-center rounded-full bg-background text-[0.5rem] font-medium tabular-nums",
                  "text-muted-foreground",
                )}
              >
                {!usage
                  ? "—"
                  : usage.usedPercentage !== null
                    ? Math.round(usage.usedPercentage)
                    : formatContextWindowTokens(usage.usedTokens)}
              </span>
            </span>
          </button>
        }
      />
      <PopoverPopup tooltipStyle side="top" align="end" className="w-max max-w-none px-3 py-2">
        <ContextWindowDetails
          usage={usage}
          rateLimits={props.accountRateLimits}
          showAntigravityQuotaStatus={props.showAntigravityQuotaStatus}
          sessionQuota={sessionQuota}
          geminiQuotaTarget={open ? props.geminiQuotaTarget : undefined}
          selectedModel={props.quotaContext?.selectedModel}
          layout="popover"
          subagentConcurrency={props.subagentConcurrency}
          codexContextWindow={props.codexContextWindow}
          {...(props.onShowOnSide
            ? {
                headerAction: (
                  <SessionPlacementButton placement="side" onClick={props.onShowOnSide} />
                ),
              }
            : {})}
        />
      </PopoverPopup>
    </Popover>
  );
}
