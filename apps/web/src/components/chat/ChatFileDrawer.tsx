import { CHAT_FILE_MAX_BYTES } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import {
  Check,
  Code2,
  Copy,
  Download,
  Expand,
  ExternalLink,
  FileArchive,
  FileText,
  FolderOpen,
  LoaderCircle,
  Shrink,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useUiLocale } from "~/i18n";
import { getLocalShellCapabilities } from "../../localCapabilities";
import {
  readFileAttachmentErrorCode,
  type FileAttachmentErrorCode,
} from "../../attachments/fileAttachmentErrors";
import { Button } from "../ui/button";
import { useFileLabels } from "./ChatFileLink";
import { ChatFileDocument } from "./ChatFileDocument";
import {
  chooseFileAction,
  inspectFile,
  outsideWorkspaceMessage,
  readChatFile,
  type ChatFileSelection,
  type ChatFileTarget,
  type FileAction,
} from "./chatFileAccess";
import { decodePreview, previewKind, type PreviewContent } from "./chatFilePreview";

const Pdf = lazy(() => import("./ChatFilePdf"));
interface Props {
  file: ChatFileSelection;
  expanded: boolean;
  narrow: boolean;
  toggleExpanded: () => void;
  close: () => void;
}

function IconButton({
  label,
  icon: Icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon aria-hidden />
    </Button>
  );
}

function FileMedia({
  media,
  video,
  name,
  fail,
}: {
  media: Blob;
  video: boolean;
  name: string;
  fail: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    const node = video ? player.current : image.current;
    if (!node) return;
    const src = URL.createObjectURL(media);
    node.src = src;
    return () => {
      node.removeAttribute("src");
      URL.revokeObjectURL(src);
    };
  }, [media, video]);
  return (
    <div className="grid min-h-full place-items-center p-3">
      {video ? (
        <video
          controls
          playsInline
          preload="metadata"
          className="max-h-full w-full"
          ref={player}
          aria-label={name}
          onError={fail}
        />
      ) : (
        <button
          type="button"
          className={zoom ? "cursor-zoom-out" : "cursor-zoom-in"}
          aria-pressed={zoom}
          onClick={() => setZoom((value) => !value)}
        >
          <img
            alt={name}
            draggable={false}
            ref={image}
            onError={fail}
            className={zoom ? "max-w-none" : "max-w-full"}
          />
        </button>
      )}
    </div>
  );
}

// Bad documents and unavailable viewer chunks are local failures. Keep the
// toolbar, original download and chat mounted even if a renderer throws.
class ViewerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function Loading() {
  const locale = useUiLocale();
  return (
    <div
      role="status"
      className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"
    >
      <LoaderCircle className="size-4 motion-safe:animate-spin" />
      {uiText("Loading file…", undefined, undefined, locale)}
    </div>
  );
}

function DrawerContent({
  file,
  expanded,
  narrow,
  toggleExpanded,
  close,
  retry,
}: Props & { retry: () => void }) {
  const locale = useUiLocale();
  const labels = useFileLabels();
  const local = getLocalShellCapabilities(file.environmentId);
  const [info, setInfo] = useState<ChatFileTarget | null>(null);
  const [loaded, setLoaded] = useState<{ view: PreviewContent; blob?: Blob } | null>(null);
  const [failure, setFailure] = useState<FileAttachmentErrorCode | null>(null);
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(false);
  const activity = useRef<AbortController | null>(null);
  const panel = useRef<HTMLElement>(null);
  const fail = useCallback(() => setFailure("invalid-preview"), []);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
    const controller = new AbortController();
    activity.current = controller;
    return () => {
      controller.abort();
      activity.current = null;
    };
  }, []);
  useEffect(() => {
    const { signal } = activity.current!;
    void (async () => {
      const metadata = await inspectFile(file, signal);
      signal.throwIfAborted();
      setInfo(metadata);
      // An external destination has no file revision or byte authority. Keep
      // it actionable without starting a transfer or a native consent prompt.
      if ("kind" in metadata) return;
      setSource(metadata.line !== null);
      const kind = previewKind(metadata);
      if (kind === "large" || kind === "download") {
        setLoaded({ view: { kind } });
        return;
      }
      const blob = await readChatFile(file, metadata, signal);
      const view = await decodePreview(kind, blob);
      if (!signal.aborted) setLoaded({ view, blob });
    })().catch((error) => {
      if (!signal.aborted) setFailure(readFileAttachmentErrorCode(error) ?? "transfer-failed");
    });
  }, [file]);

  const act = async (action: FileAction) => {
    const signal = activity.current?.signal;
    if (!info || busy || !signal) return;
    setBusy(true);
    setActionError(false);
    try {
      await chooseFileAction(action, file, info, signal, loaded?.blob);
      if (!signal.aborted && action === "copy") setCopied(true);
    } catch {
      if (!signal.aborted) setActionError(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const view = loaded?.view;
  const outside = info && "kind" in info;
  const canDownload = info && !outside && info.sizeBytes <= CHAT_FILE_MAX_BYTES;
  const downloadDisabled = busy || (!loaded && !failure);
  const unavailable = (
    <div className="m-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground">
      <FileArchive className="size-9 text-muted-foreground" aria-hidden />
      <p role="status">
        {view?.kind === "download"
          ? uiText("Download this file to view its contents.", undefined, undefined, locale)
          : view?.kind === "large"
            ? canDownload
              ? uiText("This file is too large to preview.", undefined, undefined, locale)
              : uiText(
                  "This file exceeds the 64 MiB transfer limit. Open it on the workspace computer.",
                  undefined,
                  undefined,
                  locale,
                )
            : uiText("Cafe Code couldn’t render this file.", undefined, undefined, locale)}
      </p>
      {canDownload ? (
        <Button size="sm" disabled={downloadDisabled} onClick={() => void act("download")}>
          <Download />
          {labels.download}
        </Button>
      ) : null}
    </div>
  );
  const render = () => {
    if (outside)
      return (
        <div className="mx-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center text-sm">
          <p role="status" className="text-muted-foreground">
            {outsideWorkspaceMessage()}
          </p>
          <code
            dir="ltr"
            className="max-w-full break-all rounded-md bg-muted px-2 py-1 text-left text-xs"
          >
            {info.path}
          </code>
          {local.canOpenLocalEditor ? (
            <Button size="sm" disabled={busy} onClick={() => void act("external")}>
              <ExternalLink />
              {labels.external}
            </Button>
          ) : null}
        </div>
      );
    if (failure && failure !== "invalid-preview")
      return (
        <div className="mx-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center text-sm">
          <p role="alert" className="text-muted-foreground">
            {failure === "owner-access"
              ? uiText(
                  "Reconnect as the server owner to open workspace files.",
                  undefined,
                  undefined,
                  locale,
                )
              : failure === "unavailable"
                ? uiText(
                    "File unavailable. It may have changed, moved, or be outside this chat’s workspace.",
                    undefined,
                    undefined,
                    locale,
                  )
                : failure === "busy"
                  ? uiText("The server is busy. Try again shortly.", undefined, undefined, locale)
                  : uiText(
                      "Couldn’t load this file from the workspace.",
                      undefined,
                      undefined,
                      locale,
                    )}
          </p>
          <Button size="sm" variant="outline" onClick={retry}>
            {uiText("Retry", undefined, undefined, locale)}
          </Button>
        </div>
      );
    if (!info || !view) return <Loading />;
    if (failure) return unavailable;
    if ("text" in view)
      return (
        <ChatFileDocument
          name={info.name}
          text={view.text}
          line={info.line}
          kind={source ? "text" : view.kind}
        />
      );
    if ("media" in view)
      return (
        <FileMedia name={info.name} media={view.media} video={view.kind === "video"} fail={fail} />
      );
    if (view.kind === "pdf" && loaded.blob)
      return (
        <Suspense fallback={<Loading />}>
          <Pdf blob={loaded.blob} fail={fail} />
        </Suspense>
      );
    return unavailable;
  };
  return (
    <aside
      className="no-drag flex min-h-0 flex-1 flex-col bg-card text-foreground outline-none"
      data-chat-file-preview=""
      tabIndex={-1}
      ref={panel}
      aria-label={uiText("File preview", undefined, undefined, locale)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !document.fullscreenElement) {
          event.stopPropagation();
          event.preventDefault();
          close();
        }
      }}
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-subtle px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <h2 className="truncate text-sm font-medium" title={info?.path}>
              {info?.name ?? uiText("File preview", undefined, undefined, locale)}
            </h2>
            {info && !outside ? (
              <p
                className="truncate text-xs tabular-nums text-muted-foreground"
                title={file.request.source}
              >
                {new Intl.NumberFormat(locale, {
                  style: "unit",
                  unit:
                    info.sizeBytes >= 1048576
                      ? "megabyte"
                      : info.sizeBytes >= 1024
                        ? "kilobyte"
                        : "byte",
                  maximumFractionDigits: 1,
                }).format(
                  info.sizeBytes >= 1048576
                    ? info.sizeBytes / 1048576
                    : info.sizeBytes >= 1024
                      ? info.sizeBytes / 1024
                      : info.sizeBytes,
                )}
              </p>
            ) : null}
          </div>
        </div>
        {!narrow ? (
          <IconButton
            icon={expanded ? Shrink : Expand}
            label={
              expanded
                ? uiText("Restore preview", undefined, undefined, locale)
                : uiText("Expand preview", undefined, undefined, locale)
            }
            onClick={toggleExpanded}
          />
        ) : null}
        <IconButton
          icon={X}
          label={uiText("Close preview", undefined, undefined, locale)}
          onClick={close}
        />
      </header>
      {info ? (
        <div className="flex flex-wrap items-center justify-end gap-1 border-b border-border-subtle bg-muted/25 px-3 py-1.5">
          {view?.kind === "html" || view?.kind === "markdown" ? (
            <div className="mr-auto flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
              <Button
                size="xs"
                variant={!source ? "outline" : "ghost"}
                aria-pressed={!source}
                onClick={() => setSource(false)}
              >
                {uiText("Preview", undefined, undefined, locale)}
              </Button>
              <Button
                size="xs"
                variant={source ? "outline" : "ghost"}
                aria-pressed={source}
                onClick={() => setSource(true)}
              >
                <Code2 />
                {uiText("Source", undefined, undefined, locale)}
              </Button>
            </div>
          ) : null}
          {local.canOpenLocalEditor && !outside ? (
            <IconButton
              disabled={busy}
              icon={ExternalLink}
              label={labels.external}
              onClick={() => void act("external")}
            />
          ) : null}
          {local.canOpenLocalPath ? (
            <IconButton
              disabled={busy}
              icon={FolderOpen}
              label={labels.reveal}
              onClick={() => void act("reveal")}
            />
          ) : null}
          <IconButton
            disabled={busy}
            icon={copied ? Check : Copy}
            label={labels.copy}
            onClick={() => void act("copy")}
          />
          {canDownload &&
          view?.kind !== "download" &&
          view?.kind !== "large" &&
          view?.kind !== "invalid" &&
          failure !== "invalid-preview" ? (
            <IconButton
              disabled={downloadDisabled}
              icon={Download}
              label={labels.download}
              onClick={() => void act("download")}
            />
          ) : null}
        </div>
      ) : null}
      {actionError ? (
        <p
          role="alert"
          className="border-b border-border-subtle px-3 py-2 text-xs text-destructive-foreground"
        >
          {uiText("File action unavailable", undefined, undefined, locale)}
        </p>
      ) : null}
      <div
        key={source ? "source" : "preview"}
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
      >
        <ViewerBoundary fallback={unavailable}>{render()}</ViewerBoundary>
      </div>
    </aside>
  );
}

export default function ChatFileDrawer(props: Props) {
  const [attempt, setAttempt] = useState(0);
  return <DrawerContent key={attempt} {...props} retry={() => setAttempt((value) => value + 1)} />;
}
