import { uiText } from "@cafecode/shared/i18n";
import { FileText } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import { readLocalApi } from "../../localApi";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { isMacPlatform, isWindowsPlatform } from "../../lib/utils";
import type { ChatFileSelection, FileAction } from "./chatFileAccess";

type OpenAction = "preview" | FileAction;
export type OpenFile = (file: ChatFileSelection, trigger: HTMLElement, action?: OpenAction) => void;
export const ChatFileContext = createContext<OpenFile | null>(null);
export function useFileLabels() {
  const locale = useUiLocale();
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  const fileManager = isMacPlatform(platform)
    ? "Finder"
    : isWindowsPlatform(platform)
      ? "Explorer"
      : "Files";
  return {
    preview: uiText("Preview in Cafe Code", undefined, undefined, locale),
    external: uiText("Open externally", undefined, undefined, locale),
    reveal: uiText("Reveal in {fileManager}", { fileManager }, undefined, locale),
    download: uiText("Download", undefined, undefined, locale),
    copy: uiText("Copy path", undefined, undefined, locale),
  };
}

// No file:// or relative href here: even Cmd-click or dragging a link should
// never navigate the renderer to a relative route on Cafe's own HTTP server.
export function ChatFileLink({
  file,
  open,
  children,
}: {
  file: ChatFileSelection;
  open: OpenFile;
  children: ReactNode;
}) {
  const labels = useFileLabels();
  const { canOpenLocalEditor, canOpenLocalPath } = getLocalShellCapabilities(file.environmentId);
  return (
    <button
      type="button"
      className="cursor-pointer break-all text-left text-primary underline decoration-current/50 underline-offset-3 hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring"
      title={file.request.source}
      onClick={(event) =>
        open(file, event.currentTarget, event.metaKey || event.ctrlKey ? "preview" : undefined)
      }
      onContextMenu={async (event) => {
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        event.stopPropagation();
        const trigger = event.currentTarget;
        const actions: OpenAction[] = ["preview"];
        if (canOpenLocalEditor) actions.push("external");
        if (canOpenLocalPath) actions.push("reveal");
        actions.push("download", "copy");
        const choice = await api.contextMenu
          .show(
            actions.map((id) => ({ id, label: labels[id] })),
            { x: event.clientX, y: event.clientY },
          )
          .catch(() => null);
        if (choice && trigger.isConnected && actions.includes(choice)) open(file, trigger, choice);
      }}
    >
      <FileText aria-hidden className="mr-1 inline size-[1em] align-[-0.12em]" />
      {children}
    </button>
  );
}
