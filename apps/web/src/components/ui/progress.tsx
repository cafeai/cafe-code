import { cn } from "~/lib/utils";
import { useRenderSlot } from "~/renderPlugins/useRenderSlot";

type ProgressBarProps = {
  readonly className?: string;
  readonly fillClassName?: string;
  readonly compact?: boolean;
} & ({ readonly percent: number } | { readonly percent: null; readonly "aria-label": string });

/**
 * The fill owns the extent, transition and semantics even with a plugin.
 * For read-only meters the adjacent text already conveys the exact value.
 * Reserve the decoration's maximum depth once, independent of value or motion.
 */
export function ProgressBar({
  percent,
  className,
  fillClassName,
  compact,
  ...props
}: ProgressBarProps) {
  const decoration = useRenderSlot("progressFill");
  const width =
    percent === null ? 50 : Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const track = (
    <div
      {...props}
      role={percent === null ? "progressbar" : undefined}
      aria-hidden={percent === null ? undefined : true}
      className={cn(
        "h-1.5 rounded-full bg-muted",
        className,
        decoration ? (compact ? "h-1.5" : "h-2.5") : "overflow-hidden",
      )}
    >
      <div
        data-progress-fill=""
        className={cn(
          "relative h-full rounded-full bg-primary",
          percent === null && "animate-pulse",
          fillClassName,
        )}
        style={{ width: `${width}%` }}
      >
        {decoration}
      </div>
    </div>
  );
  return decoration ? (
    <div
      className={cn(
        "pb-(--cafe-slot-depth)",
        compact ? "[--cafe-slot-depth:0.5rem]" : "[--cafe-slot-depth:1.25rem]",
      )}
    >
      {track}
    </div>
  ) : (
    track
  );
}
