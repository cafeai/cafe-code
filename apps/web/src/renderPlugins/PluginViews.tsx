import { memo, useContext, useSyncExternalStore } from "react";
import type { PluginView } from "@cafecode/shared/renderPlugins";
import { useUiLocale } from "../i18n";
import { ActivePlugins } from "./useRenderSlot";

// One minute tick across all clocks and panes. Nothing runs for themes
// without clocks, or while the page is in the background.
const subscribers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
function tick() {
  clearTimeout(timer);
  if (!subscribers.size || document.hidden) return;
  for (const notify of subscribers) notify();
  timer = setTimeout(tick, 60000 - (Date.now() % 60000));
}
function subscribe(notify: () => void) {
  subscribers.add(notify);
  if (subscribers.size === 1) {
    document.addEventListener("visibilitychange", tick);
    tick();
  }
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      document.removeEventListener("visibilitychange", tick);
      clearTimeout(timer);
    }
  };
}
const minute = () => Math.floor(Date.now() / 60000);
function Clock({ type }: { type: "date" | "time" }) {
  const locale = useUiLocale();
  const now = useSyncExternalStore(subscribe, minute);
  return (
    <time>
      {new Intl.DateTimeFormat(
        locale,
        type === "time" ? { timeStyle: "short" } : { dateStyle: "medium" },
      ).format(now * 60000)}
    </time>
  );
}

function Part({
  part,
  prefix,
  running,
}: {
  part: PluginView["parts"][number];
  prefix: string;
  running: boolean;
}) {
  switch (part.type) {
    case "heading":
      return <strong>{part.text}</strong>;
    case "text":
      return <bdi>{part.text}</bdi>;
    case "activity":
      return <bdi>{running ? part.running : part.idle}</bdi>;
    case "time":
    case "date":
      return <Clock type={part.type} />;
    case "art":
      return (
        <span
          aria-hidden={!part.alt}
          role={part.alt ? "img" : undefined}
          aria-label={part.alt}
          className="block size-full bg-contain bg-center bg-no-repeat"
          style={{ backgroundImage: "var(--" + prefix + "-art-" + part.art + ")" }}
        />
      );
    case "check":
      return (
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-primary" />
          <bdi>{part.text}</bdi>
        </label>
      );
    case "meter":
      return (
        <meter className="w-full" min={0} max={100} value={part.value} aria-label={part.label} />
      );
  }
}

function View({ view, prefix, running }: { view: PluginView; prefix: string; running: boolean }) {
  const content = (
    <div
      data-plugin-view={prefix + "-" + view.id}
      className="relative grid min-w-0 gap-1 p-3 text-sm wrap-anywhere"
    >
      {view.parts.map((part) => (
        <div
          key={part.id}
          data-view-part={part.id}
          className={part.type === "art" ? "size-10" : "min-w-0"}
        >
          <Part part={part} prefix={prefix} running={running} />
        </div>
      ))}
    </div>
  );
  if (!view.title) return content;
  return (
    <details open={!view.collapsed}>
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium wrap-anywhere">
        <bdi>{view.title}</bdi>
      </summary>
      {content}
    </details>
  );
}

// One bounded scrolling region per placement, even when several themes
// contribute panels. A view only sees its own definitions and a busy bit.
// Streaming markdown updates leave view content and controls untouched.
export const PluginViews = memo(function PluginViews({
  placement,
  id,
  running = false,
  owner,
}: {
  owner?: string | undefined;
  placement?: PluginView["placement"];
  id?: string;
  running?: boolean;
}) {
  const plugins = useContext(ActivePlugins);
  const views = plugins.flatMap(
    ({ id: plugin, visuals }) =>
      visuals?.views?.flatMap((view) => {
        if (
          (owner && owner !== plugin) ||
          (placement && view.placement !== placement) ||
          (id && id !== view.id)
        )
          return [];
        return [
          <View
            key={plugin + ":" + view.id}
            view={view}
            prefix={visuals.prefix}
            running={running}
          />,
        ];
      }) ?? [],
  );
  return views.length ? (
    <div
      data-plugin-views={placement ?? "preview"}
      className="isolate max-h-[22dvh] min-h-0 overflow-auto [contain:layout_paint]"
    >
      {views}
    </div>
  ) : null;
});
