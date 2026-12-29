import { uiText } from "@cafecode/shared/i18n";
import { useEffect, useSyncExternalStore } from "react";

import { useUiLocale } from "~/i18n";
import {
  getActiveConfirmRequest,
  registerConfirmDialogHost,
  resolveConfirmRequest,
  subscribeConfirmDialog,
} from "../lib/confirmDialog";
import { Switch } from "./ui/switch";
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
        <DialogPopup className="max-h-[85dvh] max-w-md overflow-y-auto" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>
              {activeRequest.destructive?.title ??
                uiText("Confirm action", undefined, undefined, uiLocale)}
            </DialogTitle>
            <DialogDescription className="whitespace-pre-line [overflow-wrap:anywhere]">
              {activeRequest.message}
            </DialogDescription>
          </DialogHeader>
          {activeRequest.choice ? (
            <label
              key={activeRequest.id}
              className="flex items-start gap-4 rounded-xl border border-border bg-muted/35 p-4"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{activeRequest.choice.label}</span>
                <span className="mt-1.5 block whitespace-pre-line text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                  {activeRequest.choice.description}
                </span>
              </span>
              <Switch
                aria-label={activeRequest.choice.label}
                defaultChecked={activeRequest.choice.checked}
                onCheckedChange={activeRequest.choice.onChange}
              />
            </label>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => resolveConfirmRequest(activeRequest.id, false)}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button
              type="button"
              variant={
                activeRequest.choice || activeRequest.destructive ? "destructive" : "default"
              }
              onClick={() => resolveConfirmRequest(activeRequest.id, true)}
            >
              {activeRequest.choice?.confirmLabel ??
                activeRequest.destructive?.confirmLabel ??
                uiText("Confirm", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}
