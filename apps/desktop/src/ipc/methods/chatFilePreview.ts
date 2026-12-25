// Match the host filesystem's volume root and path separators before confirmation.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";
import { CHAT_FILE_MAX_BYTES, LocalChatFilePreview } from "@cafecode/contracts";
import { previewFormat, previewKind } from "@cafecode/shared/chatFilePreview";
import { uiText } from "@cafecode/shared/i18n";
import { allowedChatFileParts, readFully, withWorkspaceFile } from "@cafecode/shared/workspaceFile";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { PREVIEW_LOCAL_CHAT_FILE_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { withFileDialog } from "../fileDialog.ts";

// Treat the renderer's path as untrusted. The native prompt must show exactly
// what we open, without resolving traversal, device names or Electron's virtual
// ASAR paths. No filesystem lookup (including existence) precedes consent.
function previewPath(input: unknown) {
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(input)
  )
    return null;
  const windows = process.platform === "win32";
  const file = windows ? input.replaceAll("/", "\\") : input;
  if (windows ? !/^[a-z]:\\/iu.test(file) : !file.startsWith("/") || file.includes("\\"))
    return null;
  const relative = file.slice(path.parse(file).root.length);
  if (
    relative.includes(":") ||
    !allowedChatFileParts(relative) ||
    relative
      .split(path.sep)
      .some((part) => !part || part.trim() !== part || /\.asar$/iu.test(part)) ||
    previewFormat(path.basename(file)) === "download"
  )
    return null;
  return file;
}

export const previewLocalChatFile = makeIpcMethod({
  channel: PREVIEW_LOCAL_CHAT_FILE_CHANNEL,
  payload: Schema.Unknown,
  result: LocalChatFilePreview,
  handler: (input, event) =>
    Effect.promise(() =>
      withFileDialog<LocalChatFilePreview>(event, async (owner, isCurrent) => {
        const file = previewPath(input);
        if (!file) return "failed";
        const confirmation = await Electron.dialog.showMessageBox(owner, {
          type: "question",
          message: uiText("Allow Cafe Code to read this file for one preview?"),
          detail: file,
          buttons: [uiText("Cancel"), uiText("Allow once")],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (confirmation.response !== 1 || !isCurrent()) return "cancelled";

        // The approval is for this one path. Start at the volume root so the
        // descriptor checks cover *every* parent, including the first directory
        // outside a chat. Return only a snapshot, never a reusable path grant.
        const result = await withWorkspaceFile<LocalChatFilePreview>(
          file,
          [path.parse(file).root],
          CHAT_FILE_MAX_BYTES,
          async (handle, sizeBytes) => {
            if ((await handle.stat({ bigint: true })).nlink !== 1n) return "failed";
            if (!isCurrent()) return "cancelled";
            if (previewKind({ name: path.basename(file), sizeBytes }) === "large") return "large";
            const bytes = new Uint8Array(sizeBytes);
            return (await readFully(handle, bytes, 0)) === sizeBytes ? bytes : "failed";
          },
        );
        return isCurrent() ? result : "cancelled";
      }),
    ),
});
