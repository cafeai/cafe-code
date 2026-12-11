import { EnvironmentId } from "@cafecode/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  primaryEnvId: "env-primary" as string | null,
  bearerByEnv: new Map<string, string>(),
  fetchAppResource: vi.fn<typeof fetch>(),
}));

vi.mock("../environments/primary", () => ({
  getPrimaryKnownEnvironment: () =>
    mocks.primaryEnvId ? { environmentId: EnvironmentId.make(mocks.primaryEnvId) } : null,
}));

vi.mock("../environments/primary/target", () => ({
  resolvePrimaryEnvironmentHttpUrl: (pathname: string) =>
    `https://primary.cafecode-relay.invalid${pathname}`,
}));

vi.mock("../environments/runtime/catalog", () => ({
  readSavedEnvironmentBearerToken: async (environmentId: EnvironmentId) =>
    mocks.bearerByEnv.get(environmentId) ?? null,
  resolveEnvironmentHttpUrl: (input: {
    readonly environmentId: EnvironmentId;
    readonly pathname: string;
  }) => `https://${input.environmentId}.remote.example${input.pathname}`,
}));

vi.mock("../environments/relay/active", () => ({
  fetchAppResource: (...args: Parameters<typeof fetch>) => mocks.fetchAppResource(...args),
}));

import {
  syncAndroidNativePushSubscription,
  unregisterAndroidNativePushToken,
} from "./androidNativePush";

describe("androidNativePush", () => {
  beforeEach(() => {
    mocks.primaryEnvId = "env-primary";
    mocks.bearerByEnv.clear();
    mocks.fetchAppResource.mockReset();
    mocks.fetchAppResource.mockResolvedValue(new Response(null, { status: 204 }));
  });

  it("registers an FCM token against the primary environment with include credentials", async () => {
    const ok = await syncAndroidNativePushSubscription({
      environmentId: EnvironmentId.make("env-primary"),
      token: "fcm-token-primary",
      notifyOnCompletion: true,
      notifyOnUserInput: false,
      uiLocale: "ja",
    });

    expect(ok).toBe(true);
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchAppResource.mock.calls[0]!;
    expect(url).toBe(
      "https://primary.cafecode-relay.invalid/api/notifications/native-push/register",
    );
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(JSON.parse(String(init?.body))).toEqual({
      platform: "fcm",
      token: "fcm-token-primary",
      notifyOnCompletion: true,
      notifyOnUserInput: false,
      uiLocale: "ja",
    });
  });

  it("registers an FCM token against a saved remote environment using its bearer token", async () => {
    mocks.bearerByEnv.set("env-remote", "secret-remote-bearer");

    const ok = await syncAndroidNativePushSubscription({
      environmentId: EnvironmentId.make("env-remote"),
      token: "fcm-token-remote",
      notifyOnCompletion: false,
      notifyOnUserInput: true,
      uiLocale: "en",
    });

    expect(ok).toBe(true);
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchAppResource.mock.calls[0]!;
    expect(url).toBe("https://env-remote.remote.example/api/notifications/native-push/register");
    expect(init?.credentials).toBe("omit");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-remote-bearer");
    expect(JSON.parse(String(init?.body))).toEqual({
      platform: "fcm",
      token: "fcm-token-remote",
      notifyOnCompletion: false,
      notifyOnUserInput: true,
      uiLocale: "en",
    });
  });

  it("unregisters when both notification preferences are turned off", async () => {
    const ok = await syncAndroidNativePushSubscription({
      environmentId: EnvironmentId.make("env-primary"),
      token: "fcm-token-off",
      notifyOnCompletion: false,
      notifyOnUserInput: false,
      uiLocale: "en",
    });

    expect(ok).toBe(true);
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchAppResource.mock.calls[0]!;
    expect(url).toBe(
      "https://primary.cafecode-relay.invalid/api/notifications/native-push/unregister",
    );
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ token: "fcm-token-off" });
  });

  it("fails closed without sending a request when a saved remote environment has no bearer token", async () => {
    const ok = await unregisterAndroidNativePushToken({
      environmentId: EnvironmentId.make("env-missing-bearer"),
      token: "fcm-token-stale",
    });

    expect(ok).toBe(false);
    expect(mocks.fetchAppResource).not.toHaveBeenCalled();
  });
});
