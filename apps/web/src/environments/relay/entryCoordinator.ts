import type { RelayInvitation } from "@cafecode/relay/invitation";
import { Lifetime } from "@cafecode/relay/lifetime";

export type RelayEntryIntent =
  | { readonly invitation: RelayInvitation }
  | { readonly savedId: string }
  | { readonly choose: true }
  | { readonly invalid: true };

export type RelayEntryConnectKind = "saved" | "invitation";

export interface RelayEntryConnectAttempt {
  readonly id: number;
  readonly lifetime: Lifetime;
  readonly pairingLifetime: Lifetime;
  readonly kind: RelayEntryConnectKind;
}

export interface RelayEntryHandoffOptions {
  readonly connectedId: string;
  readonly closeInstalledRelay: () => Promise<void>;
  readonly restoreLocation: string;
}

export interface RelayEntryReadyFailureInput {
  readonly connectedId: string;
  readonly sessionSavedId: string | null;
  readonly hasAndroidBridge: boolean;
}

export type RelayEntryReadyFailureRecovery =
  | {
      readonly kind: "choose";
      readonly savedId: string;
      readonly intent: { readonly choose: true };
    }
  | {
      readonly kind: "choose-empty";
      readonly intent: { readonly choose: true };
    }
  | {
      readonly kind: "saved";
      readonly savedId: string;
      readonly intent: { readonly savedId: string };
    }
  | {
      readonly kind: "needs-invitation";
      readonly intent: undefined;
    };

export interface RelayEntryCancelResult {
  readonly abort: () => Promise<void>;
  readonly restoreLocation: string | undefined;
}

interface ActiveAttemptRecord {
  readonly attempt: RelayEntryConnectAttempt;
  cancelAbort: () => Promise<void>;
  unmountAbort: () => Promise<void>;
  restoreLocation: string | undefined;
}

export interface RelayEntryCoordinatorOptions {
  readonly initialIntent: RelayEntryIntent | undefined;
  readonly choosing: boolean;
  readonly autoConnectSuppressed?: boolean;
}

const noopAsync = (): Promise<void> => Promise.resolve();

/**
 * Owns RelayEntry completion, pairing/attempt lifetimes, and retry recovery so
 * failed ready() handoffs never latch completion and stale async completions
 * cannot override a cancelled or newer attempt.
 */
export class RelayEntryCoordinator {
  readonly viewLifetime = new Lifetime();
  private pairingLifetime = new Lifetime();
  private intent: RelayEntryIntent | undefined;
  private readonly choosing: boolean;
  private complete = false;
  private autoConnectSuppressed: boolean;
  private nextAttemptId = 0;
  private activeAttempt: ActiveAttemptRecord | undefined;

  constructor(options: RelayEntryCoordinatorOptions) {
    this.intent = options.initialIntent;
    this.choosing = options.choosing;
    this.autoConnectSuppressed = options.autoConnectSuppressed ?? false;
  }

  get currentPairingLifetime(): Lifetime {
    return this.pairingLifetime;
  }

  getIntent(): RelayEntryIntent | undefined {
    return this.intent;
  }

  isComplete(): boolean {
    return this.complete;
  }

  hasActiveConnectAttempt(): boolean {
    return this.activeAttempt !== undefined;
  }

  canAcceptInvitation(): boolean {
    return this.viewLifetime.active && !this.complete && this.activeAttempt === undefined;
  }

  canAutoConnect(): boolean {
    return (
      this.viewLifetime.active &&
      !this.complete &&
      this.activeAttempt === undefined &&
      !this.autoConnectSuppressed
    );
  }

  suppressAutoConnect(): void {
    this.autoConnectSuppressed = true;
  }

  isAutoConnectSuppressed(): boolean {
    return this.autoConnectSuppressed;
  }

  resolveConnectTarget(
    selectedId: string,
  ):
    | { readonly kind: "saved"; readonly savedId: string }
    | { readonly kind: "invitation"; readonly invitation: RelayInvitation }
    | null {
    const current = this.intent && "choose" in this.intent ? { savedId: selectedId } : this.intent;
    if (!current || "invalid" in current) return null;
    if ("savedId" in current) return { kind: "saved", savedId: current.savedId };
    return { kind: "invitation", invitation: current.invitation };
  }

  beginConnect(kind: RelayEntryConnectKind): RelayEntryConnectAttempt | null {
    if (!this.viewLifetime.active || this.complete || this.activeAttempt !== undefined) {
      return null;
    }
    this.autoConnectSuppressed = true;
    const attempt: RelayEntryConnectAttempt = {
      id: ++this.nextAttemptId,
      lifetime: new Lifetime(),
      pairingLifetime: this.pairingLifetime,
      kind,
    };
    this.activeAttempt = {
      attempt,
      cancelAbort: noopAsync,
      unmountAbort: noopAsync,
      restoreLocation: undefined,
    };
    return attempt;
  }

  isAttemptCurrent(attempt: RelayEntryConnectAttempt): boolean {
    return (
      this.viewLifetime.active && this.activeAttempt?.attempt === attempt && attempt.lifetime.active
    );
  }

  isPairingAttemptCurrent(attempt: RelayEntryConnectAttempt): boolean {
    return (
      this.isAttemptCurrent(attempt) &&
      attempt.kind === "invitation" &&
      this.pairingLifetime === attempt.pairingLifetime &&
      attempt.pairingLifetime.active
    );
  }

  setPreInstallAbort(attempt: RelayEntryConnectAttempt, abort: () => Promise<void>): boolean {
    if (!this.isAttemptCurrent(attempt) || !this.activeAttempt) {
      return false;
    }
    this.activeAttempt.cancelAbort = abort;
    this.activeAttempt.unmountAbort = abort;
    return true;
  }

  handoffToReady(attempt: RelayEntryConnectAttempt, options: RelayEntryHandoffOptions): boolean {
    if (!this.isAttemptCurrent(attempt) || !this.activeAttempt) {
      return false;
    }
    if (attempt.kind === "invitation" && !this.isPairingAttemptCurrent(attempt)) {
      return false;
    }
    if (attempt.kind === "invitation") {
      // Ownership of attempt.pairingLifetime has transferred to ActiveRelay;
      // allocate a fresh slot without retiring the handed-off lifetime.
      this.pairingLifetime = new Lifetime();
    }
    // Never retain a consumed single-use invitation across ready() or cancel.
    this.intent = this.choosing ? { choose: true } : { savedId: options.connectedId };
    this.activeAttempt.cancelAbort = options.closeInstalledRelay;
    // Component unmount during ready() (for example mountApplication replacing
    // the React root) must not close the installed primary relay.
    this.activeAttempt.unmountAbort = noopAsync;
    this.activeAttempt.restoreLocation = options.restoreLocation;
    return true;
  }

  completeReady(attempt: RelayEntryConnectAttempt): boolean {
    if (!this.isAttemptCurrent(attempt)) {
      return false;
    }
    this.complete = true;
    this.intent = undefined;
    return true;
  }

  failReady(
    attempt: RelayEntryConnectAttempt,
    input: RelayEntryReadyFailureInput,
  ): RelayEntryReadyFailureRecovery | null {
    if (!this.isAttemptCurrent(attempt)) {
      return null;
    }
    const retrySavedId =
      input.sessionSavedId && input.sessionSavedId.length > 0
        ? input.sessionSavedId
        : input.hasAndroidBridge
          ? input.connectedId
          : null;
    if (this.choosing) {
      const nextIntent = { choose: true } as const;
      this.intent = nextIntent;
      return retrySavedId
        ? { kind: "choose", savedId: retrySavedId, intent: nextIntent }
        : { kind: "choose-empty", intent: nextIntent };
    }
    if (retrySavedId) {
      const nextIntent = { savedId: retrySavedId } as const;
      this.intent = nextIntent;
      return { kind: "saved", savedId: retrySavedId, intent: nextIntent };
    }
    this.intent = undefined;
    return { kind: "needs-invitation", intent: undefined };
  }

  finishAttempt(attempt: RelayEntryConnectAttempt): boolean {
    attempt.lifetime.retire();
    if (this.activeAttempt?.attempt !== attempt) {
      return false;
    }
    this.activeAttempt = undefined;
    return this.viewLifetime.active;
  }

  cancelConnect(): RelayEntryCancelResult | null {
    const held = this.activeAttempt;
    if (!held) return null;
    this.activeAttempt = undefined;
    this.autoConnectSuppressed = true;
    held.attempt.lifetime.retire();
    return {
      abort: held.cancelAbort,
      restoreLocation: held.restoreLocation,
    };
  }

  acceptInvitation(invitation: RelayInvitation): { readonly pairingLifetime: Lifetime } | null {
    if (!this.canAcceptInvitation()) return null;
    this.autoConnectSuppressed = true;
    this.pairingLifetime.retire();
    const nextPairingLifetime = new Lifetime();
    this.pairingLifetime = nextPairingLifetime;
    this.intent = { invitation };
    return { pairingLifetime: nextPairingLifetime };
  }

  expireInvitation(
    expectedPairingLifetime: Lifetime,
  ): { readonly cancelledAttempt: boolean } | null {
    if (
      !this.viewLifetime.active ||
      this.complete ||
      this.pairingLifetime !== expectedPairingLifetime ||
      !expectedPairingLifetime.active ||
      !this.intent ||
      !("invitation" in this.intent)
    ) {
      return null;
    }
    expectedPairingLifetime.retire();
    this.pairingLifetime = new Lifetime();
    this.intent = undefined;
    let cancelledAttempt = false;
    if (
      this.activeAttempt?.attempt.kind === "invitation" &&
      this.activeAttempt.attempt.pairingLifetime === expectedPairingLifetime
    ) {
      this.activeAttempt.attempt.lifetime.retire();
      this.activeAttempt = undefined;
      cancelledAttempt = true;
    }
    return { cancelledAttempt };
  }

  cancelPairing(
    hasSavedTargets: boolean,
  ): { readonly intent: RelayEntryIntent | undefined } | null {
    if (!this.canAcceptInvitation()) return null;
    this.autoConnectSuppressed = true;
    this.pairingLifetime.retire();
    this.pairingLifetime = new Lifetime();
    this.intent = hasSavedTargets ? { choose: true } : undefined;
    return { intent: this.intent };
  }

  retirePairing(expectedPairingLifetime: Lifetime): void {
    if (this.pairingLifetime !== expectedPairingLifetime) return;
    expectedPairingLifetime.retire();
    this.pairingLifetime = new Lifetime();
  }

  handleIndeterminateAuth(attempt: RelayEntryConnectAttempt): boolean {
    if (!this.isAttemptCurrent(attempt)) return false;
    this.retirePairing(attempt.pairingLifetime);
    this.intent = undefined;
    return true;
  }

  handlePendingConnectionClosed(expectedPairingLifetime: Lifetime): boolean {
    if (
      !this.viewLifetime.active ||
      this.complete ||
      this.pairingLifetime !== expectedPairingLifetime ||
      !expectedPairingLifetime.active ||
      !this.intent ||
      !("invitation" in this.intent)
    ) {
      return false;
    }
    this.intent = undefined;
    return true;
  }

  /**
   * Retires the view and any unhanded-off attempt/pairing resources.
   * Returns true when the caller should also close an unhanded-off pairing connection.
   */
  dispose(): boolean {
    this.viewLifetime.retire();
    const held = this.activeAttempt;
    if (held) {
      this.activeAttempt = undefined;
      held.attempt.lifetime.retire();
      void held.unmountAbort().catch(() => {});
    }
    if (!this.complete) {
      this.pairingLifetime.retire();
      return true;
    }
    return false;
  }
}
