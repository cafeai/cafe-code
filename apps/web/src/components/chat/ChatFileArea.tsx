import type { EnvironmentId } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { ChatFileContext, type OpenFile } from "./ChatFileLink";
import { lazy, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import { readFileAttachmentErrorCode } from "../../attachments/fileAttachmentErrors";
import { shouldPreviewChatFiles } from "../../editorPreferences";
import { getLocalShellCapabilities } from "../../localCapabilities";
// Always ship the drawer with the chat. An already open chat must be able to
// inspect a link and offer its safe actions even if a viewer chunk can't load.
// PDF.js and the PDF worker remain on demand inside the drawer.
import ChatFileDrawer from "./ChatFileDrawer";
import { ChatPanelHost } from "./ChatPanelHost";
import { useBehaviorTarget, type PanelReference } from "../../behaviorPlugins/commands";
import type { PanelFacts } from "../../behaviorPlugins/BehaviorDrawer";
import { toastManager } from "../ui/toast";
import {
  canPreviewLocalFile,
  inspectFile,
  chooseFileAction,
  outsideWorkspaceMessage,
  type ChatFileSelection,
  type ChatFileTarget,
} from "./chatFileAccess";

const BehaviorDrawer = lazy(() => import("../../behaviorPlugins/BehaviorDrawer"));

interface OpenPreview {
  kind: "file";
  file: ChatFileSelection;
  outside?: Extract<ChatFileTarget, { kind: "outside-workspace" }>;
  trigger: HTMLElement;
  id: number;
}

interface OpenPlugin {
  kind: "plugin";
  ref: PanelReference;
  id: number;
}

interface PluginPane {
  active: boolean;
  facts: PanelFacts;
  focusComposer: () => void;
  toggleSidebar: (() => void) | undefined;
}

export function ChatFileArea({
  environmentId,
  threadId,
  fullAccess,
  visible,
  preview,
  pane,
  children,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  fullAccess: boolean;
  visible: boolean;
  preview: boolean | null;
  pane?: PluginPane;
  children: ReactNode;
}) {
  const locale = useUiLocale();
  const [selected, setSelected] = useState<OpenPreview | OpenPlugin | null>(null);
  const next = useRef(0);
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
  }
  useLayoutEffect(() => {
    current.current = scope;
    return () => {
      current.current = null;
      pending.current?.abort();
    };
  }, [scope]);
  const focusComposer = pane?.focusComposer;
  const close = useCallback(() => {
    if (!selected || current.current !== scope || selected.id !== next.current) return;
    setSelected(null);
    requestAnimationFrame(() => {
      if (current.current !== scope || selected.id !== next.current) return;
      if (selected.kind === "file") selected.trigger.focus({ preventScroll: true });
      else if (document.activeElement === document.body) focusComposer?.();
    });
  }, [focusComposer, scope, selected]);
  const openPanel = useCallback(
    (ref: PanelReference) => {
      if (current.current !== scope) return;
      // An outstanding outside-workspace inspection must not replace a panel
      // the user opened in the meantime.
      pending.current?.abort();
      setSelected({ kind: "plugin", ref, id: ++next.current });
    },
    [scope],
  );
  const { resolve, bind, active } = useBehaviorTarget({
    active: !!pane?.active && visible,
    environmentId,
    open: openPanel,
    close,
    owner: selected?.kind === "plugin" ? selected.ref.pluginId : null,
    toggleSidebar: pane?.toggleSidebar,
  });
  const plugin = pane && selected?.kind === "plugin" ? resolve(selected.ref) : null;
  const revoked = selected?.kind === "plugin" && !plugin;
  useLayoutEffect(() => {
    if (revoked) close();
  }, [close, revoked]);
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
        setSelected({ kind: "file", file, trigger, id: ++next.current });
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
            setSelected({ kind: "file", file, trigger, id: ++next.current, outside: info });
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
  return (
    <ChatFileContext.Provider value={open}>
      <ChatPanelHost
        panel={
          selected?.kind === "file"
            ? {
                kind: "file",
                id: selected.id,
                close,
                render: (controls) => (
                  <ChatFileDrawer
                    file={selected.file}
                    fullAccess={fullAccess}
                    initialOutside={selected.outside}
                    controls={controls}
                  />
                ),
              }
            : selected && plugin && pane
              ? {
                  kind: "plugin",
                  id: selected.id,
                  close,
                  render: (controls) => (
                    <BehaviorDrawer
                      {...plugin}
                      kind="chat"
                      environmentId={environmentId}
                      threadId={threadId}
                      active={active}
                      controls={controls}
                      facts={pane.facts}
                      bind={bind}
                    />
                  ),
                }
              : null
        }
      >
        {children}
      </ChatPanelHost>
    </ChatFileContext.Provider>
  );
}
