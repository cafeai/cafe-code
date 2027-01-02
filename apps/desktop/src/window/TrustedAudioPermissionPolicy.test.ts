import { assert, describe, it } from "@effect/vitest";
import type * as Electron from "electron";
import { vi } from "vitest";

import { trustAudioWebContents, untrustAudioWebContents } from "./TrustedAudioPermissionPolicy.ts";

function makeSession() {
  const setPermissionCheckHandler = vi.fn();
  const setPermissionRequestHandler = vi.fn();
  const session = {
    setPermissionCheckHandler,
    setPermissionRequestHandler,
  } as unknown as Electron.Session;
  return { session, setPermissionCheckHandler, setPermissionRequestHandler };
}

function makeWebContents(session: Electron.Session) {
  let onDestroyed: (() => void) | undefined;
  const webContents = {
    session,
    isDestroyed: vi.fn(() => false),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === "destroyed") onDestroyed = listener;
    }),
  } as unknown as Electron.WebContents;
  return { webContents, destroy: () => onDestroyed?.() };
}

describe("TrustedAudioPermissionPolicy", () => {
  it("keeps the main composer and global panel trusted in their shared Electron session", () => {
    const { session, setPermissionCheckHandler, setPermissionRequestHandler } = makeSession();
    const main = makeWebContents(session);
    const panel = makeWebContents(session);
    const untrusted = makeWebContents(session);
    const origin = new URL("http://127.0.0.1:3773/");

    trustAudioWebContents(main.webContents, origin);
    trustAudioWebContents(
      panel.webContents,
      new URL("http://127.0.0.1:3773/?cafeDictationOverlay=1"),
    );

    // Electron permission callbacks live on Session. Registering the panel
    // must not overwrite the handler that already serves the composer.
    assert.equal(setPermissionCheckHandler.mock.calls.length, 1);
    assert.equal(setPermissionRequestHandler.mock.calls.length, 1);
    const check = setPermissionCheckHandler.mock.calls[0]?.[0] as NonNullable<
      Parameters<Electron.Session["setPermissionCheckHandler"]>[0]
    >;
    const request = setPermissionRequestHandler.mock.calls[0]?.[0] as NonNullable<
      Parameters<Electron.Session["setPermissionRequestHandler"]>[0]
    >;
    const details = {
      isMainFrame: true,
      mediaType: "audio",
      securityOrigin: origin.origin,
      requestingUrl: `${origin.origin}/`,
    } satisfies Electron.PermissionCheckHandlerHandlerDetails;

    assert.isTrue(check(main.webContents, "media", origin.origin, details));
    assert.isTrue(check(panel.webContents, "media", origin.origin, details));
    assert.isFalse(check(untrusted.webContents, "media", origin.origin, details));
    assert.isFalse(
      check(panel.webContents, "media", origin.origin, { ...details, mediaType: "video" }),
    );
    assert.isFalse(
      check(panel.webContents, "media", origin.origin, { ...details, isMainFrame: false }),
    );
    assert.isFalse(check(panel.webContents, "media", "https://other.example", details));

    const result = vi.fn();
    request(panel.webContents, "media", result, {
      isMainFrame: true,
      requestingUrl: `${origin.origin}/`,
      securityOrigin: origin.origin,
      mediaTypes: ["audio"],
    });
    assert.deepEqual(result.mock.calls, [[true]]);

    // Screen capture can carry audio without video. A microphone grant
    // must not authorize system audio, even for the exact trusted panel.
    assert.isFalse(check(panel.webContents, "display-capture", origin.origin, details));
    result.mockClear();
    request(panel.webContents, "display-capture", result, {
      isMainFrame: true,
      requestingUrl: `${origin.origin}/`,
      securityOrigin: origin.origin,
      mediaTypes: ["audio"],
    });
    assert.deepEqual(result.mock.calls, [[false]]);

    result.mockClear();
    request(panel.webContents, "media", result, {
      isMainFrame: true,
      requestingUrl: `${origin.origin}/`,
      securityOrigin: origin.origin,
      mediaTypes: ["audio", "video"],
    });
    assert.deepEqual(result.mock.calls, [[false]]);

    untrustAudioWebContents(panel.webContents);
    assert.isFalse(check(panel.webContents, "media", origin.origin, details));
    assert.isTrue(check(main.webContents, "media", origin.origin, details));
    main.destroy();
    assert.isFalse(check(main.webContents, "media", origin.origin, details));
  });

  it("allows fullscreen only for the registered window's own top-level page", () => {
    const { session, setPermissionCheckHandler, setPermissionRequestHandler } = makeSession();
    const main = makeWebContents(session);
    const panel = makeWebContents(session);
    const untrusted = makeWebContents(session);
    const origin = "http://127.0.0.1:3773";
    trustAudioWebContents(main.webContents, new URL(origin), { fullscreen: true });
    trustAudioWebContents(panel.webContents, new URL(`${origin}/?cafeDictationOverlay=1`));

    const check = setPermissionCheckHandler.mock.calls[0]?.[0] as NonNullable<
      Parameters<Electron.Session["setPermissionCheckHandler"]>[0]
    >;
    const request = setPermissionRequestHandler.mock.calls[0]?.[0] as NonNullable<
      Parameters<Electron.Session["setPermissionRequestHandler"]>[0]
    >;
    const decide = (
      webContents: Electron.WebContents,
      permission: Parameters<typeof request>[1] = "fullscreen",
      details = { isMainFrame: true, requestingUrl: `${origin}/thread` },
    ) => {
      const result = vi.fn();
      request(webContents, permission, result, details);
      assert.equal(result.mock.calls.length, 1);
      return result.mock.calls[0]?.[0] as boolean;
    };

    assert.isTrue(decide(main.webContents));
    assert.isTrue(check(main.webContents, "fullscreen", origin, { isMainFrame: true }));
    // The dictation panel shares this session but never asked for fullscreen.
    assert.isFalse(decide(panel.webContents));
    assert.isFalse(decide(untrusted.webContents));
    assert.isFalse(
      decide(main.webContents, "fullscreen", { isMainFrame: false, requestingUrl: `${origin}/` }),
    );
    assert.isFalse(
      decide(main.webContents, "fullscreen", {
        isMainFrame: true,
        requestingUrl: "https://other.example/",
      }),
    );
    assert.isFalse(decide(main.webContents, "geolocation"));
    assert.isFalse(check(main.webContents, "notifications", origin, { isMainFrame: true }));
    main.destroy();
    assert.isFalse(decide(main.webContents));
  });
});
