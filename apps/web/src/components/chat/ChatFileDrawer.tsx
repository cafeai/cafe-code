import { CHAT_FILE_MAX_BYTES } from "@cafecode/contracts";
import { previewKind } from "@cafecode/shared/chatFilePreview";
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
  WrapText,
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
import { updateDevicePreferences, useDevicePreferences } from "../../hooks/devicePreferencesState";
import { getLocalShellCapabilities } from "../../localCapabilities";
import {
  readFileAttachmentErrorCode,
  type FileAttachmentErrorCode,
} from "../../attachments/fileAttachmentErrors";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useFileLabels } from "./ChatFileLink";
import { ChatFileDocument } from "./ChatFileDocument";
import {
  canPreviewLocalFile,
  chooseFileAction,
  inspectFile,
  outsideWorkspaceMessage,
  readChatFile,
  type ChatFileSelection,
  type ChatFileTarget,
  type FileAction,
} from "./chatFileAccess";
import { decodePreview, type PreviewContent } from "./chatFilePreview";

const Pdf = lazy(() => import("./ChatFilePdf"));
interface Props {
  file: ChatFileSelection;
  fullAccess: boolean;
  initialOutside: Extract<ChatFileTarget, { kind: "outside-workspace" }> | undefined;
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
  fullAccess,
  initialOutside,
  expanded,
  narrow,
  toggleExpanded,
  close,
  retry,
}: Props & { retry: () => void }) {
  const locale = useUiLocale();
  const labels = useFileLabels();
  const local = getLocalShellCapabilities(file.environmentId);
  const wordWrap = useDevicePreferences((prefs) => prefs.chatFileWordWrap);
  const wrapLabel = uiText("Word wrap", undefined, undefined, locale);
  const [info, setInfo] = useState<ChatFileTarget | null>(null);
  const [loaded, setLoaded] = useState<{ view: PreviewContent; blob?: Blob } | null>(null);
  const [failure, setFailure] = useState<FileAttachmentErrorCode | null>(null);
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionFailureCode, setActionFailureCode] = useState<"action" | "preview" | "large" | null>(
    null,
  );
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
      const metadata = initialOutside ?? (await inspectFile(file, signal));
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
  }, [file, initialOutside]);

  const act = async (action: FileAction | "preview") => {
    const signal = activity.current?.signal;
    if (!info || busy || !signal) return;
    setBusy(true);
    setActionFailureCode(null);
    try {
      if (action === "preview") {
        // Only this button can request native consent. Keep the snapshot
        // local to this drawer and leave the outside target without download
        // authority, even once the ordinary document viewer is mounted.
        const bridge = window.desktopBridge;
        if (
          !("kind" in info) ||
          !bridge?.previewLocalChatFile ||
          !canPreviewLocalFile(file.environmentId, info.name)
        ) {
          setActionFailureCode("preview");
          return;
        }
        const current = () =>
          !signal.aborted &&
          bridge === window.desktopBridge &&
          canPreviewLocalFile(file.environmentId, info.name);
        const bytes = await bridge.previewLocalChatFile(info.path);
        if (!current() || bytes === "cancelled") return;
        if (typeof bytes === "string") {
          setActionFailureCode(bytes === "large" ? "large" : "preview");
          return;
        }
        const kind = previewKind({ name: info.name, sizeBytes: bytes.byteLength });
        if (kind === "large" || kind === "download") {
          setActionFailureCode(kind === "large" ? "large" : "preview");
          return;
        }
        // Keep a view over the received slice instead of copying a whole PDF twice.
        const data =
          bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes);
        const blob = new Blob([data]);
        const content = await decodePreview(kind, blob);
        if (!current()) return;
        if (content.kind === "invalid") {
          setActionFailureCode("preview");
          return;
        }
        setSource(info.line !== null);
        setLoaded({ view: content, blob });
        return;
      }
      await chooseFileAction(action, file, info, signal, loaded?.blob);
      if (!signal.aborted && action === "copy") setCopied(true);
    } catch {
      if (!signal.aborted) setActionFailureCode(action === "preview" ? "preview" : "action");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const view = loaded?.view;
  // Plain text always uses the source viewer. Rendered Markdown and HTML
  // have their own layout, so leave their toolbar free of source controls.
  const showingSource =
    view?.kind === "text" || (source && (view?.kind === "markdown" || view?.kind === "html"));
  const outside = info && "kind" in info;
  const offerPreview = outside && canPreviewLocalFile(file.environmentId, info.name);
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
    if (outside && !view)
      return (
        <div className="mx-auto flex max-w-lg flex-col items-center gap-4 p-6 text-center text-sm">
          <p role="status" className="text-muted-foreground">
            {offerPreview
              ? uiText("This file is outside the chat’s workspace.", undefined, undefined, locale)
              : outsideWorkspaceMessage()}
          </p>
          <code
            dir="ltr"
            className="max-w-full break-all rounded-md bg-muted px-2 py-1 text-left text-xs"
          >
            {info.path}
          </code>
          <div className="flex flex-wrap justify-center gap-2">
            {offerPreview ? (
              <Button size="sm" disabled={busy} onClick={() => void act("preview")}>
                <FileText />
                {uiText("Open in Cafe Code", undefined, undefined, locale)}
              </Button>
            ) : null}
            {local.canOpenLocalEditor ? (
              <Button
                size="sm"
                variant={offerPreview ? "outline" : "default"}
                disabled={busy}
                onClick={() => void act("external")}
              >
                <ExternalLink />
                {labels.external}
              </Button>
            ) : null}
          </div>
          {busy ? <Loading /> : null}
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
          interactiveHtml={fullAccess && !outside && info.fullAccess === true}
          text={view.text}
          line={info.line}
          kind={source ? "text" : view.kind}
          wordWrap={wordWrap}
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
        <div className="@container/file-tools flex flex-wrap items-center justify-end gap-1 border-b border-border-subtle bg-muted/25 px-3 py-1.5">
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
          {showingSource ? (
            <Button
              size="xs"
              variant={wordWrap ? "outline" : "ghost"}
              className="aria-pressed:text-primary"
              aria-pressed={wordWrap}
              aria-label={wrapLabel}
              title={uiText("Word wrap for all chats", undefined, undefined, locale)}
              onClick={() =>
                updateDevicePreferences({ chatFileWordWrap: !wordWrap }, () => {
                  toastManager.add({
                    type: "error",
                    title: uiText("Settings were not saved", undefined, undefined, locale),
                  });
                })
              }
            >
              <WrapText aria-hidden />
              <span className="hidden @md/file-tools:inline">{wrapLabel}</span>
            </Button>
          ) : null}
          {local.canOpenLocalEditor && (!outside || view) ? (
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
      {actionFailureCode ? (
        <p
          role="alert"
          className="border-b border-border-subtle px-3 py-2 text-xs text-destructive-foreground"
        >
          {actionFailureCode === "large"
            ? uiText("This file is too large to preview.", undefined, undefined, locale)
            : actionFailureCode === "preview"
              ? uiText(
                  "Cafe Code couldn’t preview this file. Check the path and file permissions.",
                  undefined,
                  undefined,
                  locale,
                )
              : uiText("File action unavailable", undefined, undefined, locale)}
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
