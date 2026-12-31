import { uiText } from "@cafecode/shared/i18n";
import { ChevronRightIcon, InfinityIcon, RotateCcwIcon, SparklesIcon, ZapIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { CelestialFamily, CelestialPickerState } from "./celestialPicker.logic";
import { getTriggerDisplayModelLabel } from "./providerIconUtils";
import "./celestialPicker.css";

// Only an open picker needs the art. If a web deployment retires its old
// chunk the user can still select an effort or return to the full picker.
const Scene = lazy(() =>
  import("./CelestialScene").then(
    (module) => ({ default: module.CelestialScene }),
    () => ({
      default: () => (
        <SparklesIcon aria-hidden="true" className="absolute inset-0 m-auto size-12" />
      ),
    }),
  ),
);

function EffortGlyph({ family, amount }: { family: CelestialFamily; amount: number }) {
  const phase = 0.09 + amount * 0.91;
  const steps = Math.round(amount * 5);
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-5 shrink-0 opacity-100"
      fill="currentColor"
      aria-hidden="true"
    >
      {family === "astra" ? (
        <>
          <circle cx="12" cy="12" r="2.7" />
          {[0, 180].map((angle) => (
            <path
              key={angle}
              transform={`rotate(${angle} 12 12)`}
              d="M12 12C11 9 15 8 16 11C18 16 11 19 7 15C1 10 6 2 13 2C18 2 22 6 22 12"
              stroke="currentColor"
              fill="none"
              strokeWidth="2.3"
              strokeLinecap="round"
              pathLength="100"
              strokeDasharray={`${steps * 20} 101`}
            />
          ))}
        </>
      ) : family === "terra" ? (
        <>
          <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" opacity=".7" />
          {Array.from({ length: 1 + steps * 3 }, (_, i) => (
            <circle
              key={i}
              cx={12 + Math.sqrt(i) * 1.9 * Math.cos(i * 2.4)}
              cy={12 + Math.sqrt(i) * 1.9 * Math.sin(i * 2.4)}
              r="1.4"
            />
          ))}
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" opacity=".25" />
          <path
            d={`M12 3a9 9 0 0 0 0 18A${9 * Math.abs(1 - 2 * phase)} 9 0 0 ${phase > 0.5 ? 0 : 1} 12 3Z`}
          />
        </>
      )}
      {amount === 1 && family !== "terra" ? (
        <circle cx="12" cy="12" r="11.25" fill="none" stroke="currentColor" strokeWidth="1.2" />
      ) : null}
    </svg>
  );
}

function fraction(index: number, count: number) {
  return count > 1 ? index / (count - 1) : 0.5;
}

export function CelestialTriggerIcon({ state }: { state: CelestialPickerState }) {
  if (state.value === "persistent") return <InfinityIcon className="size-5" aria-hidden="true" />;
  const index = state.levels.findIndex((level) => level.id === state.value);
  return index < 0 ? (
    <SparklesIcon className="size-4" aria-hidden="true" />
  ) : (
    <EffortGlyph family={state.current.family} amount={fraction(index, state.levels.length)} />
  );
}

export function SkyButton({
  label,
  hint,
  pressed,
  className,
  disabled,
  onClick,
  children,
}: {
  label: string;
  hint?: string;
  pressed?: boolean;
  className?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-lg"
            className={className}
            aria-label={label}
            aria-pressed={pressed}
            aria-description={hint}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{hint ?? label}</TooltipPopup>
    </Tooltip>
  );
}

export function CelestialPicker({
  state,
  active,
  onAllModels,
  onModelChange,
}: {
  state: CelestialPickerState;
  active: boolean;
  onAllModels: () => void;
  onModelChange: (slug: string) => void;
}) {
  const locale = useUiLocale();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { current, previous, next, levels, persistent, fast, value, ownerKey } = state;
  const isPersistent = value === "persistent";
  // Preview each drag locally and save one choice on release. Changing
  // account, model or catalog retires the native input, but not the scene.
  const [drag, setDrag] = useState<{ owner: string; index: number; pointer: number } | null>(null);
  const preview = drag?.owner === ownerKey && !isPersistent ? drag : null;
  const selected = preview?.index ?? levels.findIndex((level) => level.id === value);
  const selectedLabel =
    (isPersistent ? persistent : levels[selected])?.label ??
    uiText("Native default", undefined, undefined, locale);
  const prior = useRef<{ owner: string; id: string } | null>(null);
  const togglePersistent = () => {
    if (!persistent) return;
    if (isPersistent) {
      // Restore the last explicit stop only within this exact dial.
      const restore = prior.current?.owner === ownerKey ? prior.current.id : state.defaultLevel;
      const id = restore ?? levels[0]?.id;
      if (id) state.onChange(id);
    } else {
      prior.current = value ? { owner: ownerKey, id: value } : null;
      state.onChange(persistent.id);
    }
  };
  const reset = state.defaultLevel;
  return (
    <div className="celestial-picker" data-family={current.family} data-persistent={isPersistent}>
      {active ? (
        <Suspense fallback={null}>
          <Scene
            family={current.family}
            previous={previous?.family ?? null}
            next={next?.family ?? null}
            effort={selected < 0 ? 0.5 : fraction(selected, levels.length)}
            persistent={isPersistent}
            reducedMotion={reducedMotion}
          />
        </Suspense>
      ) : null}
      <div className="celestial-heading">
        {fast ? (
          <SkyButton
            label={uiText("Fast mode", undefined, undefined, locale)}
            pressed={fast.enabled}
            onClick={fast.toggle}
            className="celestial-fast"
          >
            <ZapIcon className="size-5" aria-hidden="true" />
          </SkyButton>
        ) : null}
        <div className="col-start-2 row-start-1 min-w-0 text-center">
          <div className="celestial-level truncate font-medium" aria-live="polite">
            <span key={selectedLabel}>{selectedLabel}</span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="max-w-full gap-1"
            onClick={onAllModels}
            aria-label={uiText("All models", undefined, undefined, locale)}
          >
            <span className="truncate">{getTriggerDisplayModelLabel(current.model)}</span>
            <ChevronRightIcon className="size-3" aria-hidden="true" />
          </Button>
        </div>
        {reset ? (
          <SkyButton
            label={uiText("Reset reasoning effort", undefined, undefined, locale)}
            disabled={value === reset}
            onClick={() => state.onChange(reset)}
            className="col-start-3 row-start-1"
          >
            <RotateCcwIcon className="size-4.5" aria-hidden="true" />
          </SkyButton>
        ) : null}
      </div>
      {[previous, next].map(
        (neighbor, side) =>
          neighbor && (
            <SkyButton
              key={side ? "next" : "previous"}
              className={side ? "celestial-neighbor right-0" : "celestial-neighbor left-0"}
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
                className={side ? "size-4" : "size-4 rotate-180"}
              />
            </SkyButton>
          ),
      )}
      {!isPersistent && levels.length > 1 ? (
        <input
          key={ownerKey}
          className="celestial-scrub"
          type="range"
          aria-label={uiText("Reasoning effort", undefined, undefined, locale)}
          aria-valuetext={selectedLabel}
          min={0}
          max={levels.length - 1}
          step={1}
          value={Math.max(0, selected)}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            setDrag({ owner: ownerKey, index: selected, pointer: event.pointerId });
          }}
          onChange={(event) => {
            const index = event.currentTarget.valueAsNumber;
            const level = levels[index];
            if (!level) return;
            if (preview) setDrag({ ...preview, index });
            else state.onChange(level.id);
          }}
          onPointerUp={(event) => {
            if (event.pointerId !== preview?.pointer) return;
            setDrag(null);
            const level = levels[preview.index];
            if (level && level.id !== value) state.onChange(level.id);
          }}
          onLostPointerCapture={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)}
          onBlur={() => setDrag(null)}
        />
      ) : null}
      <div className="celestial-rail">
        <div className="celestial-levels" inert={isPersistent}>
          {levels.map((level, index) => (
            <SkyButton
              key={level.id}
              label={level.label}
              pressed={selected === index}
              onClick={() => state.onChange(level.id)}
            >
              <EffortGlyph family={current.family} amount={fraction(index, levels.length)} />
            </SkyButton>
          ))}
        </div>
        {persistent ? (
          <SkyButton
            className="celestial-infinity"
            label={persistent.label}
            pressed={isPersistent}
            onClick={togglePersistent}
            hint={uiText(
              "Keeps working across multiple steps and can use substantially more tokens.",
              undefined,
              undefined,
              locale,
            )}
          >
            <InfinityIcon aria-hidden="true" className="size-5" />
          </SkyButton>
        ) : null}
      </div>
    </div>
  );
}
