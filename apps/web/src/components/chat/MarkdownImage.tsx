import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import {
  CHAT_IMAGES_PATH,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_PER_MESSAGE,
  ChatImageManifest,
  type ChatImageMetadata,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { admitImageTransfer } from "../../attachments/imageTransfer";
import { fileRequest, readBounded } from "../../attachments/fileAttachments";
import {
  useSavedChatMedia,
  type MarkdownImageContext,
  type SavedMediaKind,
} from "./useSavedChatMedia";

export type { MarkdownImageContext };

const SAVED_IMAGE: SavedMediaKind<ChatImageMetadata> = {
  path: CHAT_IMAGES_PATH,
  maxPerMessage: CHAT_IMAGE_MAX_PER_MESSAGE,
  decodeManifest: Schema.decodeUnknownSync(ChatImageManifest),
  admit: admitImageTransfer,
  isSupported: (metadata) => metadata.width * metadata.height <= 40_000_000,
  loadsAutomatically: () => true,
  read: async ({ environmentId, threadId, messageId }, metadata, signal) => {
    const response = await fileRequest(
      environmentId,
      CHAT_IMAGES_PATH,
      { signal },
      { threadId, messageId, source: metadata.source },
    );
    if (response.headers.get("content-type")?.split(";", 1)[0] !== metadata.mimeType)
      throw new Error("invalid image");
    const bytes = await readBounded(response, CHAT_IMAGE_MAX_BYTES);
    if (bytes.length !== metadata.sizeBytes) throw new Error("invalid image");
    return new Blob([new Uint8Array(bytes)], { type: metadata.mimeType });
  },
};

export function MarkdownImage({
  source,
  alt,
  context,
}: {
  source: string;
  alt: string;
  context: MarkdownImageContext;
}) {
  const uiLocale = useUiLocale();
  const { src, metadata, failed, loading, retry, fail } = useSavedChatMedia(
    SAVED_IMAGE,
    context,
    source,
  );
  if (failed)
    return (
      <span className="my-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span>
          {alt
            ? uiText("{alt} · Image unavailable", { alt }, undefined, uiLocale)
            : uiText("Image unavailable", undefined, undefined, uiLocale)}
        </span>
        <button type="button" className="underline underline-offset-2" onClick={retry}>
          {uiText("Retry", undefined, undefined, uiLocale)}
        </button>
      </span>
    );
  return (
    <span
      className="my-2 block max-w-full overflow-hidden rounded-lg border border-border bg-card"
      style={
        metadata
          ? { aspectRatio: `${metadata.width} / ${metadata.height}`, maxWidth: metadata.width }
          : { minHeight: "4rem" }
      }
    >
      {src ? (
        <button
          type="button"
          className="block h-full w-full cursor-zoom-in"
          aria-label={
            alt
              ? uiText("Enlarge {alt}", { alt }, undefined, uiLocale)
              : uiText("Enlarge image", undefined, undefined, uiLocale)
          }
          onClick={() =>
            context.onImageExpand({
              images: [{ src, name: alt || uiText("Image", undefined, undefined, uiLocale) }],
              index: 0,
            })
          }
        >
          <img
            src={src}
            alt={alt}
            width={metadata?.width}
            height={metadata?.height}
            className="h-full w-full object-contain"
            onError={fail}
          />
        </button>
      ) : loading ? (
        <span className="flex min-h-16 items-center justify-center text-xs text-muted-foreground">
          {context.isStreaming
            ? uiText("Preparing image…", undefined, undefined, uiLocale)
            : uiText("Loading image…", undefined, undefined, uiLocale)}
        </span>
      ) : null}
    </span>
  );
}
