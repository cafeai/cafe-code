import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { Loader2Icon } from "lucide-react";
import { cn } from "~/lib/utils";

/**
 * Rotates the icon inside it on the stepped, pausable `animate-spin` token.
 *
 * The rotation has to sit on an HTML element, never on the icon's `<svg>` or
 * anything inside one. On a display with a device pixel ratio other than 1,
 * Chromium will not run a transform animation on an SVG element on the GPU. It
 * falls back to the main thread and recalculates styles on every display
 * refresh (120 times a second on a 120 Hz display) for as long as the icon is
 * visible, even though the stepped animation only changes a few times a second.
 * The same animation on this wrapper costs the page nothing between steps.
 *
 * The icon always fills the wrapper and takes no margin of its own, whatever a
 * parent's icon rules say, so the rotation stays centred. Size and spacing
 * classes belong on the wrapper. Buttons and toggles give the wrapper the same
 * small negative margin they give a bare icon (`data-icon-motion`).
 */
function Spin({
  active = true,
  className,
  ...props
}: React.ComponentProps<"span"> & {
  /** Pass false to keep the icon still without changing the markup. */
  active?: boolean | undefined;
}) {
  return (
    <span
      data-icon-motion=""
      className={cn(
        "inline-flex shrink-0 [&>svg]:m-0! [&>svg]:block [&>svg]:size-full!",
        active && "animate-spin",
        className,
      )}
      {...props}
    />
  );
}

/**
 * The one loading spinner (docs/style-guide.md §6, §9): a Lucide loader inside
 * a {@link Spin} wrapper. Use it inside buttons or small inline spots, gated
 * with `useDelayedFlag` so fast work never flashes it.
 *
 * It announces itself as a "Loading" status by default. Pass `aria-hidden` when
 * nearby text already says what is happening; the status role and label are
 * then dropped so the hidden icon carries no orphaned semantics.
 */
function Spinner({
  className,
  strokeWidth,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  strokeWidth?: number | string | undefined;
}) {
  const uiLocale = useUiLocale();

  const hidden = props["aria-hidden"] === true || props["aria-hidden"] === "true";
  return (
    <Spin
      aria-label={hidden ? undefined : uiText("Loading", undefined, undefined, uiLocale)}
      className={cn("size-4", className)}
      data-slot="spinner"
      role={hidden ? undefined : "status"}
      {...props}
    >
      <Loader2Icon aria-hidden="true" {...(strokeWidth === undefined ? {} : { strokeWidth })} />
    </Spin>
  );
}

export { Spin, Spinner };
