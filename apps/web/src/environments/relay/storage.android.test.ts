import { afterEach, expect, it, vi } from "vitest";
import { opaque, randomOpaque } from "@cafecode/relay/bytes";
import { createIdentity, deriveIdentityId, privateIdentityBytes } from "@cafecode/relay/crypto";
import { createInvitationUrl } from "@cafecode/relay/invitation";
import { RELAY_LIMITS } from "@cafecode/relay/limits";
import {
  type CafeAndroidBridge,
  diagnoseAndroidRelayInvitation,
  parseAndroidRelayInvitation,
  readAndroidBridge,
} from "../android/bridge";
import type { SavedRelayTarget } from "./active";
import { listRelayTargetIds, loadRelayTarget, removeRelayTarget, saveRelayTarget } from "./storage";

function createInMemoryAndroidBridge(): {
  readonly bridge: CafeAndroidBridge;
  readonly entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  let activeId: string | null = null;
  const bridge: CafeAndroidBridge = {
    platform: "android",
    async listRelayTargetIds() {
      return [...entries.keys()];
    },
    async loadRelayTargetRaw(id) {
      return entries.get(id) ?? null;
    },
    async saveRelayTargetRaw(id, payloadJson) {
      entries.set(id, payloadJson);
    },
    async removeRelayTargetRaw(id) {
      entries.delete(id);
    },
    async getActiveRelayTargetId() {
      return activeId;
    },
    async setActiveRelayTargetId(id) {
      activeId = id;
    },
    async scanQrCode() {
      return null;
    },
    async consumePendingInvitationUrl() {
      return null;
    },
    async readClipboardText() {
      return null;
    },
    async showNotification() {
      return "unsupported";
    },
    async consumePendingNotificationTag() {
      return null;
    },
    onNativeEvent() {
      return () => {};
    },
    async openExternal() {},
  };
  return { bridge, entries };
}

async function makeRelayFixture(): Promise<{
  readonly identity: Awaited<ReturnType<typeof createIdentity>>;
  readonly target: SavedRelayTarget;
}> {
  const identity = await createIdentity();
  const admission = await createIdentity();
  const target: SavedRelayTarget = {
    id: randomOpaque(),
    networkId: randomOpaque(),
    rootPublicKey: randomOpaque(),
    bootstrapUrls: ["https://relay.example/v1/network"],
    minimumRevision: 3,
    hostPublicKey: randomOpaque(),
    environmentId: "env-android-test",
    locator: randomOpaque(),
    preferredNodeId: randomOpaque(),
    bearerToken: "android-test-bearer-token",
    tickets: [
      {
        nodeId: randomOpaque(),
        registrationId: randomOpaque(16),
        token: randomOpaque(),
        expiresAt: 1_800_000_000_000,
        admissionPrivateKey: opaque(privateIdentityBytes(admission)),
      },
    ],
  };
  return { identity, target };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("detects window.cafeAndroidBridge only when platform is android", () => {
  expect(readAndroidBridge()).toBeUndefined();
  vi.stubGlobal("window", { cafeAndroidBridge: { platform: "other" } });
  expect(readAndroidBridge()).toBeUndefined();

  const { bridge } = createInMemoryAndroidBridge();
  vi.stubGlobal("window", { cafeAndroidBridge: bridge });
  expect(readAndroidBridge()).toBe(bridge);
});

it("delegates save, list, load, and remove to the Android bridge and validates bounds", async () => {
  const { bridge, entries } = createInMemoryAndroidBridge();
  vi.stubGlobal("window", { cafeAndroidBridge: bridge });

  const fixture = await makeRelayFixture();
  const controller = new AbortController();
  await saveRelayTarget(fixture.target, fixture.identity, controller.signal);

  expect(await listRelayTargetIds()).toEqual([fixture.target.id]);
  const loaded = await loadRelayTarget(fixture.target.id);
  expect(loaded.target).toEqual(fixture.target);
  expect(loaded.identity.publicKey).toBe(fixture.identity.publicKey);

  // Aborted save is refused before touching the bridge
  const aborted = new AbortController();
  aborted.abort();
  const second = await makeRelayFixture();
  await expect(
    saveRelayTarget(second.target, second.identity, aborted.signal),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(entries.has(second.target.id)).toBe(false);

  // Oversized stored payload or mismatched ID fails closed with AUTH_REQUIRED
  entries.set(fixture.target.id, "x".repeat(16_385));
  await expect(loadRelayTarget(fixture.target.id)).rejects.toMatchObject({
    code: "AUTH_REQUIRED",
  });

  const mismatchedId = randomOpaque();
  entries.set(
    mismatchedId,
    JSON.stringify({ target: fixture.target, devicePrivateKey: randomOpaque() }),
  );
  await expect(loadRelayTarget(mismatchedId)).rejects.toMatchObject({
    code: "AUTH_REQUIRED",
  });

  // Clean removal delegates to the bridge
  await removeRelayTarget(fixture.target.id);
  expect(entries.has(fixture.target.id)).toBe(false);
});

it("refuses >16 target IDs or malformed IDs from the Android bridge", async () => {
  const { bridge, entries } = createInMemoryAndroidBridge();
  vi.stubGlobal("window", { cafeAndroidBridge: bridge });

  for (let i = 0; i < 17; i += 1) {
    entries.set(randomOpaque(), "{}");
  }
  await expect(listRelayTargetIds()).rejects.toMatchObject({ code: "UNAVAILABLE" });

  entries.clear();
  entries.set("not-a-valid-id", "{}");
  await expect(listRelayTargetIds()).rejects.toMatchObject({ code: "UNAVAILABLE" });
});

it("parses valid https Android relay invitations and rejects http, expired, or oversized links", () => {
  const now = 1_700_000_000_000;
  const rootPublicKey = randomOpaque();
  const networkId = deriveIdentityId("network", rootPublicKey);
  const invitation = {
    version: 1 as const,
    networkId,
    networkRootPublicKey: rootPublicKey,
    minimumRevision: 1,
    bootstrapUrls: ["https://relay.example/v1/network"],
    hostPublicKey: randomOpaque(),
    environmentId: "env-1",
    locator: randomOpaque(),
    nodeId: randomOpaque(),
    registrationId: randomOpaque(16),
    inviteTicket: randomOpaque(),
    pairingSecret: randomOpaque(),
    expiresAt: now + RELAY_LIMITS.invitationMs,
  };
  const httpsUrl = createInvitationUrl("https://viewer.example", invitation, now);
  const parsed = parseAndroidRelayInvitation(`  ${httpsUrl}  `, now);
  expect(parsed).toEqual(invitation);

  expect(() => parseAndroidRelayInvitation("", now)).toThrow();
  expect(() => parseAndroidRelayInvitation(httpsUrl.replace("https://", "http://"), now)).toThrow();
  expect(() =>
    parseAndroidRelayInvitation(httpsUrl, now + RELAY_LIMITS.invitationMs + 1),
  ).toThrow();
  expect(() =>
    parseAndroidRelayInvitation(
      "https://viewer.example/" + "a".repeat(RELAY_LIMITS.invitationUrlBytes),
      now,
    ),
  ).toThrow();
});

it("diagnoses truncated, non-relay, non-https, and expired Android relay links", () => {
  const now = 1_700_000_000_000;
  const rootPublicKey = randomOpaque();
  const networkId = deriveIdentityId("network", rootPublicKey);
  const invitation = {
    version: 1 as const,
    networkId,
    networkRootPublicKey: rootPublicKey,
    minimumRevision: 1,
    bootstrapUrls: ["https://relay.example/v1/network"],
    hostPublicKey: randomOpaque(),
    environmentId: "env-1",
    locator: randomOpaque(),
    nodeId: randomOpaque(),
    registrationId: randomOpaque(16),
    inviteTicket: randomOpaque(),
    pairingSecret: randomOpaque(),
    expiresAt: now + RELAY_LIMITS.invitationMs,
  };
  const httpsUrl = createInvitationUrl("https://relay.cafecode.sh", invitation, now);

  expect(diagnoseAndroidRelayInvitation("   ", now)).toEqual({
    ok: false,
    reason: "empty",
    length: 0,
  });
  expect(diagnoseAndroidRelayInvitation("not a url", now)).toMatchObject({
    ok: false,
    reason: "not-url",
  });
  expect(
    diagnoseAndroidRelayInvitation(httpsUrl.replace("https://", "http://"), now),
  ).toMatchObject({
    ok: false,
    reason: "not-https",
  });
  expect(diagnoseAndroidRelayInvitation("https://relay.cafecode.sh/other", now)).toMatchObject({
    ok: false,
    reason: "not-relay-link",
  });
  expect(diagnoseAndroidRelayInvitation(httpsUrl.slice(0, 700), now)).toEqual({
    ok: false,
    reason: "truncated",
    length: 700,
  });
  expect(
    diagnoseAndroidRelayInvitation(httpsUrl, now + RELAY_LIMITS.invitationMs + 1),
  ).toMatchObject({
    ok: false,
    reason: "expired",
  });
  expect(diagnoseAndroidRelayInvitation(httpsUrl, now)).toEqual({
    ok: true,
    invitation,
  });
});
