import { uiText } from "@cafecode/shared/i18n";
import { Expand, Shrink, X, type LucideIcon } from "lucide-react";
import { Component, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import { ResizableRightPanel } from "../ResizableRightPanel";
import { Button } from "../ui/button";

export interface PanelControls {
  readonly kind: "file" | "plugin";
  readonly expanded: boolean;
  readonly narrow: boolean;
  readonly workspace?: boolean;
  readonly toggleExpanded: () => void;
  readonly close: () => void;
}

interface PanelSlot {
  readonly id: number;
  readonly kind: PanelControls["kind"];
  readonly close: () => void;
  readonly render: (controls: PanelControls) => ReactNode;
}

export function PanelIconButton({
  label,
  icon: Icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon aria-hidden />
    </Button>
  );
}

export function ChatPanelFrame({
  controls,
  label,
  header,
  children,
}: {
  controls: PanelControls;
  label: string;
  header: ReactNode;
  children?: ReactNode;
}) {
  const locale = useUiLocale();
  const panel = useRef<HTMLElement>(null);
  const file = controls.kind === "file";
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    // The palette can leave the Desk inert until the end of this commit.
    if (document.activeElement === node) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) node.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <aside
      className="no-drag flex min-h-0 min-w-0 flex-1 flex-col bg-card text-foreground outline-none"
      data-chat-file-preview={file ? "" : undefined}
      tabIndex={-1}
      ref={panel}
      aria-label={label}
    >
      <header
        className={`flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-subtle px-3 py-2 ${controls.workspace ? "wco:mt-[env(titlebar-area-height)]" : ""} ${controls.workspace && (controls.expanded || controls.narrow) ? "mac-traffic-lights:pl-(--app-mac-titlebar-leading-space)" : ""}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">{header}</div>
        {!controls.narrow ? (
          <PanelIconButton
            icon={controls.expanded ? Shrink : Expand}
            label={
              file
                ? controls.expanded
                  ? uiText("Restore preview", undefined, undefined, locale)
                  : uiText("Expand preview", undefined, undefined, locale)
                : controls.expanded
                  ? uiText("Restore panel", undefined, undefined, locale)
                  : uiText("Expand panel", undefined, undefined, locale)
            }
            onClick={controls.toggleExpanded}
          />
        ) : null}
        <PanelIconButton
          icon={X}
          label={
            file
              ? uiText("Close preview", undefined, undefined, locale)
              : uiText("Close panel", undefined, undefined, locale)
          }
          onClick={controls.close}
        />
      </header>
      {children}
    </aside>
  );
}

// A delayed or failed lazy import must never strand the chat behind a
// full-width panel without a close control.
function PanelNotice({ controls, failed = false }: { controls: PanelControls; failed?: boolean }) {
  const locale = useUiLocale();
  const label = failed
    ? uiText("Panel unavailable", undefined, undefined, locale)
    : controls.kind === "file"
      ? uiText("Loading file…", undefined, undefined, locale)
      : uiText("Loading panel…", undefined, undefined, locale);
  return (
    <ChatPanelFrame
      controls={controls}
      label={label}
      header={
        <p role={failed ? "alert" : "status"} className="truncate text-sm text-muted-foreground">
          {label}
        </p>
      }
    />
  );
}

// Failed file renders are recoverable without reloading the chat. The caller
// owns the selection key, so a retry can only remount this particular drawer.
function FilePanelFailure({ controls, retry }: { controls: PanelControls; retry: () => void }) {
  const locale = useUiLocale();
  const label = uiText("File preview", undefined, undefined, locale);
  return (
    <ChatPanelFrame
      controls={controls}
      label={label}
      header={<h2 className="text-sm font-medium">{label}</h2>}
    >
      <div className="mx-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center text-sm">
        <p role="alert" className="text-muted-foreground">
          {uiText("Cafe Code couldn’t render this file.", undefined, undefined, locale)}
        </p>
        <Button size="sm" variant="outline" onClick={retry}>
          {uiText("Retry", undefined, undefined, locale)}
        </Button>
      </div>
    </ChatPanelFrame>
  );
}

export class PanelBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// The chat and its usual Tasks/plan rail stay mounted. The transient slot
// owns one resize handle and never persists width into the rail's preference.
export function ChatPanelHost({
  panel,
  children,
  workspace = false,
}: {
  panel: PanelSlot | null;
  children: ReactNode | ((covered: boolean) => ReactNode);
  workspace?: boolean;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [fileAttempt, setFileAttempt] = useState(0);
  const [narrow, setNarrow] = useState(false);
  const active = panel !== null;
  useLayoutEffect(() => {
    const node = area.current;
    if (!node || !active) return;
    const measure = () => setNarrow(node.getBoundingClientRect().width < 760);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);

  const expanded = panel?.id === expandedId;
  const full = expanded || narrow;
  const controls = panel && {
    kind: panel.kind,
    workspace,
    expanded,
    narrow,
    toggleExpanded: () => setExpandedId(expanded ? null : panel.id),
    close: panel.close,
  };
  return (
    <div
      ref={area}
      className={`flex min-h-0 min-w-0 flex-1 ${panel ? "[&>[data-chat-right-column]]:hidden" : ""} ${panel && full ? "[&>[data-chat-column]]:hidden" : ""}`}
    >
      {typeof children === "function" ? children(active && full) : children}
      {panel && controls ? (
        <ResizableRightPanel
          defaultWidth={workspace ? 340 : 520}
          preview={{ kind: panel.kind, expanded: full, close: panel.close }}
        >
          <PanelBoundary
            key={panel.kind === "file" ? `file:${panel.id}:${fileAttempt}` : panel.id}
            fallback={
              panel.kind === "file" ? (
                <FilePanelFailure controls={controls} retry={() => setFileAttempt((n) => n + 1)} />
              ) : (
                <PanelNotice controls={controls} failed />
              )
            }
          >
            <Suspense fallback={<PanelNotice controls={controls} />}>
              {panel.render(controls)}
            </Suspense>
          </PanelBoundary>
        </ResizableRightPanel>
      ) : null}
    </div>
  );
}
