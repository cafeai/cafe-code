import type { DesktopBridge } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
    },
    status: 200,
    ...init,
  });
}

type TestWindow = {
  location: URL;
  history: {
    replaceState: (_data: unknown, _unused: string, url: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      replaceState: (_data, _unused, nextUrl) => {
        testWindow.location = new URL(nextUrl, testWindow.location.href);
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "Cafe Code" });

  return testWindow;
}

function sessionResponse(body: unknown, init?: ResponseInit) {
  return jsonResponse(body, init);
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: ["desktop-bootstrap"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstrap: () => ({
        label: "Local environment",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
        bootstrapToken: "desktop-bootstrap-token",
      }),
    } as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:3773/api/auth/session");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:3773/api/auth/bootstrap");
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:3773/api/auth/session");
  });

  it("uses https fetch urls when the primary environment uses wss", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      sessionResponse({
        authenticated: false,
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });

    expect(fetchMock).toHaveBeenCalledWith("https://remote.example.com/api/auth/session", {
      credentials: "include",
    });
  });

  it("uses the current origin as an auth proxy base for local dev environments", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      sessionResponse({
        authenticated: false,
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    installTestBrowser("http://localhost:5735/");

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });

    expect(fetchMock).toHaveBeenCalledWith("http://localhost:5735/api/auth/session", {
      credentials: "include",
    });
  });

  it("uses the vite proxy for desktop-managed loopback auth requests during local dev", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      sessionResponse({
        authenticated: false,
        auth: {
          policy: "desktop-managed-local",
          bootstrapMethods: ["desktop-bootstrap"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://127.0.0.1:5733");

    const testWindow = installTestBrowser("http://127.0.0.1:5733/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstrap: () => ({
        label: "Local environment",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
    } as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "desktop-managed-local",
        bootstrapMethods: ["desktop-bootstrap"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });

    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:5733/api/auth/session", {
      credentials: "include",
    });
  });

  it("returns a requires-auth state instead of throwing when no bootstrap credential exists", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      sessionResponse({
        authenticated: false,
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });
  });

  it("retries transient auth session bootstrap failures after restart", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(gateStatePromise).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it("accepts query-string pairing tokens as a backward-compatible fallback", async () => {
    const testWindow = installTestBrowser("http://localhost/?token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it("allows manual token submission after the initial auth check requires pairing", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    installTestBrowser("http://localhost/");

    const { resolveInitialServerAuthGateState, submitServerAuthCredential } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    });
    await expect(submitServerAuthCredential("retry-token")).resolves.toBeUndefined();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("distinguishes two-factor-required prompts from rejected second-factor codes", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: "Enter an authenticator code or recovery code." },
          { status: 401, headers: { "x-cafe-auth-reason": "two-factor-required" } },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: "Invalid or already used authentication code." },
          { status: 401, headers: { "x-cafe-auth-reason": "two-factor-invalid" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { BootstrapHttpError } = await import("./environments/primary/auth");
    const { submitServerPasswordCredential } = await import("./environments/primary");

    await expect(
      submitServerPasswordCredential({ password: "correct horse battery staple" }),
    ).rejects.toMatchObject({
      _tag: "BootstrapHttpError",
      status: 401,
      reason: "two-factor-required",
      message: "Enter an authenticator code or recovery code.",
    });

    await expect(
      submitServerPasswordCredential({
        password: "correct horse battery staple",
        secondFactor: "000000",
      }),
    ).rejects.toMatchObject({
      _tag: "BootstrapHttpError",
      status: 401,
      reason: "two-factor-invalid",
      message: "Check your authenticator code or use an unused recovery code.",
    });
    expect(BootstrapHttpError).toBeDefined();
  });

  it("waits for the authenticated session to become observable after silent desktop bootstrap", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: ["desktop-bootstrap"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: ["desktop-bootstrap"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      )
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: ["desktop-bootstrap"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstrap: () => ({
        label: "Local environment",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
        bootstrapToken: "desktop-bootstrap-token",
      }),
    } as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gateStatePromise = resolveInitialServerAuthGateState();
    await vi.advanceTimersByTimeAsync(100);

    await expect(gateStatePromise).resolves.toEqual({
      status: "authenticated",
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:3773/api/auth/session");
    expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost:3773/api/auth/session");
  });

  it("memoizes the authenticated gate state after the first successful read", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("invalidates memoized auth gate state when fetchSessionState confirms auth loss and allows re-pairing without reload", async () => {
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Initial authenticated gate resolution
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "client",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      // 2. Subsequent fetchSessionState observes revocation/expiry
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      )
      // 3. Re-checking auth gate now queries the server and reports requires-auth
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      )
      // 4. Fresh pairing credential exchange
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-05-05T00:00:00.000Z",
        }),
      )
      // 5. Auth gate confirms the fresh session after re-pairing
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "client",
          expiresAt: "2026-05-05T00:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const {
      fetchSessionState,
      getPrimarySessionRole,
      resolveInitialServerAuthGateState,
      submitServerAuthCredential,
    } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(getPrimarySessionRole()).toBe("client");

    const revokedSession = await fetchSessionState();
    expect(revokedSession.authenticated).toBe(false);
    expect(getPrimarySessionRole()).toBeNull();

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: authConfig,
    });

    await expect(submitServerAuthCredential("fresh-pairing-token")).resolves.toBeUndefined();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("invalidates memoized auth gate state on HTTP 401 from authenticated primary endpoints but not on HTTP 403 or 500", async () => {
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Initial authenticated gate resolution
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "client",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      // 2. 403 Forbidden (client lacks owner role — still authenticated!)
      .mockResolvedValueOnce(new Response("Owner role required.", { status: 403 }))
      // 3. 500 server error on fetchSessionState (not confirmed auth loss!)
      .mockResolvedValueOnce(new Response("Internal error", { status: 500 }))
      // 4. 401 Unauthorized on authenticated endpoint (confirmed auth loss!)
      .mockResolvedValueOnce(new Response("Session revoked.", { status: 401 }))
      // 5. Re-checking auth gate now queries the server and sees requires-auth
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchSessionState, listServerClientSessions, resolveInitialServerAuthGateState } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    await expect(listServerClientSessions()).rejects.toThrow("Owner role required.");
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    await expect(fetchSessionState()).rejects.toThrow("500");
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    await expect(listServerClientSessions()).rejects.toThrow("Session revoked.");
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: authConfig,
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("keeps memoized authenticated gate state when offline or experiencing transient network failures", async () => {
    vi.useFakeTimers();
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "owner",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      .mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    const { fetchSessionState, getPrimarySessionRole, resolveInitialServerAuthGateState } =
      await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });

    const offlineRead = fetchSessionState();
    const handledRejection = offlineRead.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await handledRejection).toBeInstanceOf(TypeError);

    // Offline errors must not clear confirmed authenticated gate state or role.
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(getPrimarySessionRole()).toBe("owner");
  });

  it("fences stale in-flight bootstrap resolution against concurrent confirmed auth loss", async () => {
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    let resolveInitialFetch!: (response: Response) => void;
    const initialFetchPromise = new Promise<Response>((resolve) => {
      resolveInitialFetch = resolve;
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Slow initial bootstrap /api/auth/session
      .mockReturnValueOnce(initialFetchPromise)
      // 2. Newer fetchSessionState confirms auth loss while #1 is still in flight
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      )
      // 3. Subsequent gate check must re-fetch and see requires-auth
      .mockImplementation(async () => sessionResponse({ authenticated: false, auth: authConfig }));
    vi.stubGlobal("fetch", fetchMock);

    const { fetchSessionState, resolveInitialServerAuthGateState } =
      await import("./environments/primary");

    const staleBootstrap = resolveInitialServerAuthGateState();
    await expect(fetchSessionState()).resolves.toMatchObject({ authenticated: false });

    resolveInitialFetch(
      sessionResponse({
        authenticated: true,
        auth: authConfig,
        sessionMethod: "browser-session-cookie",
        role: "owner",
        expiresAt: "2026-04-05T00:00:00.000Z",
      }),
    );
    await expect(staleBootstrap).resolves.toEqual({ status: "requires-auth", auth: authConfig });

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: authConfig,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("fences stale in-flight unauthenticated fetchSessionState against a fresh sign-in", async () => {
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token", "admin-password"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    let resolveStaleSession!: (response: Response) => void;
    const staleSessionPromise = new Promise<Response>((resolve) => {
      resolveStaleSession = resolve;
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Slow pre-signin fetchSessionState that will return authenticated: false late
      .mockReturnValueOnce(staleSessionPromise)
      // 2. Fresh password sign-in POST /api/auth/bootstrap/password
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2026-05-05T00:00:00.000Z",
        }),
      )
      // 3. waitForAuthenticatedSessionAfterBootstrap confirms authenticated
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "owner",
          expiresAt: "2026-05-05T00:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const {
      fetchSessionState,
      getPrimarySessionRole,
      resolveInitialServerAuthGateState,
      submitServerPasswordCredential,
    } = await import("./environments/primary");

    const staleRead = fetchSessionState();
    await submitServerPasswordCredential({ password: "correct horse battery staple" });

    // Now the stale pre-signin unauthenticated read arrives late.
    resolveStaleSession(
      sessionResponse({
        authenticated: false,
        auth: authConfig,
      }),
    );
    await staleRead;

    // Must not clear the fresh authenticated gate state or role.
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(getPrimarySessionRole()).toBe("owner");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not redirect away from pairing when a late failed read follows confirmed revocation", async () => {
    const auth = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<Response>((_, reject) => {
      rejectRead = reject;
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(sessionResponse({ authenticated: true, role: "client", auth }))
        .mockReturnValueOnce(pending)
        .mockImplementation(async () => sessionResponse({ authenticated: false, auth })),
    );
    const {
      resolveInitialServerAuthGateState,
      fetchSessionState,
      revalidateServerAuthGateForPairing,
    } = await import("./environments/primary");
    await resolveInitialServerAuthGateState();
    const pairing = revalidateServerAuthGateForPairing();
    await fetchSessionState();
    rejectRead(new TypeError("offline"));
    await expect(pairing).resolves.toEqual({ status: "requires-auth", auth });
  });

  it("revalidates cached auth on /pair for revoked sessions while preserving valid and offline sessions", async () => {
    const authConfig = {
      policy: "remote-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Initial authenticated gate resolution
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "client",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      // 2. Valid session visiting /pair remains authenticated
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: true,
          auth: authConfig,
          sessionMethod: "browser-session-cookie",
          role: "client",
          expiresAt: "2026-04-05T00:00:00.000Z",
        }),
      )
      // 3. Offline visit to /pair keeps cached authenticated state without retrying
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      // 4. Revoked session visiting /pair invalidates stale cache and returns requires-auth
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      )
      // 5. Subsequent gate check also sees requires-auth instead of stale authenticated cache
      .mockResolvedValueOnce(
        sessionResponse({
          authenticated: false,
          auth: authConfig,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const {
      getPrimarySessionRole,
      resolveInitialServerAuthGateState,
      revalidateServerAuthGateForPairing,
    } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(revalidateServerAuthGateForPairing()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(revalidateServerAuthGateForPairing()).resolves.toEqual({
      status: "authenticated",
    });
    expect(getPrimarySessionRole()).toBe("client");

    await expect(revalidateServerAuthGateForPairing()).resolves.toEqual({
      status: "requires-auth",
      auth: authConfig,
    });
    expect(getPrimarySessionRole()).toBeNull();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: authConfig,
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
