import {
  CHAT_FILES_PATH,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_PART_BYTES,
  ChatFileInfo,
  type ChatFileRequest,
  type EnvironmentId,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { admitChatFileTransfer } from "../../attachments/imageTransfer";
import { fileRequest, readBounded } from "../../attachments/fileAttachments";
import { FileAttachmentRequestError } from "../../attachments/fileAttachmentErrors";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { readLocalApi } from "../../localApi";
import { openInPreferredEditor } from "../../editorPreferences";
import { copyTextToClipboard } from "../../lib/copyToClipboard";

export interface ChatFileSelection {
  environmentId: EnvironmentId;
  request: Omit<ChatFileRequest, "part">;
}

export type FileAction = "copy" | "download" | "external" | "reveal";
const decodeInfo = Schema.decodeUnknownSync(ChatFileInfo);

function requestFile(
  { environmentId, request }: ChatFileSelection,
  signal: AbortSignal,
  part?: ChatFileRequest["part"],
) {
  signal.throwIfAborted();
  return fileRequest(environmentId, CHAT_FILES_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...request, part }),
    signal,
  });
}

export async function inspectFile(selection: ChatFileSelection, signal: AbortSignal) {
  const response = await requestFile(selection, signal);
  const info = decodeInfo(
    JSON.parse(new TextDecoder().decode(await readBounded(response, 256 * 1024))),
  );
  signal.throwIfAborted();
  if (
    /[\p{Cc}\p{Cf}]/u.test(info.path) ||
    /[\\/\p{Cc}\p{Cf}]/u.test(info.name) ||
    info.path.split(/[\\/]/u).at(-1) !== info.name ||
    info.name.startsWith(".")
  )
    throw new FileAttachmentRequestError("unavailable");
  return info;
}

// A saved server is an untrusted peer. Independently limit bytes and check
// every part length, even if it ignores our requested offset or reports 200
// for an unrelated response. Never follow a URL supplied in the metadata.
export async function readChatFile(
  selection: ChatFileSelection,
  info: ChatFileInfo,
  signal: AbortSignal,
) {
  if (info.sizeBytes > CHAT_FILE_MAX_BYTES) throw new FileAttachmentRequestError("too-large");
  const release = await admitChatFileTransfer(signal);
  try {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let offset = 0; offset < info.sizeBytes; offset += CHAT_FILE_PART_BYTES) {
      const response = await requestFile(selection, signal, { offset, revision: info.revision });
      const size = Math.min(CHAT_FILE_PART_BYTES, info.sizeBytes - offset);
      const bytes = await readBounded(response, size);
      signal.throwIfAborted();
      if (
        bytes.length !== size ||
        response.headers.get("content-type")?.split(";")[0] !== "application/octet-stream"
      )
        throw new FileAttachmentRequestError("incomplete-download");
      chunks.push(new Uint8Array(bytes));
    }
    return new Blob(chunks, { type: "application/octet-stream" });
  } finally {
    release();
  }
}

export async function chooseFileAction(
  action: FileAction,
  selection: ChatFileSelection,
  info: ChatFileInfo,
  signal: AbortSignal,
  loaded?: Blob,
) {
  signal.throwIfAborted();
  if (action === "copy") return copyTextToClipboard(info.path);
  if (action === "download") {
    const blob = loaded ?? (await readChatFile(selection, info, signal));
    signal.throwIfAborted();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = info.name;
    try {
      link.click();
    } finally {
      // Allow native download dispatch to take its reference before revoking.
      const url = link.href;
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return;
  }
  // Recheck immediately before native dispatch. A path supplied by a remote
  // environment must never select a local editor or file-manager target.
  const api = readLocalApi();
  const local = getLocalShellCapabilities(selection.environmentId);
  if (!api) throw new FileAttachmentRequestError("environment-unavailable");
  if (action === "reveal" && local.canOpenLocalPath) return api.shell.revealPath(info.path);
  if (action === "external" && local.canOpenLocalEditor) {
    const position = info.line ? `:${info.line}${info.column ? `:${info.column}` : ""}` : "";
    return openInPreferredEditor(api, info.path + position);
  }
  throw new FileAttachmentRequestError("unavailable");
}
