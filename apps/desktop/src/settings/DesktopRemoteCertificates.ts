import { uiText } from "@cafecode/shared/i18n";
import type {
  RemoteCertificateInspection,
  RemoteCertificatePreparation,
} from "@cafecode/contracts";
import type * as Electron from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import {
  acceptsPinnedRemoteCertificate,
  canMigrateRemoteCertificate,
  decodeRemoteCertificatePins,
  describeRemoteCertificate,
  matchesRemoteCertificatePin,
  MAX_REMOTE_CERTIFICATE_PINS,
  MAX_REMOTE_CERTIFICATE_REGISTRY_BYTES,
  probeRemoteCertificate,
  remoteCertificateOrigin,
  type RemoteCertificatePin,
  type RemoteCertificateProbe,
} from "./remoteCertificatePolicy.ts";

export interface DesktopRemoteCertificatesShape {
  readonly inspect: (httpBaseUrl: string) => Effect.Effect<RemoteCertificateInspection>;
  readonly prepare: (httpBaseUrl: string) => Effect.Effect<RemoteCertificatePreparation>;
}

export class DesktopRemoteCertificates extends Context.Service<
  DesktopRemoteCertificates,
  DesktopRemoteCertificatesShape
>()("cafecode/desktop/RemoteCertificates") {}

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-remote-certificates");
const encodePinsDocument = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      records: Schema.Array(
        Schema.Struct({
          origin: Schema.String,
          fingerprint256: Schema.String,
          authorityCertificate: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

export const layer = Layer.effect(
  DesktopRemoteCertificates,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const app = yield* ElectronApp.ElectronApp;
    const dialog = yield* ElectronDialog.ElectronDialog;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dialogs = yield* Semaphore.make(1);
    const registry = yield* Semaphore.make(1);
    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);
    const registryPath = path.join(
      path.dirname(environment.savedEnvironmentRegistryPath),
      "remote-certificates.json",
    );
    let pins = yield* fileSystem.stat(registryPath).pipe(
      Effect.flatMap((stat) =>
        stat.type === "File" && stat.size <= BigInt(MAX_REMOTE_CERTIFICATE_REGISTRY_BYTES)
          ? fileSystem.readFileString(registryPath).pipe(Effect.map(decodeRemoteCertificatePins))
          : Effect.succeed(new Map<string, RemoteCertificatePin>()),
      ),
      Effect.catch(() => Effect.succeed(new Map<string, RemoteCertificatePin>())),
    );

    yield* app.on(
      "certificate-error",
      (
        event: Electron.Event,
        _webContents: Electron.WebContents,
        url: string,
        error: string,
        certificate: Electron.Certificate,
        callback: (trusted: boolean) => void,
      ) => {
        if (!acceptsPinnedRemoteCertificate(pins, url, error, certificate.data)) {
          // The source launcher quiets Chromium's destination-free -202 line.
          // Keep actual rejections visible without copying URLs, query tokens,
          // certificate contents or arbitrary received errors into diagnostics.
          const reason =
            error === "net::ERR_CERT_AUTHORITY_INVALID"
              ? "unapproved-authority"
              : error === "net::ERR_CERT_DATE_INVALID"
                ? "invalid-dates"
                : error === "net::ERR_CERT_COMMON_NAME_INVALID"
                  ? "address-mismatch"
                  : "certificate-error";
          void runPromise(logWarning("TLS certificate rejected", { reason })).catch(() => {});
          return;
        }
        event.preventDefault();
        callback(true);
      },
    );

    const persist = (nextPins: ReadonlyMap<string, RemoteCertificatePin>) =>
      Effect.gen(function* () {
        const suffix = yield* nextUUIDv4;
        const tempPath = `${registryPath}.${suffix}.tmp`;
        yield* fileSystem.makeDirectory(path.dirname(registryPath), { recursive: true });
        yield* fileSystem.writeFileString(
          tempPath,
          yield* encodePinsDocument({
            version: 1,
            records: [...nextPins].map(([origin, pin]) => Object.assign({ origin }, pin)),
          }),
          { mode: 0o600, flag: "wx" },
        );
        yield* fileSystem
          .rename(tempPath, registryPath)
          .pipe(Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)));
      });

    const remember = (origin: string, pin: RemoteCertificatePin) =>
      Effect.gen(function* () {
        if (pins.size >= MAX_REMOTE_CERTIFICATE_PINS && !pins.has(origin)) return false;
        const next = new Map(pins).set(origin, pin);
        const saved = yield* persist(next).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (saved) pins = next;
        return saved;
      }).pipe(Effect.uninterruptible);

    const inspectTrust = (
      origin: string,
      probe: Extract<RemoteCertificateProbe, { status: "self-signed" | "authority" }>,
    ) =>
      registry.withPermits(1)(
        Effect.gen(function* () {
          const previous = pins.get(origin);
          if (previous && matchesRemoteCertificatePin(probe, previous, origin))
            return "unchanged" as const;
          if (canMigrateRemoteCertificate(probe, previous, origin)) {
            const migrated = yield* remember(origin, describeRemoteCertificate(probe));
            if (migrated) return "unchanged" as const;
          }
          return previous ? ("changed" as const) : ("untrusted" as const);
        }),
      );

    return DesktopRemoteCertificates.of({
      inspect: (httpBaseUrl) =>
        Effect.gen(function* () {
          const origin = remoteCertificateOrigin(httpBaseUrl);
          if (!origin || !httpBaseUrl.startsWith("https:")) return "invalid-certificate" as const;
          const probe = yield* Effect.promise(() => probeRemoteCertificate(origin));
          if (probe.status !== "self-signed" && probe.status !== "authority") return probe.status;
          return yield* inspectTrust(origin, probe);
        }),
      prepare: (httpBaseUrl) =>
        dialogs.withPermits(1)(
          Effect.gen(function* () {
            const origin = remoteCertificateOrigin(httpBaseUrl);
            if (!origin || !httpBaseUrl.startsWith("https:")) return "invalid-certificate" as const;
            const probe = yield* Effect.promise(() => probeRemoteCertificate(origin));
            if (probe.status !== "self-signed" && probe.status !== "authority") return probe.status;
            if ((yield* inspectTrust(origin, probe)) === "unchanged") return "approved" as const;
            const previous = pins.get(origin);
            const previousFingerprint = previous?.fingerprint256;
            const next = describeRemoteCertificate(probe);
            const changed = previousFingerprint !== undefined;
            const validUntil = (
              probe.status === "authority" ? probe.authority : probe.certificate
            ).validToDate.toISOString();
            const detail =
              probe.status === "authority"
                ? changed
                  ? uiText(
                      "An unexpected change can mean a different computer is answering or someone is intercepting your connection. Cancel unless you expected this change and verified the new CA public-key fingerprint directly on the server.\n\n{origin}\n\nPreviously trusted SHA-256 fingerprint\n{previousFingerprint}\n\nNew CA public-key SHA-256 fingerprint\n{fingerprint}\n\nValid until {validUntil}. Approval lets Cafe Code send your saved sign-in to this address and port and trust future certificates this CA issues for it.",
                      { origin, previousFingerprint, fingerprint: next.fingerprint256, validUntil },
                    )
                  : uiText(
                      "Compare this CA public-key SHA-256 fingerprint directly with the server before approving.\n\n{origin}\n\n{fingerprint}\n\nValid until {validUntil}. Cafe Code will trust certificates this CA issues for this address and port.",
                      { origin, fingerprint: next.fingerprint256, validUntil },
                    )
                : changed
                  ? uiText(
                      "SECURITY WARNING: An unexpected certificate change can mean a different computer is answering or someone is intercepting your connection.\n\nCancel unless you expected this change, such as after reinstalling the server or regenerating its certificate, AND verified the new fingerprint directly on that computer.\n\nServer: {origin}\n\nPreviously trusted SHA-256 fingerprint:\n{previousFingerprint}\n\nNew SHA-256 fingerprint:\n{fingerprint}\n\nValid until {validUntil}.\n\nTrusting this certificate allows Cafe Code to send your saved sign-in credential and reconnect to this server. Approval applies only to this address, port, and certificate.",
                      { origin, previousFingerprint, fingerprint: next.fingerprint256, validUntil },
                    )
                  : uiText(
                      "{origin}\n\nApprove only if this is your server. Compare this SHA-256 fingerprint with the certificate on the server:\n\n{fingerprint}\n\nValid until {validUntil}. Approval is saved only in Cafe Code for this address, port, and certificate. No sign-in credential has been sent.",
                      { origin, fingerprint: next.fingerprint256, validUntil },
                    );
            const result = yield* dialog.showMessageBox({
              type: "warning",
              title: uiText("Trust remote Cafe Code server"),
              message: changed
                ? uiText("This server’s certificate has changed.")
                : probe.status === "authority"
                  ? uiText("This server uses a private HTTPS certificate authority.")
                  : uiText("This server uses a self-signed HTTPS certificate."),
              detail,
              buttons: [
                uiText("Cancel"),
                changed ? uiText("Trust new certificate") : uiText("Trust server"),
              ],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
            if (result.response !== 1) return "declined" as const;
            return yield* registry.withPermits(1)(
              Effect.gen(function* () {
                const current = pins.get(origin);
                if (current && matchesRemoteCertificatePin(probe, current, origin))
                  return "approved" as const;
                if (current !== previous) return "storage-error" as const;
                return (yield* remember(origin, next))
                  ? ("approved" as const)
                  : ("storage-error" as const);
              }),
            );
          }),
        ),
    });
  }),
);
