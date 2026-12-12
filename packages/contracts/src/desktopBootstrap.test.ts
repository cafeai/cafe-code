import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";

import { DesktopBackendBootstrap } from "./desktopBootstrap.ts";

const isDesktopBackendBootstrap = Schema.is(DesktopBackendBootstrap);
const decodeDesktopBackendBootstrap = Schema.decodeUnknownSync(DesktopBackendBootstrap);
const legacyEnvelope = {
  mode: "desktop",
  noBrowser: true,
  port: 13773,
  cafeCodeHome: "/synthetic/effective-root",
  host: "127.0.0.1",
  desktopBootstrapToken: "separate-browser-bootstrap-credential",
};

describe("desktop private readiness bootstrap", () => {
  it("carries only bounded POSIX process observations on draining connections", () => {
    const endpoint = {
      daemonId: "1122334455667788",
      httpBaseUrl: "http://provider-daemon.local",
      transport: "ipc",
      socketPath: "/tmp/d-1122334455667788.sock",
      token: "ab".repeat(32),
    };
    const envelope = {
      ...legacyEnvelope,
      providerDaemon: { ...endpoint, drainingPid: 33 },
      drainingProviderDaemons: [endpoint, { ...endpoint, drainingPid: 1234 }],
    };
    const decoded = decodeDesktopBackendBootstrap(envelope);
    expect(decoded.providerDaemon).not.toHaveProperty("drainingPid");
    expect(decoded.drainingProviderDaemons).toEqual(envelope.drainingProviderDaemons);
    for (const drainingPid of [-1, 0, 1.5, 2_147_483_648, null, "1234"]) {
      expect(
        isDesktopBackendBootstrap({
          ...legacyEnvelope,
          drainingProviderDaemons: [{ ...endpoint, drainingPid }],
        }),
      ).toBe(false);
    }
  });

  it("admits only the dedicated private power-state descriptor and preserves omission", () => {
    expect(isDesktopBackendBootstrap({ ...legacyEnvelope, desktopPowerStateFd: 5 })).toBe(true);
    for (const desktopPowerStateFd of [0, 3, 4, 6, "5", null]) {
      expect(isDesktopBackendBootstrap({ ...legacyEnvelope, desktopPowerStateFd })).toBe(false);
    }
  });
  it("retains legacy omission and admits only exact 32-byte lowercase hex keys", () => {
    expect(isDesktopBackendBootstrap(legacyEnvelope)).toBe(true);
    expect(
      isDesktopBackendBootstrap({ ...legacyEnvelope, desktopReadinessToken: "ab".repeat(32) }),
    ).toBe(true);
    for (const desktopReadinessToken of [
      "",
      "ab".repeat(31),
      "ab".repeat(33),
      "AB".repeat(32),
      "g".repeat(64),
      `${"ab".repeat(32)}\n`,
      42,
      null,
      {},
    ]) {
      expect(isDesktopBackendBootstrap({ ...legacyEnvelope, desktopReadinessToken })).toBe(false);
    }
  });
});
