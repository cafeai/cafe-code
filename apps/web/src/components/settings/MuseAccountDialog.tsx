import {
  type LocalApi,
  type ProviderInstanceId,
  type ServerProviderDeviceLoginEvent,
  ServerProviderLoginError,
  MuseDeviceLoginInstructions,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { useUiLocale } from "~/i18n";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export type MuseAccountAction = "login" | "reauthenticate" | "sign-out";

export interface MuseAccountTarget {
  readonly api: LocalApi;
  readonly instanceId: ProviderInstanceId;
  readonly accountGeneration: string;
  readonly displayName: string;
  readonly action: MuseAccountAction;
  readonly shared: boolean;
}

const isMuseCode = Schema.is(MuseDeviceLoginInstructions);
const isLoginError = Schema.is(ServerProviderLoginError);

// Keep transport diagnostics (which can include native output) out of the UI and state.
function failureKind(error: unknown, instanceId: ProviderInstanceId) {
  if (isLoginError(error) && error.instanceId === instanceId) {
    switch (error.reason) {
      case "Close this account's Cafe chats before changing its Muse sign-in.":
        return "chats";
      case "Muse sign-in expired. Start again to get a new code.":
        return "expired";
      case "Muse sign-in was denied. Start again to approve a new code.":
        return "denied";
      case "This Muse account has no active subscription.":
        return "subscription";
      case "Muse could not verify an active subscription. Check your plan and refresh.":
        return "unverified";
      case "Select an enabled Muse account over HTTPS or on the same machine. Only the server owner can sign out.":
        return "access";
      case "A Muse account change is already in progress.":
        return "busy";
    }
  }
  return "unknown";
}

function failureMessage(
  reason: ReturnType<typeof failureKind>,
  signOut: boolean,
  locale: UiLocale,
) {
  switch (reason) {
    case "chats":
      return uiText(
        "Close this account's Cafe chats before changing its Muse sign-in.",
        undefined,
        undefined,
        locale,
      );
    case "expired":
      return uiText(
        "Muse sign-in expired. Start again to get a new code.",
        undefined,
        undefined,
        locale,
      );
    case "denied":
      return uiText(
        "Muse sign-in was denied. Start again to approve a new code.",
        undefined,
        undefined,
        locale,
      );
    case "subscription":
      return uiText("This Muse account has no active subscription.", undefined, undefined, locale);
    case "unverified":
      return uiText(
        "Muse could not verify an active subscription. Check your plan and refresh.",
        undefined,
        undefined,
        locale,
      );
    case "access":
      return uiText(
        "Select an enabled Muse account over HTTPS or on the same machine. Only the server owner can sign out.",
        undefined,
        undefined,
        locale,
      );
    case "busy":
      return uiText("A Muse account change is already in progress.", undefined, undefined, locale);
    case "unknown":
      return signOut
        ? uiText(
            "Muse could not confirm sign-out. Refresh this account before trying again.",
            undefined,
            undefined,
            locale,
          )
        : uiText(
            "Cafe couldn’t confirm Muse sign-in. Refresh this account before trying again.",
            undefined,
            undefined,
            locale,
          );
  }
}

type Progress =
  | { readonly type: "pending" }
  | { readonly type: "failure"; readonly reason: ReturnType<typeof failureKind> }
  | Extract<
      ServerProviderDeviceLoginEvent,
      { type: "device-code" | "checking-account" | "authenticated" | "signed-out" }
    >;

export function MuseAccountDialog({
  target,
  onClose,
}: {
  readonly target: MuseAccountTarget;
  readonly onClose: () => void;
}) {
  const locale = useUiLocale();
  const { api, instanceId, accountGeneration, displayName, action, shared } = target;
  const signOut = action === "sign-out";
  const [confirmed, setConfirmed] = useState(!signOut && !shared);
  const [progress, setProgress] = useState<Progress>({ type: "pending" });
  const [feedback, setDeviceActionState] = useState<
    "copied" | "copy-failed" | "browser-failed" | null
  >(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const pending = useDelayedFlag(confirmed && progress.type === "pending");

  useEffect(() => {
    if (!confirmed) return;
    let retired = false;
    let awaitingCode = !signOut;
    let cancel: (() => void) | undefined;
    const fail = (error: unknown) => {
      if (retired) return;
      retired = true;
      setProgress({ type: "failure", reason: failureKind(error, instanceId) });
    };
    // Do not start a second native command during React's setup/cleanup rehearsal.
    queueMicrotask(() => {
      if (retired) return;
      try {
        cancel = api.server.subscribeProviderDeviceLogin(
          {
            instanceId,
            accountGeneration,
            museAction: signOut ? "sign-out" : "login",
            ...(shared ? { confirmSharedMuseAccount: true } : {}),
            ...(signOut ? {} : { supportsAccountCheckProgress: true }),
            ...(action === "reauthenticate" ? { forceLogin: true } : {}),
          },
          (event) => {
            if (retired) return;
            if (event.type === (signOut ? "signed-out" : "authenticated")) {
              retired = true;
              setProgress({ type: signOut ? "signed-out" : "authenticated" });
            } else if (event.type === "checking-account" || (awaitingCode && isMuseCode(event))) {
              awaitingCode = false;
              setProgress(event);
            } else {
              fail(undefined);
            }
          },
          fail,
        );
      } catch (error) {
        fail(error);
      }
    });
    return () => {
      retired = true;
      cancel?.();
    };
  }, [action, api, confirmed, instanceId, accountGeneration, signOut, shared]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup initialFocus={cancelButton}>
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            {signOut
              ? uiText("Sign out of {account}", { account: displayName }, undefined, locale)
              : uiText("Sign in to {value0}", { value0: displayName }, undefined, locale)}
          </DialogTitle>
          <DialogDescription>
            {signOut
              ? shared
                ? uiText(
                    "This also signs Muse out in the server’s terminal and other apps using this CLI profile. Cafe keeps the account and its chats.",
                    undefined,
                    undefined,
                    locale,
                  )
                : uiText(
                    "This signs Muse out of this private profile. Cafe keeps the account and its chats.",
                    undefined,
                    undefined,
                    locale,
                  )
              : shared
                ? uiText(
                    "Signing in changes the Muse login used by the server’s terminal and other apps sharing its CLI profile and history.",
                    undefined,
                    undefined,
                    locale,
                  )
                : uiText(
                    "Use a browser on this device to sign in to Muse Code. An active subscription is required.",
                    undefined,
                    undefined,
                    locale,
                  )}
          </DialogDescription>
        </DialogHeader>
        {confirmed && (
          <DialogPanel className="space-y-3 text-sm">
            {progress.type === "failure" ? (
              <p role="alert">{failureMessage(progress.reason, signOut, locale)}</p>
            ) : progress.type === "signed-out" ? (
              <p role="status">{uiText("Signed out.", undefined, undefined, locale)}</p>
            ) : progress.type === "authenticated" ? (
              <p role="status">
                {uiText(
                  "Signed in. Provider status has been refreshed.",
                  undefined,
                  undefined,
                  locale,
                )}
              </p>
            ) : progress.type === "checking-account" ? (
              <p role="status">
                {uiText("Checking the Muse account…", undefined, undefined, locale)}
              </p>
            ) : progress.type === "device-code" ? (
              <>
                <p>
                  {uiText(
                    "Open the verification page and confirm this code. Only approve a code you requested here.",
                    undefined,
                    undefined,
                    locale,
                  )}
                </p>
                <p
                  className="select-text rounded-lg border p-3 text-center font-mono text-xl tracking-widest [overflow-wrap:anywhere]"
                  aria-label={uiText("Sign-in code", undefined, undefined, locale)}
                >
                  {progress.userCode}
                </p>
                <p className="select-text break-all text-muted-foreground">
                  {progress.verificationUrl}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    onClick={() => {
                      void copyTextToClipboard(progress.userCode).then(
                        () => setDeviceActionState("copied"),
                        () => setDeviceActionState("copy-failed"),
                      );
                    }}
                  >
                    {feedback === "copied"
                      ? uiText("Copied", undefined, undefined, locale)
                      : uiText("Copy code", undefined, undefined, locale)}
                  </Button>
                  <Button
                    className="h-auto min-h-9 whitespace-normal sm:h-auto sm:min-h-8"
                    onClick={() => {
                      setDeviceActionState(null);
                      void api.shell
                        .openExternal(progress.verificationUrl)
                        .catch(() => setDeviceActionState("browser-failed"));
                    }}
                  >
                    {uiText("Open verification page", undefined, undefined, locale)}
                  </Button>
                </div>
                {feedback === "copy-failed" ? (
                  <p role="alert">
                    {uiText(
                      "Could not copy the code. Select and copy it manually.",
                      undefined,
                      undefined,
                      locale,
                    )}
                  </p>
                ) : feedback === "browser-failed" ? (
                  <p role="alert">
                    {uiText(
                      "Could not open the browser. Open the verification address above manually.",
                      undefined,
                      undefined,
                      locale,
                    )}
                  </p>
                ) : null}
                <p role="status">
                  {uiText("Waiting for Muse to confirm sign-in…", undefined, undefined, locale)}
                </p>
              </>
            ) : pending ? (
              <p role="status">
                {signOut
                  ? uiText("Signing out…", undefined, undefined, locale)
                  : uiText("Requesting a sign-in code…", undefined, undefined, locale)}
              </p>
            ) : null}
          </DialogPanel>
        )}
        <DialogFooter>
          <Button ref={cancelButton} variant="outline" onClick={onClose}>
            {!confirmed ||
            (!signOut && (progress.type === "pending" || progress.type === "device-code"))
              ? uiText("Cancel", undefined, undefined, locale)
              : uiText("Close", undefined, undefined, locale)}
          </Button>
          {!confirmed && (
            <Button
              variant={signOut ? "destructive" : "default"}
              onClick={() => setConfirmed(true)}
            >
              {signOut
                ? uiText("Sign out", undefined, undefined, locale)
                : uiText("Log in", undefined, undefined, locale)}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
