import type { EnvironmentId } from "@cafecode/contracts";
import type { UiLocale } from "@cafecode/shared/i18n";

import { getPrimaryKnownEnvironment } from "../environments/primary";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { fetchAppResource } from "../environments/relay/active";
import {
  readSavedEnvironmentBearerToken,
  resolveEnvironmentHttpUrl,
} from "../environments/runtime/catalog";

const REGISTER_PATH = "/api/notifications/native-push/register";
const UNREGISTER_PATH = "/api/notifications/native-push/unregister";
const NATIVE_PUSH_REQUEST_TIMEOUT_MS = 15_000;

export interface AndroidNativePushSyncInput {
  readonly environmentId: EnvironmentId;
  readonly token: string;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnUserInput: boolean;
  readonly uiLocale: UiLocale;
  readonly signal?: AbortSignal;
}

async function sendNativePushRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly pathname: string;
  readonly payload: unknown;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const isPrimary = getPrimaryKnownEnvironment()?.environmentId === input.environmentId;
  const bearer = isPrimary ? null : await readSavedEnvironmentBearerToken(input.environmentId);
  if (!isPrimary && !bearer) {
    return false;
  }

  let url: string;
  try {
    url = isPrimary
      ? resolvePrimaryEnvironmentHttpUrl(input.pathname)
      : resolveEnvironmentHttpUrl({
          environmentId: input.environmentId,
          pathname: input.pathname,
        });
  } catch {
    return false;
  }

  const headers = new Headers({
    "content-type": "application/json",
  });
  if (bearer) {
    headers.set("authorization", `Bearer ${bearer}`);
  }

  const timeoutSignal = AbortSignal.timeout(NATIVE_PUSH_REQUEST_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetchAppResource(url, {
      method: "POST",
      headers,
      body: JSON.stringify(input.payload),
      credentials: isPrimary ? "include" : "omit",
      redirect: "error",
      signal,
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function syncAndroidNativePushSubscription(
  input: AndroidNativePushSyncInput,
): Promise<boolean> {
  const token = input.token.trim();
  if (token.length === 0) {
    return false;
  }

  if (input.notifyOnCompletion || input.notifyOnUserInput) {
    return sendNativePushRequest({
      environmentId: input.environmentId,
      pathname: REGISTER_PATH,
      payload: {
        platform: "fcm",
        token,
        notifyOnCompletion: input.notifyOnCompletion,
        notifyOnUserInput: input.notifyOnUserInput,
        uiLocale: input.uiLocale,
      },
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  return unregisterAndroidNativePushToken({
    environmentId: input.environmentId,
    token,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function unregisterAndroidNativePushToken(input: {
  readonly environmentId: EnvironmentId;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const token = input.token.trim();
  if (token.length === 0) {
    return false;
  }

  return sendNativePushRequest({
    environmentId: input.environmentId,
    pathname: UNREGISTER_PATH,
    payload: { token },
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export function buildAndroidNativePushSyncKey(input: {
  readonly environmentId: EnvironmentId;
  readonly token: string;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnUserInput: boolean;
  readonly uiLocale: UiLocale;
}): string {
  return `${input.environmentId}|${input.token}|${input.notifyOnCompletion ? "1" : "0"}|${input.notifyOnUserInput ? "1" : "0"}|${input.uiLocale}`;
}
