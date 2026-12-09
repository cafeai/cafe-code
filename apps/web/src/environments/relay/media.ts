import { useEffect, useState } from "react";
import { readBoundedResponse } from "@cafecode/relay/discovery";
import { fetchAppResource } from "./active";
import { admitImageTransfer } from "../../attachments/imageTransfer";

const DEFAULT_RELAY_IMAGE_MAX_BYTES = 262_144;
// SVG/HTML is never promoted to a same-origin Blob document.
const ALLOWED_RELAY_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

export interface RelayImageResource {
  readonly src: string | null;
  readonly loading: boolean;
  readonly failed: boolean;
}

function isRelayVirtualUrl(source: string | null): source is string {
  if (!source) return false;
  try {
    return new URL(source, window.location.origin).hostname.endsWith(".cafecode-relay.invalid");
  } catch {
    return false;
  }
}

/** Native image elements receive a bounded inert blob, never a virtual URL. */
export function useRelayImageResource(
  source: string | null,
  options?: { readonly maxBytes?: number },
): RelayImageResource {
  const maxBytes = options?.maxBytes ?? DEFAULT_RELAY_IMAGE_MAX_BYTES;
  const relayed = isRelayVirtualUrl(source);
  const [loaded, setLoaded] = useState<
    | {
        readonly source: string;
        readonly maxBytes: number;
        readonly blob: string | null;
        readonly failed: boolean;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!relayed || !source) return;
    const controller = new AbortController();
    let active = true;
    let blob: string | undefined;
    void (async () => {
      const release = await admitImageTransfer(controller.signal);
      try {
        const response = await fetchAppResource(source, {
          signal: controller.signal,
          credentials: "omit",
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          if (active && !controller.signal.aborted) {
            setLoaded({ source, maxBytes, blob: null, failed: true });
          }
          return;
        }
        const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (!mime || !ALLOWED_RELAY_IMAGE_MIMES.has(mime)) {
          await response.body?.cancel();
          if (active && !controller.signal.aborted) {
            setLoaded({ source, maxBytes, blob: null, failed: true });
          }
          return;
        }
        const bytes = await readBoundedResponse(response, maxBytes);
        if (!active || controller.signal.aborted) return;
        blob = URL.createObjectURL(new Blob([bytes.slice()], { type: mime }));
        setLoaded({ source, maxBytes, blob, failed: false });
      } catch {
        if (active && !controller.signal.aborted) {
          setLoaded({ source, maxBytes, blob: null, failed: true });
        }
      } finally {
        release();
      }
    })();
    return () => {
      active = false;
      controller.abort();
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [source, relayed, maxBytes]);
  if (!relayed) {
    return { src: source, loading: false, failed: false };
  }
  const current =
    loaded && loaded.source === source && loaded.maxBytes === maxBytes ? loaded : undefined;
  return {
    src: current?.blob ?? null,
    loading: !current,
    failed: current?.failed ?? false,
  };
}

export function useRelayImageSource(
  source: string | null,
  maxBytes = DEFAULT_RELAY_IMAGE_MAX_BYTES,
): string | null {
  return useRelayImageResource(source, { maxBytes }).src;
}
