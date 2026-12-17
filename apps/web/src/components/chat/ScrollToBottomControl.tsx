import { uiText } from "@cafecode/shared/i18n";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { useUiLocale } from "~/i18n";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { TimelineScrollControlMode } from "./MessagesTimeline.helpers";

/**
 * Icon-only square scroll control mounted in the top-right corner of the chat
 * timeline. Switches between jumping to the bottom of the timeline and jumping
 * to the top of the current message without colliding with the scrollbar.
 */
export function ScrollToBottomControl({
  mode = "bottom",
  onScrollToBottom,
  onScrollToCurrentMessageTop,
}: {
  readonly mode?: TimelineScrollControlMode;
  readonly onScrollToBottom: () => void;
  readonly onScrollToCurrentMessageTop?: () => void;
}) {
  const uiLocale = useUiLocale();
  const label =
    mode === "current-message-top"
      ? uiText("Scroll to top of current message", undefined, undefined, uiLocale)
      : uiText("Scroll to bottom", undefined, undefined, uiLocale);

  const handleClick = () => {
    if (mode === "current-message-top") {
      onScrollToCurrentMessageTop?.();
      return;
    }
    onScrollToBottom();
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            data-scroll-to-bottom-control="true"
            data-scroll-to-bottom-primary="true"
            data-scroll-control-mode={mode}
            aria-label={label}
            onClick={handleClick}
            className="pointer-events-auto size-8 rounded-md border-border-strong/80 bg-popover/90 text-foreground/85 shadow-sm backdrop-blur-sm transition-[background-color,border-color,color,opacity,scale] duration-(--duration-fast) ease-out hover:border-border-strong hover:bg-popover hover:text-foreground active:scale-95 animate-enter-fade before:rounded-[calc(var(--radius-md)-1px)] sm:size-7 [&_svg]:opacity-100"
          />
        }
      >
        {mode === "current-message-top" ? (
          <ChevronUpIcon className="size-4 sm:size-3.5" aria-hidden="true" />
        ) : (
          <ChevronDownIcon className="size-4 sm:size-3.5" aria-hidden="true" />
        )}
      </TooltipTrigger>
      <TooltipPopup
        side="bottom"
        align="end"
        role="tooltip"
        className="no-drag pointer-events-none"
      >
        {label}
      </TooltipPopup>
    </Tooltip>
  );
}
