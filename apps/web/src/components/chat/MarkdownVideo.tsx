import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_PER_MESSAGE,
  CHAT_VIDEOS_PATH,
  CHAT_VIDEO_PART_BYTES,
  ChatVideoManifest,
  type ChatVideoMetadata,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { PlayIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import { admitVideoTransfer } from "../../attachments/imageTransfer";
import { fileRequest, readBounded } from "../../attachments/fileAttachments";
import { Button } from "../ui/button";
import {
  useSavedChatMedia,
  type MarkdownImageContext,
  type SavedMediaKind,
} from "./useSavedChatMedia";

const PART_ATTEMPTS = 3;
/** Native controls need this much room, however small the recording is. */
const MIN_PLAYER_WIDTH = 240;
/** Keys the native video controls use for playback, volume and seeking. */
const PLAYER_KEYS = new Set([
  " ",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
]);

const pause = (signal: AbortSignal, ms: number) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });

const SAVED_VIDEO: SavedMediaKind<ChatVideoMetadata> = {
  path: CHAT_VIDEOS_PATH,
  maxPerMessage: CHAT_IMAGE_MAX_PER_MESSAGE,
  decodeManifest: Schema.decodeUnknownSync(ChatVideoManifest),
  admit: admitVideoTransfer,
  isSupported: () => true,
  // A clip no bigger than the largest image loads like one. Anything larger
  // waits for Play, so scrolling past it costs a remote viewer nothing.
  loadsAutomatically: (metadata) => metadata.sizeBytes <= CHAT_IMAGE_MAX_BYTES,
  read: async ({ environmentId, threadId, messageId }, metadata, signal, onProgress) => {
    // Each part becomes its own Blob, which Chromium may keep on disk. Joining
    // them later does not copy the whole video through JavaScript memory.
    const parts: Blob[] = [];
    for (let offset = 0; offset < metadata.sizeBytes;) {
      const length = Math.min(CHAT_VIDEO_PART_BYTES, metadata.sizeBytes - offset);
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await fileRequest(
            environmentId,
            CHAT_VIDEOS_PATH,
            { signal },
            { threadId, messageId, source: metadata.source, offset: String(offset) },
          );
          if (response.headers.get("content-type")?.split(";", 1)[0] !== metadata.mimeType)
            throw new Error("invalid video");
          const bytes = await readBounded(response, length);
          if (bytes.length !== length) throw new Error("invalid video");
          parts.push(new Blob([new Uint8Array(bytes)]));
          break;
        } catch (error) {
          // Reads change nothing on the server. A brief interruption late in a
          // large video should not discard the parts already received.
          if (signal.aborted || attempt >= PART_ATTEMPTS) throw error;
          await pause(signal, attempt * 500);
        }
      }
      offset += length;
      onProgress(offset / metadata.sizeBytes);
    }
    return new Blob(parts, { type: metadata.mimeType });
  },
};

// The timeline treats arrows and Home as "the reader is scrolling up". While
// a player has focus those keys belong to it and must not stop following.
function keepPlayerKeys(event: KeyboardEvent) {
  if (PLAYER_KEYS.has(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey)
    event.stopPropagation();
}

function fileName(source: string) {
  const name = source.split(/\/|%5C/iu).at(-1) ?? source;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

const formatMegabytes = (bytes: number, locale: UiLocale) =>
  uiText(
    "{size} MB",
    {
      size: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(
        bytes / (1024 * 1024),
      ),
    },
    undefined,
    locale,
  );

export function MarkdownVideo({
  source,
  alt,
  context,
}: {
  source: string;
  alt: string;
  context: MarkdownImageContext;
}) {
  const uiLocale = useUiLocale();
  const { src, metadata, progress, failed, waiting, loading, requested, request, retry } =
    useSavedChatMedia(SAVED_VIDEO, context, source);
  const [unplayable, setUnplayable] = useState<string>();
  if (failed)
    return (
      <span className="my-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span>
          {alt
            ? uiText("{alt} · Video unavailable", { alt }, undefined, uiLocale)
            : uiText("Video unavailable", undefined, undefined, uiLocale)}
        </span>
        <button type="button" className="underline underline-offset-2" onClick={retry}>
          {uiText("Retry", undefined, undefined, uiLocale)}
        </button>
      </span>
    );
  if (src && unplayable === src)
    return (
      <span className="my-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          {alt
            ? uiText("{alt} · This video can't play here", { alt }, undefined, uiLocale)
            : uiText("This video can't play here", undefined, undefined, uiLocale)}
        </span>
        <a className="underline underline-offset-2" href={src} download={fileName(source)}>
          {uiText("Download", undefined, undefined, uiLocale)}
        </a>
      </span>
    );
  const width = metadata && Math.max(metadata.width, MIN_PLAYER_WIDTH);
  return (
    <span
      className="my-2 block max-w-full overflow-hidden rounded-lg border border-border bg-card"
      style={
        metadata
          ? {
              aspectRatio: `${metadata.width} / ${metadata.height}`,
              // Upright recordings stay short enough to reach their controls.
              maxWidth: `min(${width}px, ${(70 * metadata.width) / metadata.height}vh)`,
            }
          : { minHeight: "4rem" }
      }
    >
      {src ? (
        <video
          src={src}
          controls
          playsInline
          preload="metadata"
          autoPlay={requested}
          aria-label={alt || uiText("Video", undefined, undefined, uiLocale)}
          width={metadata?.width}
          height={metadata?.height}
          className="h-full w-full object-contain"
          onKeyDown={keepPlayerKeys}
          onError={() => setUnplayable(src)}
        />
      ) : waiting && metadata ? (
        <span className="flex h-full min-h-16 items-center justify-center p-2">
          <Button
            size="sm"
            variant="outline"
            onClick={request}
            aria-label={alt ? uiText("Play {alt}", { alt }, undefined, uiLocale) : undefined}
          >
            <PlayIcon aria-hidden="true" />
            {uiText("Play video", undefined, undefined, uiLocale)}
            <span className="font-normal text-muted-foreground tabular-nums">
              {formatMegabytes(metadata.sizeBytes, uiLocale)}
            </span>
          </Button>
        </span>
      ) : loading ? (
        <span className="flex h-full min-h-16 items-center justify-center text-xs text-muted-foreground tabular-nums">
          {context.isStreaming && !metadata
            ? uiText("Preparing video…", undefined, undefined, uiLocale)
            : progress
              ? uiText(
                  "Loading video… {percent}%",
                  { percent: Math.floor(progress * 100) },
                  undefined,
                  uiLocale,
                )
              : uiText("Loading video…", undefined, undefined, uiLocale)}
        </span>
      ) : null}
    </span>
  );
}
