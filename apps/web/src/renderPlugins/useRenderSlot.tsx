import {
  createContext,
  useContext,
  useId,
  useMemo,
  type CSSProperties,
  type ReactNode,
} from "react";

import type {
  DarkTheme,
  PluginLayout,
  RenderSlot,
  VisualSignal,
  Visuals,
} from "@cafecode/shared/renderPlugins";

interface RenderContribution {
  readonly id: string;
  readonly visuals?:
    | {
        readonly prefix: string;
        readonly layers: Visuals["layers"];
        readonly views?: Visuals["views"];
        readonly layout?: PluginLayout | undefined;
        readonly atrium?: Partial<Record<"light" | "dark", string>> | undefined;
        readonly signals: readonly VisualSignal[];
      }
    | undefined;
  readonly cornerSparkle: boolean;
  readonly railCompanion: DarkTheme["railCompanion"];
  readonly slots: Readonly<Record<RenderSlot, ReactNode>>;
}

// Slot consumers depend only on React. Reading preferences here would pull
// the device and environment services into every isolated meter or slider.
export const ActivePlugins = createContext<readonly RenderContribution[]>([]);

export function usePluginLayout() {
  const plugins = useContext(ActivePlugins);
  return useMemo(() => {
    const layout: PluginLayout = {};
    for (const plugin of plugins) Object.assign(layout, plugin.visuals?.layout);
    return layout;
  }, [plugins]);
}

export function useAtriumPluginTint(scheme: "light" | "dark") {
  const plugins = useContext(ActivePlugins);
  return plugins.findLast((p) => p.visuals?.atrium?.[scheme])?.visuals?.atrium?.[scheme];
}

// Existing themes never incur an additional activity scan or quota timer.
// Preview cards have their own provider and cannot subscribe to a real chat.
export function useVisualSignals(): ReadonlySet<VisualSignal> {
  const plugins = useContext(ActivePlugins);
  return useMemo(
    () => new Set(plugins.flatMap((plugin) => plugin.visuals?.signals ?? [])),
    [plugins],
  );
}

// The host allocates a fixed amount of room below the fill. Clip the entire
// layer to that box so an overhanging shape can never widen a scroller or
// paint into a neighboring label. The inner layer matches the fill exactly.
export function useRenderSlot(slot: RenderSlot) {
  const plugins = useContext(ActivePlugins);
  if (!plugins.some((plugin) => plugin.slots[slot])) return null;
  return (
    <span
      inert
      aria-hidden="true"
      data-render-slot={slot}
      className="pointer-events-none absolute inset-x-0 top-0 -bottom-(--cafe-slot-depth) overflow-clip select-none"
    >
      {plugins.map((plugin) =>
        plugin.slots[slot] ? (
          <span
            key={plugin.id}
            data-render-plugin={plugin.id}
            className="absolute inset-x-0 top-0 bottom-(--cafe-slot-depth)"
          >
            {plugin.slots[slot]}
          </span>
        ) : null,
      )}
    </span>
  );
}

type VisualMount = NonNullable<Visuals["layers"]>[number]["target"];

function hasLayers(plugins: readonly RenderContribution[], target: VisualMount) {
  return plugins.some((plugin) => plugin.visuals?.layers?.some((layer) => layer.target === target));
}

export function VisualLayers({ target }: { readonly target: VisualMount }) {
  const plugins = useContext(ActivePlugins);
  if (!hasLayers(plugins, target)) return null;
  return (
    <span inert aria-hidden="true" data-visual-stack={target}>
      {plugins.map(({ visuals }) =>
        visuals?.layers?.map((layer, index) => {
          if (layer.target !== target) return null;
          const name = visuals.prefix + "-" + index;
          return (
            <span key={name} className={name}>
              <span />
            </span>
          );
        }),
      )}
    </span>
  );
}

// Only the foreground reacts to available space. Keep the sky on the rail
// itself so scrolling or adding a task never moves its origin.
export function RailCompanion({ running }: { readonly running: boolean }) {
  const plugins = useContext(ActivePlugins);
  const companion = plugins.find((plugin) => plugin.railCompanion)?.railCompanion;
  if (!companion && !hasLayers(plugins, "railSpace")) return null;
  return (
    <>
      <div data-rail-companion="" className="hidden" inert aria-hidden="true">
        {companion && (
          <div data-rail-scene="">
            <span data-rail-sleeper="">
              {companion.running !== undefined && (
                <span data-rail-pose={running ? "running" : "resting"} />
              )}
              <span data-rail-dream="" />
              {companion.pressed !== undefined && <span data-rail-pressed="" />}
            </span>
          </div>
        )}
        <VisualLayers target="railSpace" />
      </div>
      {companion && (
        <span data-rail-sky="" className="hidden" inert aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
      )}
    </>
  );
}

// Animate only four icon-sized surfaces, never a texture as large as the
// transcript card. A mount-stable offset spreads glints across visible rows
// without random state, JS timers or any dependence on message content.
export function CornerSparkles() {
  const plugins = useContext(ActivePlugins);
  const id = useId();
  if (!plugins.some((plugin) => plugin.cornerSparkle)) return null;
  let phase = 0;
  for (const char of id) phase = (phase * 31 + char.charCodeAt(0)) % 32;
  return (
    <span
      inert
      aria-hidden="true"
      data-corner-sparkles=""
      className="hidden"
      style={{ "--sparkle-offset": `${-phase / 4}s` } as CSSProperties}
    >
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}
