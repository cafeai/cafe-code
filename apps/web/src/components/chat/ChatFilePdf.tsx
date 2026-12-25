import { uiText } from "@cafecode/shared/i18n";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useUiLocale } from "~/i18n";
import { updateDevicePreferences, useDevicePreferences } from "../../hooks/devicePreferencesState";
import { toastManager } from "../ui/toast";
import { PdfControls } from "./PdfControls";
import { PdfSheet } from "./PdfSheet";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  PDF_CSS_SCALE,
  pageOffset,
  pageSize,
  pdfLayout,
  reposition,
  visiblePages,
  type PdfLayout,
  type PdfSize,
  type PdfZoom,
} from "./pdfLayout";
import type { PdfMatch } from "./pdfText";

// Keep the worker local. Neither PDF data nor a workspace path or authenticated
// URL is handed to a browser plugin, an extension or a third-party viewer.
GlobalWorkerOptions.workerSrc = worker;

type DocumentState = { pdf: PDFDocumentProxy; first: PdfSize };
function PdfReader({ pdf, first, fail }: DocumentState & { fail: () => void }) {
  const locale = useUiLocale();
  const preference = useDevicePreferences((p) => p.pdfSizingMode);
  // A percentage belongs only to this open reader. If another drawer sets
  // a new global preset, discard the old override before painting the change.
  const [custom, setCustom] = useState<{ base: typeof preference; zoom: number } | null>(null);
  if (custom && custom.base !== preference) setCustom(null);
  const mode = custom?.zoom ?? preference;
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<PdfSize>({ width: 0, height: 0 });
  const [exceptions, setExceptions] = useState<ReadonlyMap<number, PdfSize>>(() => new Map());
  const [match, setMatch] = useState<PdfMatch>();
  const pending = useRef<PdfMatch | undefined>(undefined);
  const pointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const layout = useMemo(
    () => pdfLayout(pdf.numPages, first, exceptions, size, mode),
    [pdf, first, exceptions, size, mode],
  );
  const previous = useRef<{ layout: PdfLayout; top: number; left: number } | null>(null);
  const requested = useRef<{ number: number; top: number } | null>(null);
  const [range, setRange] = useState(() => visiblePages(layout, 0));
  const current = Math.min(range.current, pdf.numPages);

  function selectMode(choice: PdfZoom) {
    pointer.current = undefined;
    if (typeof choice === "number") {
      setCustom({ base: preference, zoom: choice });
      return;
    }
    setCustom(null);
    if (choice !== preference)
      updateDevicePreferences({ pdfSizingMode: choice }, () => {
        toastManager.add({
          type: "error",
          title: uiText("Settings were not saved", undefined, undefined, locale),
        });
      });
  }

  const measured = useCallback(
    (number: number, actual: PdfSize) => {
      if (actual.width === first.width && actual.height === first.height) return;
      setExceptions((previous) =>
        previous.has(number) ? previous : new Map(previous).set(number, actual),
      );
    },
    [first],
  );

  useLayoutEffect(() => {
    const host = viewport.current!;
    const measure = () => {
      const width = host.clientWidth,
        height = host.clientHeight;
      // Hidden tabs have no dimensions. Leave their live position untouched.
      if (width && height)
        setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    measure();
    return () => observer.disconnect();
  }, []);

  // Retain a snapshot of scroll offsets before the browser clamps them to a
  // resized document. Do not rerender the page canvases on every scroll tick.
  const sync = useCallback(() => {
    const host = viewport.current;
    if (!host?.clientWidth || !size.width) return;
    previous.current = { layout, top: host.scrollTop, left: host.scrollLeft };
    const next = visiblePages(layout, host.scrollTop);
    // Multiple small pages can fit at the very same scroll offset. Respect
    // an explicit page choice until the reader actually scrolls away.
    if (requested.current?.top === host.scrollTop) next.current = requested.current.number;
    else requested.current = null;
    setRange((last) =>
      last.start === next.start &&
      last.end === next.end &&
      last.current === next.current &&
      last.shift === next.shift
        ? last
        : next,
    );
  }, [layout, size]);
  useLayoutEffect(() => {
    const host = viewport.current!;
    const snapshot = previous.current;
    if (!host.clientWidth || !size.width) return;
    if (snapshot && layout !== snapshot.layout) {
      const target = reposition(
        snapshot.layout,
        layout,
        snapshot.top,
        snapshot.left,
        pointer.current,
      );
      if (requested.current) {
        target.top = pageOffset(layout, requested.current.number);
      }
      host.scrollTo(target);
      if (requested.current) requested.current.top = host.scrollTop;
    } else if (!snapshot) {
      host.scrollLeft = (layout.width - size.width) / 2;
    }
    pointer.current = undefined;
    sync();
  }, [layout, size, sync]);

  // A non-passive listener is needed only on this scroll region. Ordinary
  // wheel events continue to scroll naturally, including across page gaps.
  const pinch = useEffectEvent((event: WheelEvent) => {
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY || !event.cancelable) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = viewport.current!.getBoundingClientRect();
    requested.current = null;
    pointer.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    const factor = Math.exp(-event.deltaY * (event.deltaMode === 0 ? 0.01 : 0.1));
    const start = layout.page(current).zoom;
    setCustom((value) => ({
      base: preference,
      zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, (value?.zoom ?? start) * factor)),
    }));
  });
  useEffect(() => {
    const host = viewport.current!;
    const handle = (event: WheelEvent) => pinch(event);
    host.addEventListener("wheel", handle, { passive: false });
    return () => host.removeEventListener("wheel", handle);
  }, []);

  const jump = useCallback((number: number) => {
    const host = viewport.current;
    const snapshot = previous.current;
    if (!host || !snapshot) return;
    const model = snapshot.layout;
    host.scrollTop = pageOffset(model, number);
    requested.current = { number, top: host.scrollTop };
    // A clamped jump may not dispatch a native scroll event.
    previous.current = { layout: model, top: host.scrollTop, left: host.scrollLeft };
    setRange({ ...visiblePages(model, host.scrollTop), current: number });
  }, []);
  const selectMatch = useCallback(
    (hit?: PdfMatch) => {
      pending.current = hit;
      setMatch(hit);
      if (hit) jump(hit.page);
    },
    [jump],
  );
  const reveal = useCallback((hit: PdfMatch, rect: DOMRect) => {
    const host = viewport.current;
    // Scroll a newly selected hit into view once. Repainting an old hit
    // while scrolling back through the PDF must never pull the reader away.
    if (!host || pending.current !== hit) return;
    pending.current = undefined;
    const bounds = host.getBoundingClientRect();
    if (rect.bottom > bounds.bottom || rect.top < bounds.top)
      host.scrollTop +=
        (rect.top - bounds.top - host.clientHeight / 2) / (previous.current?.layout.ratio ?? 1);
    if (rect.right > bounds.right || rect.left < bounds.left)
      host.scrollLeft += rect.left - bounds.left - host.clientWidth / 2;
  }, []);
  const sheets = useMemo(() => {
    const result = [];
    for (let number = range.start; number <= range.end; number++) result.push(layout.page(number));
    return result;
  }, [layout, range.start, range.end]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={viewport}
        tabIndex={0}
        role="region"
        aria-label={uiText("PDF pages", undefined, undefined, locale)}
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/50 [overflow-anchor:none] [scrollbar-gutter:stable] focus-visible:outline-none focus-visible:inset-ring focus-visible:inset-ring-ring"
        onScroll={sync}
      >
        {size.width > 0 && (
          <div
            className="relative overflow-clip"
            style={{ width: layout.width, height: layout.scrollHeight }}
          >
            <div className="absolute inset-0" style={{ top: -range.shift }}>
              {sheets.map((box) => (
                <PdfSheet
                  key={box.number}
                  pdf={pdf}
                  box={box}
                  fail={fail}
                  measured={measured}
                  match={match?.page === box.number ? match : undefined}
                  reveal={reveal}
                />
              ))}
            </div>
          </div>
        )}
      </div>
      <PdfControls
        pdf={pdf}
        page={current}
        zoom={layout.page(current).zoom}
        mode={mode}
        jump={jump}
        selectMode={selectMode}
        selectMatch={selectMatch}
      />
    </div>
  );
}

export default function ChatFilePdf({ blob, fail }: { blob: Blob; fail: () => void }) {
  const locale = useUiLocale();
  const [loaded, setLoaded] = useState<DocumentState | null>(null);
  useEffect(() => {
    let retired = false;
    let loading: ReturnType<typeof getDocument> | undefined;
    void blob
      .arrayBuffer()
      .then(async (data) => {
        if (retired) return;
        // Use only passive canvas and selectable text. No PDF action, form,
        // attachment, scripting, annotation-link or external resource layer.
        loading = getDocument({
          data: new Uint8Array(data),
          useWorkerFetch: false,
          useWasm: false,
          maxImageSize: 40000000,
          canvasMaxAreaInBytes: 32000000,
          enableXfa: false,
        });
        const pdf = await loading.promise;
        if (retired) return;
        if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1)
          throw new Error("Invalid page count");
        const first = pageSize((await pdf.getPage(1)).getViewport({ scale: PDF_CSS_SCALE }));
        if (!retired) setLoaded({ pdf, first });
      })
      .catch(() => {
        if (!retired) fail();
      });
    return () => {
      retired = true;
      void loading?.destroy().catch(() => undefined);
    };
  }, [blob, fail]);
  if (!loaded)
    return (
      <div role="status" className="p-4">
        {uiText("Loading PDF…", undefined, undefined, locale)}
      </div>
    );
  return <PdfReader {...loaded} fail={fail} />;
}
