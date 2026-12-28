import type { PdfSizingMode } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { ChevronDown, ChevronUp, Minus, Plus, Search, X, type LucideIcon } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { useUiLocale } from "~/i18n";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl } from "../ui/segmented-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MAX_ZOOM, MIN_ZOOM, stepZoom, type PdfZoom } from "./pdfLayout";
import { MAX_PDF_QUERY, searchPdf, type PdfMatch } from "./pdfText";

function Tool({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        <Icon aria-hidden />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

type FindProps = { pdf: PDFDocumentProxy; selectMatch: (match?: PdfMatch) => void };
function Find({ pdf, selectMatch, close }: FindProps & { close: () => void }) {
  const locale = useUiLocale();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof searchPdf>>>();
  const [index, setIndex] = useState(0);
  const label = uiText("Find in PDF", undefined, undefined, locale);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      if (!query.trim()) return;
      void searchPdf(pdf, query, signal, selectMatch)
        .then((found) => {
          if (!signal.aborted) setResult(found);
        })
        .catch(() => {
          if (!signal.aborted) setResult({ matches: [], incomplete: true });
        });
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [pdf, query, selectMatch]);
  const total = result?.matches.length ?? 0;
  function move(delta: number) {
    if (!result || !total) return;
    const next = (index + delta + total) % total;
    setIndex(next);
    selectMatch(result.matches[next]);
  }
  return (
    <div role="search" aria-label={label} className="flex flex-wrap items-center gap-1 px-2 pt-2">
      <div className="min-w-24 flex-1">
        <Input
          size="sm"
          nativeInput
          type="search"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_PDF_QUERY}
          aria-label={label}
          placeholder={label}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setResult(undefined);
            setIndex(0);
            selectMatch();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              move(event.shiftKey ? -1 : 1);
            }
          }}
        />
      </div>
      <div className="flex items-center text-xs tabular-nums text-muted-foreground">
        <span role="status" className="px-1">
          {!query.trim()
            ? null
            : !result
              ? "…"
              : total
                ? uiText("{current} of {total}", { current: index + 1, total }, undefined, locale)
                : uiText("No matches", undefined, undefined, locale)}
        </span>
        <Tool
          icon={ChevronUp}
          label={uiText("Previous match", undefined, undefined, locale)}
          disabled={total < 2}
          onClick={() => move(-1)}
        />
        <Tool
          icon={ChevronDown}
          label={uiText("Next match", undefined, undefined, locale)}
          disabled={total < 2}
          onClick={() => move(1)}
        />
        <Tool
          icon={X}
          label={uiText("Close search", undefined, undefined, locale)}
          onClick={close}
        />
      </div>
      {result?.incomplete && (
        <span className="w-full text-xs text-muted-foreground">
          {uiText("Showing partial results", undefined, undefined, locale)}
        </span>
      )}
    </div>
  );
}

export function PdfControls({
  pdf,
  page,
  zoom,
  mode,
  selectMode,
  jump,
  selectMatch,
}: FindProps & {
  page: number;
  zoom: number;
  mode: PdfZoom;
  selectMode: (mode: PdfZoom) => void;
  jump: (page: number) => void;
}) {
  const locale = useUiLocale();
  const [editing, setEditing] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const controls = useRef<HTMLElement>(null);
  const find = uiText("Find in PDF", undefined, undefined, locale);
  const pageLabel = uiText(
    "Page {page} of {total}",
    { page, total: pdf.numPages },
    undefined,
    locale,
  );
  const closeFind = () => {
    setFinding(false);
    selectMatch();
    controls.current
      ?.closest<HTMLElement>("[data-chat-file-preview]")
      ?.focus({ preventScroll: true });
  };

  // Scope Find to this drawer (including its file header). Never claim the
  // shortcut in another pane, a chat composer or an unrelated dialog.
  useEffect(() => {
    const root = controls.current!;
    const drawer = root.closest<HTMLElement>("[data-chat-file-preview]");
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        event.stopPropagation();
        setFinding(true);
        root.querySelector<HTMLInputElement>('input[type="search"]')?.select();
      } else if (finding && event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        setFinding(false);
        selectMatch();
        drawer?.focus({ preventScroll: true });
      }
    }
    drawer?.addEventListener("keydown", key);
    return () => drawer?.removeEventListener("keydown", key);
  }, [finding, selectMatch]);

  const options = [
    { value: "actual-size", label: uiText("Actual size", undefined, undefined, locale) },
    { value: "fit-width", label: uiText("Fit width", undefined, undefined, locale) },
    { value: "fit-window", label: uiText("Fit to window", undefined, undefined, locale) },
  ] as const;
  return (
    <footer
      ref={controls}
      className="@container/pdf shrink-0 border-t border-border-subtle bg-card"
    >
      {finding && <Find pdf={pdf} selectMatch={selectMatch} close={closeFind} />}
      <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-1.5 p-1.5 text-xs tabular-nums">
        <div className="flex items-center gap-0.5">
          <Tool
            label={uiText("Previous page", undefined, undefined, locale)}
            icon={ChevronUp}
            disabled={page <= 1}
            onClick={() => jump(page - 1)}
          />
          <div className="w-[max(2.4rem,5ch)]">
            <Input
              size="sm"
              className="[&_input]:px-0.5 [&_input]:text-center"
              nativeInput
              aria-label={uiText("Page number", undefined, undefined, locale)}
              inputMode="numeric"
              autoComplete="off"
              maxLength={String(pdf.numPages).length}
              value={editing ?? String(page)}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setEditing(event.currentTarget.value.replace(/[^0-9]/gu, ""))}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") {
                  event.stopPropagation();
                  event.preventDefault();
                  setEditing(null);
                }
              }}
              onBlur={() => {
                const number = Number(editing);
                if (Number.isSafeInteger(number) && number > 0 && number <= pdf.numPages)
                  jump(number);
                setEditing(null);
              }}
            />
          </div>
          <span aria-hidden className="px-1 text-muted-foreground">
            / {pdf.numPages}
          </span>
          <span aria-live="polite" className="sr-only">
            {pageLabel}
          </span>
          <Tool
            label={uiText("Next page", undefined, undefined, locale)}
            icon={ChevronDown}
            disabled={page >= pdf.numPages}
            onClick={() => jump(page + 1)}
          />
        </div>
        <div className="flex items-center">
          <Tool
            label={find}
            icon={Search}
            onClick={() => (finding ? closeFind() : setFinding(true))}
          />
          <span className="mx-1.5 h-4 w-px bg-border-subtle" aria-hidden />
          <Tool
            label={uiText("Zoom out", undefined, undefined, locale)}
            icon={Minus}
            disabled={zoom <= MIN_ZOOM}
            onClick={() => selectMode(stepZoom(zoom, -1))}
          />
          <output
            className="min-w-[5ch] text-center"
            aria-label={uiText("Zoom level", undefined, undefined, locale)}
          >
            {Math.round(zoom * 100)}%
          </output>
          <Tool
            label={uiText("Zoom in", undefined, undefined, locale)}
            icon={Plus}
            disabled={zoom >= MAX_ZOOM}
            onClick={() => selectMode(stepZoom(zoom, 1))}
          />
        </div>
        <div className="flex w-full justify-center @min-[35rem]/pdf:w-auto">
          <SegmentedControl<PdfSizingMode | "custom">
            aria-label={uiText("PDF sizing for all chats", undefined, undefined, locale)}
            className="max-w-full shrink [&_[data-segment]]:px-1.5 [&_[data-segment]]:text-xs @max-[20rem]/pdf:[&_[data-segment]]:text-2xs"
            options={options}
            value={typeof mode === "number" ? "custom" : mode}
            onValueChange={(choice) => {
              if (choice !== "custom") selectMode(choice);
            }}
          />
        </div>
      </div>
    </footer>
  );
}
