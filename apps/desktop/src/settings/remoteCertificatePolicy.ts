import {
  CAFE_HTTPS_CA_SUBJECT,
  CAFE_HTTPS_SERVER_SUBJECT,
} from "@cafecode/shared/environmentEndpoint";
import * as DateTime from "effect/DateTime";
import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import * as tls from "node:tls";

export const MAX_REMOTE_CERTIFICATE_PINS = 128;
export const MAX_REMOTE_CERTIFICATE_REGISTRY_BYTES = 600 * 1024;
const MAX_AUTHORITY_PEM_BYTES = 2_048;
const SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1";

export interface RemoteCertificatePin {
  readonly fingerprint256: string;
  readonly authorityCertificate?: string;
}

export function remoteCertificateOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || value.length > 2_048) return null;
    if (url.protocol === "wss:") url.protocol = "https:";
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function isCurrent(certificate: X509Certificate, now: number): boolean {
  return certificate.validFromDate.getTime() <= now && now < certificate.validToDate.getTime();
}

function isIssuedBy(certificate: X509Certificate, authority: X509Certificate): boolean {
  return certificate.checkIssued(authority) && certificate.verify(authority.publicKey);
}

function matchesAddress(
  certificate: X509Certificate,
  origin: string,
  allowSubject = false,
): boolean {
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  return Boolean(
    isIP(hostname)
      ? certificate.checkIP(hostname)
      : certificate.checkHost(hostname, {
          subject: allowSubject ? "default" : "never",
          partialWildcards: false,
          multiLabelWildcards: false,
        }),
  );
}

export function eligibleRemoteCertificate(
  certificate: X509Certificate,
  origin: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  return (
    isCurrent(certificate, now) &&
    certificate.subject === certificate.issuer &&
    certificate.verify(certificate.publicKey) &&
    matchesAddress(certificate, origin, true)
  );
}

function isCafeAuthority(certificate: X509Certificate): boolean {
  return (
    certificate.ca &&
    certificate.subject === CAFE_HTTPS_CA_SUBJECT &&
    Buffer.byteLength(certificate.toString()) <= MAX_AUTHORITY_PEM_BYTES
  );
}

function validAuthorityLeaf(
  certificate: X509Certificate,
  authority: X509Certificate,
  origin: string,
  now: number,
): boolean {
  return (
    !certificate.ca &&
    certificate.subject === CAFE_HTTPS_SERVER_SUBJECT &&
    certificate.keyUsage?.includes(SERVER_AUTH_OID) === true &&
    isCurrent(certificate, now) &&
    isCurrent(authority, now) &&
    matchesAddress(certificate, origin) &&
    isIssuedBy(certificate, authority)
  );
}

function authorityFingerprint(authority: X509Certificate): string {
  return createHash("sha256")
    .update(authority.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex")
    .toUpperCase()
    .replace(/..(?=.)/g, "$&:");
}

function acceptsCertificate(
  pin: RemoteCertificatePin,
  origin: string,
  certificate: X509Certificate,
  now: number,
): boolean {
  if (pin.authorityCertificate !== undefined) {
    return validAuthorityLeaf(
      certificate,
      new X509Certificate(pin.authorityCertificate),
      origin,
      now,
    );
  }
  return (
    certificate.fingerprint256 === pin.fingerprint256 &&
    eligibleRemoteCertificate(certificate, origin, now)
  );
}

export function acceptsPinnedRemoteCertificate(
  pins: ReadonlyMap<string, RemoteCertificatePin>,
  url: string,
  error: string,
  certificatePem: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  // Only an unrecognized authority is overridable. Name, expiry and other
  // Chromium failures retain their normal rejection behavior.
  if (error !== "net::ERR_CERT_AUTHORITY_INVALID") return false;
  const origin = remoteCertificateOrigin(url);
  const pin = origin && pins.get(origin);
  if (!origin || !pin) return false;
  try {
    return acceptsCertificate(pin, origin, new X509Certificate(certificatePem), now);
  } catch {
    return false;
  }
}

export function decodeRemoteCertificatePins(raw: string): Map<string, RemoteCertificatePin> {
  const pins = new Map<string, RemoteCertificatePin>();
  if (Buffer.byteLength(raw) > MAX_REMOTE_CERTIFICATE_REGISTRY_BYTES) return pins;
  try {
    const document = JSON.parse(raw) as { version?: unknown; records?: unknown };
    if (
      document.version !== 1 ||
      !Array.isArray(document.records) ||
      document.records.length > MAX_REMOTE_CERTIFICATE_PINS
    )
      return pins;
    for (const record of document.records) {
      if (
        typeof record !== "object" ||
        record === null ||
        typeof record.origin !== "string" ||
        remoteCertificateOrigin(record.origin) !== record.origin ||
        typeof record.fingerprint256 !== "string" ||
        !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(record.fingerprint256)
      )
        continue;
      const { origin, fingerprint256, authorityCertificate } = record;
      if (authorityCertificate === undefined) {
        pins.set(origin, { fingerprint256 });
      } else if (
        typeof authorityCertificate === "string" &&
        Buffer.byteLength(authorityCertificate) <= MAX_AUTHORITY_PEM_BYTES
      ) {
        try {
          const authority = new X509Certificate(authorityCertificate);
          if (isCafeAuthority(authority) && authorityFingerprint(authority) === fingerprint256) {
            pins.set(origin, { fingerprint256, authorityCertificate: authority.toString() });
          }
        } catch {
          // A corrupt record does not invalidate other saved origins.
        }
      }
    }
  } catch {
    // Corrupt storage never grants trust.
  }
  return pins;
}

type UntrustedCertificateProbe =
  | { readonly status: "self-signed"; readonly certificate: X509Certificate }
  | {
      readonly status: "authority";
      readonly certificate: X509Certificate;
      readonly authority: X509Certificate;
      readonly legacy?: X509Certificate;
    };

export type RemoteCertificateProbe =
  | { readonly status: "unchanged" | "invalid-certificate" | "unreachable" }
  | UntrustedCertificateProbe;

export function describeRemoteCertificate(probe: UntrustedCertificateProbe): RemoteCertificatePin {
  return probe.status === "authority"
    ? {
        fingerprint256: authorityFingerprint(probe.authority),
        authorityCertificate: probe.authority.toString(),
      }
    : { fingerprint256: probe.certificate.fingerprint256 };
}

export function matchesRemoteCertificatePin(
  probe: UntrustedCertificateProbe,
  pin: RemoteCertificatePin,
  origin: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  return acceptsCertificate(pin, origin, probe.certificate, now);
}

/** Check the signed link to the exact old certificate pinned for this origin. */
export function canMigrateRemoteCertificate(
  probe: UntrustedCertificateProbe,
  pin: RemoteCertificatePin | undefined,
  origin: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  if (
    probe.status !== "authority" ||
    !probe.legacy ||
    !pin ||
    pin.authorityCertificate !== undefined ||
    pin.fingerprint256 !== probe.legacy.fingerprint256
  )
    return false;
  return (
    probe.legacy.ca &&
    probe.legacy.subject === CAFE_HTTPS_SERVER_SUBJECT &&
    eligibleRemoteCertificate(probe.legacy, origin, now) &&
    isCafeAuthority(probe.authority) &&
    isIssuedBy(probe.authority, probe.legacy) &&
    validAuthorityLeaf(probe.certificate, probe.authority, origin, now)
  );
}

function inspectPeerCertificate(
  peer: tls.DetailedPeerCertificate,
  origin: string,
  authorizationError: unknown,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): RemoteCertificateProbe {
  const certificate = new X509Certificate(peer.raw);
  if (
    authorizationError === "DEPTH_ZERO_SELF_SIGNED_CERT" &&
    eligibleRemoteCertificate(certificate, origin, now)
  )
    return { status: "self-signed", certificate };
  if (authorizationError !== "SELF_SIGNED_CERT_IN_CHAIN" || !peer.issuerCertificate) {
    return { status: "invalid-certificate" };
  }

  const authority = new X509Certificate(peer.issuerCertificate.raw);
  if (!isCafeAuthority(authority) || !validAuthorityLeaf(certificate, authority, origin, now)) {
    return { status: "invalid-certificate" };
  }
  if (authority.subject === authority.issuer && isIssuedBy(authority, authority)) {
    return { status: "authority", certificate, authority };
  }
  const legacy = peer.issuerCertificate.issuerCertificate;
  if (legacy) {
    const root = new X509Certificate(legacy.raw);
    if (
      root.ca &&
      root.subject === CAFE_HTTPS_SERVER_SUBJECT &&
      root.subject === root.issuer &&
      isIssuedBy(root, root) &&
      isCurrent(root, now) &&
      isIssuedBy(authority, root)
    ) {
      return { status: "authority", certificate, authority, legacy: root };
    }
  }
  return { status: "invalid-certificate" };
}

export function probeRemoteCertificate(origin: string): Promise<RemoteCertificateProbe> {
  const canonical = remoteCertificateOrigin(origin);
  if (!canonical) return Promise.resolve({ status: "invalid-certificate" });
  const url = new URL(canonical);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve) => {
    // Inspection only: this socket sends no HTTP request, auth or application
    // data. Actual renderer traffic still requires normal TLS or an exact pin.
    const socket = tls.connect({
      host: hostname,
      port: Number(url.port || 443),
      ...(isIP(hostname) ? {} : { servername: hostname }),
      rejectUnauthorized: false,
    });
    let settled = false;
    const finish = (result: RemoteCertificateProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // Native lifecycle timer: retain callback ownership, cancellation and ref/unref semantics.
    // @effect-diagnostics-next-line globalTimers:off
    const timer = setTimeout(() => finish({ status: "unreachable" }), 6_000);
    socket.once("error", () => finish({ status: "unreachable" }));
    socket.once("secureConnect", () => {
      if (socket.authorized) return finish({ status: "unchanged" });
      try {
        finish(
          inspectPeerCertificate(
            socket.getPeerCertificate(true),
            canonical,
            socket.authorizationError,
          ),
        );
      } catch {
        finish({ status: "invalid-certificate" });
      }
    });
  });
}
