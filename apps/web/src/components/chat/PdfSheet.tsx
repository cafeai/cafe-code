import { TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from "pdfjs-dist";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import { pageSize, PDF_CSS_SCALE, rasterScale, type PdfBox, type PdfSize } from "./pdfLayout";
import { pdfLinks, type PdfLink, type PdfLinkTarget } from "./pdfLinks";
import { readPdfText, type PdfMatch } from "./pdfText";
import "./pdfText.css";

type TextProps = {
  page: PDFPageProxy;
  zoom: number;
  match: PdfMatch | undefined;
  reveal: (match: PdfMatch, bounds: DOMRect) => void;
};

function SelectableText({ page, zoom, match, reveal }: TextProps) {
  const host = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<TextLayer | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const target = host.current!;
    const layer = document.createElement("div");
    layer.className = "cafe-pdf-text";
    let task: TextLayer | undefined;
    void readPdfText(page, signal)
      .then(async (content) => {
        if (signal.aborted) return;
        // Lay text out once in document coordinates. Scale the whole layer with
        // the page so a zoom gesture neither re-extracts text nor loses selection.
        const viewport = page.getViewport({ scale: PDF_CSS_SCALE, rotation: 0 });
        layer.style.setProperty("--total-scale-factor", String(PDF_CSS_SCALE * page.userUnit));
        task = new TextLayer({ textContentSource: content, container: layer, viewport });
        layer.style.width = viewport.width + "px";
        layer.style.height = viewport.height + "px";
        layer.style.transform = "rotate(" + page.rotate + "deg)";
        layer.style.left = page.rotate === 90 || page.rotate === 180 ? "100%" : "0";
        layer.style.top = page.rotate === 180 || page.rotate === 270 ? "100%" : "0";
        await task.render();
        if (!signal.aborted) {
          target.replaceChildren(layer);
          setText(task);
        }
      })
      .catch(() => {
        // Text extraction is optional. Keep even scanned or malformed pages
        // readable as images. The search bar reports incomplete text searches.
      });
    return () => {
      controller.abort();
      task?.cancel();
      layer.remove();
    };
  }, [page]);

  const marker = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // getClientRects returns the scaled geometry. Recalculate each time the
    // zoom changes, and never draw a marker for a collapsed text layer.
    if (!text || !match || !marker.current || zoom <= 0) return;
    const { start, end } = match;
    const a = text.textDivs[start.run]?.firstChild;
    const b = text.textDivs[end.run]?.firstChild;
    if (
      !a ||
      !b ||
      !a.isConnected ||
      !b.isConnected ||
      start.offset > a.textContent!.length ||
      end.offset > b.textContent!.length
    )
      return;
    const range = document.createRange();
    range.setStart(a, start.offset);
    range.setEnd(b, end.offset);
    // Use native text geometry, including rotated glyphs and mixed fonts.
    // Paint behind the selection without replacing or parsing any PDF text.
    const marks = marker.current;
    const origin = marks.getBoundingClientRect();
    for (const rect of range.getClientRects()) {
      const mark = document.createElement("div");
      mark.className = "absolute bg-yellow-400/45";
      Object.assign(mark.style, {
        top: rect.top - origin.top + "px",
        left: rect.left - origin.left + "px",
        width: rect.width + "px",
        height: rect.height + "px",
      });
      marks.append(mark);
    }
    reveal(match, range.getBoundingClientRect());
    return () => marks.replaceChildren();
  }, [text, match, zoom, reveal]);
  return (
    <>
      <div
        ref={host}
        className="absolute top-0 left-0 origin-top-left"
        style={{
          transform: "scale(" + zoom + ")",
          width: "calc(100% / " + zoom + ")",
          height: "calc(100% / " + zoom + ")",
        }}
      />
      <div ref={marker} aria-hidden className="pointer-events-none absolute inset-0" />
    </>
  );
}

type LinkProps = { page: PDFPageProxy; numPages: number; onLink: (target: PdfLinkTarget) => void };

// Only resident pages have link controls. Reuse the fractional geometry
// across zoom changes and leave all non-link text selectable.
const PageLinks = memo(function PageLinks({ page, numPages, onLink }: LinkProps) {
  const locale = useUiLocale();
  const [links, setLinks] = useState<PdfLink[]>([]);
  useEffect(() => {
    let retired = false;
    void page
      .getAnnotations({ intent: "display" })
      .then((annotations) => {
        if (!retired)
          setLinks(
            pdfLinks(annotations, page.getViewport({ scale: 1 }), {
              pageNumber: page.pageNumber,
              numPages,
            }),
          );
      })
      .catch(() => {
        // Broken annotations must never prevent viewing or searching the page.
      });
    return () => {
      retired = true;
    };
  }, [page, numPages]);

  return links.map(({ region, target, text, left, top, width, height }) => {
    const title =
      target.kind === "web"
        ? uiText("Open {url} in browser", { url: target.url }, undefined, locale)
        : uiText("Jump within PDF", undefined, undefined, locale);
    // Deliberately omit href. No document-provided URL can navigate this
    // renderer on a middle click, a drag, or through native link handling.
    return (
      <button
        type="button"
        role="link"
        key={region}
        title={title}
        aria-label={text || title}
        aria-description={text ? title : undefined}
        className="absolute cursor-pointer rounded-xs border-0 bg-transparent p-0 hover:bg-primary/20 focus-visible:bg-primary/20 focus-visible:outline-2 focus-visible:outline-ring"
        style={{
          left: left * 100 + "%",
          top: top * 100 + "%",
          width: width * 100 + "%",
          height: height * 100 + "%",
        }}
        onClick={(event) => {
          if (event.nativeEvent.isTrusted) onLink(target);
        }}
      />
    );
  });
});

function PageBitmap({ page, zoom, fail }: Pick<TextProps, "page" | "zoom"> & { fail: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = host.current!;
    let cancelled = false;
    let render: RenderTask | undefined;
    const canvas = document.createElement("canvas");
    canvas.className = "block size-full";
    // Keep the previous bitmap scaled to the sheet during a continuous
    // pinch or resize. Replace it only when the new render has completed.
    const paint = () => {
      const viewport = page.getViewport({ scale: PDF_CSS_SCALE * zoom });
      const density = rasterScale(viewport, window.devicePixelRatio || 1);
      const scaled = viewport.clone({ scale: viewport.scale * density });
      canvas.width = Math.ceil(scaled.width);
      canvas.height = Math.ceil(scaled.height);
      render = page.render({ canvas, viewport: scaled });
      return render.promise;
    };
    const timer = window.setTimeout(
      () => {
        void Promise.resolve()
          .then(paint)
          .then(() => {
            if (!cancelled) target.replaceChildren(canvas);
          })
          .catch(() => {
            if (!cancelled) fail();
          });
      },
      target.firstChild ? 100 : 0,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      render?.cancel();
    };
  }, [page, zoom, fail]);
  return <div ref={host} className="absolute inset-0" aria-hidden />;
}

export const PdfSheet = memo(function PdfSheet({
  pdf,
  box,
  measured,
  match,
  reveal,
  onLink,
  fail,
}: {
  pdf: PDFDocumentProxy;
  box: PdfBox;
  measured: (number: number, size: PdfSize) => void;
  match: PdfMatch | undefined;
  reveal: TextProps["reveal"];
  onLink: LinkProps["onLink"];
  fail: () => void;
}) {
  const locale = useUiLocale();
  const [entry, setEntry] = useState<PDFPageProxy | null>(null);
  const { number, width, height, left, top, zoom } = box;
  useEffect(() => {
    let retired = false;
    let loaded: PDFPageProxy | undefined;
    void pdf
      .getPage(number)
      .then((page) => {
        if (retired) return;
        loaded = page;
        measured(number, pageSize(page.getViewport({ scale: PDF_CSS_SCALE })));
        setEntry(page);
      })
      .catch(() => {
        if (!retired) fail();
      });
    return () => {
      retired = true;
      // PDF.js defers releasing operators until the last render has settled.
      loaded?.cleanup();
    };
  }, [pdf, number, measured, fail]);

  return (
    <section
      aria-label={uiText(
        "Page {page} of {total}",
        { page: number, total: pdf.numPages },
        undefined,
        locale,
      )}
      className="absolute isolate overflow-hidden bg-white shadow-sm ring-1 ring-black/10"
      style={{ width, height, left, top }}
    >
      {entry && (
        <>
          <PageBitmap page={entry} zoom={zoom} fail={fail} />
          <SelectableText page={entry} zoom={zoom} match={match} reveal={reveal} />
          <PageLinks page={entry} numPages={pdf.numPages} onLink={onLink} />
        </>
      )}
    </section>
  );
});
