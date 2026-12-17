import { describe, expect, it, vi } from "vitest";
import type { RelayInvitation } from "@cafecode/relay/invitation";
import { RelayEntryCoordinator } from "./entryCoordinator";

function makeInvitation(tag: string): RelayInvitation {
  return {
    version: 1,
    networkId: `network-${tag}`,
    networkRootPublicKey: `root-${tag}`,
    minimumRevision: 1,
    bootstrapUrls: ["https://bootstrap.example/v1/network"],
    hostPublicKey: `host-${tag}`,
    environmentId: `env-${tag}`,
    locator: `locator-${tag}`,
    nodeId: `node-${tag}`,
    registrationId: `reg-${tag}`,
    inviteTicket: `ticket-${tag}`,
    pairingSecret: `secret-${tag}`,
    expiresAt: 1_800_000_000_000,
  };
}

function must<T>(value: T | null): T {
  if (value === null) {
    throw new Error("Expected non-null coordinator result");
  }
  return value;
}

describe("RelayEntryCoordinator", () => {
  it("keeps completion unlatched when ready() fails, allows fresh invitations, and cleans up on unmount", () => {
    const inv1 = makeInvitation("1");
    const inv2 = makeInvitation("2");
    const coordinator = new RelayEntryCoordinator({
      initialIntent: { invitation: inv1 },
      choosing: false,
    });

    const attempt1 = must(coordinator.beginConnect("invitation"));
    const handedOffPairing = attempt1.pairingLifetime;

    const closeInstalled = vi.fn(() => Promise.resolve());
    expect(
      coordinator.handoffToReady(attempt1, {
        connectedId: "saved-1",
        closeInstalledRelay: closeInstalled,
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);

    // Before ready() settles, completion is NOT latched, the handed-off
    // pairing lifetime remains owned by ActiveRelay, and the consumed
    // invitation is never retained as a retry intent.
    expect(coordinator.isComplete()).toBe(false);
    expect(handedOffPairing.active).toBe(true);
    expect(coordinator.currentPairingLifetime).not.toBe(handedOffPairing);
    expect(coordinator.getIntent()).toEqual({ savedId: "saved-1" });
    expect(coordinator.canAcceptInvitation()).toBe(false);

    // Simulate ready() rejecting (e.g. NOT_FOUND from an incompatible host).
    const recovery = coordinator.failReady(attempt1, {
      connectedId: "saved-1",
      sessionSavedId: "saved-1",
      hasAndroidBridge: false,
    });
    expect(recovery).toEqual({
      kind: "saved",
      savedId: "saved-1",
      intent: { savedId: "saved-1" },
    });
    expect(coordinator.finishAttempt(attempt1)).toBe(true);
    expect(coordinator.isComplete()).toBe(false);
    expect(coordinator.canAutoConnect()).toBe(false);
    expect(coordinator.resolveConnectTarget("")).toEqual({
      kind: "saved",
      savedId: "saved-1",
    });

    // Late expiry/close events from the already-consumed pairing attempt
    // must not clobber the retained saved retry intent.
    expect(coordinator.expireInvitation(handedOffPairing)).toBeNull();
    expect(coordinator.handlePendingConnectionClosed(handedOffPairing)).toBe(false);
    expect(coordinator.getIntent()).toEqual({ savedId: "saved-1" });

    // A fresh invitation is accepted rather than ignored, without auto-replay.
    expect(coordinator.canAcceptInvitation()).toBe(true);
    const accepted = must(coordinator.acceptInvitation(inv2));
    expect(coordinator.getIntent()).toEqual({ invitation: inv2 });
    expect(coordinator.canAutoConnect()).toBe(false);
    expect(coordinator.hasActiveConnectAttempt()).toBe(false);

    // Unmounting before the fresh invitation completes still cleans up its
    // pending pairing lifetime and signals connection teardown.
    expect(coordinator.dispose()).toBe(true);
    expect(accepted.pairingLifetime.active).toBe(false);
  });

  it("retains chooser intent after ready() failure without auto-replay and latches completion only once ready() resolves", () => {
    const inv1 = makeInvitation("choose-1");
    const inv2 = makeInvitation("choose-2");
    const coordinator = new RelayEntryCoordinator({
      initialIntent: { choose: true },
      choosing: true,
    });

    expect(coordinator.acceptInvitation(inv1)).not.toBeNull();
    expect(coordinator.canAutoConnect()).toBe(false);

    const attempt1 = must(coordinator.beginConnect("invitation"));
    expect(
      coordinator.handoffToReady(attempt1, {
        connectedId: "paired-new",
        closeInstalledRelay: () => Promise.resolve(),
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);

    const recovery = coordinator.failReady(attempt1, {
      connectedId: "paired-new",
      sessionSavedId: "paired-new",
      hasAndroidBridge: true,
    });
    expect(recovery).toEqual({
      kind: "choose",
      savedId: "paired-new",
      intent: { choose: true },
    });
    expect(coordinator.finishAttempt(attempt1)).toBe(true);
    expect(coordinator.isComplete()).toBe(false);
    expect(coordinator.canAutoConnect()).toBe(false);
    expect(coordinator.resolveConnectTarget("paired-new")).toEqual({
      kind: "saved",
      savedId: "paired-new",
    });
    expect(coordinator.resolveConnectTarget("other-saved")).toEqual({
      kind: "saved",
      savedId: "other-saved",
    });

    // Manual retry succeeds when ready() resolves.
    const attempt2 = must(coordinator.beginConnect("saved"));
    expect(
      coordinator.handoffToReady(attempt2, {
        connectedId: "paired-new",
        closeInstalledRelay: () => Promise.resolve(),
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);
    expect(coordinator.completeReady(attempt2)).toBe(true);
    expect(coordinator.finishAttempt(attempt2)).toBe(true);
    expect(coordinator.isComplete()).toBe(true);
    expect(coordinator.getIntent()).toBeUndefined();

    // Once genuinely complete, new invitations and reconnects are refused.
    expect(coordinator.canAcceptInvitation()).toBe(false);
    expect(coordinator.acceptInvitation(inv2)).toBeNull();
    expect(coordinator.beginConnect("saved")).toBeNull();
    expect(coordinator.dispose()).toBe(false);
  });

  it("falls back to needs-invitation when browser session storage is absent on ready() failure, but retains Android Keystore target", () => {
    const browserCoordinator = new RelayEntryCoordinator({
      initialIntent: { savedId: "saved-browser" },
      choosing: false,
    });
    const browserAttempt = must(browserCoordinator.beginConnect("saved"));
    expect(
      browserCoordinator.handoffToReady(browserAttempt, {
        connectedId: "saved-browser",
        closeInstalledRelay: () => Promise.resolve(),
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);
    expect(
      browserCoordinator.failReady(browserAttempt, {
        connectedId: "saved-browser",
        sessionSavedId: null,
        hasAndroidBridge: false,
      }),
    ).toEqual({
      kind: "needs-invitation",
      intent: undefined,
    });
    expect(browserCoordinator.finishAttempt(browserAttempt)).toBe(true);
    expect(browserCoordinator.canAcceptInvitation()).toBe(true);

    const androidCoordinator = new RelayEntryCoordinator({
      initialIntent: { savedId: "saved-android" },
      choosing: false,
    });
    const androidAttempt = must(androidCoordinator.beginConnect("saved"));
    expect(
      androidCoordinator.handoffToReady(androidAttempt, {
        connectedId: "saved-android",
        closeInstalledRelay: () => Promise.resolve(),
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);
    expect(
      androidCoordinator.failReady(androidAttempt, {
        connectedId: "saved-android",
        sessionSavedId: null,
        hasAndroidBridge: true,
      }),
    ).toEqual({
      kind: "saved",
      savedId: "saved-android",
      intent: { savedId: "saved-android" },
    });
  });

  it("disallows stale ready() resolutions and rejections from overriding a cancelled or newer attempt", async () => {
    const invFresh = makeInvitation("fresh");
    const coordinator = new RelayEntryCoordinator({
      initialIntent: { choose: true },
      choosing: true,
    });

    const closeAttempt1 = vi.fn(() => Promise.resolve());
    const attempt1 = must(coordinator.beginConnect("saved"));
    expect(
      coordinator.handoffToReady(attempt1, {
        connectedId: "saved-1",
        closeInstalledRelay: closeAttempt1,
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);

    // User cancels while attempt 1's ready() is still pending.
    const cancelled = must(coordinator.cancelConnect());
    expect(cancelled.restoreLocation).toBe("/relay/connect");
    await cancelled.abort();
    expect(closeAttempt1).toHaveBeenCalledTimes(1);
    expect(attempt1.lifetime.active).toBe(false);
    expect(coordinator.isComplete()).toBe(false);
    expect(coordinator.getIntent()).toEqual({ choose: true });
    expect(coordinator.canAutoConnect()).toBe(false);

    // User accepts a fresh invitation and begins attempt 2 while attempt 1 is still unsettled.
    expect(coordinator.acceptInvitation(invFresh)).not.toBeNull();
    const attempt2 = must(coordinator.beginConnect("invitation"));
    expect(attempt2.id).toBeGreaterThan(attempt1.id);

    // Stale attempt 1 resolving OR rejecting late cannot latch complete,
    // overwrite attempt 2's invitation intent, or clear busy state.
    expect(coordinator.completeReady(attempt1)).toBe(false);
    expect(
      coordinator.failReady(attempt1, {
        connectedId: "saved-1",
        sessionSavedId: "saved-1",
        hasAndroidBridge: true,
      }),
    ).toBeNull();
    expect(coordinator.finishAttempt(attempt1)).toBe(false);
    expect(coordinator.isComplete()).toBe(false);
    expect(coordinator.getIntent()).toEqual({ invitation: invFresh });
    expect(coordinator.isPairingAttemptCurrent(attempt2)).toBe(true);

    // Attempt 2 completes cleanly.
    expect(
      coordinator.handoffToReady(attempt2, {
        connectedId: "saved-2",
        closeInstalledRelay: () => Promise.resolve(),
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);
    expect(coordinator.completeReady(attempt2)).toBe(true);
    expect(coordinator.finishAttempt(attempt2)).toBe(true);
    expect(coordinator.isComplete()).toBe(true);
  });

  it("aborts pre-install relays on unmount, but preserves an already handed-off primary relay when ready() unmounts RelayEntry", () => {
    const preInstallAbort = vi.fn(() => Promise.resolve());
    const preInstallCoordinator = new RelayEntryCoordinator({
      initialIntent: { savedId: "saved-1" },
      choosing: false,
    });
    const preInstallAttempt = must(preInstallCoordinator.beginConnect("saved"));
    expect(preInstallCoordinator.setPreInstallAbort(preInstallAttempt, preInstallAbort)).toBe(true);
    expect(preInstallCoordinator.dispose()).toBe(true);
    expect(preInstallAbort).toHaveBeenCalledTimes(1);
    expect(preInstallAttempt.lifetime.active).toBe(false);

    const closeInstalled = vi.fn(() => Promise.resolve());
    const handedOffCoordinator = new RelayEntryCoordinator({
      initialIntent: { invitation: makeInvitation("handoff") },
      choosing: false,
    });
    const handedOffAttempt = must(handedOffCoordinator.beginConnect("invitation"));
    const handedOffPairing = handedOffAttempt.pairingLifetime;
    expect(
      handedOffCoordinator.handoffToReady(handedOffAttempt, {
        connectedId: "saved-handoff",
        closeInstalledRelay: closeInstalled,
        restoreLocation: "/relay/connect",
      }),
    ).toBe(true);

    // Unmount during ready() (e.g. mountApplication replacing the React root)
    // must not close the installed primary relay or retire its handed-off lifetime.
    handedOffCoordinator.dispose();
    expect(closeInstalled).not.toHaveBeenCalled();
    expect(handedOffPairing.active).toBe(true);
    expect(handedOffCoordinator.completeReady(handedOffAttempt)).toBe(false);
    expect(
      handedOffCoordinator.failReady(handedOffAttempt, {
        connectedId: "saved-handoff",
        sessionSavedId: "saved-handoff",
        hasAndroidBridge: false,
      }),
    ).toBeNull();
    expect(handedOffCoordinator.finishAttempt(handedOffAttempt)).toBe(false);
  });

  it("preserves pairing lifetime across 2FA retries and clears intent on AUTH_INDETERMINATE without latching completion", () => {
    const inv1 = makeInvitation("2fa");
    const inv2 = makeInvitation("after-indeterminate");
    const coordinator = new RelayEntryCoordinator({
      initialIntent: { invitation: inv1 },
      choosing: false,
    });

    const attempt1 = must(coordinator.beginConnect("invitation"));
    expect(coordinator.finishAttempt(attempt1)).toBe(true);
    expect(attempt1.pairingLifetime.active).toBe(true);
    expect(coordinator.getIntent()).toEqual({ invitation: inv1 });

    // Second manual attempt reuses the exact same pairing lifetime for 2FA.
    const attempt2 = must(coordinator.beginConnect("invitation"));
    expect(attempt2.pairingLifetime).toBe(attempt1.pairingLifetime);
    expect(coordinator.handleIndeterminateAuth(attempt2)).toBe(true);
    expect(attempt2.pairingLifetime.active).toBe(false);
    expect(coordinator.getIntent()).toBeUndefined();
    expect(coordinator.finishAttempt(attempt2)).toBe(true);

    // Completion stays false so a fresh invitation can still be accepted manually.
    expect(coordinator.isComplete()).toBe(false);
    expect(coordinator.canAutoConnect()).toBe(false);
    expect(coordinator.acceptInvitation(inv2)).not.toBeNull();
    expect(coordinator.getIntent()).toEqual({ invitation: inv2 });
  });
});
