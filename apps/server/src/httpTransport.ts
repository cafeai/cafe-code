// @effect-diagnostics nodeBuiltinImport:off
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import * as Option from "effect/Option";
import type { HttpServerRequest } from "effect/unstable/http";

const authorizationHeader = "x-cafe-code-proxy-authorization";
const clientHeader = "x-cafe-code-proxy-client";
const hostHeader = "x-cafe-code-proxy-host";
const normalize = (address: string) => address.replace(/^::ffff:/u, "").replace(/^\[|\]$/gu, "");
export const isLocalPeer = (address: string) => {
  const value = normalize(address);
  return value === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(value);
};

function sanitizeSingleLineHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/[\r\n]/u.test(trimmed) ? trimmed : undefined;
}

/** Private, process-local capability. Never serialize it to settings, URLs or logs. */
export function makeHttpsProxyAuthority() {
  const capability = randomBytes(32).toString("hex");
  const peers = new Set<string>();
  return {
    admitPeer(address: string) {
      const value = normalize(address);
      if (isIP(value)) peers.add(value);
    },
    headers(
      headers: Readonly<Record<string, string | string[] | undefined>>,
      client: string,
    ): Record<string, string | string[] | undefined> {
      const incomingHost = sanitizeSingleLineHeaderValue(headers.host);
      const clean = Object.fromEntries(
        Object.entries(headers).filter(
          ([name]) =>
            !name.toLowerCase().startsWith("x-forwarded-") &&
            !name.toLowerCase().startsWith("x-cafe-code-proxy-") &&
            name.toLowerCase() !== "forwarded" &&
            name.toLowerCase() !== "x-cafe-code-https-proxy",
        ),
      );
      return {
        ...clean,
        "x-forwarded-proto": "https",
        "x-cafe-code-https-proxy": "1",
        [authorizationHeader]: capability,
        [clientHeader]: client,
        ...(incomingHost !== undefined ? { [hostHeader]: incomingHost } : {}),
      };
    },
    isAuthenticated(request: {
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly remoteAddress: Option.Option<string>;
    }) {
      const supplied = request.headers[authorizationHeader];
      if (!supplied || !/^[a-f0-9]{64}$/u.test(supplied)) return false;
      const peer = Option.getOrElse(request.remoteAddress, () => "");
      return (
        (isLocalPeer(peer) || peers.has(normalize(peer))) &&
        timingSafeEqual(Buffer.from(supplied), Buffer.from(capability))
      );
    },
  };
}

export const httpsProxyAuthority = makeHttpsProxyAuthority();
export const isHttpsProxyRequest = httpsProxyAuthority.isAuthenticated;
export function trustedClientAddress(
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  const forwarded = request.headers[clientHeader];
  return isHttpsProxyRequest(request) && forwarded && isIP(normalize(forwarded))
    ? normalize(forwarded)
    : Option.getOrUndefined(request.remoteAddress);
}

export function trustedProxyHost(request: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly remoteAddress: Option.Option<string>;
}): string | undefined {
  if (!isHttpsProxyRequest(request)) return undefined;
  return sanitizeSingleLineHeaderValue(request.headers[hostHeader]);
}
