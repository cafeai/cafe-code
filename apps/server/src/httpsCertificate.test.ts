import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { createPrivateKey, webcrypto, X509Certificate } from "node:crypto";
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate as ParsedCertificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { afterEach, vi } from "vitest";

const interfaces = vi.hoisted(() => vi.fn());
const externalCommand = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Certificate generation must not invoke an external command");
  }),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  exec: externalCommand,
  execFile: externalCommand,
  spawn: externalCommand,
  execSync: externalCommand,
  execFileSync: externalCommand,
  spawnSync: externalCommand,
}));
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    networkInterfaces: () =>
      interfaces.getMockImplementation() ? interfaces() : original.networkInterfaces(),
  };
});
afterEach(() => {
  interfaces.mockReset();
  externalCommand.mockClear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

import { ensureHttpsCertificateMaterial, readHttpsTrustCertificate } from "./httpsCertificate.ts";

it.layer(NodeServices.layer)("ensureHttpsCertificateMaterial", (it) => {
  it.effect(
    "refreshes a Cafe-generated certificate after the LAN address changes, then reuses it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cafe-dhcp-certificate-test-",
        });
        const config = {
          host: "0.0.0.0",
          httpsCertPath: path.join(baseDir, "server-cert.pem"),
          httpsKeyPath: path.join(baseDir, "server-key.pem"),
        };
        interfaces.mockReturnValue({ lan: [{ address: "10.0.0.187" }] });
        const first = yield* ensureHttpsCertificateMaterial(config);
        const authority = yield* readHttpsTrustCertificate(config);
        assert.ok(new X509Certificate(first.cert).checkIP("10.0.0.187"));
        assert.equal(new X509Certificate(first.cert).checkIP("10.0.0.108"), undefined);
        interfaces.mockReturnValue({ lan: [{ address: "10.0.0.108" }] });
        const changed = yield* ensureHttpsCertificateMaterial(config);
        assert.notEqual(changed.cert, first.cert);
        assert.ok(new X509Certificate(changed.cert).checkIP("10.0.0.108"));
        assert.ok(
          new X509Certificate(changed.cert).verify(new X509Certificate(authority).publicKey),
        );
        assert.equal(yield* readHttpsTrustCertificate(config), authority);
        const reused = yield* ensureHttpsCertificateMaterial(config);
        assert.equal(reused.cert, changed.cert);
        assert.equal(reused.key, changed.key);
      }).pipe(Effect.scoped),
  );
  it.effect("authenticates a new CA with the previous generated TLS key during migration", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["Date"] });
      const now = DateTime.makeUnsafe("2026-10-01T00:00:00Z");
      vi.setSystemTime(DateTime.toDateUtc(now));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-tls-ca-migration-" });
      const config = {
        host: "127.0.0.1",
        httpsCertPath: path.join(baseDir, "cert.pem"),
        httpsKeyPath: path.join(baseDir, "key.pem"),
      };
      const expiresTomorrow = DateTime.toDateUtc(DateTime.add(now, { days: 1 }));
      const legacy = yield* Effect.promise(async () => {
        const algorithm = {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: Uint8Array.of(1, 0, 1),
          hash: "SHA-256",
        };
        const keys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
        const cert = await X509CertificateGenerator.createSelfSigned(
          {
            name: "CN=Cafe Code Local HTTPS",
            keys,
            signingAlgorithm: algorithm,
            notAfter: expiresTomorrow,
            extensions: [
              new BasicConstraintsExtension(true, undefined, true),
              new SubjectAlternativeNameExtension([{ type: "ip", value: "127.0.0.1" }]),
            ],
          },
          webcrypto,
        );
        return {
          cert: cert.toString("pem"),
          key: PemConverter.encode(
            await webcrypto.subtle.exportKey("pkcs8", keys.privateKey),
            "PRIVATE KEY",
          ),
        };
      });
      yield* fs.writeFileString(config.httpsCertPath, legacy.cert);
      yield* fs.writeFileString(config.httpsKeyPath, legacy.key);

      const upgraded = yield* ensureHttpsCertificateMaterial(config, [
        "*.cafe.example",
        "2001:db8::10",
      ]);
      const authorityPem = yield* readHttpsTrustCertificate(config);
      const authority = new X509Certificate(authorityPem);
      const chain = upgraded.cert
        .match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
        ?.map((pem) => new X509Certificate(pem));
      assert.isDefined(chain);
      const [leaf, bridge, previous] = chain ?? [];
      assert.ok(leaf && bridge && previous);
      assert.equal(previous.fingerprint256, new X509Certificate(legacy.cert).fingerprint256);
      assert.ok(bridge.verify(previous.publicKey));
      assert.ok(bridge.publicKey.equals(authority.publicKey));
      assert.ok(leaf.verify(bridge.publicKey));
      assert.notEqual(upgraded.key, legacy.key);
      assert.ok(leaf.checkHost("desk.cafe.example", { subject: "never" }));
      assert.equal(leaf.checkHost("nested.desk.cafe.example", { subject: "never" }), undefined);
      assert.equal(leaf.checkHost("cafe.example", { subject: "never" }), undefined);
      assert.ok(leaf.checkIP("2001:db8::10"));
      assert.equal(leaf.checkIP("2001:db8::11"), undefined);

      vi.setSystemTime(previous.validToDate.getTime() + 1);
      const retired = yield* ensureHttpsCertificateMaterial(config, ["cafe.example"]);
      const nextLeaf = new X509Certificate(retired.cert);
      assert.ok(nextLeaf.checkHost("cafe.example", { subject: "never" }));
      assert.equal(nextLeaf.checkHost("desk.cafe.example", { subject: "never" }), undefined);
      assert.equal(nextLeaf.checkIP("2001:db8::10"), undefined);
      assert.ok(nextLeaf.verify(authority.publicKey));
      assert.equal(yield* readHttpsTrustCertificate(config), authorityPem);
      assert.notInclude(retired.cert, previous.toString().trim());
    }).pipe(Effect.scoped),
  );
  it.effect("renews within thirty days of expiry while retaining a fresh certificate", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["Date"] });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-tls-renewal-" });
      const config = {
        host: "127.0.0.1",
        httpsCertPath: path.join(baseDir, "cert.pem"),
        httpsKeyPath: path.join(baseDir, "key.pem"),
      };
      const first = yield* ensureHttpsCertificateMaterial(config);
      const expiry = Date.parse(new X509Certificate(first.cert).validTo);
      vi.setSystemTime(expiry - 31 * 24 * 60 * 60 * 1000);
      assert.deepEqual(yield* ensureHttpsCertificateMaterial(config), first);
      vi.setSystemTime(expiry - 29 * 24 * 60 * 60 * 1000);
      const renewed = yield* ensureHttpsCertificateMaterial(config);
      assert.notEqual(renewed.cert, first.cert);
      assert.notEqual(renewed.key, first.key);
      assert.ok(new X509Certificate(renewed.cert).checkPrivateKey(createPrivateKey(renewed.key)));
      assert.deepEqual(yield* ensureHttpsCertificateMaterial(config), renewed);
    }).pipe(Effect.scoped),
  );

  it.effect("preserves valid externally provisioned certificate identity across LAN changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-tls-custom-" });
      const config = {
        host: "0.0.0.0",
        httpsCertPath: path.join(baseDir, "cert.pem"),
        httpsKeyPath: path.join(baseDir, "key.pem"),
      };
      const material = yield* Effect.promise(async () => {
        const keys = await webcrypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"],
        );
        const certificate = await X509CertificateGenerator.createSelfSigned(
          {
            name: "CN=Custom local certificate",
            keys,
            signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          },
          webcrypto,
        );
        return {
          cert: certificate.toString("pem"),
          key: PemConverter.encode(
            await webcrypto.subtle.exportKey("pkcs8", keys.privateKey),
            "PRIVATE KEY",
          ),
        };
      });
      yield* fs.writeFileString(config.httpsCertPath, material.cert);
      yield* fs.writeFileString(config.httpsKeyPath, material.key);
      interfaces.mockReturnValue({ lan: [{ address: "10.0.0.108" }] });
      assert.deepEqual(yield* ensureHttpsCertificateMaterial(config), material);
      yield* fs.writeFileString(config.httpsCertPath, `${material.cert}\n${material.key}`);
      assert.equal(
        yield* readHttpsTrustCertificate(config),
        new X509Certificate(material.cert).toString(),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("generates reusable, private certificates without PATH or external tools", () =>
    Effect.gen(function* () {
      vi.stubEnv("PATH", "");
      interfaces.mockReturnValue({ lan: [{ address: "10.0.0.187" }] });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-https-certificate-test-",
      });
      const config = {
        host: "cafe.example.test",
        httpsCertPath: path.join(baseDir, "server-cert.pem"),
        httpsKeyPath: path.join(baseDir, "server-key.pem"),
      };

      const first = yield* ensureHttpsCertificateMaterial(config);
      const second = yield* ensureHttpsCertificateMaterial(config);

      assert.match(first.cert, /BEGIN CERTIFICATE/);
      assert.match(first.key, /BEGIN (?:RSA )?PRIVATE KEY/);
      assert.equal(second.cert, first.cert);
      assert.equal(second.key, first.key);
      const certificate = new X509Certificate(first.cert);
      const key = createPrivateKey(first.key);
      assert.equal(certificate.subject, "CN=Cafe Code Local HTTPS");
      const ca = new X509Certificate(yield* readHttpsTrustCertificate(config));
      assert.equal(certificate.issuer, ca.subject);
      assert.equal(certificate.ca, false);
      assert.equal(ca.ca, true);
      const parsed = new ParsedCertificate(first.cert);
      const subjectKeyId = new ParsedCertificate(ca.raw).getExtension(
        SubjectKeyIdentifierExtension,
      )?.keyId;
      assert.ok(subjectKeyId);
      assert.equal(parsed.getExtension(AuthorityKeyIdentifierExtension)?.keyId, subjectKeyId);
      assert.ok(certificate.verify(ca.publicKey));
      assert.ok(ca.verify(ca.publicKey));
      assert.ok(certificate.checkPrivateKey(key));
      assert.equal(key.asymmetricKeyType, "rsa");
      assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
      assert.equal(
        Date.parse(certificate.validTo) - Date.parse(certificate.validFrom),
        397 * 24 * 60 * 60 * 1000,
      );
      assert.ok(certificate.checkHost("localhost", { subject: "never" }));
      assert.ok(certificate.checkHost(config.host, { subject: "never" }));
      assert.ok(certificate.checkIP("127.0.0.1"));
      assert.ok(certificate.checkIP("::1"));
      assert.ok(certificate.checkIP("10.0.0.187"));
      assert.equal(certificate.checkIP("10.0.0.108"), undefined);
      if (process.platform !== "win32") {
        const keyInfo = yield* fs.stat(config.httpsKeyPath);
        assert.equal(keyInfo.mode & 0o777, 0o600);
        const caInfo = yield* fs.stat(`${config.httpsKeyPath}.ca.json`);
        assert.equal(caInfo.mode & 0o777, 0o600);
        const directoryInfo = yield* fs.stat(baseDir);
        assert.equal(directoryInfo.mode & 0o777, 0o700);
      }
      const independentConfig = {
        ...config,
        httpsCertPath: path.join(baseDir, "independent-cert.pem"),
        httpsKeyPath: path.join(baseDir, "independent-key.pem"),
      };
      const independent = yield* ensureHttpsCertificateMaterial(independentConfig);
      assert.notEqual(independent.key, first.key);
      assert.notEqual(independent.cert, first.cert);
      const independentCa = new X509Certificate(
        yield* readHttpsTrustCertificate(independentConfig),
      );
      assert.notEqual(independentCa.fingerprint256, ca.fingerprint256);
      assert.equal(externalCommand.mock.calls.length, 0);
    }).pipe(Effect.scoped),
  );
});
