import {
  CHAT_FILES_PATH,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_PART_BYTES,
  ChatFileInspection,
  type ChatFileInfo,
  type ChatFileRequest,
  type EnvironmentId,
  type LocalApi,
} from "@cafecode/contracts";
import { previewFormat } from "@cafecode/shared/chatFilePreview";
import { uiText } from "@cafecode/shared/i18n";
import * as Schema from "effect/Schema";
import { admitChatFileTransfer } from "../../attachments/imageTransfer";
import { fileRequest, readBounded } from "../../attachments/fileAttachments";
import { FileAttachmentRequestError } from "../../attachments/fileAttachmentErrors";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { readLocalApi } from "../../localApi";
import { openInPreferredEditor } from "../../editorPreferences";
import { resolveMarkdownFileLinkMeta } from "../../markdown-links";
import { copyTextToClipboard } from "../../lib/copyToClipboard";

export interface ChatFileSelection {
  environmentId: EnvironmentId;
  request: Omit<ChatFileRequest, "part">;
}

export type FileAction = "copy" | "download" | "external" | "reveal";
export const outsideWorkspaceMessage = () =>
  uiText("This file is outside the chat’s workspace. Cafe Code can’t preview or download it.");

const decodeInfo = Schema.decodeUnknownSync(ChatFileInspection);
export type ChatFileTarget =
  | ChatFileInfo
  | ({ kind: "outside-workspace" } & Pick<ChatFileInfo, "path" | "name" | "line" | "column">);

// Only the primary desktop can resolve a local path. An older preload or
// a saved server must keep the existing external/copy-only behavior.
export function canPreviewLocalFile(environmentId: EnvironmentId, name: string) {
  return (
    getLocalShellCapabilities(environmentId).canOpenLocalEditor &&
    typeof window.desktopBridge?.previewLocalChatFile === "function" &&
    previewFormat(name) !== "download"
  );
}

// Never infer an outside destination from a cwd, a relative link, or a path
// sent back by a server. Use the same absolute source for routing and consent.
export function absoluteChatFileLink(source: string) {
  const link = resolveMarkdownFileLinkMeta(source);
  if (
    !link ||
    !/^(?:\/(?![\\/])|[a-z]:\/)/iu.test(link.filePath) ||
    /[\p{Cc}\p{Cf}\\]/u.test(link.filePath) ||
    link.filePath.split("/").some((part) => part.startsWith(".")) ||
    !link.basename
  )
    return null;
  return link;
}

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

export async function inspectFile(
  selection: ChatFileSelection,
  signal: AbortSignal,
): Promise<ChatFileTarget> {
  const response = await requestFile(selection, signal);
  const info = decodeInfo(
    JSON.parse(new TextDecoder().decode(await readBounded(response, 256 * 1024))),
  );
  signal.throwIfAborted();
  if ("kind" in info) {
    const link = absoluteChatFileLink(selection.request.source);
    if (!link) throw new FileAttachmentRequestError("unavailable");
    return {
      kind: info.kind,
      path: link.filePath,
      name: link.basename,
      line: link.line ?? null,
      column: link.column ?? null,
    };
  }
  if (
    /[\p{Cc}\p{Cf}]/u.test(info.path) ||
    /[\\/\p{Cc}\p{Cf}]/u.test(info.name) ||
    info.path.split(/[\\/]/u).at(-1) !== info.name ||
    info.name === "." ||
    info.name === ".." ||
    (info.name.startsWith(".") && info.fullAccess !== true)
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

// Known project paths and standalone links classified at click time share
// the same consent text. The path is always visible before native dispatch.
export function confirmOutsideWorkspaceFile(
  api: LocalApi,
  action: "external" | "reveal",
  targetPath: string,
) {
  return api.dialogs.confirm(
    action === "external"
      ? uiText("This file is outside the current workspace:\n\n{value0}\n\nOpen it anyway?", {
          value0: targetPath,
        })
      : uiText("This file is outside the current workspace:\n\n{value0}\n\nReveal it anyway?", {
          value0: targetPath,
        }),
  );
}

export async function chooseFileAction(
  action: FileAction,
  selection: ChatFileSelection,
  info: ChatFileTarget,
  signal: AbortSignal,
  loaded?: Blob,
) {
  signal.throwIfAborted();
  if (action === "copy") return copyTextToClipboard(info.path);
  if (action === "download") {
    if ("kind" in info) throw new FileAttachmentRequestError("unavailable");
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
  if (!api) throw new FileAttachmentRequestError("environment-unavailable");
  const checkActive = () => {
    signal.throwIfAborted();
    const local = getLocalShellCapabilities(selection.environmentId);
    if (
      readLocalApi() !== api ||
      !(action === "reveal" ? local.canOpenLocalPath : local.canOpenLocalEditor)
    )
      throw new FileAttachmentRequestError("unavailable");
  };
  checkActive();
  const position = info.line ? `:${info.line}${info.column ? `:${info.column}` : ""}` : "";
  const target = action === "reveal" ? info.path : info.path + position;
  if ("kind" in info) {
    if (!(await confirmOutsideWorkspaceFile(api, action, target))) return;
    checkActive();
  }
  if (action === "reveal") return api.shell.revealPath(target);
  return openInPreferredEditor(api, target, checkActive);
}
