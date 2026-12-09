import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import type { AuthSessionState } from "@cafecode/contracts";
import React, { startTransition, useEffect, useRef, useState, useCallback } from "react";

import { APP_DISPLAY_NAME } from "../../branding";
import {
  getServerSecondFactorChallengeReason,
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
  submitServerPasswordCredential,
} from "../../environments/primary";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl } from "../ui/segmented-control";
import { Spinner } from "../ui/spinner";
import { SecondFactorInput } from "./SecondFactorInput";

export function PairingPendingSurface() {
  const uiLocale = useUiLocale();

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      {/* A quiet accent glow; the user's accent colour, never a fixed hue. */}
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--primary)_12%,transparent),transparent)]" />
      </div>

      <section className="relative w-full max-w-xl animate-enter-rise rounded-2xl border border-border bg-card p-6 shadow-lg/5 sm:p-8">
        <p className="label-overline">{APP_DISPLAY_NAME}</p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
          {uiText("Pairing with this environment", undefined, undefined, uiLocale)}
        </h1>
        <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
          <UiMessage
            message={"<slot1></slot1>Checking the pairing link…"}
            slots={{ slot1: <Spinner aria-hidden="true" className="size-3.5" /> }}
          />
        </p>
      </section>
    </div>
  );
}

export function PairingRouteSurface({
  auth,
  initialErrorMessage,
  onAuthenticated,
}: {
  auth: AuthSessionState["auth"];
  initialErrorMessage?: string;
  onAuthenticated: () => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const autoPairTokenRef = useRef<string | null>(peekPairingTokenFromUrl());
  const supportsPassword = auth.bootstrapMethods.includes("password");
  const supportsPairingToken = auth.bootstrapMethods.includes("one-time-token");
  const [credential, setCredential] = useState(() => autoPairTokenRef.current ?? "");
  const [password, setPassword] = useState("");
  const [secondFactor, setSecondFactor] = useState("");
  const [secondFactorRequired, setSecondFactorRequired] = useState(false);
  const [authMode, setAuthMode] = useState<"password" | "pairing-token">(() =>
    supportsPassword && !autoPairTokenRef.current ? "password" : "pairing-token",
  );
  const [statusMessage, setStatusMessage] = useState<{
    readonly tone: "error" | "info";
    readonly text: string;
  } | null>(() => (initialErrorMessage ? { tone: "error", text: initialErrorMessage } : null));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoSubmitAttemptedRef = useRef(false);

  const statusFromRejection = useCallback(
    (error: unknown) => {
      const challengeReason = getServerSecondFactorChallengeReason(error);
      if (challengeReason !== null) setSecondFactorRequired(true);
      return {
        tone: challengeReason === "two-factor-required" ? ("info" as const) : ("error" as const),
        text: uiPresentation.errorMessageFromUnknown(error),
      };
    },
    [uiPresentation],
  );

  const submitCredential = useCallback(
    async (nextCredential: string) => {
      setIsSubmitting(true);
      setStatusMessage(null);

      const submitResult = await (
        secondFactorRequired
          ? submitServerAuthCredential(nextCredential, secondFactor)
          : submitServerAuthCredential(nextCredential)
      ).then(() => null, statusFromRejection);

      setIsSubmitting(false);
      setSecondFactor("");

      if (submitResult) {
        setStatusMessage(submitResult);
        return;
      }

      startTransition(() => {
        onAuthenticated();
      });
    },
    [onAuthenticated, statusFromRejection, secondFactor, secondFactorRequired],
  );

  const submitPassword = useCallback(
    async (nextPassword: string) => {
      setIsSubmitting(true);
      setStatusMessage(null);

      const submitResult = await submitServerPasswordCredential({
        password: nextPassword,
        ...(secondFactorRequired ? { secondFactor } : {}),
      }).then(() => null, statusFromRejection);

      setIsSubmitting(false);
      setSecondFactor("");

      if (submitResult) {
        setStatusMessage(submitResult);
        return;
      }

      startTransition(() => {
        onAuthenticated();
      });
    },
    [onAuthenticated, statusFromRejection, secondFactor, secondFactorRequired],
  );

  const handleSubmit = useCallback(
    async (event?: React.SubmitEvent<HTMLFormElement>) => {
      event?.preventDefault();
      if (authMode === "password") {
        await submitPassword(password);
        return;
      }
      await submitCredential(credential);
    },
    [authMode, submitCredential, credential, submitPassword, password],
  );

  useEffect(() => {
    const token = autoPairTokenRef.current;
    if (!token || autoSubmitAttemptedRef.current) {
      return;
    }

    autoSubmitAttemptedRef.current = true;
    stripPairingTokenFromUrl();
    void submitCredential(token);
  }, [submitCredential]);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      {/* A quiet accent glow; the user's accent colour, never a fixed hue. */}
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--primary)_12%,transparent),transparent)]" />
      </div>

      <section className="relative w-full max-w-xl animate-enter-rise rounded-2xl border border-border bg-card p-6 shadow-lg/5 sm:p-8">
        <p className="label-overline">{APP_DISPLAY_NAME}</p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
          {uiText("Pair with this environment", undefined, undefined, uiLocale)}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {uiPresentation.describeAuthGate(auth.bootstrapMethods)}
        </p>

        <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
          {supportsPassword && supportsPairingToken ? (
            <SegmentedControl
              aria-label={uiText("Sign-in method", undefined, undefined, uiLocale)}
              value={authMode}
              onValueChange={(value) => {
                setAuthMode(value);
                setSecondFactorRequired(false);
                setSecondFactor("");
                setStatusMessage(null);
              }}
              options={[
                {
                  value: "password",
                  label: uiText("Password", undefined, undefined, uiLocale),
                  disabled: isSubmitting,
                },
                {
                  value: "pairing-token",
                  label: uiText("Pairing token", undefined, undefined, uiLocale),
                  disabled: isSubmitting,
                },
              ]}
            />
          ) : null}

          {authMode === "password" && supportsPassword ? (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="admin-password">
                {uiText("Admin password", undefined, undefined, uiLocale)}
              </label>
              <Input
                id="admin-password"
                autoComplete="current-password"
                disabled={isSubmitting}
                nativeInput
                onChange={(event) => setPassword(event.currentTarget.value)}
                placeholder={uiText("Enter the admin password", undefined, undefined, uiLocale)}
                type="password"
                value={password}
              />
            </div>
          ) : (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="pairing-token">
                {uiText("Pairing token", undefined, undefined, uiLocale)}
              </label>
              <Input
                id="pairing-token"
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                disabled={isSubmitting}
                nativeInput
                onChange={(event) => setCredential(event.currentTarget.value)}
                placeholder={uiText(
                  "Paste a one-time token or pairing secret",
                  undefined,
                  undefined,
                  uiLocale,
                )}
                spellCheck={false}
                value={credential}
              />
            </div>
          )}

          {secondFactorRequired ? (
            <SecondFactorInput
              value={secondFactor}
              onChange={setSecondFactor}
              disabled={isSubmitting}
              autoFocus
              required
            />
          ) : null}

          {statusMessage ? (
            <div
              role={statusMessage.tone === "error" ? "alert" : "status"}
              data-tone={statusMessage.tone}
              className={
                statusMessage.tone === "error"
                  ? "rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-foreground"
                  : "rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-sm text-info-foreground"
              }
            >
              {statusMessage.text}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            {/* Keep the label and width while signing in. */}
            <Button className="min-w-24" disabled={isSubmitting} size="sm" type="submit">
              {isSubmitting ? <Spinner aria-hidden="true" className="size-3.5" /> : null}
              {uiText("Continue", undefined, undefined, uiLocale)}
            </Button>
            <Button
              disabled={isSubmitting}
              onClick={() => window.location.reload()}
              size="sm"
              variant="outline"
            >
              {uiText("Reload app", undefined, undefined, uiLocale)}
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return uiText("Couldn''t sign in. Check the password or token, then try again.");
}

/** One line saying how to get in; the form below shows the matching field. */
function describeAuthGate(bootstrapMethods: ReadonlyArray<string>): string {
  if (bootstrapMethods.includes("password")) {
    return bootstrapMethods.includes("one-time-token")
      ? uiText("Sign in with the admin password or a one-time pairing token.")
      : uiText("Sign in with the admin password.");
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return uiText("Open this from the Cafe desktop app, or paste a pairing credential.");
  }

  return uiText("Open a pairing link, or paste a one-time pairing token.");
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { describeAuthGate, errorMessageFromUnknown };
