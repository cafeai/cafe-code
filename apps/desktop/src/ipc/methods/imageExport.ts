import { uiText } from "@cafecode/shared/i18n";
import { PngBytesSchema, SavePngInputSchema, SavePngResultSchema } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { decodePng, PngExportError, savePngFile } from "../../imageExport/PngExport.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { withFileDialog } from "../fileDialog.ts";

const copyPngMethod = makeIpcMethod({
  channel: IpcChannels.COPY_PNG_CHANNEL,
  payload: PngBytesSchema,
  result: Schema.Void,
  handler: (png) =>
    Effect.tryPromise({
      try: () => {
        const { bytes } = decodePng(png, (data) => Electron.nativeImage.createFromBuffer(data));
        // Electron now accepts encoded image bytes. Only publish our bounded,
        // independently decoded snapshot with a main-owned MIME type. Wait
        // for the single write before acknowledging the IPC request.
        const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
        return Electron.clipboard.write([new Electron.ClipboardItem({ "image/png": blob })]);
      },
      catch: () => new PngExportError(),
    }),
});

export const copyPng = {
  ...copyPngMethod,
  // Schema failures may retain the rejected payload internally. Return only a
  // fixed failure across IPC; never expose pixels or arbitrary decoder details.
  handler: (...args: Parameters<typeof copyPngMethod.handler>) =>
    copyPngMethod.handler(...args).pipe(Effect.catch(() => Effect.fail(new PngExportError()))),
};

const savePngMethod = makeIpcMethod({
  channel: IpcChannels.SAVE_PNG_CHANNEL,
  payload: SavePngInputSchema,
  result: SavePngResultSchema,
  handler: (input, event) =>
    Effect.promise(() =>
      withFileDialog(event, async (requestingOwner, isCurrent) => {
        const { bytes } = decodePng(input.png, (png) => Electron.nativeImage.createFromBuffer(png));
        return await savePngFile({
          bytes,
          isCurrent,
          chooseDestination: () =>
            Electron.dialog.showSaveDialog(requestingOwner, {
              title: uiText("Save image"),
              defaultPath: input.suggestedName,
              filters: [{ name: uiText("PNG image"), extensions: ["png"] }],
              properties: ["createDirectory", "showOverwriteConfirmation"],
            }),
        });
      }),
    ),
});

export const savePng = {
  ...savePngMethod,
  handler: (...args: Parameters<typeof savePngMethod.handler>) =>
    savePngMethod.handler(...args).pipe(Effect.catch(() => Effect.succeed("failed" as const))),
};
