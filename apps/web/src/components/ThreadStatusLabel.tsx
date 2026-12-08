import { useUiPresentation } from "~/i18n";
import { memo } from "react";
import type { ThreadStatusPill } from "./Sidebar.logic";
import { threadStatusDisplayLabel } from "./Sidebar.logic";
import { cn } from "~/lib/utils";
import { Spin, Spinner } from "./ui/spinner";

// Presentation-only status primitives. They live apart from
// ThreadStatusIndicators (which reads git/runtime state for PR badges) so
// lightweight surfaces such as Desk tabs can render chat state without
// importing transport modules.

/**
 * The shared status indicator (docs/style-guide.md §2). Working and connecting
 * use a spinner; other visible states use the `--thread-status-dot-size` token.
 * Sidebar rows, collapsed
 * projects, the hidden-chats toggle, Desk tabs and the command palette all
 * draw the same indicator and colour.
 */
const CLOCK_SVG_PROPS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.5,
  strokeLinecap: "round",
} as const;

/**
 * Scheduled follow-up indicator: a small clock whose hands sweep on the same
 * stepped, pausable `animate-spin` token as the working spinner, but muted
 * rather than accent-coloured because nothing is running yet. Reduced motion
 * leaves a static clock face.
 *
 * Each hand is its own layer over the face, rotated by a {@link Spin} wrapper,
 * because a rotation on an element inside an `<svg>` runs on the main thread
 * (see Spin). The step counts keep both hands on the shared status beat
 * (lib/statusAnimationBeat.ts): the minute hand steps 24 times a second (4s,
 * 96 steps) and the hour hand 12 times a second (48s, 576 steps). The hour
 * hand's static offset uses the independent `rotate` property so it composes
 * with the animated `transform`.
 */
function ScheduledClock({ className }: { className?: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      data-slot="thread-status-dot"
      data-spinning="true"
      data-clock="true"
      className={cn("thread-status-dot relative text-muted-foreground", className)}
    >
      <svg {...CLOCK_SVG_PROPS} className="block size-full">
        <circle cx="12" cy="12" r="9.5" />
      </svg>
      <Spin
        className="absolute inset-0 motion-reduce:animate-none"
        style={
          {
            "--cafe-spin-duration": "48s",
            "--cafe-spin-steps": "576",
            rotate: "60deg",
          } as React.CSSProperties
        }
      >
        <svg {...CLOCK_SVG_PROPS}>
          <line x1="12" y1="12" x2="12" y2="8.5" />
        </svg>
      </Spin>
      <Spin
        className="absolute inset-0 motion-reduce:animate-none"
        style={
          {
            "--cafe-spin-duration": "4s",
            "--cafe-spin-steps": "96",
          } as React.CSSProperties
        }
      >
        <svg {...CLOCK_SVG_PROPS}>
          <line x1="12" y1="12" x2="12" y2="6" />
        </svg>
      </Spin>
    </span>
  );
}

export function ThreadStatusDot({
  status,
  className,
}: {
  status: Pick<ThreadStatusPill, "dotClass" | "pulse" | "clock">;
  className?: string;
}) {
  if (status.clock) return <ScheduledClock className={className} />;
  if (status.pulse)
    return (
      <Spinner
        aria-hidden="true"
        strokeWidth={2.5}
        data-slot="thread-status-dot"
        data-spinning="true"
        className={cn(
          "thread-status-dot text-status-running-foreground motion-reduce:animate-none",
          className,
        )}
      />
    );
  return (
    <span
      aria-hidden="true"
      data-slot="thread-status-dot"
      data-spinning={status.pulse}
      className={cn("thread-status-dot rounded-full", status.dotClass, className)}
    />
  );
}

const IDLE_STATUS_SHELL_CLASS_NAME =
  "thread-status-dot-shell inline-flex shrink-0 items-center justify-center";
const IDLE_STATUS_DOT_CLASS_NAME = "thread-status-dot rounded-full";

/**
 * Pure presentation variant of {@link ThreadStatusLabel} for high-volume
 * sidebar row lists where the parent already resolved locale presentation.
 * Keeping the outer `<span>` stable preserves the CSS opacity transition.
 */
export const ThreadStatusLabelView = memo(function ThreadStatusLabelView({
  status,
  displayLabel,
  compact = false,
}: {
  status: ThreadStatusPill | null;
  displayLabel?: string | undefined;
  /** Reserves a wider slot for chevron-sized columns. */
  compact?: boolean;
}) {
  if (status === null) {
    return (
      <span
        data-visible="false"
        data-compact={compact ? "true" : "false"}
        aria-hidden="true"
        className={IDLE_STATUS_SHELL_CLASS_NAME}
      >
        <span
          aria-hidden="true"
          data-slot="thread-status-dot"
          className={IDLE_STATUS_DOT_CLASS_NAME}
        />
      </span>
    );
  }

  const labelText = displayLabel ?? status.label;

  return (
    <span
      title={labelText}
      data-visible="true"
      data-compact={compact ? "true" : "false"}
      data-status={status.label}
      aria-hidden="false"
      className={cn(IDLE_STATUS_SHELL_CLASS_NAME, status.colorClass)}
    >
      <ThreadStatusDot status={status} />
      <span className="sr-only">{labelText}</span>
    </span>
  );
});

export function ThreadStatusLabel({
  status,
  compact = false,
}: {
  status: ThreadStatusPill | null;
  /** Reserves a wider slot for chevron-sized columns. */
  compact?: boolean;
}) {
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const displayLabel = status ? uiPresentation.threadStatusDisplayLabel(status.label) : undefined;
  return <ThreadStatusLabelView status={status} displayLabel={displayLabel} compact={compact} />;
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { threadStatusDisplayLabel };
