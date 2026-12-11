import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { isElectron } from "../../env";
import { triggerHaptic } from "../../lib/haptics";
import { isWindowsPlatform } from "../../lib/utils";
import { Button } from "../ui/button";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ExpandedImageViewer } from "./ExpandedImageViewer";
import { useChatPane } from "../../chatPaneContext";
import { registerAndroidBackHandler } from "../../environments/android/backHandler";

interface ExpandedImageDialogProps {
  preview: ExpandedImagePreview;
  onClose: () => void;
}

export const ExpandedImageDialog = memo(function ExpandedImageDialog({
  preview: initialPreview,
  onClose,
}: ExpandedImageDialogProps) {
  const uiLocale = useUiLocale();

  const pane = useChatPane();
  const [preview, setPreview] = useState(initialPreview);
  const [atFitZoom, setAtFitZoom] = useState(true);
  const [dismissDragY, setDismissDragY] = useState(0);
  const swipeStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    mode: "pending" | "horizontal" | "vertical" | "rejected";
  } | null>(null);

  // Sync when the parent hands us a new preview reference.
  useEffect(() => {
    setPreview(initialPreview);
  }, [initialPreview]);

  const navigateImage = useCallback((direction: -1 | 1) => {
    setPreview((existing) => {
      if (existing.images.length <= 1) return existing;
      const nextIndex =
        (existing.index + direction + existing.images.length) % existing.images.length;
      if (nextIndex === existing.index) return existing;
      return { ...existing, index: nextIndex };
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!pane.active || !pane.visible || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        (event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.isComposing ||
          event.keyCode === 229 ||
          window.getSelection()?.isCollapsed === false)
      ) {
        // A viewport deliberately leaves these arrows to selection, IME and
        // parent shortcuts. Gallery routing must not consume them afterward.
        return;
      }
      if (preview.images.length <= 1) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        navigateImage(-1);
        return;
      }
      if (event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      navigateImage(1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigateImage, onClose, preview.images.length, pane.active, pane.visible]);

  const item = preview.images[preview.index];
  useEffect(() => {
    setAtFitZoom(true);
    setDismissDragY(0);
    swipeStateRef.current = null;
  }, [item?.src, preview.index]);

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      if (!atFitZoom || event.touches.length !== 1) {
        swipeStateRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      swipeStateRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: Date.now(),
        mode: "pending",
      };
    },
    [atFitZoom],
  );

  const handleTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const swipe = swipeStateRef.current;
      if (!swipe || !atFitZoom || event.touches.length !== 1) {
        swipeStateRef.current = null;
        setDismissDragY(0);
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      if (swipe.mode === "rejected") return;
      if (swipe.mode === "pending") {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.3 && preview.images.length > 1) {
          swipe.mode = "horizontal";
        } else if (dy > 12 && dy > Math.abs(dx) * 1.3) {
          swipe.mode = "vertical";
        } else {
          swipe.mode = "rejected";
          return;
        }
      }
      if (swipe.mode === "vertical") {
        setDismissDragY(Math.max(0, dy));
      }
    },
    [atFitZoom, preview.images.length],
  );

  const handleTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const swipe = swipeStateRef.current;
      swipeStateRef.current = null;
      setDismissDragY(0);
      if (!swipe || !atFitZoom) return;
      const touch = event.changedTouches.item(0);
      if (!touch) return;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      const duration = Math.max(1, Date.now() - swipe.startTime);
      if (swipe.mode === "horizontal" && preview.images.length > 1) {
        const velocity = Math.abs(dx) / duration;
        if (Math.abs(dx) >= 48 || (Math.abs(dx) >= 24 && velocity >= 0.4)) {
          triggerHaptic("tick");
          navigateImage(dx < 0 ? 1 : -1);
        }
      } else if (swipe.mode === "vertical") {
        const velocity = Math.max(0, dy) / duration;
        if (dy >= 72 || (dy >= 32 && velocity >= 0.45)) {
          triggerHaptic("tick");
          onClose();
        }
      }
    },
    [atFitZoom, navigateImage, onClose, preview.images.length],
  );

  const handleTouchCancel = useCallback(() => {
    swipeStateRef.current = null;
    setDismissDragY(0);
  }, []);
  useEffect(() => {
    if (!pane.visible || !item) return;
    return registerAndroidBackHandler(() => {
      onClose();
      return true;
    });
  }, [item, onClose, pane.visible]);

  if (!item || !pane.visible) return null;
  const reserveNativeTitlebar = isElectron && isWindowsPlatform(navigator.platform);

  // A chat pane may clip its content or establish a fixed-position containing
  // block. Keep this full-window viewer outside that layout while retaining
  // the pane's React ownership and keyboard guards. Native window controls sit
  // above all renderer content: Windows reserves its visible caption band, and
  // macOS starts the card below the fixed traffic-light band.
  return createPortal(
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 animate-enter-fade [-webkit-app-region:no-drag] mac-traffic-lights:pt-(--app-mac-titlebar-height) ${reserveNativeTitlebar ? "wco:pt-[calc(env(titlebar-area-y,0px)+env(titlebar-area-height,40px)+1rem)]" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={uiText("Expanded image preview", undefined, undefined, uiLocale)}
    >
      <button
        type="button"
        className="absolute inset-0 z-0 cursor-zoom-out"
        aria-label={uiText("Close image preview", undefined, undefined, uiLocale)}
        onClick={onClose}
      />
      <div
        className="relative isolate z-10 flex h-full min-h-0 w-full min-w-0 max-w-[1600px] flex-col gap-2 rounded-xl border border-border bg-card p-3 text-foreground shadow-2xl animate-enter-scale"
        style={
          dismissDragY > 0
            ? {
                transform: `translate3d(0, ${dismissDragY}px, 0)`,
                opacity: Math.max(0.3, 1 - dismissDragY / 260),
                transition: "none",
              }
            : undefined
        }
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {/* Each selected image owns its measurements and view, so navigation
            starts fitted without carrying another image's pan or zoom. */}
        <ExpandedImageViewer
          key={`${preview.index}:${item.src}`}
          item={item}
          onClose={onClose}
          onAtFitZoomChange={setAtFitZoom}
        />
        <div className="flex shrink-0 items-center gap-2">
          {preview.images.length > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="[@media(hover:none)_and_(pointer:coarse)]:hidden"
              aria-label={uiText("Previous image", undefined, undefined, uiLocale)}
              onClick={() => navigateImage(-1)}
            >
              <ChevronLeftIcon className="size-5" />
            </Button>
          )}
          <p className="min-w-0 flex-1 truncate text-center text-xs text-muted-foreground">
            {item.name}
            {preview.images.length > 1 ? ` (${preview.index + 1}/${preview.images.length})` : ""}
          </p>
          {preview.images.length > 1 && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="[@media(hover:none)_and_(pointer:coarse)]:hidden"
              aria-label={uiText("Next image", undefined, undefined, uiLocale)}
              onClick={() => navigateImage(1)}
            >
              <ChevronRightIcon className="size-5" />
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
});
