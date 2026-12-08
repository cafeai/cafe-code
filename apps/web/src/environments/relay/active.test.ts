import { afterEach, expect, it, vi } from "vitest";
import { createIdentity } from "@cafecode/relay/crypto";
import { epochNow } from "@cafecode/relay/lifetime";
import { fetchAppResource, savedTransportTickets } from "./active";

afterEach(() => vi.restoreAllMocks());

it("refuses an unbound relay target before any native fetch or DNS request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected-fetch"));
  await expect(
    fetchAppResource("https://unbound.cafecode-relay.invalid/api/auth/session"),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(fetch).not.toHaveBeenCalled();
});

it("retains multi-node primary and standby transport tickets for fast failover", async () => {
  const admissionIdentity = await createIdentity();
  const expiresAt = epochNow() + 60_000;
  const tickets = [
    {
      nodeId: "node-primary",
      registrationId: "reg-primary",
      token: "tok-1",
      expiresAt,
      admissionPublicKey: admissionIdentity.publicKey,
    },
    {
      nodeId: "node-standby",
      registrationId: "reg-standby",
      token: "tok-2",
      expiresAt,
      admissionPublicKey: admissionIdentity.publicKey,
    },
  ];
  const saved = savedTransportTickets(
    {
      admissionIdentity,
      node: { id: "node-primary" },
      session: { latestTickets: tickets },
    } as never,
    tickets,
  );
  expect(saved.map((entry) => [entry.nodeId, entry.registrationId, entry.token])).toEqual([
    ["node-primary", "reg-primary", "tok-1"],
    ["node-standby", "reg-standby", "tok-2"],
  ]);
});
