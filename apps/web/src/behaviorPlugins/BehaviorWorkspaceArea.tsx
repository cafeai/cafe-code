import { lazy, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useComposerHandleContext } from "../composerHandleContext";
import { ChatPanelHost } from "../components/chat/ChatPanelHost";
import { useOptionalSidebar } from "../components/ui/sidebar";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { type PanelReference, useBehaviorTarget, WorkspaceCovered } from "./commands";

const WorkspacePanel = lazy(() => import("./WorkspacePanel"));

interface Selection {
  readonly id: number;
  readonly ref: PanelReference;
  readonly trigger: HTMLElement | null;
}

// Own the workspace panel above the router outlet. Switching chat or opening
// a file leaves its activation, scroll position and one subscription intact.
export function BehaviorWorkspaceArea({ children }: { children: ReactNode }) {
  const environmentId = useWorkspaceEnvironmentId();
  const sidebar = useOptionalSidebar();
  const composer = useComposerHandleContext();
  const area = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const next = useRef(0);
  const open = useCallback((ref: PanelReference) => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelected({ ref, id: ++next.current, trigger });
  }, []);
  const close = useCallback(() => {
    if (!selected || selected.id !== next.current) return;
    setSelected(null);
    requestAnimationFrame(() => {
      if (!area.current || selected.id !== next.current || document.activeElement !== document.body)
        return;
      if (selected.trigger?.isConnected && selected.trigger !== document.body) {
        selected.trigger.focus({ preventScroll: true });
      } else if (composer?.current) composer.current.focusAtEnd();
      else area.current.focus({ preventScroll: true });
    });
  }, [composer, selected]);
  const { resolve, bind, view } = useBehaviorTarget({
    environmentId,
    scope: "workspace",
    active: true,
    owner: selected?.ref.pluginId ?? null,
    open,
    close,
    toggleSidebar: sidebar?.toggleSidebar,
  });
  const plugin = selected && resolve(selected.ref);
  useLayoutEffect(() => {
    if (selected && !plugin) close();
  }, [selected, plugin, close]);
  return (
    <ChatPanelHost
      workspace
      panel={
        selected && plugin && view && environmentId
          ? {
              kind: "plugin",
              id: selected.id,
              close,
              render: (controls) => (
                <WorkspacePanel
                  {...plugin}
                  controls={controls}
                  view={view}
                  environmentId={environmentId}
                  bind={bind}
                />
              ),
            }
          : null
      }
    >
      {(covered) => (
        <WorkspaceCovered value={covered}>
          <div
            ref={area}
            tabIndex={-1}
            className={covered ? "hidden" : "flex min-h-0 min-w-0 flex-1 outline-none"}
          >
            {children}
          </div>
        </WorkspaceCovered>
      )}
    </ChatPanelHost>
  );
}
