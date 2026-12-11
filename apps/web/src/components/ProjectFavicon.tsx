import type { EnvironmentId } from "@cafecode/contracts";
import { FolderIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { fileRequest, readBounded } from "../attachments/fileAttachments";
import { admitImageTransfer } from "../attachments/imageTransfer";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { readPrimaryRelay } from "../environments/relay/active";
import {
  resolveEnvironmentHttpUrl,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";

const MAX_REMOTE_FAVICON_BYTES = 262_144;
// Never promote SVG/HTML from a remote server into a same-origin Blob document;
// the server's SVG fallback naturally renders as the crisp FolderIcon instead.
const ALLOWED_REMOTE_FAVICON_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

const loadedProjectFaviconSrcs = new Set<string>();

export function ProjectFavicon(input: {
  environmentId: EnvironmentId;
  cwd: string;
  className?: string;
}) {
  const primaryId = usePrimaryEnvironmentId();
  const isRemote = input.environmentId !== primaryId;
  const isRelayPrimary = input.environmentId === readPrimaryRelay()?.environmentId;
  const requiresAuthFetch = isRemote || isRelayPrimary;
  const connected = useSavedEnvironmentRuntimeStore((state) =>
    isRemote ? state.byId[input.environmentId]?.connectionState === "connected" : true,
  );
  const directSrc = (() => {
    if (requiresAuthFetch) return null;
    try {
      return resolveEnvironmentHttpUrl({
        environmentId: input.environmentId,
        pathname: "/api/project-favicon",
        searchParams: { cwd: input.cwd },
      });
    } catch {
      return null;
    }
  })();

  const requestKey = `${input.environmentId}\0${input.cwd}`;
  const [remoteBlob, setRemoteBlob] = useState<{
    readonly key: string;
    readonly url: string;
  } | null>(null);

  useEffect(() => {
    if (!requiresAuthFetch || (!connected && !isRelayPrimary)) {
      setRemoteBlob(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    let blobUrl: string | undefined;
    void (async () => {
      const release = await admitImageTransfer(controller.signal);
      try {
        const response = await fileRequest(
          input.environmentId,
          "/api/project-favicon",
          { signal: controller.signal },
          { cwd: input.cwd },
        );
        if (!response.ok || response.status === 204) {
          await response.body?.cancel();
          return;
        }
        const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (!mime || !ALLOWED_REMOTE_FAVICON_MIMES.has(mime)) {
          await response.body?.cancel();
          return;
        }
        const bytes = await readBounded(response, MAX_REMOTE_FAVICON_BYTES);
        if (!active || controller.signal.aborted || bytes.byteLength === 0) return;
        blobUrl = URL.createObjectURL(new Blob([bytes.slice()], { type: mime }));
        setRemoteBlob({ key: requestKey, url: blobUrl });
      } catch {
        // Fallback FolderIcon stays visible on network/auth/size failure.
      } finally {
        release();
      }
    })();
    return () => {
      active = false;
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [connected, input.cwd, input.environmentId, isRelayPrimary, requestKey, requiresAuthFetch]);

  const src = requiresAuthFetch
    ? remoteBlob?.key === requestKey
      ? remoteBlob.url
      : null
    : directSrc;
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() =>
    src && loadedProjectFaviconSrcs.has(src) ? "loaded" : "loading",
  );
  const [statusSrc, setStatusSrc] = useState<string | null>(src);
  if (statusSrc !== src) {
    setStatusSrc(src);
    setStatus(src && loadedProjectFaviconSrcs.has(src) ? "loaded" : "loading");
  }

  if (!src) {
    return (
      <FolderIcon
        className={`size-3.5 shrink-0 text-muted-foreground/50 ${input.className ?? ""}`}
      />
    );
  }

  return (
    <>
      {status !== "loaded" ? (
        <FolderIcon
          className={`size-3.5 shrink-0 text-muted-foreground/50 ${input.className ?? ""}`}
        />
      ) : null}
      <img
        src={src}
        alt=""
        className={`size-3.5 shrink-0 rounded-sm object-contain ${status === "loaded" ? "" : "hidden"} ${input.className ?? ""}`}
        onLoad={() => {
          if (!requiresAuthFetch) loadedProjectFaviconSrcs.add(src);
          setStatus("loaded");
        }}
        onError={() => setStatus("error")}
      />
    </>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
