import { useEffect, useState } from "react";
import type {
  LocalApi,
  ProviderInstanceId,
  ServerProviderDeviceLoginEvent,
  ServerProviderLoginMethod,
} from "@cafecode/contracts";
import { ServerProviderLoginError } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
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
import { Input } from "../ui/input";

// Render only Cafe-authored reasons. Schema failures and transport exceptions
// can quote received payloads, including private auth material.
const claudeLoginReasons = [
  "Claude sign-in is already in progress.",
  "Close this account's Cafe chats before changing its native sign-in.",
  "Could not verify Claude's account status. Refresh this provider before trying sign-in again.",
  "Could not start Claude sign-in. Try again or run claude auth login in a terminal.",
  "Claude CLI returned an invalid sign-in link. Update Claude Code before trying again.",
  "Enter the authorization code from the browser.",
  "This Claude sign-in attempt is no longer active. Close this dialog and try again.",
  "Claude sign-in did not complete. Check the authorization code or try again.",
  "Claude sign-in timed out. Start again to get a new sign-in link.",
  "Provider sign-in requires the enabled Claude account and a current authenticated connection over HTTPS or the same machine.",
  "Update the Cafe server to use remote Claude sign-in.",
] as const;

const INVALID_CODE_REASON_INDEX = 5;
const isLoginError = Schema.is(ServerProviderLoginError);

const METHOD_OPTIONS: ReadonlyArray<ServerProviderLoginMethod> = ["claudeai", "console", "sso"];

export function ClaudeLoginDialog({
  api,
  instanceId,
  displayName,
  initialMethod = "claudeai",
  onClose,
}: {
  readonly api: LocalApi;
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly initialMethod?: ServerProviderLoginMethod | undefined;
  readonly onClose: () => void;
}) {
  const uiLocale = useUiLocale();
  const [loginMethod, setLoginMethod] = useState<ServerProviderLoginMethod>(initialMethod);
  const [event, setEvent] = useState<ServerProviderDeviceLoginEvent | null>(null);
  const [failure, setFailure] = useState<number | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [actionFailure, setActionFailure] = useState<"copy" | "browser" | null>(null);
  const [copied, setCopied] = useState(false);

  const failureMessages = [
    uiText("Claude sign-in is already in progress.", undefined, undefined, uiLocale),
    uiText(
      "Close this account's Cafe chats before changing its native sign-in.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Could not verify Claude's account status. Refresh this provider before trying sign-in again.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Could not start Claude sign-in. Try again or run claude auth login in a terminal.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Claude CLI returned an invalid sign-in link. Update Claude Code before trying again.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText("Enter the authorization code from the browser.", undefined, undefined, uiLocale),
    uiText(
      "This Claude sign-in attempt is no longer active. Close this dialog and try again.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Claude sign-in did not complete. Check the authorization code or try again.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Claude sign-in timed out. Start again to get a new sign-in link.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText(
      "Provider sign-in requires the enabled Claude account and a current authenticated connection over HTTPS or the same machine.",
      undefined,
      undefined,
      uiLocale,
    ),
    uiText("Update the Cafe server to use remote Claude sign-in.", undefined, undefined, uiLocale),
    uiText(
      "The connection or sign-in attempt ended. Close this dialog and try again.",
      undefined,
      undefined,
      uiLocale,
    ),
  ];

  const methodLabels: Record<ServerProviderLoginMethod, string> = {
    claudeai: uiText("Claude.ai", undefined, undefined, uiLocale),
    console: uiText("Anthropic Console", undefined, undefined, uiLocale),
    sso: uiText("SSO", undefined, undefined, uiLocale),
  };

  useEffect(() => {
    let active = true;
    let terminal = false;
    const fail = (error: unknown) => {
      if (!active || terminal) return;
      terminal = true;
      setSubmitting(false);
      setEvent(null);
      const index =
        isLoginError(error) && error.instanceId === instanceId
          ? claudeLoginReasons.indexOf(error.reason as (typeof claudeLoginReasons)[number])
          : -1;
      setFailure(index < 0 ? claudeLoginReasons.length : index);
    };
    let cancel: (() => void) | undefined;
    try {
      cancel = api.server.subscribeProviderDeviceLogin(
        { instanceId, loginMethod },
        (next) => {
          if (!active || terminal) return;
          terminal = next.type === "authenticated";
          setSubmitting(false);
          setCopied(false);
          setActionFailure(null);
          setCodeError(null);
          setEvent(next);
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
    return () => {
      active = false;
      cancel?.();
    };
  }, [api, instanceId, loginMethod]);

  const oauthInstructions = event?.type === "oauth-code" ? event : null;
  const authenticated = event?.type === "authenticated";

  const handleSelectMethod = (method: ServerProviderLoginMethod) => {
    if (method === loginMethod || authenticated) return;
    setEvent(null);
    setFailure(null);
    setCode("");
    setCodeError(null);
    setActionFailure(null);
    setCopied(false);
    setSubmitting(false);
    setLoginMethod(method);
  };

  const handleSubmitCode = (submitEvent: React.FormEvent<HTMLFormElement>) => {
    submitEvent.preventDefault();
    if (!oauthInstructions || submitting) return;
    const trimmed = code.trim();
    if (!trimmed) {
      setCodeError(failureMessages[INVALID_CODE_REASON_INDEX] ?? null);
      return;
    }
    setSubmitting(true);
    setCodeError(null);
    setActionFailure(null);
    setCode("");
    void api.server
      .submitProviderLoginCode({
        instanceId,
        loginId: oauthInstructions.loginId,
        code: trimmed,
      })
      .catch((error: unknown) => {
        setSubmitting(false);
        const index =
          isLoginError(error) && error.instanceId === instanceId
            ? claudeLoginReasons.indexOf(error.reason as (typeof claudeLoginReasons)[number])
            : -1;
        if (index === INVALID_CODE_REASON_INDEX) {
          setCodeError(failureMessages[INVALID_CODE_REASON_INDEX] ?? null);
          return;
        }
        setEvent(null);
        setFailure(index < 0 ? claudeLoginReasons.length : index);
      });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {uiText("Sign in to {value0}", { value0: displayName }, undefined, uiLocale)}
          </DialogTitle>
          <DialogDescription>
            {uiText(
              "Sign in to Claude using your browser, or switch between Claude.ai, Anthropic Console, and SSO.",
              undefined,
              undefined,
              uiLocale,
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {!authenticated ? (
            <div
              className="flex flex-wrap gap-1.5"
              role="group"
              aria-label={uiText("Sign-in method", undefined, undefined, uiLocale)}
            >
              {METHOD_OPTIONS.map((method) => (
                <Button
                  key={method}
                  type="button"
                  size="xs"
                  variant={loginMethod === method ? "default" : "outline"}
                  disabled={submitting}
                  onClick={() => handleSelectMethod(method)}
                >
                  {methodLabels[method]}
                </Button>
              ))}
            </div>
          ) : null}

          {failure !== null ? (
            <p role="alert">{failureMessages[failure]}</p>
          ) : authenticated ? (
            <p role="status">
              {uiText(
                "Signed in. Provider status has been refreshed.",
                undefined,
                undefined,
                uiLocale,
              )}
            </p>
          ) : oauthInstructions ? (
            <>
              <p>
                {uiText(
                  "Open the Claude sign-in page in your browser, approve access, then paste the authorization code below if the browser asks you to copy one.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
              <p className="max-h-20 overflow-y-auto break-all rounded-lg border p-3 text-xs text-muted-foreground select-text">
                {oauthInstructions.authorizationUrl}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    setActionFailure(null);
                    void api.shell
                      .openExternal(oauthInstructions.authorizationUrl)
                      .catch(() => setActionFailure("browser"));
                  }}
                >
                  {uiText("Open Claude sign-in", undefined, undefined, uiLocale)}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setActionFailure(null);
                    void copyTextToClipboard(oauthInstructions.authorizationUrl).then(
                      () => setCopied(true),
                      () => setActionFailure("copy"),
                    );
                  }}
                >
                  {copied
                    ? uiText("Copied", undefined, undefined, uiLocale)
                    : uiText("Copy link", undefined, undefined, uiLocale)}
                </Button>
              </div>
              <form className="space-y-3" onSubmit={handleSubmitCode}>
                <Input
                  value={code}
                  onChange={(event) => {
                    setCode(event.target.value);
                    if (codeError) setCodeError(null);
                  }}
                  disabled={submitting}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={uiText("Authorization code", undefined, undefined, uiLocale)}
                  placeholder={uiText("Paste authorization code", undefined, undefined, uiLocale)}
                />
                {codeError && (
                  <p role="alert" className="text-sm text-destructive">
                    {codeError}
                  </p>
                )}
                <div className="flex items-center gap-2">
                  <Button type="submit" disabled={submitting || code.trim().length === 0}>
                    {submitting
                      ? uiText("Completing Claude sign-in…", undefined, undefined, uiLocale)
                      : uiText("Complete sign-in", undefined, undefined, uiLocale)}
                  </Button>
                </div>
              </form>
              {submitting && (
                <p role="status">
                  {uiText(
                    "Waiting for Claude CLI to finish sign-in…",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </p>
              )}
            </>
          ) : (
            <p role="status">
              {uiText("Preparing Claude sign-in link…", undefined, undefined, uiLocale)}
            </p>
          )}
          {actionFailure && (
            <p role="alert">
              {actionFailure === "copy"
                ? uiText(
                    "Could not copy the link. Select and copy it manually.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Could not open the browser. Open the address above manually.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant={authenticated ? "default" : "outline"} onClick={onClose}>
            {authenticated || failure !== null
              ? uiText("Close", undefined, undefined, uiLocale)
              : uiText("Cancel", undefined, undefined, uiLocale)}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
