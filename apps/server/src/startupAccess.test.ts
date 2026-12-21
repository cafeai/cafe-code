import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { formatPairingCredentialList } from "./cliAuthFormat.ts";
import { renderTerminalQrCode, resolveHeadlessConnectionString } from "./startupAccess.ts";

it("keeps explicit IPv6 bind hosts bracketed in the connection string", () => {
  expect(resolveHeadlessConnectionString("::1", 3773)).toBe("http://[::1]:3773");
});

it("resolves wildcard hosts to a concrete external interface when one is available", () => {
  const connectionString = resolveHeadlessConnectionString("0.0.0.0", 3773, {
    en0: [
      {
        address: "192.168.1.42",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "192.168.1.42/24",
      },
    ],
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
  });

  expect(connectionString).toBe("http://192.168.1.42:3773");
});

it("renders terminal QR codes as a multi-line unicode block grid", () => {
  const qrCode = renderTerminalQrCode("http://192.168.1.42:3773/pair?token=PAIRCODE");

  assert.isTrue(qrCode.includes("█"));
  assert.isTrue(qrCode.split("\n").length > 10);
});

it("formats pairing listings without exposing the secret token", () => {
  const output = formatPairingCredentialList(
    [
      {
        id: "pairing-1",
        credential: "secret-pairing-token",
        subject: "one-time-token",
        label: "Phone",
        role: "client",
        createdAt: DateTime.makeUnsafe("2026-04-08T09:00:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2026-04-08T10:00:00.000Z"),
      },
    ],
    { json: false },
  );

  expect(output).toContain("pairing-1");
  expect(output).not.toContain("secret-pairing-token");
});
