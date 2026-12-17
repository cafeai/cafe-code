import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import { useSettings } from "../../hooks/useSettings";
import { ConnectionStatusIndicator } from "../chat/ConnectionStatusIndicator";
import { isSidebarDevBadgeAvailable, SidebarDevBadge } from "./SidebarDevBadge";

/** One footer slot: selected-server connection issues take priority over build status. */
export function SidebarStatusBadge() {
  const environmentId = useWorkspaceEnvironmentId();
  const showSidebarDevBadge = useSettings((s) => s.showSidebarDevBadge);
  const devBadge =
    isSidebarDevBadgeAvailable() && showSidebarDevBadge ? (
      <SidebarDevBadge className="mr-2 max-w-3/5" />
    ) : null;
  if (environmentId === null) return devBadge;

  return (
    <ConnectionStatusIndicator
      // A server switch must not retain the previous server's delayed/fading
      // warning or retry action while the new server is already connected.
      key={environmentId}
      environmentId={environmentId}
      fallback={devBadge}
      side="top"
      className="mr-2 min-w-0 max-w-3/5 shrink"
    />
  );
}
