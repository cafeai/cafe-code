import type { AccountQuotaStatus } from "~/lib/codexRateLimits";
import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";
import { useState } from "react";
import { useVisualSignals } from "~/renderPlugins/useRenderSlot";
import { useQuotaWarning } from "~/renderPlugins/quotaWarning";

import { cn } from "~/lib/utils";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "~/lib/contextWindow";
import { useHasOnScreenKeyboard, useIsMobile } from "../../hooks/useMediaQuery";
import {
  Drawer,
  DrawerDescription,
  DrawerHeader,
  DrawerPopup,
  DrawerTitle,
  DrawerTrigger,
} from "../ui/drawer";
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
  quotaStatus?: AccountQuotaStatus | undefined;
  quotaContext?: ProviderQuotaContext | undefined;
  geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  onShowOnSide?: () => void;
  subagentConcurrency?: SubagentConcurrencyPresentation | null | undefined;
  codexContextWindow?: CodexContextWindowPresentation | null | undefined;
}) {
  const uiLocale = useUiLocale();

  const { usage } = props;
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const isTouchDevice = useHasOnScreenKeyboard();
  const useBottomSheet = isMobile || isTouchDevice;
  const sessionQuota = useProviderQuota(props.quotaContext, open);
  const signals = useVisualSignals();
  const quotaWarning = useQuotaWarning({
    connected: signals.has("quotaWarning") && open && props.quotaContext?.connected === true,
    sessionQuota,
    selectedModel: props.quotaContext?.selectedModel,
  });
  const usedPercentage = formatPercentage(usage?.usedPercentage ?? null);
  const normalizedPercentage = Math.max(0, Math.min(100, usage?.usedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (normalizedPercentage / 100) * circumference;

  const triggerButton = (
    <button
      type="button"
      data-visual-quota-warning={quotaWarning || undefined}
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
  );

  const details = (
    <ContextWindowDetails
      usage={usage}
      rateLimits={props.accountRateLimits}
      quotaStatus={props.quotaStatus}
      sessionQuota={sessionQuota}
      geminiQuotaTarget={open ? props.geminiQuotaTarget : undefined}
      selectedModel={props.quotaContext?.selectedModel}
      layout={useBottomSheet ? "panel" : "popover"}
      subagentConcurrency={props.subagentConcurrency}
      codexContextWindow={props.codexContextWindow}
      {...(!useBottomSheet && props.onShowOnSide
        ? {
            headerAction: <SessionPlacementButton placement="side" onClick={props.onShowOnSide} />,
          }
        : {})}
    />
  );

  if (useBottomSheet) {
    return (
      <Drawer side="bottom" open={open} onOpenChange={setOpen}>
        <DrawerTrigger render={triggerButton} />
        <DrawerPopup
          side="bottom"
          showCloseButton={false}
          className="max-h-[75dvh] pb-5"
          data-context-window-sheet="true"
        >
          <DrawerHeader className="sr-only">
            <DrawerTitle>{uiText("Usage", undefined, undefined, uiLocale)}</DrawerTitle>
            <DrawerDescription>
              {uiText("Context window and provider quota details.", undefined, undefined, uiLocale)}
            </DrawerDescription>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-1 pb-1">
            {details}
          </div>
        </DrawerPopup>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger openOnHover delay={150} closeDelay={0} render={triggerButton} />
      <PopoverPopup
        tooltipStyle
        side="top"
        align="end"
        sideOffset={8}
        className="w-max max-w-[calc(100vw-1.5rem)] px-3 py-2.5"
      >
        {details}
      </PopoverPopup>
    </Popover>
  );
}
