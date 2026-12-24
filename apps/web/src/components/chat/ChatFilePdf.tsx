import { uiText } from "@cafecode/shared/i18n";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";
import { useUiLocale } from "~/i18n";
import { Button } from "../ui/button";

// Pack the worker with Cafe. Never send a workspace path, PDF data, or an
// authenticated URL to an extension, a CDN or the browser's PDF plugin.
GlobalWorkerOptions.workerSrc = worker;
function PdfPage({ pdf, page, fail }: { pdf: PDFDocumentProxy; page: number; fail: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let retired = false;
    let render: RenderTask | undefined;
    // Each render owns a separate canvas, including StrictMode retries.
    const canvas = document.createElement("canvas");
    canvas.className = "mx-auto w-full max-w-5xl shadow-sm";
    void pdf
      .getPage(page)
      .then(async (entry) => {
        if (retired) return;
        const { width, height } = entry.getViewport({ scale: 1 });
        const scale = Math.min(1800 / width, 4096 / height, Math.sqrt(6000000 / (width * height)));
        if (!Number.isFinite(scale) || scale <= 0) throw new Error("invalid dimensions");
        const viewport = entry.getViewport({ scale });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        render = entry.render({ canvas, viewport });
        await render.promise;
        if (!retired) host.current?.replaceChildren(canvas);
        entry.cleanup();
      })
      .catch(() => {
        if (!retired) fail();
      });
    return () => {
      retired = true;
      render?.cancel();
      canvas.remove();
    };
  }, [pdf, page, fail]);
  return <div ref={host} className="min-h-0 flex-1 overflow-auto bg-muted/50 p-3" />;
}

export default function ChatFilePdf({ blob, fail }: { blob: Blob; fail: () => void }) {
  const locale = useUiLocale();
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  useEffect(() => {
    let retired = false;
    let loading: ReturnType<typeof getDocument> | undefined;
    void blob
      .arrayBuffer()
      .then(async (data) => {
        if (retired) return;
        // Only paint the page. No form, action, attachment or JavaScript layer.
        loading = getDocument({
          data: new Uint8Array(data),
          useWorkerFetch: false,
          useWasm: false,
          maxImageSize: 40000000,
          canvasMaxAreaInBytes: 32000000,
          enableXfa: false,
        });
        const document = await loading.promise;
        if (!retired) setPdf(document);
      })
      .catch(() => {
        if (!retired) fail();
      });
    return () => {
      retired = true;
      void loading?.destroy().catch(() => undefined);
    };
  }, [blob, fail]);
  if (!pdf)
    return (
      <div role="status" className="p-4">
        {uiText("Loading PDF…", undefined, undefined, locale)}
      </div>
    );
  return (
    <div className="flex h-full flex-col">
      <PdfPage key={page} pdf={pdf} page={page} fail={fail} />
      <div className="flex items-center justify-center gap-2 border-t border-border-subtle p-2 text-xs tabular-nums">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={uiText("Previous page", undefined, undefined, locale)}
          disabled={page <= 1}
          onClick={() => setPage(page - 1)}
        >
          <ChevronLeft />
        </Button>
        <span aria-live="polite">
          {uiText("Page {page} of {total}", { page, total: pdf.numPages }, undefined, locale)}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={uiText("Next page", undefined, undefined, locale)}
          disabled={page >= pdf.numPages}
          onClick={() => setPage(page + 1)}
        >
          <ChevronRight />
        </Button>
      </div>
    </div>
  );
}
