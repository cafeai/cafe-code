import { uiText } from "@cafecode/shared/i18n";
import { useEffect, useSyncExternalStore } from "react";

import { useUiLocale } from "~/i18n";
import {
  getActiveConfirmRequest,
  registerConfirmDialogHost,
  resolveConfirmRequest,
  subscribeConfirmDialog,
} from "../lib/confirmDialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function ConfirmDialogHost() {
  const uiLocale = useUiLocale();
  const activeRequest = useSyncExternalStore(
    subscribeConfirmDialog,
    getActiveConfirmRequest,
    () => null,
  );

  useEffect(() => registerConfirmDialogHost(), []);

  return (
    <Dialog
      open={activeRequest !== null}
      onOpenChange={(open) => {
        if (!open && activeRequest) {
          resolveConfirmRequest(activeRequest.id, false);
        }
      }}
    >
      {activeRequest ? (
        <DialogPopup className="max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{uiText("Confirm action", undefined, undefined, uiLocale)}</DialogTitle>
            <DialogDescription className="whitespace-pre-line">
              {activeRequest.message}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => resolveConfirmRequest(activeRequest.id, false)}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button type="button" onClick={() => resolveConfirmRequest(activeRequest.id, true)}>
              {uiText("Confirm", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}
