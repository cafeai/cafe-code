import { CAFE_THREAD_ID_PREFIX, type EnvironmentId, type ThreadId } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { MessageSquareIcon } from "lucide-react";
import { createContext, use } from "react";
import { useShallow } from "zustand/react/shallow";

import { hasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { useUiLocale } from "../../i18n";
import { readLocalApi } from "../../localApi";
import { useStore } from "../../store";
import { copyThreadIdToClipboard } from "../threadClipboard";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// A mounted pane owns the lookup, even while Desk changes the active route.
// References never fetch history or borrow a same-ID title from another server.
export const ChatReferenceContext = createContext<{
  readonly environmentId: EnvironmentId;
  readonly openChat: (threadId: ThreadId) => void;
} | null>(null);

export function ChatReference({
  threadId,
  composer = false,
}: {
  threadId: ThreadId;
  composer?: boolean;
}) {
  const scope = use(ChatReferenceContext);
  const locale = useUiLocale();
  const chat = useStore(
    useShallow((state) => {
      const shell = scope
        ? state.environmentStateById[scope.environmentId]?.threadShellById[threadId]
        : undefined;
      return shell ? { title: shell.title, archived: shell.archivedAt !== null } : null;
    }),
  );
  const label = !chat
    ? threadId.slice(CAFE_THREAD_ID_PREFIX.length, CAFE_THREAD_ID_PREFIX.length + 8)
    : chat.title.trim() || uiText("Untitled chat", undefined, undefined, locale);
  // Desk can open only live shells. An archived chat still has a useful
  // title and a copyable reference, but following it would discard the route.
  const canOpen = !composer && chat !== null && !chat.archived && scope !== null;
  const copyMenu = async (event: React.MouseEvent) => {
    if (composer || hasOnScreenKeyboard() || window.getSelection()?.toString().trim()) return;
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    event.stopPropagation();
    const action = await api.contextMenu.show(
      [
        {
          id: "copy-thread-id",
          label: uiText("Copy chat reference", undefined, undefined, locale),
        },
      ],
      { x: event.clientX, y: event.clientY },
    );
    if (action === "copy-thread-id") await copyThreadIdToClipboard(threadId, locale);
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            data-chat-reference={threadId}
            variant="secondary"
            onContextMenu={copyMenu}
            className="h-auto max-w-[min(18rem,calc(100%-1rem))] border-border bg-primary/10 px-1.5 py-px align-middle font-sans text-xs leading-tight text-foreground sm:h-auto [button&]:hover:bg-primary/20"
            {...(canOpen
              ? { render: <button type="button" onClick={() => scope.openChat(threadId)} /> }
              : {})}
          />
        }
      >
        <MessageSquareIcon aria-hidden="true" className="size-3.5 text-primary" />
        <bdi className="truncate">{label}</bdi>
      </TooltipTrigger>
      <TooltipPopup className="max-w-80 whitespace-normal wrap-anywhere">
        <span className="block font-medium">
          {chat ? label : uiText("Unavailable chat", undefined, undefined, locale)}
        </span>
        {chat?.archived ? (
          <span className="block">{uiText("Archived chat", undefined, undefined, locale)}</span>
        ) : null}
        <span className="block font-mono text-2xs text-muted-foreground">{threadId}</span>
      </TooltipPopup>
    </Tooltip>
  );
}
