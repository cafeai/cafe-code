import { PaperclipIcon } from "lucide-react";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import type { HorizontalCanvasSwipeHandlers } from "../../hooks/useTouchGestures";
import { UiMessage } from "~/i18n";

type ChatFileDropZoneProps = Partial<HorizontalCanvasSwipeHandlers> & {
  readonly threadKey: string;
  readonly visible: boolean;
  readonly onFiles: (files: File[]) => void;
  readonly children: ReactNode;
};

// The column owns hover feedback so crossing a long transcript doesn't update
// ChatView or remount its virtual list. The composer still owns the draft,
// validation, image preparation and uploads for this particular pane.
export function ChatFileDropZone({
  threadKey,
  visible,
  onFiles,
  children,
  ...swipeHandlers
}: ChatFileDropZoneProps) {
  const [hoveredThread, setHoveredThread] = useState<string | null>(null);
  const hovering = visible && hoveredThread === threadKey;
  const column = useRef<HTMLDivElement>(null);
  const lastTarget = useRef<EventTarget | null>(null);
  const clear = useCallback(() => {
    lastTarget.current = null;
    setHoveredThread(null);
  }, []);

  // Tabs may stay mounted in the background. Never carry a drag indicator
  // over to a replacement thread or show one when an old tab is restored.
  if (hoveredThread !== null && !hovering) setHoveredThread(null);

  useLayoutEffect(() => {
    if (!hovering) return;
    // A cancelled native drag or a drop outside the column can skip the
    // final dragleave, especially when the hovered message scrolls away.
    const clearOutside = (event: Event) => {
      if (!(event.target instanceof Node) || !column.current?.contains(event.target)) clear();
    };
    window.addEventListener("blur", clear);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("dragover", clearOutside, true);
    window.addEventListener("drop", clearOutside, true);
    return () => {
      lastTarget.current = null;
      window.removeEventListener("blur", clear);
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("dragover", clearOutside, true);
      window.removeEventListener("drop", clearOutside, true);
    };
  }, [clear, hovering]);

  function acceptFiles(event: DragEvent<HTMLDivElement>) {
    // React events from a portal can reach this column even if its dialog
    // lives elsewhere. Leave those, text edits and Desk drags untouched.
    if (
      !visible ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target) ||
      !event.dataTransfer.types.includes("Files")
    )
      return false;
    // Own file events before an editor or a link can insert a second copy
    // or allow the browser to navigate away from the chat.
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function hover(event: DragEvent<HTMLDivElement>) {
    if (!acceptFiles(event)) return;
    event.dataTransfer.dropEffect = "copy";
    lastTarget.current = event.target;
    setHoveredThread(threadKey);
  }

  function leave(event: DragEvent<HTMLDivElement>) {
    // Browsers can enter the next child before leaving the previous one.
    // A depth counter can stick if the previous node is virtualized away.
    if (event.target !== lastTarget.current) return;
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      lastTarget.current = event.relatedTarget;
      return;
    }
    clear();
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    if (!acceptFiles(event)) return;
    // A tab switch, blur or cancellation retires the previous drag. Require
    // a fresh hover in this chat before handing files to its draft.
    if (lastTarget.current === null) return;
    clear();
    // FileList access is available only during the native drop event.
    const files = Array.from(event.dataTransfer.files);
    if (files.length) onFiles(files);
  }

  return (
    <div
      ref={column}
      data-chat-column=""
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      {...swipeHandlers}
      onDragEnterCapture={hover}
      onDragOverCapture={hover}
      onDragLeaveCapture={leave}
      onDropCapture={drop}
    >
      {children}
      {hovering && (
        <div className="pointer-events-none absolute inset-2 z-40 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-primary/5">
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-primary/50 bg-popover px-4 py-3 text-sm font-medium text-popover-foreground shadow-lg"
          >
            <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
            <UiMessage message="Drop files to attach" />
          </div>
        </div>
      )}
    </div>
  );
}
