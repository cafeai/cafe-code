import { VisualLayers } from "~/renderPlugins/useRenderSlot";
import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { CheckIcon, Undo2Icon } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * DOM attributes that let the sidebar settings search find, scroll to and
 * highlight a row, section card or provider card (settingsSearchLanding.ts).
 * Presentation only: ids are static Cafe-owned keys, never received data.
 */
export function settingsSearchAnchorProps(
  searchId: string | undefined,
  target: "row" | "section" | "card",
): { "data-settings-search-id"?: string; "data-settings-search-target"?: string } {
  return searchId
    ? { "data-settings-search-id": searchId, "data-settings-search-target": target }
    : {};
}

/** Re-render every `intervalMs`; return a stable timestamp snapshot for render-time relative labels. */
export function useRelativeTimeTick(intervalMs = 1_000) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return nowMs;
}

export function SettingsSection({
  title,
  icon,
  headerAction,
  searchId,
  children,
  className,
  ...sectionProps
}: ComponentPropsWithoutRef<"section"> & {
  /**
   * Optional overline. Omit it when the page title already names the only
   * section on the page (docs/style-guide.md §1, "one fact, one place").
   */
  title?: string;
  icon?: ReactNode;
  headerAction?: ReactNode;
  /** Settings search anchor (settingsSearchIndex.ts); highlights the card. */
  searchId?: string;
  children: ReactNode;
}) {
  return (
    <section
      {...sectionProps}
      {...settingsSearchAnchorProps(searchId, "section")}
      className={cn("space-y-2.5", className)}
    >
      {title || headerAction ? (
        <div className="flex items-center justify-between px-1">
          {title ? (
            <h2 className="label-overline flex items-center gap-2 [&_svg]:size-3.5">
              {icon}
              {title}
            </h2>
          ) : (
            <span />
          )}
          <div className="flex h-5 min-w-5 items-center justify-end">{headerAction}</div>
        </div>
      ) : null}
      <div
        data-slot="settings-card"
        className="relative overflow-hidden rounded-2xl border bg-card text-card-foreground shadow-sm/4 not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-2xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:shadow-none dark:before:shadow-[0_-1px_--theme(--color-white/6%)]"
      >
        <VisualLayers target="settingsCard" />
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  title,
  description,
  status,
  resetAction,
  control,
  searchId,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  /**
   * Optional one-line explanation (docs/style-guide.md §10). Omit it when the
   * title and control already make the setting clear; put caveats in an
   * `InfoTip` next to the title instead of a second sentence.
   */
  description?: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  control?: ReactNode;
  /**
   * Settings search anchor (settingsSearchIndex.ts). Opening a search result
   * scrolls to this row, briefly tints it and focuses its control.
   */
  searchId?: string;
  children?: ReactNode;
}) {
  return (
    <div
      {...rowProps}
      {...settingsSearchAnchorProps(searchId, "row")}
      className={cn(
        "border-t border-border-subtle px-4 first:border-t-0 sm:px-5",
        children ? "pt-3.5 pb-0" : "py-3.5",
        className,
      )}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1" data-settings-row-heading="">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="flex min-w-0 items-center gap-1.5 text-ui font-medium text-foreground">
              {title}
            </h3>
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
              {resetAction}
            </span>
          </div>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
          {status ? <div className="pt-0.5 text-2xs text-muted-foreground">{status}</div> : null}
        </div>
        {control ? (
          <div
            className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end"
            data-settings-row-control=""
          >
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/**
 * Keeps a button's label and width while it is busy: after a noticeable wait
 * (docs/style-guide.md §9) a centred spinner covers the label instead of the
 * label changing to a different, differently sized word. Pair it with
 * `aria-busy` on the button; the label stays in the accessible name.
 */
export function BusyButtonLabel({
  busy,
  children,
  spinnerClassName = "size-4",
}: {
  busy: boolean;
  children: ReactNode;
  spinnerClassName?: string;
}) {
  const showSpinner = useDelayedFlag(busy);
  return (
    <>
      <span className={cn(showSpinner && "opacity-0")}>{children}</span>
      {showSpinner ? <Spinner aria-hidden className={cn("absolute", spinnerClassName)} /> : null}
    </>
  );
}

export function SettingResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  const uiLocale = useUiLocale();

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={uiText("Reset {value0} to default", { value0: label }, undefined, uiLocale)}
            className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">
        {uiText("Reset to default", undefined, undefined, uiLocale)}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Every settings page uses one content width so switching sections never
 * changes the column; `wide` is reserved for tables and dashboards
 * (docs/style-guide.md §5). Pages may pass a `title` heading.
 */
export function SettingsPageContainer({
  children,
  className,
  width = "standard",
  title,
  description,
  actions,
  scrollerRef,
  beforeContent,
}: {
  children: ReactNode;
  className?: string;
  width?: "standard" | "wide";
  title?: ReactNode;
  description?: ReactNode;
  /** Page-level controls aligned with the title, such as a date range. */
  actions?: ReactNode;
  scrollerRef?: Ref<HTMLDivElement>;
  beforeContent?: ReactNode;
}) {
  return (
    <div ref={scrollerRef} className="flex-1 overflow-y-auto p-6 sm:p-8">
      <div
        data-slot="settings-page"
        className={cn(
          // Pages are keyed by route, so each change of page mounts a fresh
          // container: the new page fades in and rises (index.css
          // `.cafe-settings-page`), with reduced motion keeping only the fade.
          "cafe-settings-page mx-auto flex w-full flex-col gap-7",
          width === "wide" ? "max-w-5xl" : "max-w-3xl",
          className,
        )}
      >
        {beforeContent}
        {title || actions ? (
          <header className="flex min-h-8 flex-wrap items-end justify-between gap-3 px-1">
            <div className="min-w-0 space-y-1">
              {title ? (
                <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
              ) : null}
              {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
            </div>
            {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
          </header>
        ) : null}
        {children}
      </div>
    </div>
  );
}

/**
 * Animated unfold for content that only matters in some state: settings that
 * depend on a switch, an inline editor opened from a row, or a form revealed
 * in place of a modal. The grid-row track animates the height without
 * measuring; opacity and a short rise carry the content in. Closed content
 * stays mounted (so the close can animate) but is inert and hidden from
 * assistive technology. Reduced motion collapses the duration tokens, so it
 * opens instantly.
 */
export function SettingsReveal({
  open,
  children,
  className,
  innerClassName,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
}) {
  return (
    <div
      data-slot="settings-reveal"
      data-open={open ? "" : undefined}
      aria-hidden={open ? undefined : true}
      inert={!open}
      className={cn(
        // visibility flips at the end of the close transition (and at the start
        // of the open one), so collapsed content is truly hidden once folded.
        "grid transition-[grid-template-rows,opacity,visibility] duration-(--duration-slow) ease-(--ease-out)",
        open ? "visible grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0",
        className,
      )}
    >
      {/* The extra padding keeps child focus rings inside the clipped box. */}
      <div className="-mx-1 min-h-0 overflow-hidden px-1">
        <div
          className={cn(
            "transition-[translate] duration-(--duration-slow) ease-(--ease-out) motion-reduce:transition-none",
            open ? "translate-y-0" : "-translate-y-1.5",
            innerClassName,
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * Settings that only apply while their parent row is on, drawn as a branch
 * under that row (docs/settings-layout.md). Place it as the parent
 * `SettingsRow`'s children; use `SettingsNestedRow` for each dependent
 * setting.
 */
export function SettingsNested({
  open = true,
  children,
  className,
}: {
  open?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <SettingsReveal open={open}>
      <div
        data-slot="settings-nested"
        className={cn("mt-2.5 mb-3 ml-1.5 border-l-2 border-border-subtle pl-4", className)}
      >
        {children}
      </div>
    </SettingsReveal>
  );
}

/** A dependent setting inside `SettingsNested`: same grammar, no divider. */
export function SettingsNestedRow({ className, ...props }: Parameters<typeof SettingsRow>[0]) {
  return (
    <SettingsRow
      {...props}
      className={cn("border-t-0 px-0 sm:px-0", props.children ? "pt-2 pb-0" : "py-2", className)}
    />
  );
}

/**
 * Briefly confirms a committed change in place ("Saved"), instead of a toast.
 * Call the returned `flash` after the write resolves.
 */
export function useSavedFlash(durationMs = 1_600): readonly [boolean, () => void] {
  const [visible, setVisible] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const flash = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    setVisible(true);
    timer.current = setTimeout(() => setVisible(false), durationMs);
  }, [durationMs]);
  return [visible, flash] as const;
}

export function SettingsSavedIndicator({ show }: { show: boolean }) {
  const uiLocale = useUiLocale();
  return (
    <span
      aria-live="polite"
      className={cn(
        "inline-flex items-center gap-1 text-2xs font-normal text-success-foreground transition-opacity duration-(--duration-base)",
        show ? "opacity-100" : "opacity-0",
      )}
    >
      {show ? (
        <>
          <CheckIcon aria-hidden className="size-3" />
          {uiText("Saved", undefined, undefined, uiLocale)}
        </>
      ) : null}
    </span>
  );
}

/**
 * Selectable preview tiles (theme, effect style, app icon). Each tile is a
 * real toggle button; the selected one carries the primary ring.
 */
export function SettingsTileButton({
  selected,
  onSelect,
  label,
  children,
  className,
  previewClassName,
}: {
  selected: boolean;
  onSelect: () => void;
  label: ReactNode;
  children: ReactNode;
  className?: string;
  previewClassName?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn("group focus-ring min-w-0 space-y-1.5 rounded-xl text-left", className)}
    >
      <span
        data-slot="settings-preview"
        className={cn(
          "block overflow-hidden rounded-xl border transition-[border-color,box-shadow] duration-(--duration-fast)",
          selected
            ? "border-primary ring-2 ring-primary/30"
            : "border-border-subtle group-hover:border-border-strong",
          previewClassName,
        )}
      >
        {children}
      </span>
      <span
        className={cn(
          "flex items-center gap-1.5 px-1 text-xs",
          selected ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {label}
      </span>
    </button>
  );
}
