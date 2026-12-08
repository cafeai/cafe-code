import type { AuthSessionState, DesktopBridge } from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";

import { isRemoteEnvironmentAuthHttpError, renewRemoteSavedSession } from "../remote/api";
import type { SavedEnvironmentRecord } from "./catalog";

const CHECK_INTERVAL_MS = 60 * 60 * 1_000;
// Leave room for clock skew inside the server's seven-day renewal window.
const RENEW_BEFORE_MS = 6 * 24 * CHECK_INTERVAL_MS;

export function savedSessionReplacement(httpBaseUrl: string) {
  if (!httpBaseUrl.startsWith("https://")) return undefined;
  return globalThis.window?.desktopBridge?.replaceSavedEnvironmentSecret;
}

function expiryMillis(value: unknown): number {
  if (DateTime.isDateTime(value)) return value.epochMilliseconds;
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

export function createSavedSessionRenewal(input: {
  readonly record: SavedEnvironmentRecord;
  readonly replaceSecret: NonNullable<DesktopBridge["replaceSavedEnvironmentSecret"]>;
  readonly isCurrent: () => boolean;
  readonly getBearerToken: () => string;
  readonly onRenewed: (bearerToken: string) => void;
}) {
  let expiresAt = Number.NaN;
  let role: AuthSessionState["role"];
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  let pendingWrite: Promise<boolean> | undefined;
  const retirement = new AbortController();
  let retired = false;

  const clearTimer = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  const check = () => {
    if (retired || !input.isCurrent()) {
      clearTimer();
      return;
    }
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) clearTimer();
    if (pending || !(remaining > 0 && remaining <= RENEW_BEFORE_MS)) return;

    const expectedSecret = input.getBearerToken();
    const previousExpiry = expiresAt;
    const expectedRole = role;
    pending = (async () => {
      const renewed = await renewRemoteSavedSession({
        httpBaseUrl: input.record.httpBaseUrl,
        bearerToken: expectedSecret,
        signal: retirement.signal,
      });
      if (retired || !input.isCurrent() || input.getBearerToken() !== expectedSecret) return;
      const newExpiry = expiryMillis(renewed?.expiresAt);
      if (
        renewed?.authenticated !== true ||
        renewed.sessionMethod !== "bearer-session-token" ||
        renewed.role !== expectedRole ||
        typeof renewed.sessionToken !== "string" ||
        renewed.sessionToken.trim().length === 0 ||
        renewed.sessionToken === expectedSecret ||
        !(newExpiry > previousExpiry)
      )
        return;

      pendingWrite = input.replaceSecret({
        environmentId: input.record.environmentId,
        httpBaseUrl: input.record.httpBaseUrl,
        expectedSecret,
        secret: renewed.sessionToken,
      });
      const persisted = await pendingWrite;
      if (!persisted || retired || !input.isCurrent()) return;
      expiresAt = newExpiry;
      input.onRenewed(renewed.sessionToken);
    })()
      .catch((error: unknown) => {
        // An unknown outcome is recoverable with the still-valid old bearer.
        // A rejected bearer must wait for a new user sign-in.
        if (isRemoteEnvironmentAuthHttpError(error) && error.status === 401) clearTimer();
      })
      .finally(() => {
        pending = undefined;
        pendingWrite = undefined;
      });
  };

  return {
    observe: (state: AuthSessionState) => {
      if (retired) return;
      expiresAt =
        state.authenticated && state.renewable === true
          ? expiryMillis(state.expiresAt)
          : Number.NaN;
      role = state.role;
      if (!Number.isFinite(expiresAt) || role === undefined) {
        clearTimer();
        return;
      }
      timer ??= setInterval(check, CHECK_INTERVAL_MS);
      check();
    },
    close: () => {
      retired = true;
      clearTimer();
      retirement.abort();
      return pendingWrite === undefined ? undefined : pending;
    },
  };
}
