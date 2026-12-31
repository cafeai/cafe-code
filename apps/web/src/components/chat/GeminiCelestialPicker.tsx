import { uiText } from "@cafecode/shared/i18n";
import { ChevronDownIcon, ChevronRightIcon, RotateCcwIcon, SparkleIcon } from "lucide-react";
import { lazy, Suspense, useState, type CSSProperties } from "react";
import { useUiLocale } from "~/i18n";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Button } from "../ui/button";
import { SkyButton } from "./CelestialPicker";
import { geminiCelestialPalette, type GeminiCelestialPickerState } from "./geminiCelestial.logic";
import { getTriggerDisplayModelLabel } from "./providerIconUtils";
import "./geminiCelestial.css";

// Keep the texture generator off the ordinary chat path. Even an obsolete
// chunk after a deployment must leave the actual provider controls usable.
const Scene = lazy(() =>
  import("./GeminiCelestialScene").then(
    (module) => ({ default: module.GeminiCelestialScene }),
    () => ({ default: () => <SparkleIcon aria-hidden="true" className="m-auto size-10" /> }),
  ),
);

type Preview = { owner: string; pointer: number; index: number };

export function GeminiCelestialPicker({
  state,
  active,
  onAllModels,
  onModelChange,
}: {
  state: GeminiCelestialPickerState;
  active: boolean;
  onAllModels: () => void;
  onModelChange: (slug: string) => void;
}) {
  const locale = useUiLocale();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { current, previous, next, levels, ownerKey, value, defaultLevel } = state;
  const [drag, setDrag] = useState<Preview | null>(null);
  // Retire a pending gesture synchronously on a change of account, thread,
  // model or option list. Never transfer a release to a new native selector.
  const preview = drag?.owner === ownerKey && active ? drag : null;
  if (drag && !preview) setDrag(null);
  const selected = preview?.index ?? levels.findIndex((level) => level.id === value);
  const label = levels[selected]?.label ?? uiText("Native default", undefined, undefined, locale);
  const model = getTriggerDisplayModelLabel(current.model);
  const [start, end] = geminiCelestialPalette[current.family];
  const count = levels.length;
  const position = selected >= 0 && count > 1 ? selected / (count - 1) : 0.5;
  const style = {
    "--twin-start": start,
    "--twin-end": end,
    "--twin-count": Math.max(1, count),
    "--twin-position": position * 100 + "%",
  } as CSSProperties;

  return (
    <div className="celestial-picker gemini-sky" style={style}>
      <div className="gemini-heading">
        <Button
          size="sm"
          variant="ghost"
          className="min-w-0 max-w-full"
          onClick={onAllModels}
          aria-label={uiText("All models", undefined, undefined, locale)}
        >
          <SparkleIcon aria-hidden="true" className="size-4 fill-current" />
          <span className="truncate" key={model}>
            {model}
          </span>
          <ChevronDownIcon aria-hidden="true" className="size-3.5" />
        </Button>
        {defaultLevel && (
          <SkyButton
            label={uiText("Reset reasoning effort", undefined, undefined, locale)}
            disabled={value === defaultLevel}
            className="absolute right-2"
            onClick={() => state.onChange(defaultLevel)}
          >
            <RotateCcwIcon aria-hidden="true" className="size-4" />
          </SkyButton>
        )}
      </div>
      <div className="gemini-orbit">
        {active && (
          <Suspense fallback={null}>
            <Scene family={current.family} effort={position} reducedMotion={reducedMotion} />
          </Suspense>
        )}
        {[previous, next].map(
          (neighbor, side) =>
            neighbor && (
              <SkyButton
                key={side ? "next" : "previous"}
                className={side ? "absolute right-1" : "absolute left-1"}
                label={
                  side
                    ? uiText("Next model", undefined, undefined, locale)
                    : uiText("Previous model", undefined, undefined, locale)
                }
                hint={getTriggerDisplayModelLabel(neighbor.model)}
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
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {model} · {label}
      </div>
      {count > 0 && (
        <div className="gemini-effort">
          <div className="gemini-legend">
            <span className="truncate">
              {selected < 0 || count === 1
                ? label
                : uiText("Thinking", undefined, "Gemini thinking level", locale)}
            </span>
          </div>
          {/* A native default with no reported value has no selected stop.
              Keep every explicit choice clickable without drawing a false
              thumb at Low or submitting a fabricated default. */}
          {(count > 1 || selected < 0) && (
            <>
              <div className="gemini-track">
                <div className="gemini-ticks" aria-hidden="true">
                  {levels.map(({ id }) => (
                    <span key={id} />
                  ))}
                  {selected >= 0 && <div className="gemini-thumb" />}
                </div>
                {count > 1 && (
                  <input
                    key={ownerKey}
                    type="range"
                    min={0}
                    max={count - 1}
                    step={1}
                    value={Math.max(0, selected)}
                    aria-valuetext={label}
                    aria-label={uiText("Reasoning effort", undefined, undefined, locale)}
                    onPointerDown={(event) => {
                      if (!event.isPrimary || event.button !== 0) return;
                      event.currentTarget.setPointerCapture(event.pointerId);
                      setDrag({ owner: ownerKey, pointer: event.pointerId, index: selected });
                    }}
                    onChange={(event) => {
                      const index = event.currentTarget.valueAsNumber;
                      const level = levels[index];
                      if (!level || !active) return;
                      if (preview) setDrag({ ...preview, index });
                      else state.onChange(level.id);
                    }}
                    onPointerUp={(event) => {
                      if (preview?.pointer !== event.pointerId) return;
                      setDrag(null);
                      // An inherited selector still accepts a click on the
                      // first stop, even when native range emits no change
                      // because its unpainted initial value was already zero.
                      const level = levels[event.currentTarget.valueAsNumber];
                      if (level && level.id !== value) state.onChange(level.id);
                    }}
                    onLostPointerCapture={() => setDrag(null)}
                    onPointerCancel={() => setDrag(null)}
                    onBlur={() => setDrag(null)}
                  />
                )}
              </div>
              <div className="gemini-options">
                {levels.map((level, index) => (
                  <Button
                    key={level.id}
                    variant="ghost"
                    size="sm"
                    aria-label={level.label}
                    aria-pressed={index === selected}
                    onClick={() => state.onChange(level.id)}
                  >
                    <span className="truncate">{level.label}</span>
                  </Button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
