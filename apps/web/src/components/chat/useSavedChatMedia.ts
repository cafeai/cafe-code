import type { EnvironmentId } from "@cafecode/contracts";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { fileRequest, readBounded } from "../../attachments/fileAttachments";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

export interface MarkdownImageContext {
  environmentId: EnvironmentId;
  threadId: string;
  messageId: string;
  isStreaming: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
}
type MediaOwner = Pick<MarkdownImageContext, "environmentId" | "threadId" | "messageId">;

/** What differs between saved images and saved videos. Instances are module
 * constants: their identity is part of the loading effect. */
export interface SavedMediaKind<Metadata extends { readonly source: string }> {
  readonly path: string;
  readonly maxPerMessage: number;
  readonly decodeManifest: (value: unknown) => readonly Metadata[];
  readonly admit: (signal: AbortSignal) => Promise<() => void>;
  readonly isSupported: (metadata: Metadata) => boolean;
  /** False waits for the viewer to ask before any bytes are transferred. */
  readonly loadsAutomatically: (metadata: Metadata) => boolean;
  readonly read: (
    owner: MediaOwner,
    metadata: Metadata,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
  ) => Promise<Blob>;
}

// Only in-flight metadata transfers are shared. Bytes/object URLs never enter
// persistent renderer state, and one mounted item owns its own cancellation.
interface ManifestTransfer {
  promise: Promise<readonly { readonly source: string }[]>;
  controller: AbortController;
  subscribers: number;
  startedStreaming: boolean;
}
const manifests = new Map<string, ManifestTransfer>();
function manifest<Metadata extends { readonly source: string }>(
  kind: SavedMediaKind<Metadata>,
  context: MediaOwner & { isStreaming: boolean },
  signal: AbortSignal,
  source?: string,
): Promise<readonly Metadata[]> {
  // The kind's path is in the key, so an entry always has that kind's type.
  const key = JSON.stringify([
    kind.path,
    context.environmentId,
    context.threadId,
    context.messageId,
  ]);
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  let transfer = manifests.get(key);
  const joinedStreaming = transfer?.startedStreaming;
  if (!transfer) {
    const controller = new AbortController();
    const promise = (async () => {
      const response = await fileRequest(
        context.environmentId,
        kind.path,
        { signal: controller.signal },
        {
          threadId: context.threadId,
          messageId: context.messageId,
        },
      );
      const entries = kind.decodeManifest(
        JSON.parse(new TextDecoder().decode(await readBounded(response, 32 * 1024))),
      );
      if (entries.length > kind.maxPerMessage) throw new Error("invalid manifest");
      return entries;
    })();
    transfer = { promise, controller, subscribers: 0, startedStreaming: context.isStreaming };
    manifests.set(key, transfer);
  }
  const shared = transfer;
  shared.subscribers++;
  return new Promise<readonly Metadata[]>((resolve, reject) => {
    let attached = true;
    const detach = () => {
      if (!attached) return;
      attached = false;
      signal.removeEventListener("abort", abort);
      shared.subscribers--;
      if (shared.subscribers === 0) {
        // Abort a hidden chat's transfer only when no other mounted item
        // needs it. This also releases the shared transfer slots promptly.
        shared.controller.abort();
        if (manifests.get(key) === shared) manifests.delete(key);
      }
    };
    const abort = () => {
      detach();
      reject(new Error("cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    void shared.promise.then(
      (entries) => {
        detach();
        // Another item may have started this request before our node was
        // appended. Refresh a missing entry once, never poll on text deltas.
        if (joinedStreaming && source && !entries.some((entry) => entry.source === source)) {
          if (manifests.get(key) === shared) manifests.delete(key);
          resolve(manifest(kind, context, signal));
          return;
        }
        resolve(entries as readonly Metadata[]);
      },
      (error) => {
        detach();
        reject(error);
      },
    );
  });
}

/**
 * Load one saved image or video into a transient object URL.
 *
 * Reply text, theme, provider and completion changes keep the same URL and
 * reserved geometry. A different server, chat, message or source cancels the
 * old transfer, releases its URL and reads the new exact binding.
 */
export function useSavedChatMedia<Metadata extends { readonly source: string }>(
  kind: SavedMediaKind<Metadata>,
  context: MarkdownImageContext,
  source: string,
) {
  const { environmentId, threadId, messageId, isStreaming } = context;
  const [revision, setRevision] = useState(0);
  // Finishing the reply doesn't change media ownership. Keep the transfer,
  // its object URL and reserved geometry across both appends and completion.
  const ownerIdentity = JSON.stringify([environmentId, threadId, messageId, source]);
  const identity = `${ownerIdentity}${revision}`;
  const readStreaming = useEffectEvent(() => isStreaming);
  // A miss can race the projection or the file being written. Only a failed
  // streaming request needs a new attempt when the reply finishes.
  const [streamMiss, setStreamMiss] = useState<string>();
  const retryAtCompletion = streamMiss === identity && !isStreaming;
  // Retry keeps an earlier Play choice; a different owner or source does not.
  const [requestedOwner, setRequestedOwner] = useState<string>();
  const requested = requestedOwner === ownerIdentity;
  const [value, setValue] = useState<{
    identity: string;
    src?: string;
    metadata?: Metadata;
    progress?: number;
    waiting?: boolean;
    failed?: boolean;
  }>({ identity });
  const objectUrl = useRef<string | null>(null);
  const current: Omit<typeof value, "identity"> = value.identity === identity ? value : {};
  const loading = useDelayedFlag(!current.src && !current.failed && !current.waiting);
  useEffect(() => {
    const controller = new AbortController();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
    const startedStreaming = !retryAtCompletion && readStreaming();
    const owner = { environmentId, threadId, messageId };
    void (async () => {
      let release: (() => void) | undefined;
      try {
        release = await kind.admit(controller.signal);
        const entries = await manifest(
          kind,
          { ...owner, isStreaming: startedStreaming },
          controller.signal,
          source,
        );
        if (controller.signal.aborted) return;
        const metadata = entries.find((entry) => entry.source === source);
        if (!metadata || !kind.isSupported(metadata)) throw new Error("media unavailable");
        if (!requested && !kind.loadsAutomatically(metadata)) {
          setValue({ identity, metadata, waiting: true });
          return;
        }
        setValue({ identity, metadata });
        const blob = await kind.read(owner, metadata, controller.signal, (progress) => {
          if (!controller.signal.aborted) setValue({ identity, metadata, progress });
        });
        if (controller.signal.aborted) return;
        const src = URL.createObjectURL(blob);
        objectUrl.current = src;
        setValue({ identity, metadata, src });
      } catch {
        if (controller.signal.aborted) return;
        if (startedStreaming) setStreamMiss(identity);
        else setValue({ identity, failed: true });
      } finally {
        release?.();
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = null;
    };
  }, [kind, environmentId, threadId, messageId, source, identity, retryAtCompletion, requested]);
  return {
    ...current,
    loading,
    /** The viewer explicitly asked for this item's bytes. */
    requested,
    request: () => setRequestedOwner(ownerIdentity),
    retry: () => setRevision((revision) => revision + 1),
    fail: () => setValue({ identity, failed: true }),
  };
}
