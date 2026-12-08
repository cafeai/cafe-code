// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { createPrivateKey, randomUUID, webcrypto, X509Certificate } from "node:crypto";
import { promises as fs } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname } from "node:path";

import { normalizeHttpsCertificateName } from "@cafecode/contracts";
import {
  CAFE_HTTPS_CA_SUBJECT,
  CAFE_HTTPS_SERVER_SUBJECT,
} from "@cafecode/shared/environmentEndpoint";
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate as ParsedCertificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ServerConfigShape } from "./config.ts";
import { isWildcardHost } from "./startupAccess.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const CERT_VALID_DAYS = 397;
const CERT_RENEWAL_WINDOW_MS = 30 * DAY_MS;
const CA_VALID_DAYS = 3650;
const algorithm = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
};

type HttpsCertificateConfig = Pick<ServerConfigShape, "host" | "httpsCertPath" | "httpsKeyPath">;

export interface HttpsCertificateMaterial {
  readonly cert: string;
  readonly key: string;
  readonly legacyBridge?: { readonly expiresAt: number; readonly replacementChain: string };
}

const Authority = Schema.Struct({
  cert: Schema.String,
  key: Schema.String,
  bridge: Schema.optionalKey(Schema.Struct({ cert: Schema.String, legacy: Schema.String })),
});
type Authority = typeof Authority.Type;
const decodeAuthorityDocument = Schema.decodeUnknownSync(Schema.fromJsonString(Authority));
const encodeAuthority = Schema.encodeSync(Schema.fromJsonString(Authority));

function decodeAuthority(raw: string): Authority {
  try {
    return decodeAuthorityDocument(raw);
  } catch {
    // Schema errors may contain parts of the unreadable document.
    throw new Error("Cafe HTTPS CA storage is invalid.");
  }
}

export class HttpsCertificateError extends Data.TaggedError("HttpsCertificateError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `Failed to ${this.operation} HTTPS certificate material.`;
  }
}

function collectSubjectAltNames(host: string | undefined, manualNames: readonly string[]) {
  const names = new Set(["localhost", "127.0.0.1", "::1", ...manualNames]);
  const configuredHost = host && !isWildcardHost(host) ? normalizeHttpsCertificateName(host) : null;
  if (configuredHost) names.add(configuredHost);

  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const literal = entry.address.split("%", 1)[0] ?? "";
      const address = isIP(literal) ? normalizeHttpsCertificateName(literal) : null;
      if (address) names.add(address);
    }
  }
  return [...names];
}

function isCurrent(certificate: X509Certificate, now: number): boolean {
  return certificate.validFromDate.getTime() <= now && now < certificate.validToDate.getTime();
}

function isIssuedBy(certificate: X509Certificate, authority: X509Certificate): boolean {
  return certificate.checkIssued(authority) && certificate.verify(authority.publicKey);
}

function matchesNames(certificate: X509Certificate, names: readonly string[]): boolean {
  const actual = new ParsedCertificate(certificate.raw)
    .getExtension(SubjectAlternativeNameExtension)
    ?.names.items.map(({ value }) => normalizeHttpsCertificateName(value));
  return actual?.length === names.length && names.every((name) => actual.includes(name));
}

function missingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path, "utf8");
  } catch (error) {
    if (!missingFile(error)) throw error;
  }
}

async function writeCertificateFile(
  path: string,
  content: string,
  mode: number,
  publish: (tempPath: string, path: string) => Promise<void> = fs.rename,
): Promise<void> {
  const tempPath = `${path}.${randomUUID()}.tmp`;
  const file = await fs.open(tempPath, "wx", mode);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await publish(tempPath, path);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
}

const readExistingMaterial = async (config: HttpsCertificateConfig) => {
  const [cert, key] = await Promise.all([
    readIfPresent(config.httpsCertPath),
    readIfPresent(config.httpsKeyPath),
  ]);
  if (!cert || !key) return undefined;
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) return undefined;
    return { cert, key, certificate };
  } catch {
    return undefined;
  }
};

const generateKeys = () => webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
const exportKey = async (key: webcrypto.CryptoKey) =>
  PemConverter.encode(await webcrypto.subtle.exportKey("pkcs8", key), "PRIVATE KEY");
const importKey = (key: string) =>
  webcrypto.subtle.importKey(
    "pkcs8",
    createPrivateKey(key).export({ format: "der", type: "pkcs8" }),
    algorithm,
    false,
    ["sign"],
  );

async function generateAuthority(
  now: number,
  legacy: { readonly certificate: X509Certificate; readonly key: string } | undefined,
): Promise<Authority> {
  const keys = await generateKeys();
  const extensions = [
    new BasicConstraintsExtension(true, 0, true),
    new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
    await SubjectKeyIdentifierExtension.create(keys.publicKey, false, webcrypto),
  ];
  const notBefore = new Date(now);
  const cert = await X509CertificateGenerator.createSelfSigned(
    {
      name: CAFE_HTTPS_CA_SUBJECT,
      notBefore,
      notAfter: new Date(now + CA_VALID_DAYS * DAY_MS),
      signingAlgorithm: algorithm,
      keys,
      extensions: [
        ...extensions,
        await AuthorityKeyIdentifierExtension.create(keys.publicKey, false, webcrypto),
      ],
    },
    webcrypto,
  );
  const authority = { cert: cert.toString("pem"), key: await exportKey(keys.privateKey) };
  if (!legacy) return authority;

  // The old self-signed key vouches for the new CA before its leaf/key files are
  // replaced. Saved clients can learn the new key directly from the TLS chain.
  const legacyCertificate = new ParsedCertificate(legacy.certificate.raw);
  const bridge = await X509CertificateGenerator.create(
    {
      subject: CAFE_HTTPS_CA_SUBJECT,
      issuer: legacyCertificate.subjectName,
      notBefore,
      notAfter: new Date(now + CA_VALID_DAYS * DAY_MS),
      signingAlgorithm: algorithm,
      publicKey: keys.publicKey,
      signingKey: await importKey(legacy.key),
      extensions: [
        ...extensions,
        await AuthorityKeyIdentifierExtension.create(legacyCertificate.publicKey, false, webcrypto),
      ],
    },
    webcrypto,
  );
  return {
    ...authority,
    bridge: { cert: bridge.toString("pem"), legacy: legacy.certificate.toString() },
  };
}

async function loadOrCreateAuthority(
  path: string,
  now: number,
  legacy: Parameters<typeof generateAuthority>[1],
  managedLeafExists: boolean,
): Promise<Authority> {
  const saved = await readIfPresent(path);
  if (saved !== undefined) return decodeAuthority(saved);
  if (managedLeafExists) throw new Error("Cafe HTTPS CA storage is missing.");

  const authority = await generateAuthority(now, legacy);
  try {
    // A simultaneous starter can publish first. Link a completed private file
    // exclusively, then use the winner's durable identity to issue the leaf.
    await writeCertificateFile(path, encodeAuthority(authority), 0o600, fs.link);
    return authority;
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    return decodeAuthority(await fs.readFile(path, "utf8"));
  }
}

async function generateLeaf(
  authority: Authority,
  authorityCertificate: X509Certificate,
  names: readonly string[],
  chain: string,
  now: number,
): Promise<HttpsCertificateMaterial> {
  const keys = await generateKeys();
  const cert = await X509CertificateGenerator.create(
    {
      subject: CAFE_HTTPS_SERVER_SUBJECT,
      issuer: CAFE_HTTPS_CA_SUBJECT,
      notBefore: new Date(now),
      notAfter: new Date(
        Math.min(now + CERT_VALID_DAYS * DAY_MS, authorityCertificate.validToDate.getTime()),
      ),
      signingAlgorithm: algorithm,
      publicKey: keys.publicKey,
      signingKey: await importKey(authority.key),
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(
          KeyUsageFlags.digitalSignature | KeyUsageFlags.keyEncipherment,
          true,
        ),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth]),
        await SubjectKeyIdentifierExtension.create(keys.publicKey, false, webcrypto),
        await AuthorityKeyIdentifierExtension.create(
          new ParsedCertificate(authorityCertificate.raw).publicKey,
          false,
          webcrypto,
        ),
        new SubjectAlternativeNameExtension(
          names.map((value) => ({ type: isIP(value) ? "ip" : "dns", value })),
        ),
      ],
    },
    webcrypto,
  );
  return {
    cert: `${cert.toString("pem").trim()}\n${chain}`,
    key: await exportKey(keys.privateKey),
  };
}

const publicAuthorityPath = (config: Pick<HttpsCertificateConfig, "httpsCertPath">) =>
  `${config.httpsCertPath}.ca.pem`;

export const ensureHttpsCertificateMaterial = (
  config: HttpsCertificateConfig,
  manualNames: readonly string[] = [],
): Effect.Effect<HttpsCertificateMaterial, HttpsCertificateError> =>
  Effect.tryPromise({
    try: async () => {
      const now = Date.now();
      const existing = await readExistingMaterial(config);
      const current = existing && isCurrent(existing.certificate, now) ? existing : undefined;
      const legacy =
        current?.certificate.ca &&
        current.certificate.subject === CAFE_HTTPS_SERVER_SUBJECT &&
        current.certificate.subject === current.certificate.issuer &&
        isIssuedBy(current.certificate, current.certificate)
          ? current
          : undefined;
      const managedLeaf =
        existing?.certificate.subject === CAFE_HTTPS_SERVER_SUBJECT &&
        existing.certificate.issuer === CAFE_HTTPS_CA_SUBJECT &&
        !existing.certificate.ca;
      if (current && !legacy && !managedLeaf) {
        return { cert: current.cert, key: current.key };
      }

      for (const directory of new Set([
        dirname(config.httpsKeyPath),
        dirname(config.httpsCertPath),
      ])) {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.chmod(directory, 0o700);
      }
      const authority = await loadOrCreateAuthority(
        `${config.httpsKeyPath}.ca.json`,
        now,
        legacy,
        managedLeaf,
      );
      const ca = new X509Certificate(authority.cert);
      if (
        !ca.ca ||
        ca.subject !== CAFE_HTTPS_CA_SUBJECT ||
        !isIssuedBy(ca, ca) ||
        !ca.checkPrivateKey(createPrivateKey(authority.key)) ||
        !isCurrent(ca, now)
      ) {
        throw new Error("Cafe HTTPS CA is invalid or expired.");
      }

      const names = collectSubjectAltNames(config.host, manualNames);
      const expiresAt = authority.bridge
        ? new X509Certificate(authority.bridge.legacy).validToDate.getTime()
        : 0;
      const bridge = expiresAt > now ? authority.bridge : undefined;
      const rootChain = `${authority.cert.trim()}\n`;
      const chain = bridge ? `${bridge.cert.trim()}\n${bridge.legacy.trim()}\n` : rootChain;
      const enrolledLeaf =
        current && !current.certificate.ca && isIssuedBy(current.certificate, ca)
          ? current
          : undefined;
      const material =
        enrolledLeaf &&
        enrolledLeaf.certificate.validToDate.getTime() >
          Math.min(now + CERT_RENEWAL_WINDOW_MS, ca.validToDate.getTime() - 1) &&
        matchesNames(enrolledLeaf.certificate, names)
          ? {
              cert: `${enrolledLeaf.certificate.toString().trim()}\n${chain}`,
              key: enrolledLeaf.key,
            }
          : await generateLeaf(authority, ca, names, chain, now);
      const caPath = publicAuthorityPath(config);
      if (authority.cert !== (await readIfPresent(caPath))) {
        await writeCertificateFile(caPath, authority.cert, 0o644);
      }
      if (material.key !== existing?.key) {
        await writeCertificateFile(config.httpsKeyPath, material.key, 0o600);
      }
      if (material.cert !== existing?.cert) {
        await writeCertificateFile(config.httpsCertPath, material.cert, 0o644);
      }
      return bridge
        ? {
            ...material,
            legacyBridge: {
              expiresAt,
              replacementChain: `${new X509Certificate(material.cert).toString().trim()}\n${rootChain}`,
            },
          }
        : material;
    },
    catch: (cause) => new HttpsCertificateError({ operation: "prepare", cause }),
  });

/** Download the public anchor for the issued identity without generating material. */
export const readHttpsTrustCertificate = (config: Pick<HttpsCertificateConfig, "httpsCertPath">) =>
  Effect.tryPromise({
    try: async () => {
      const [cert, ca] = await Promise.all([
        fs.readFile(config.httpsCertPath, "utf8"),
        readIfPresent(publicAuthorityPath(config)),
      ]);
      const leaf = new X509Certificate(cert);
      if (
        leaf.subject === CAFE_HTTPS_SERVER_SUBJECT &&
        leaf.issuer === CAFE_HTTPS_CA_SUBJECT &&
        !leaf.ca
      ) {
        const authority = ca ? new X509Certificate(ca) : undefined;
        if (!authority || !authority.ca || !isIssuedBy(leaf, authority)) {
          throw new Error("Cafe HTTPS CA is unavailable.");
        }
        return authority.toString();
      }
      return (cert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [])
        .map((pem) => new X509Certificate(pem).toString())
        .join("");
    },
    catch: (cause) => new HttpsCertificateError({ operation: "read", cause }),
  });
