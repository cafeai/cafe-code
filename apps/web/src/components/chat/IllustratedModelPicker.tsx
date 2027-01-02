import { uiText } from "@cafecode/shared/i18n";
import { ChevronDownIcon, ChevronRightIcon, RotateCcwIcon, ZapIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import { useUiLocale } from "~/i18n";
import { ClaudeAI, GrokIcon } from "../Icons";
import { Button } from "../ui/button";
import { SkyButton } from "./CelestialPicker";
import { celestialEffortStop, type CelestialControls } from "./celestialPicker.logic";
import type { ClaudePaperSunState } from "./claudePaperSun.logic";
import type { GrokEventHorizonState } from "./grokEventHorizon.logic";
import "./claudePaperSun.css";
import "./grokEventHorizon.css";

// Each provider loads only its own artwork, only on demand. The controls
// remain usable while artwork loads or an older chunk is unavailable.
const PaperSun = lazy(() =>
  import("./ClaudePaperSunScene").then(
    (module) => ({ default: module.ClaudePaperSunScene }),
    () => ({ default: () => <ClaudeAI aria-hidden="true" className="m-auto size-14" /> }),
  ),
);

const EventHorizon = lazy(() =>
  import("./GrokEventHorizonScene").then(
    (module) => ({ default: module.GrokEventHorizonScene }),
    () => ({
      default: () => <GrokIcon className="m-auto size-14 fill-current dark:fill-current" />,
    }),
  ),
);

type Gesture = {
  pointer: number;
  ownerKey: string;
  startX: number;
  moved: boolean;
};

/** The slider and the picture use the same stop geometry. Explicit capture
 * keeps the press bound to one surface even when the pointer crosses the
 * edge of a popover. A native range remains available for keyboard and AT. */
function useSceneDrag(state: CelestialControls, active: boolean) {
  const rail = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const count = state.levels.length;
  const enabled = active && count > 1;

  const cancel = useCallback(() => {
    gesture.current = null;
    setPreview(null);
  }, []);

  // Changing owner or closing the panel retires a drag before the next
  // pointer event. Releasing after a native catalog refresh cannot save
  // into another model's selector. Leave the canvas mounted for its fade.
  useLayoutEffect(() => {
    if (!enabled) return;
    const owner = state.ownerKey;
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      if (gesture.current?.ownerKey === owner) cancel();
    };
  }, [state.ownerKey, enabled, cancel]);

  const stopAt = (event: PointerEvent<HTMLElement>) =>
    rail.current
      ? celestialEffortStop(event.clientX, rail.current.getBoundingClientRect(), count)
      : null;

  function handlers(artwork: boolean) {
    if (!enabled) return {};
    return {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (!event.isPrimary || event.button !== 0 || gesture.current) return;
        // Suppress the platform's second, thumb-size-dependent input stream.
        // A simple tap on the scenery is intentionally inert.
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        gesture.current = {
          pointer: event.pointerId,
          ownerKey: state.ownerKey,
          startX: event.clientX,
          moved: !artwork,
        };
        if (!artwork) {
          event.currentTarget.focus({ preventScroll: true });
          setPreview(stopAt(event));
        }
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const drag = gesture.current;
        if (drag?.pointer !== event.pointerId) return;
        if (!(event.buttons & 1)) return cancel();
        if (!drag.moved && Math.abs(event.clientX - drag.startX) < 4) return;
        drag.moved = true;
        setPreview(stopAt(event));
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const drag = gesture.current;
        if (drag?.pointer !== event.pointerId) return;
        // Use the final coordinate, not a potentially batched React preview.
        const index = drag.moved ? stopAt(event) : null;
        cancel();
        const level = index === null ? undefined : state.levels[index];
        if (level && level.id !== state.value) state.onChange(level.id);
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        if (gesture.current?.pointer === event.pointerId) cancel();
      },
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        if (gesture.current?.pointer === event.pointerId) cancel();
      },
    };
  }
  return { rail, preview, handlers, cancel };
}

/** Paper Sun and Event Horizon share the same touch targets, range and
 * keyboard behavior. Event Horizon overrides the base Paper Sun styles. */
export function IllustratedModelPicker({
  state,
  active,
  onAllModels,
  onModelChange,
}: {
  state: ClaudePaperSunState | GrokEventHorizonState;
  active: boolean;
  onAllModels: () => void;
  onModelChange: (slug: string) => void;
}) {
  const locale = useUiLocale();
  const { current, previous, next, levels, value, fast, defaultLevel } = state;
  const { rail, preview, handlers, cancel } = useSceneDrag(state, active);
  const grok = state.provider === "grok";
  const count = levels.length;
  const selected = preview ?? levels.findIndex((level) => level.id === value);
  const position = selected >= 0 && count > 1 ? selected / (count - 1) : 0.5;
  const label = levels[selected]?.label ?? uiText("Native default", undefined, undefined, locale);
  const name = current.model.name;
  const style = {
    "--paper-count": Math.max(count, 1),
    "--paper-position": position * 100 + "%",
    // A half-turn keeps Grok's diagonal aligned at every stop.
    "--paper-turn": selected * (grok ? 180 : 86) + "deg",
  } as CSSProperties;

  return (
    <div
      className={grok ? "claude-paper-sun grok-horizon" : "claude-paper-sun"}
      style={style}
      data-scrubbing={preview !== null || undefined}
    >
      <div className="claude-paper-print">
        <div
          className="claude-paper-art"
          aria-hidden="true"
          data-draggable={count > 1 || undefined}
          {...handlers(true)}
        >
          {active && (
            <Suspense fallback={null}>
              {grok ? (
                <EventHorizon model={current.model.slug} effort={position} />
              ) : (
                <PaperSun
                  family={state.current.family}
                  effort={position}
                  fast={fast?.enabled ?? false}
                />
              )}
            </Suspense>
          )}
        </div>
        {fast && (
          <Button
            variant="ghost"
            size="sm"
            className="claude-paper-fast"
            aria-label={uiText("Fast mode", undefined, undefined, locale)}
            aria-pressed={fast.enabled}
            onClick={fast.toggle}
          >
            <ZapIcon aria-hidden="true" className="size-3.5" />
            {uiText("Fast", undefined, undefined, locale)}
          </Button>
        )}
        {defaultLevel && (
          <SkyButton
            label={uiText("Reset reasoning effort", undefined, undefined, locale)}
            className="claude-paper-reset"
            disabled={value === defaultLevel}
            onClick={() => state.onChange(defaultLevel)}
          >
            <RotateCcwIcon aria-hidden="true" className="size-4" />
          </SkyButton>
        )}
      </div>
      <div className="claude-paper-title">
        <Button
          variant="ghost"
          size="sm"
          className="claude-paper-model"
          aria-label={uiText("All models", undefined, undefined, locale)}
          aria-description={name}
          title={name}
          onClick={onAllModels}
        >
          <span className="truncate" key={current.model.slug}>
            {name}
          </span>
          <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0" />
        </Button>
        {[previous, next].map(
          (neighbor, side) =>
            neighbor && (
              <SkyButton
                key={side ? "next" : "previous"}
                className={side ? "col-start-3 row-start-1" : "col-start-1 row-start-1"}
                label={
                  side
                    ? uiText("Next model", undefined, undefined, locale)
                    : uiText("Previous model", undefined, undefined, locale)
                }
                hint={neighbor.model.name}
                onClick={() => onModelChange(neighbor.model.slug)}
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className={side ? "size-5" : "size-5 rotate-180"}
                />
              </SkyButton>
            ),
        )}
      </div>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {name} · {label}
      </span>
      {count > 0 && (
        <div className="claude-paper-effort">
          <div className="claude-paper-rule">
            <span className="truncate">
              {selected < 0 || count === 1 ? label : uiText("Effort", undefined, undefined, locale)}
            </span>
          </div>
          {count > 1 && (
            <div className="claude-paper-track">
              <div className="claude-paper-rail" ref={rail} aria-hidden="true">
                {levels.map((level, index) => (
                  <span key={level.id} data-lit={index <= selected || undefined} />
                ))}
                {selected >= 0 && (
                  <div className="claude-paper-hand">
                    {grok ? <GrokIcon className="fill-current dark:fill-current" /> : <ClaudeAI />}
                  </div>
                )}
              </div>
              <input
                type="range"
                min={0}
                max={count - 1}
                step={1}
                value={Math.max(0, selected)}
                aria-valuetext={label}
                aria-label={uiText("Reasoning effort", undefined, undefined, locale)}
                {...handlers(false)}
                onBlur={cancel}
                onChange={(event) => {
                  const level = levels[event.currentTarget.valueAsNumber];
                  if (active && preview === null && level && level.id !== value)
                    state.onChange(level.id);
                }}
              />
            </div>
          )}
          {(count > 1 || selected < 0) && (
            <div className="claude-paper-options">
              {levels.map((level, index) => (
                <Button
                  variant="ghost"
                  size="sm"
                  key={level.id}
                  aria-pressed={selected === index}
                  aria-label={level.label}
                  onClick={() => state.onChange(level.id)}
                >
                  <span>{level.label}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
