import {
  StorageRequest,
  StorageAction,
  StorageActionResult,
  StorageOverview,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { emptyResult } from "../../storage/database.ts";
import { storageInventory, useStorageReview } from "../../storage/inventory.ts";
import { GET_STORAGE_OVERVIEW_CHANNEL, APPLY_STORAGE_ACTION_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { withFileDialog } from "../fileDialog.ts";

export const getStorageOverview = makeIpcMethod({
  channel: GET_STORAGE_OVERVIEW_CHANNEL,
  payload: StorageRequest,
  result: Schema.NullOr(StorageOverview),
  handler: Effect.fn("desktop.storage.overview")(function* (input, event) {
    const environment = yield* DesktopEnvironment;
    return yield* Effect.promise(() =>
      storageInventory(environment, event, input.scan).catch(() => null),
    );
  }),
});

export const applyStorageAction = makeIpcMethod({
  channel: APPLY_STORAGE_ACTION_CHANNEL,
  payload: StorageAction,
  result: StorageActionResult,
  handler: Effect.fn("desktop.storage.action")(function* (action, event) {
    const environment = yield* DesktopEnvironment;
    return yield* Effect.promise(async () => {
      const result = await withFileDialog<StorageActionResult>(
        event,
        async (owner, isCurrent, signal) => {
          // The modal is constructed entirely from native evidence. Renderer
          // selections are opaque references, never approval flags or path inputs.
          const approve = async (message: string, detail: string, label: string) => {
            if (!isCurrent() || detail.length > 3000 || /[\p{Cf}\p{Zl}\p{Zp}]/u.test(detail))
              return false;
            const answer = await Electron.dialog.showMessageBox(owner, {
              type: "warning",
              message,
              detail,
              buttons: [uiText("Cancel"), label],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
            return answer.response === 1 && isCurrent();
          };
          return useStorageReview(environment, event, action, {
            isCurrent,
            signal,
            reveal: (path) => Electron.shell.showItemInFolder(path),
            trash: (path) => Electron.shell.trashItem(path),
            confirm: (paths, bytes, _kind, retain) =>
              approve(
                uiText("Move these files to the system Trash?"),
                [
                  uiText("{count} files · {bytes} bytes", { count: paths.length, bytes }),
                  ...paths,
                  ...(retain ? [uiText("This copy will be kept"), retain] : []),
                ].join("\n"),
                uiText("Move to Trash"),
              ),
            maintain: (plan) => {
              const explanation =
                plan.kind === "index"
                  ? uiText("Remove the unused event correlation index? Database writes may pause.")
                  : plan.kind === "compact"
                    ? uiText(
                        "Store repeated event IDs once? Use this version or newer to replay compacted history.",
                      )
                    : uiText(
                        "Permanently delete the reviewed progress records from this retired daemon? This cannot be undone.",
                      );
              return approve(
                explanation,
                [
                  environment.dataProfile === "debug"
                    ? uiText("Debug profile")
                    : uiText("Production profile"),
                  ...(plan.owner ? [plan.owner] : []),
                  uiText("{count} records selected", { count: plan.count }),
                  uiText(
                    "Space becomes reusable inside the database. The file may stay the same size.",
                  ),
                ].join("\n"),
                plan.kind === "journal" ? uiText("Delete permanently") : uiText("Apply once"),
              );
            },
          });
        },
      );
      return typeof result === "string" ? emptyResult(result) : result;
    });
  }),
});
