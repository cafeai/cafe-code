import * as Option from "effect/Option";
import * as Cookies from "effect/unstable/http/Cookies";
import { describe, expect, it } from "vitest";

import {
  deriveAuthClientMetadata,
  resolveHttpsSessionCookieName,
  resolveSessionCookieName,
} from "./utils.ts";

describe("profile session cookie names", () => {
  it("keeps Production and unprofiled standalone names compatible", () => {
    for (const dataProfile of [undefined, "production"] as const) {
      expect(resolveSessionCookieName({ mode: "web", port: 3773, dataProfile })).toBe("t3_session");
      expect(resolveSessionCookieName({ mode: "desktop", port: 3773, dataProfile })).toBe(
        "t3_session_3773",
      );
      expect(resolveHttpsSessionCookieName({ port: 3774, dataProfile })).toBe(
        "t3_session_https_3774",
      );
    }
  });

  it("separates explicit Debug cookies by actual listener port independent of mode", () => {
    for (const mode of ["web", "desktop"] as const) {
      expect(resolveSessionCookieName({ mode, port: 13773, dataProfile: "debug" })).toBe(
        "t3_debug_session_13773",
      );
      expect(resolveSessionCookieName({ mode, port: 13775, dataProfile: "debug" })).toBe(
        "t3_debug_session_13775",
      );
    }
    expect(resolveHttpsSessionCookieName({ port: 13774, dataProfile: "debug" })).toBe(
      "t3_debug_session_https_13774",
    );
    expect(resolveHttpsSessionCookieName({ port: 13776, dataProfile: "debug" })).toBe(
      "t3_debug_session_https_13776",
    );
  });
});

// Exercise the installed Effect cookie implementation used by HttpServerResponse.
// Its pinned beta predates the field-specific validation in GHSA-chp3-j5qr-2vfr.
describe("session cookie header boundaries", () => {
  it("keeps the HTTPS session flags and encodes delimiters in values", () => {
    const name = resolveHttpsSessionCookieName({ port: 13774, dataProfile: "debug" });
    const cookie = Cookies.makeCookieUnsafe(name, "opaque;value", {
      path: "/",
      sameSite: "lax",
      httpOnly: true,
      secure: true,
    });
    const [pair, ...attributes] = Cookies.serializeCookie(cookie).split("; ");
    expect(pair).toBe(`${name}=opaque%3Bvalue`);
    expect(attributes.toSorted()).toEqual(["HttpOnly", "Path=/", "SameSite=Lax", "Secure"]);
  });

  it("rejects invalid names and attribute separators before storing a cookie", () => {
    expect(Cookies.makeCookie("bad name", "ok")).toMatchObject({
      failure: { reason: { _tag: "InvalidCookieName" } },
    });
    expect(Cookies.toSetCookieHeaders(Cookies.fromSetCookie("bad name=ok"))).toEqual([]);
    expect(Cookies.makeCookie("session", "ok", { domain: "example.test;" })).toMatchObject({
      failure: { reason: { _tag: "InvalidCookieDomain" } },
    });
    expect(Cookies.makeCookie("session", "ok", { path: "/;" })).toMatchObject({
      failure: { reason: { _tag: "InvalidCookiePath" } },
    });
  });

  it("revalidates retained options at serialization time", () => {
    const options = { path: "/" };
    const cookie = Cookies.makeCookieUnsafe("session", "ok", options);
    options.path = "/invalid;";
    expect(() => Cookies.serializeCookie(cookie)).toThrow(Cookies.CookiesError);
  });
});

describe("deriveAuthClientMetadata", () => {
  it("labels Electron user agents as Electron instead of Chrome", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) t3code/0.0.15 Chrome/136.0.7103.93 Electron/36.3.2 Safari/537.36",
        },
        remoteAddress: Option.some("::ffff:127.0.0.1"),
        source: {
          remoteAddress: "::ffff:127.0.0.1",
        },
      } as never,
    });

    expect(metadata).toMatchObject({
      browser: "Electron",
      deviceType: "desktop",
      ipAddress: "127.0.0.1",
      os: "macOS",
    });
  });
});
