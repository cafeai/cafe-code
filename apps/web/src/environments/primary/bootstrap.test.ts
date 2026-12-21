import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvironmentId } from "@cafecode/contracts";

import {
  BootstrapHttpError,
  getServerSecondFactorChallengeReason,
  isServerSecondFactorChallenge,
} from "./auth";
import {
  getPrimaryKnownEnvironment,
  resolveInitialPrimaryEnvironmentDescriptor,
  resolvePrimaryEnvironmentHttpUrl,
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from ".";
import { readPrimaryEnvironmentTarget } from "./target";
import { waitForDictationEnvironmentReady } from "../../globalDictation/waitForEnvironment";

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
    },
    status: 200,
    ...init,
  });
}

const BASE_ENVIRONMENT = {
  environmentId: "environment-local",
  label: "Local environment",
  platform: {
    os: "darwin",
    arch: "arm64",
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};

function installTestBrowser(url: string) {
  vi.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: vi.fn(),
    },
  });
}

describe("environmentBootstrap", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    resetPrimaryEnvironmentDescriptorForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("attaches the bootstrapped environment descriptor to the primary environment", () => {
    vi.stubGlobal("window", {
      location: {
        origin: "http://localhost:3773",
      },
      desktopBridge: undefined,
    });
    writePrimaryEnvironmentDescriptor({
      environmentId: EnvironmentId.make("environment-local"),
      label: "Bootstrapped environment",
      platform: {
        os: "darwin",
        arch: "arm64",
      },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
      },
    });

    expect(getPrimaryKnownEnvironment()).toEqual({
      id: "environment-local",
      label: "Bootstrapped environment",
      source: "window-origin",
      environmentId: "environment-local",
      target: {
        httpBaseUrl: "http://localhost:3773/",
        wsBaseUrl: "ws://localhost:3773/",
      },
    });
  });

  it("reuses an in-flight descriptor bootstrap request", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);

    await Promise.all([
      resolveInitialPrimaryEnvironmentDescriptor(),
      resolveInitialPrimaryEnvironmentDescriptor(),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("http://localhost/.well-known/cafe-code/environment");
  });

  it("uses https descriptor urls when the primary environment uses wss", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://remote.example.com/.well-known/cafe-code/environment",
    );
  });

  it("derives the websocket url when only VITE_HTTP_URL is configured", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://remote.example.com/.well-known/cafe-code/environment",
    );
    expect(getPrimaryKnownEnvironment()?.target).toEqual({
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives the http url when only VITE_WS_URL is configured", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://remote.example.com/.well-known/cafe-code/environment",
    );
    expect(getPrimaryKnownEnvironment()?.target).toEqual({
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("uses the current origin as the descriptor base for local dev environments", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    installTestBrowser("http://localhost:5735/");

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:5735/.well-known/cafe-code/environment",
    );
  });

  it("uses the vite proxy for desktop-managed loopback descriptor requests during local dev", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:5733");
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:5733/"),
      history: {
        replaceState: vi.fn(),
      },
      desktopBridge: {
        getLocalEnvironmentBootstrap: () => ({
          label: "Local environment",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
          bootstrapToken: "desktop-bootstrap-token",
        }),
      },
    });

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:5733/.well-known/cafe-code/environment",
    );
    expect(getPrimaryKnownEnvironment()?.target).toEqual({
      httpBaseUrl: "http://127.0.0.1:3773/",
      wsBaseUrl: "ws://127.0.0.1:5733/",
    });
  });

  it("rewrites configured loopback dev wsBaseUrl to the Vite dev server origin", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(BASE_ENVIRONMENT));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://localhost:5733");
    vi.stubEnv("VITE_HTTP_URL", "http://localhost:13773");
    vi.stubEnv("VITE_WS_URL", "ws://localhost:13773");
    installTestBrowser("http://localhost:5733/");

    await expect(resolveInitialPrimaryEnvironmentDescriptor()).resolves.toEqual(BASE_ENVIRONMENT);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:5733/.well-known/cafe-code/environment",
    );
    expect(getPrimaryKnownEnvironment()?.target).toEqual({
      httpBaseUrl: "http://localhost:13773/",
      wsBaseUrl: "ws://localhost:5733/",
    });
  });

  it("immediately reflects a changed desktop bootstrap endpoint on the same bridge function", () => {
    let currentBootstrap = {
      label: "Local environment",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    };
    const getLocalEnvironmentBootstrap = () => currentBootstrap;
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:3773/"),
      history: { replaceState: vi.fn() },
      desktopBridge: {
        getLocalEnvironmentBootstrap,
      },
    });

    expect(readPrimaryEnvironmentTarget()).toEqual({
      source: "desktop-managed",
      target: {
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
      },
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/observability/v1/traces")).toBe(
      "http://127.0.0.1:3773/api/observability/v1/traces",
    );

    currentBootstrap = {
      label: "Local environment",
      httpBaseUrl: "https://127.0.0.1:3775",
      wsBaseUrl: "wss://127.0.0.1:3775",
    };

    expect(readPrimaryEnvironmentTarget()).toEqual({
      source: "desktop-managed",
      target: {
        httpBaseUrl: "https://127.0.0.1:3775/",
        wsBaseUrl: "wss://127.0.0.1:3775/",
      },
    });
    expect(resolvePrimaryEnvironmentHttpUrl("/api/observability/v1/traces")).toBe(
      "https://127.0.0.1:3775/api/observability/v1/traces",
    );
  });
});

describe("server second-factor challenge classification", () => {
  it.each([
    [401, "two-factor-required", true],
    [401, "two-factor-invalid", true],
    [429, "two-factor-locked", true],
    [403, "two-factor-required", false],
    [500, "two-factor-required", false],
    [401, undefined, false],
  ] as const)(
    "qualifies only an explicit second-factor response (%s, %s)",
    (status, reason, expected) => {
      const error = new BootstrapHttpError({ status, reason, message: "synthetic" });
      expect(isServerSecondFactorChallenge(error)).toBe(expected);
      expect(getServerSecondFactorChallengeReason(error)).toBe(expected ? reason : null);
    },
  );

  it("does not infer a challenge from error prose or an unowned object", () => {
    const proseError = new Error("Enter an authenticator code or recovery code.");
    expect(isServerSecondFactorChallenge(proseError)).toBe(false);
    expect(getServerSecondFactorChallengeReason(proseError)).toBeNull();
    const plainObject = {
      _tag: "BootstrapHttpError",
      status: 401,
      reason: "two-factor-required",
    };
    expect(isServerSecondFactorChallenge(plainObject)).toBe(false);
    expect(getServerSecondFactorChallengeReason(plainObject)).toBeNull();
  });
});

describe("waitForDictationEnvironmentReady", () => {
  it("lets a ready environment proceed", async () => {
    await expect(
      waitForDictationEnvironmentReady(new AbortController().signal, 10, async () => undefined),
    ).resolves.toBeUndefined();
  });

  it("bounds a hung bootstrap before microphone startup", async () => {
    vi.useFakeTimers();
    const pending = waitForDictationEnvironmentReady(
      new AbortController().signal,
      100,
      () => new Promise(() => undefined),
    );
    const rejection = expect(pending).rejects.toThrow("dictation_startup_timeout");
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
  });

  it("releases the wait immediately on cancellation", async () => {
    const controller = new AbortController();
    const pending = waitForDictationEnvironmentReady(
      controller.signal,
      10_000,
      () => new Promise(() => undefined),
    );
    const rejection = expect(pending).rejects.toThrow("dictation_startup_cancelled");
    controller.abort();
    await rejection;
  });
});
