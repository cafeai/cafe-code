import type { EnvironmentId } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { ChatFileContext, type OpenFile } from "./ChatFileLink";
import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useUiLocale } from "~/i18n";
import { readFileAttachmentErrorCode } from "../../attachments/fileAttachmentErrors";
import { shouldPreviewChatFiles } from "../../editorPreferences";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { ResizableRightPanel } from "../ResizableRightPanel";
import { toastManager } from "../ui/toast";
import {
  canPreviewLocalFile,
  inspectFile,
  chooseFileAction,
  outsideWorkspaceMessage,
  type ChatFileSelection,
  type ChatFileTarget,
} from "./chatFileAccess";

const ChatFileDrawer = lazy(() => import("./ChatFileDrawer"));

interface OpenPreview {
  file: ChatFileSelection;
  outside?: Extract<ChatFileTarget, { kind: "outside-workspace" }>;
  trigger: HTMLElement;
  id: number;
}

export function ChatFileArea({
  environmentId,
  threadId,
  fullAccess,
  visible,
  preview,
  children,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  fullAccess: boolean;
  visible: boolean;
  preview: boolean | null;
  children: ReactNode;
}) {
  const locale = useUiLocale();
  const [selected, setSelected] = useState<OpenPreview | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const next = useRef(0);
  const active =
    selected &&
    visible &&
    selected.file.environmentId === environmentId &&
    selected.file.request.threadId === threadId
      ? selected
      : null;
  // Retire the document and pending actions on access changes or pane reuse,
  // even for the same thread ID on another server. Never key the chat itself.
  const [scope, setScope] = useState({ environmentId, threadId, fullAccess, visible });
  const current = useRef<typeof scope | null>(null);
  const pending = useRef<AbortController | null>(null);
  if (
    scope.environmentId !== environmentId ||
    scope.threadId !== threadId ||
    scope.fullAccess !== fullAccess ||
    scope.visible !== visible
  ) {
    setScope({ environmentId, threadId, fullAccess, visible });
    setSelected(null);
    setExpanded(false);
  }
  useLayoutEffect(() => {
    current.current = scope;
    return () => {
      current.current = null;
      pending.current?.abort();
    };
  }, [scope]);
  useLayoutEffect(() => {
    const node = area.current;
    if (!node || !active) return;
    const measure = () => setNarrow(node.getBoundingClientRect().width < 760);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);
  const open = useCallback<OpenFile>(
    (file, trigger, action) => {
      if (
        current.current !== scope ||
        !visible ||
        file.environmentId !== environmentId ||
        file.request.threadId !== threadId
      )
        return;
      pending.current?.abort();
      const choice =
        action ??
        (shouldPreviewChatFiles(preview) ||
        !getLocalShellCapabilities(environmentId).canOpenLocalEditor
          ? "preview"
          : "external");
      if (choice === "preview") {
        setSelected({ file, trigger, id: ++next.current });
        return;
      }
      // Menu actions run exactly once on the original click, never from a
      // mounting effect or a speculative render.
      const controller = new AbortController();
      pending.current = controller;
      void inspectFile(file, controller.signal)
        .then((info) => {
          controller.signal.throwIfAborted();
          // Even with a preferred editor, offer the two destinations before
          // opening an outside file. Explicit editor/reveal actions stay direct.
          if (
            action === undefined &&
            "kind" in info &&
            canPreviewLocalFile(environmentId, info.name)
          ) {
            setSelected({ file, trigger, id: ++next.current, outside: info });
            return;
          }
          // The link menu opens before any inspection. A download request
          // may explain the boundary, but must never launch another app.
          if (choice === "download" && "kind" in info) {
            toastManager.add({
              type: "error",
              title: uiText("File action unavailable", undefined, undefined, locale),
              description: canPreviewLocalFile(environmentId, info.name)
                ? uiText(
                    "Downloads are limited to the chat’s workspace.",
                    undefined,
                    undefined,
                    locale,
                  )
                : outsideWorkspaceMessage(),
            });
            return;
          }
          return chooseFileAction(choice, file, info, controller.signal);
        })
        .then(() => {
          if (choice === "copy" && !controller.signal.aborted)
            toastManager.add({
              type: "success",
              title: uiText("Full path copied", undefined, undefined, locale),
            });
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            toastManager.add({
              type: "error",
              title: uiText("File action unavailable", undefined, undefined, locale),
              description:
                readFileAttachmentErrorCode(error) === "unavailable"
                  ? uiText(
                      "File unavailable. It may have changed, moved, or be outside this chat’s workspace.",
                      undefined,
                      undefined,
                      locale,
                    )
                  : uiText(
                      "Preview the file to check its location and availability.",
                      undefined,
                      undefined,
                      locale,
                    ),
            });
        });
    },
    [scope, visible, environmentId, threadId, preview, locale],
  );
  const full = expanded || narrow;
  return (
    <ChatFileContext.Provider value={open}>
      <div
        ref={area}
        className={`flex min-h-0 min-w-0 flex-1 ${active ? "[&>[data-chat-right-column]]:hidden" : ""} ${active && full ? "[&>[data-chat-column]]:hidden" : ""}`}
      >
        {children}
        {active ? (
          <ResizableRightPanel defaultWidth={520} preview={{ expanded: full }}>
            <Suspense
              fallback={
                <div role="status" className="p-4 text-sm text-muted-foreground">
                  {uiText("Loading file…", undefined, undefined, locale)}
                </div>
              }
            >
              <ChatFileDrawer
                key={active.id}
                file={active.file}
                fullAccess={fullAccess}
                initialOutside={active.outside}
                expanded={expanded}
                narrow={narrow}
                toggleExpanded={() => setExpanded((value) => !value)}
                close={() => {
                  setSelected(null);
                  setExpanded(false);
                  requestAnimationFrame(() => {
                    if (current.current === scope && active.id === next.current)
                      active.trigger.focus({ preventScroll: true });
                  });
                }}
              />
            </Suspense>
          </ResizableRightPanel>
        ) : null}
      </div>
    </ChatFileContext.Provider>
  );
}
