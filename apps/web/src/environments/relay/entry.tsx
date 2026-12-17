import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../../components/ui/select";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { uiText } from "@cafecode/shared/i18n";
import { parseInvitationUrl } from "@cafecode/relay/invitation";
import { concatenate, utf8, opaque, unopaque } from "@cafecode/relay/bytes";
import { createIdentity, sha256 } from "@cafecode/relay/crypto";
import { connectBrowser } from "@cafecode/relay/browserWire";
import { connectViewer } from "@cafecode/relay/client";
import { discoverNetwork } from "@cafecode/relay/discovery";
import { epochNow, type Lifetime } from "@cafecode/relay/lifetime";
import { RelayError } from "@cafecode/relay/errors";
import {
  ActiveRelay,
  closePrimaryRelay,
  installPrimaryRelay,
  readPrimaryRelay,
  savedTransportTickets,
} from "./active";
import {
  RELAY_ACTIVE_SESSION_KEY,
  formatRelayTargetLabel,
  readRelayTargetLastPath,
  removeRelayTargetLabel,
  removeRelayTargetLastPath,
  takeRelayEntryMode,
} from "./androidMetadata";
import {
  RelayEntryCoordinator,
  type RelayEntryIntent,
  type RelayEntryReadyFailureRecovery,
} from "./entryCoordinator";
import { listRelayTargetIds, loadRelayTarget, removeRelayTarget, saveRelayTarget } from "./storage";
import { takeRelayIntent } from "./intent";
import { diagnoseAndroidRelayInvitation, readAndroidBridge } from "../android/bridge";

function readInitialIntent(): RelayEntryIntent | undefined {
  const captured = takeRelayIntent();
  if (captured && "href" in captured) {
    try {
      return {
        invitation: parseInvitationUrl(
          captured.href,
          new Set([window.location.origin]),
          epochNow(),
        ),
      };
    } catch {
      return { invalid: true };
    }
  }
  return captured;
}
let initial = readInitialIntent();

function readSessionActiveId(): string | null {
  try {
    return sessionStorage.getItem(RELAY_ACTIVE_SESSION_KEY);
  } catch {
    return null;
  }
}

function readBrowserLocation(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function restoreBrowserLocation(previousLocation: string): void {
  const safeLocation =
    !previousLocation || previousLocation.includes("#cafe-relay=")
      ? "/relay/connect"
      : previousLocation;
  window.history.replaceState(null, "", safeLocation);
}

async function closeOwnedPrimary(relay: ActiveRelay): Promise<void> {
  try {
    if (readPrimaryRelay() === relay) {
      await closePrimaryRelay();
    } else {
      await relay.close();
    }
  } catch {
    /* Cleanup errors must not mask ready() failures or wedge retry recovery. */
  }
}

function raceLifetime<T>(lifetime: Lifetime, promise: Promise<T>): Promise<T> {
  if (!lifetime.active) return Promise.reject(new RelayError("UNAVAILABLE"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RelayError("UNAVAILABLE"));
    lifetime.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        lifetime.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        lifetime.signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type RelayStatusMessage = {
  readonly tone: "error" | "info";
  readonly text: string;
};

export function RelayEntry({ ready }: { readonly ready: () => void | Promise<void> }) {
  const [busy, setBusy] = useState(false),
    [statusMessage, setStatusMessage] = useState<RelayStatusMessage | null>(() =>
      initial && "invalid" in initial
        ? {
            tone: "error",
            text: uiText(
              "This pairing link is invalid or expired. Create a new invitation in Cafe on your computer.",
            ),
          }
        : null,
    ),
    [secondFactor, setSecondFactor] = useState("");
  const setErrorMessage = useCallback(
    (text: string) => setStatusMessage({ tone: "error", text }),
    [],
  );
  const setInfoMessage = (text: string) => setStatusMessage({ tone: "info", text });
  const clearStatusMessage = () => setStatusMessage(null);
  const [secondFactorRequired, setSecondFactorRequired] = useState(false);
  const [savedIds, setSavedIds] = useState<readonly string[]>([]),
    [selectedId, setSelectedId] = useState("");
  const [choosing] = useState(() => initial !== undefined && "choose" in initial);
  const [initialEntryMode] = useState(() =>
    typeof window !== "undefined" ? takeRelayEntryMode() : null,
  );
  const [savedState, setSavedState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [needsInvitation, setNeedsInvitation] = useState(
    () => initial === undefined || "invalid" in initial,
  );
  const [pairing, setPairing] = useState(() => initial !== undefined && "invitation" in initial);
  const [invitationText, setInvitationText] = useState("");
  const [showAddForm, setShowAddForm] = useState(() => initialEntryMode === "pair");
  const [progress, setProgress] = useState("");
  const android = readAndroidBridge();
  const [androidReady, setAndroidReady] = useState(() => android === undefined);
  const coordinatorRef = useRef<RelayEntryCoordinator | undefined>(undefined);
  const autoConnectAttempted = useRef(false);
  const expiryCleanup = useRef<(() => void) | undefined>(undefined);
  const busyRef = useRef(false);
  const connection = useRef<Awaited<ReturnType<typeof connectViewer>> | undefined>(undefined);
  const intentRef = useRef<RelayEntryIntent | undefined>(initial);
  const pairIdentity = useRef<Awaited<ReturnType<typeof createIdentity>> | undefined>(undefined);
  const pairNetwork = useRef<Awaited<ReturnType<typeof discoverNetwork>> | undefined>(undefined);
  const scheduleInvitationExpiry = (
    coordinator: RelayEntryCoordinator,
    pairingLifetime: Lifetime,
    expiresAt: number,
  ) => {
    expiryCleanup.current?.();
    expiryCleanup.current = coordinator.viewLifetime.later(
      Math.max(1, expiresAt - epochNow()),
      () => {
        const expired = coordinator.expireInvitation(pairingLifetime);
        if (!expired) return;
        expiryCleanup.current = undefined;
        intentRef.current = undefined;
        initial = undefined;
        void connection.current?.close();
        connection.current = undefined;
        pairIdentity.current = undefined;
        pairNetwork.current = undefined;
        if (expired.cancelledAttempt) {
          busyRef.current = false;
          setBusy(false);
        }
        setPairing(false);
        setNeedsInvitation(true);
        setSecondFactor("");
        setSecondFactorRequired(false);
        setProgress("");
        setErrorMessage(
          uiText(
            "This invitation has expired. Create a new pairing link in Cafe on your computer.",
          ),
        );
      },
    );
  };
  const acceptInvitationUrl = (raw: string): boolean => {
    const coordinator = coordinatorRef.current;
    if (!coordinator?.canAcceptInvitation()) return false;
    const diagnosis = diagnoseAndroidRelayInvitation(raw, epochNow());
    if (!diagnosis.ok) {
      const errorMessage =
        diagnosis.reason === "truncated"
          ? uiText(
              "This pairing link was cut off at {count} characters (mobile keyboard paste bars often truncate at 1,000 characters). Copy the full link again and tap Paste from clipboard, or scan the QR code.",
              { count: String(diagnosis.length) },
            )
          : diagnosis.reason === "expired"
            ? uiText(
                "This invitation has expired. Create a new pairing link in Cafe on your computer.",
              )
            : diagnosis.reason === "empty"
              ? uiText("Paste a relay invitation link or scan a QR code first.")
              : diagnosis.reason === "not-url" ||
                  diagnosis.reason === "not-https" ||
                  diagnosis.reason === "not-relay-link"
                ? uiText(
                    "That does not look like a Cafe relay invitation link. Copy the full https://…/relay/pair#cafe-relay=… link from Settings → Connections → Relay.",
                  )
                : uiText(
                    "This pairing link is invalid or corrupted. Create a new invitation in Cafe on your computer.",
                  );
      setErrorMessage(errorMessage);
      return false;
    }
    const invitation = diagnosis.invitation;
    const accepted = coordinator.acceptInvitation(invitation);
    if (!accepted) return false;
    autoConnectAttempted.current = true;
    expiryCleanup.current?.();
    expiryCleanup.current = undefined;
    void connection.current?.close();
    connection.current = undefined;
    pairIdentity.current = undefined;
    pairNetwork.current = undefined;
    intentRef.current = coordinator.getIntent();
    initial = coordinator.getIntent();
    setPairing(true);
    setNeedsInvitation(false);
    setShowAddForm(false);
    setInvitationText("");
    setSecondFactor("");
    setSecondFactorRequired(false);
    clearStatusMessage();
    setProgress("");
    scheduleInvitationExpiry(coordinator, accepted.pairingLifetime, invitation.expiresAt);
    return true;
  };
  const receiveInvitation = useEffectEvent(acceptInvitationUrl);
  const scheduleInitialExpiry = useEffectEvent(scheduleInvitationExpiry);
  useEffect(() => {
    const coordinator = new RelayEntryCoordinator({
      initialIntent: intentRef.current,
      choosing,
      autoConnectSuppressed: autoConnectAttempted.current,
    });
    coordinatorRef.current = coordinator;
    const lifetime = coordinator.viewLifetime;
    const pending = coordinator.getIntent();
    if (pending && "invitation" in pending) {
      scheduleInitialExpiry(
        coordinator,
        coordinator.currentPairingLifetime,
        pending.invitation.expiresAt,
      );
    }
    const unsubAndroid = android?.onNativeEvent((event) => {
      if (event.type === "invitation" && coordinator.canAcceptInvitation() && !busyRef.current) {
        receiveInvitation(event.url);
      }
    });
    if (android) {
      void android
        .consumePendingInvitationUrl()
        .then((pendingUrl) => {
          if (pendingUrl && coordinator.canAcceptInvitation() && !busyRef.current) {
            receiveInvitation(pendingUrl);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (lifetime.active) setAndroidReady(true);
        });
    }
    if (pending && "choose" in pending)
      void Promise.all([
        listRelayTargetIds(),
        android ? android.getActiveRelayTargetId().catch(() => null) : Promise.resolve(null),
      ])
        .then(([ids, activeId]) => {
          if (lifetime.active) {
            setSavedIds(ids);
            const preferred = activeId && ids.includes(activeId) ? activeId : (ids[0] ?? "");
            setSelectedId(preferred);
            setSavedState("ready");
          }
        })
        .catch(() => {
          if (lifetime.active) {
            setSavedState("unavailable");
            setErrorMessage(
              uiText(
                "Saved connections could not be read. Open a new pairing link from Cafe on your computer.",
              ),
            );
          }
        });
    return () => {
      if (coordinatorRef.current === coordinator) coordinatorRef.current = undefined;
      unsubAndroid?.();
      expiryCleanup.current?.();
      expiryCleanup.current = undefined;
      if (coordinator.dispose()) {
        void connection.current?.close();
        connection.current = undefined;
        pairIdentity.current = undefined;
        pairNetwork.current = undefined;
      }
    };
  }, [android, choosing, setErrorMessage]);
  const cancelConnect = () => {
    const coordinator = coordinatorRef.current;
    const cancelled = coordinator?.cancelConnect();
    if (!cancelled) return;
    autoConnectAttempted.current = true;
    busyRef.current = false;
    void cancelled.abort().catch(() => {});
    if (cancelled.restoreLocation) {
      restoreBrowserLocation(cancelled.restoreLocation);
    }
    setBusy(false);
    setProgress("");
    clearStatusMessage();
  };
  const connect = async () => {
    const coordinator = coordinatorRef.current;
    if (!coordinator || busy || busyRef.current) return;
    const target = coordinator.resolveConnectTarget(selectedId);
    const attempt = coordinator.beginConnect(target?.kind ?? "saved");
    if (!attempt) return;
    autoConnectAttempted.current = true;
    const lifetime = coordinator.viewLifetime;
    const pairingLifetime = attempt.pairingLifetime;
    const submittedSecondFactor = secondFactor;
    busyRef.current = true;
    setSecondFactor("");
    setBusy(true);
    clearStatusMessage();
    setProgress("");
    try {
      const applyReadyFailureRecovery = (recovery: RelayEntryReadyFailureRecovery) => {
        intentRef.current = recovery.intent;
        initial = recovery.intent;
        if (recovery.kind === "choose") {
          setSavedIds((currentIds) =>
            currentIds.includes(recovery.savedId) ? currentIds : [...currentIds, recovery.savedId],
          );
          setSelectedId(recovery.savedId);
          setNeedsInvitation(false);
          setShowAddForm(false);
        } else if (recovery.kind === "needs-invitation") {
          setNeedsInvitation(true);
          setShowAddForm(false);
        } else {
          setNeedsInvitation(false);
          setShowAddForm(false);
        }
        setPairing(false);
      };
      if (!target) throw new RelayError("AUTH_REQUIRED");
      let installedRelay: ActiveRelay;
      let connectedId: string;
      let connectedEnvironmentId: string;
      if (target.kind === "saved") {
        setProgress(uiText("Connecting to host…"));
        const saved = await raceLifetime(
          attempt.lifetime,
          loadRelayTarget(target.savedId).catch(() => {
            if (coordinator.isAttemptCurrent(attempt)) {
              setPairing(false);
              setNeedsInvitation(true);
            }
            throw new RelayError("AUTH_REQUIRED");
          }),
        );
        if (!coordinator.isAttemptCurrent(attempt)) return;
        const active = new ActiveRelay(saved.target, saved.identity);
        if (!coordinator.setPreInstallAbort(attempt, () => closeOwnedPrimary(active))) {
          await active.close().catch(() => {});
          return;
        }
        try {
          await raceLifetime(attempt.lifetime, active.session());
          if (!coordinator.isAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
          sessionStorage.setItem(RELAY_ACTIVE_SESSION_KEY, target.savedId);
          void android?.setActiveRelayTargetId(target.savedId).catch(() => {});
          await raceLifetime(attempt.lifetime, installPrimaryRelay(active));
          if (!coordinator.isAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
          installedRelay = active;
          connectedId = target.savedId;
          connectedEnvironmentId = saved.target.environmentId;
        } catch (error) {
          await closeOwnedPrimary(active);
          throw error;
        }
      } else {
        const invitation = target.invitation;
        let identity = pairIdentity.current;
        if (!identity) {
          identity = await raceLifetime(attempt.lifetime, createIdentity());
          if (!coordinator.isPairingAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
          pairIdentity.current = identity;
        }
        if (!connection.current?.session.active) {
          setProgress(uiText("Discovering relay network…"));
          const network = await raceLifetime(
            attempt.lifetime,
            discoverNetwork({
              bootstrapUrls: invitation.bootstrapUrls,
              rootPublicKey: invitation.networkRootPublicKey,
              minimumRevision: invitation.minimumRevision,
              lifetime: pairingLifetime,
            }),
          );
          if (!coordinator.isPairingAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
          setProgress(uiText("Connecting to host…"));
          const admission = await raceLifetime(attempt.lifetime, createIdentity());
          if (!coordinator.isPairingAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
          const openedConnection = await raceLifetime(
            attempt.lifetime,
            connectViewer({
              lifetime: pairingLifetime,
              target: {
                network,
                hostPublicKey: invitation.hostPublicKey,
                environmentId: invitation.environmentId,
                locator: invitation.locator,
                preferredNodeId: invitation.nodeId,
                deviceIdentity: identity,
                tickets: [
                  {
                    nodeId: invitation.nodeId,
                    registrationId: invitation.registrationId,
                    token: invitation.inviteTicket,
                    expiresAt: invitation.expiresAt,
                    admissionIdentity: admission,
                  },
                ],
                paired: false,
              },
              dial: (node, resources) => connectBrowser(node.url, resources),
            }).then((opened) => {
              if (!coordinator.isPairingAttemptCurrent(attempt)) {
                void opened.close().catch(() => {});
                throw new RelayError("UNAVAILABLE");
              }
              return opened;
            }),
          );
          if (!coordinator.isPairingAttemptCurrent(attempt)) {
            await openedConnection.close().catch(() => {});
            throw new RelayError("UNAVAILABLE");
          }
          connection.current = openedConnection;
          pairNetwork.current = network;
          const pendingConnection = openedConnection;
          void pendingConnection.session.closed.then(() => {
            if (
              connection.current !== pendingConnection ||
              !coordinator.handlePendingConnectionClosed(pairingLifetime)
            )
              return;
            connection.current = undefined;
            intentRef.current = undefined;
            initial = undefined;
            pairIdentity.current = undefined;
            pairNetwork.current = undefined;
            setSecondFactor("");
            setSecondFactorRequired(false);
            setPairing(false);
            setNeedsInvitation(true);
            setProgress("");
            setErrorMessage(
              uiText(
                "The relay connection could not be completed. Check connectivity or ask the host for a fresh invitation.",
              ),
            );
          });
        }
        const held = connection.current,
          network = pairNetwork.current;
        if (!held || !network || !coordinator.isPairingAttemptCurrent(attempt)) {
          throw new RelayError("UNAVAILABLE");
        }
        setProgress(uiText("Authenticating…"));
        const auth = await raceLifetime(
          attempt.lifetime,
          held.session.authenticate({
            environmentId: invitation.environmentId,
            operation: "pair",
            credential: invitation.pairingSecret,
            ...(submittedSecondFactor ? { secondFactor: submittedSecondFactor } : {}),
          }),
        );
        if (!coordinator.isPairingAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
        const id = opaque(
          sha256(
            concatenate(
              utf8.encode("CafeCode/relay/browser-target/v1\0"),
              unopaque(invitation.networkId, 32),
              unopaque(invitation.hostPublicKey, 32),
            ),
          ),
        );
        const savedTarget = {
          id,
          networkId: invitation.networkId,
          rootPublicKey: invitation.networkRootPublicKey,
          bootstrapUrls: invitation.bootstrapUrls,
          minimumRevision: network.revision,
          hostPublicKey: invitation.hostPublicKey,
          environmentId: invitation.environmentId,
          locator: invitation.locator,
          preferredNodeId: held.nodeId,
          bearerToken: auth.bearerToken,
          tickets: savedTransportTickets(held),
        };
        try {
          await saveRelayTarget(savedTarget, identity, lifetime.signal);
          sessionStorage.setItem(RELAY_ACTIVE_SESSION_KEY, id);
          void android?.setActiveRelayTargetId(id).catch(() => {});
        } catch {
          await held.close();
          throw new RelayError("AUTH_INDETERMINATE");
        }
        if (!coordinator.isPairingAttemptCurrent(attempt)) {
          await held.close().catch(() => {});
          if (connection.current === held) connection.current = undefined;
          throw new RelayError("UNAVAILABLE");
        }
        const active = new ActiveRelay(
          savedTarget,
          identity,
          held,
          pairingLifetime,
          undefined,
          network,
        );
        try {
          await raceLifetime(attempt.lifetime, installPrimaryRelay(active));
          if (!coordinator.isPairingAttemptCurrent(attempt)) throw new RelayError("UNAVAILABLE");
        } catch (error) {
          await closeOwnedPrimary(active);
          if (connection.current === held) connection.current = undefined;
          pairIdentity.current = undefined;
          pairNetwork.current = undefined;
          expiryCleanup.current?.();
          expiryCleanup.current = undefined;
          coordinator.retirePairing(pairingLifetime);
          const recovery = coordinator.failReady(attempt, {
            connectedId: id,
            sessionSavedId: readSessionActiveId(),
            hasAndroidBridge: android !== undefined,
          });
          if (recovery) applyReadyFailureRecovery(recovery);
          throw error;
        }
        expiryCleanup.current?.();
        expiryCleanup.current = undefined;
        if (connection.current === held) connection.current = undefined;
        pairIdentity.current = undefined;
        pairNetwork.current = undefined;
        installedRelay = active;
        connectedId = id;
        connectedEnvironmentId = invitation.environmentId;
      }
      const previousLocation = readBrowserLocation();
      if (
        !coordinator.handoffToReady(attempt, {
          connectedId,
          closeInstalledRelay: () => closeOwnedPrimary(installedRelay),
          restoreLocation: previousLocation,
        })
      ) {
        await closeOwnedPrimary(installedRelay);
        return;
      }
      intentRef.current = coordinator.getIntent();
      initial = coordinator.getIntent();
      setSecondFactor("");
      setSecondFactorRequired(false);
      setProgress(uiText("Opening Cafe…"));
      const savedPath = readRelayTargetLastPath(connectedId, connectedEnvironmentId);
      window.history.replaceState(null, "", savedPath ?? "/");
      try {
        await ready();
        if (!coordinator.completeReady(attempt)) return;
        intentRef.current = undefined;
        initial = undefined;
      } catch (error) {
        await closeOwnedPrimary(installedRelay);
        const recovery = coordinator.failReady(attempt, {
          connectedId,
          sessionSavedId: readSessionActiveId(),
          hasAndroidBridge: android !== undefined,
        });
        if (!recovery) return;
        restoreBrowserLocation(previousLocation);
        applyReadyFailureRecovery(recovery);
        setErrorMessage(
          error instanceof RelayError && error.code === "NOT_FOUND"
            ? uiText("Update Cafe Code on the host computer to open its web app.")
            : uiText("The host connected, but its web app could not be opened."),
        );
      }
    } catch (error) {
      if (!coordinator.isAttemptCurrent(attempt)) return;
      if (
        error instanceof RelayError &&
        ["SECOND_FACTOR_REQUIRED", "SECOND_FACTOR_REJECTED", "SECOND_FACTOR_LOCKED"].includes(
          error.code,
        )
      ) {
        setSecondFactorRequired(true);
        if (error.code === "SECOND_FACTOR_REQUIRED") {
          setInfoMessage(
            uiText("Enter an authenticator code or recovery code, then connect again."),
          );
        } else if (error.code === "SECOND_FACTOR_LOCKED") {
          setErrorMessage(uiText("Authenticator codes are locked. Use an unused recovery code."));
        } else {
          setErrorMessage(
            uiText(
              "That code was not accepted. Enter a new authenticator code or an unused recovery code.",
            ),
          );
        }
      } else if (error instanceof RelayError && error.code === "AUTH_INDETERMINATE") {
        if (coordinator.handleIndeterminateAuth(attempt)) {
          expiryCleanup.current?.();
          expiryCleanup.current = undefined;
          intentRef.current = undefined;
          initial = undefined;
          void connection.current?.close();
          connection.current = undefined;
          pairIdentity.current = undefined;
          pairNetwork.current = undefined;
        }
        setPairing(false);
        setNeedsInvitation(true);
        setErrorMessage(
          uiText(
            "The sign-in response was lost. Ask the host for a new invitation; this credential will not be retried automatically.",
          ),
        );
      } else if (error instanceof RelayError && error.code === "AUTH_REQUIRED") {
        setErrorMessage(
          uiText(
            "This browser session cannot reconnect. Create a fresh invitation in Cafe on your computer.",
          ),
        );
      } else if (error instanceof RelayError && error.code === "NOT_FOUND") {
        setErrorMessage(
          uiText(
            "Could not find that computer on the relay. Confirm Relay is turned on in Cafe on your computer, then create a fresh invitation.",
          ),
        );
      } else if (
        error instanceof RelayError &&
        (error.code === "AUTH_REJECTED" || error.code === "AUTH_DENIED")
      ) {
        setErrorMessage(
          uiText(
            "The host rejected this pairing link (it may already be used or revoked). Create a fresh invitation in Cafe on your computer.",
          ),
        );
      } else if (error instanceof RelayError && error.code === "EXPIRED") {
        setErrorMessage(
          uiText(
            "This invitation expired before pairing completed. Create a new pairing link in Cafe on your computer.",
          ),
        );
      } else if (
        error instanceof RelayError &&
        ["HOST_IDENTITY_MISMATCH", "NETWORK_MISMATCH", "ENVIRONMENT_MISMATCH"].includes(error.code)
      ) {
        setErrorMessage(
          uiText(
            "The relay host identity did not match this invitation. Create a fresh invitation in Cafe on your computer.",
          ),
        );
      } else if (error instanceof RelayError) {
        setErrorMessage(
          uiText(
            "Could not connect to the relay ({code}). Check internet connectivity and confirm Relay is connected on your computer.",
            { code: error.code },
          ),
        );
      } else {
        setErrorMessage(
          uiText(
            "The relay connection could not be completed. Check connectivity or ask the host for a fresh invitation.",
          ),
        );
      }
    } finally {
      if (coordinator.finishAttempt(attempt)) {
        busyRef.current = false;
        setBusy(false);
        setProgress("");
      }
    }
  };
  const autoConnect = useEffectEvent(connect);
  useEffect(() => {
    const coordinator = coordinatorRef.current;
    if (
      !coordinator ||
      !android ||
      !androidReady ||
      !choosing ||
      savedState !== "ready" ||
      !selectedId ||
      initialEntryMode !== null ||
      showAddForm ||
      pairing ||
      busy ||
      autoConnectAttempted.current ||
      !coordinator.canAutoConnect()
    ) {
      return;
    }
    autoConnectAttempted.current = true;
    coordinator.suppressAutoConnect();
    void autoConnect();
  }, [
    android,
    androidReady,
    busy,
    choosing,
    initialEntryMode,
    pairing,
    savedState,
    selectedId,
    showAddForm,
  ]);
  const pasteFromClipboard = async () => {
    const coordinator = coordinatorRef.current;
    if (!android || !coordinator?.canAcceptInvitation() || busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    clearStatusMessage();
    try {
      const text = await android.readClipboardText();
      if (!coordinator.viewLifetime.active) return;
      if (!text) {
        setErrorMessage(uiText("Clipboard is empty. Copy a relay invitation link first."));
        return;
      }
      setInvitationText(text);
      acceptInvitationUrl(text);
    } catch {
      if (coordinator.viewLifetime.active) {
        setErrorMessage(
          uiText("Could not read clipboard. Paste the invitation link or scan the QR code."),
        );
      }
    } finally {
      if (coordinator.viewLifetime.active && !coordinator.hasActiveConnectAttempt()) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const scanQrCode = async () => {
    const coordinator = coordinatorRef.current;
    if (!android || !coordinator?.canAcceptInvitation() || busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    clearStatusMessage();
    try {
      const scanned = await android.scanQrCode();
      if (scanned && coordinator.viewLifetime.active) {
        acceptInvitationUrl(scanned);
      }
    } catch {
      if (coordinator.viewLifetime.active) {
        setErrorMessage(
          uiText("QR scanning could not be completed. Paste the invitation link instead."),
        );
      }
    } finally {
      if (coordinator.viewLifetime.active && !coordinator.hasActiveConnectAttempt()) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const removeSelectedTarget = async () => {
    const coordinator = coordinatorRef.current;
    if (
      !coordinator?.viewLifetime.active ||
      coordinator.hasActiveConnectAttempt() ||
      busy ||
      busyRef.current ||
      !selectedId
    ) {
      return;
    }
    const targetToRemove = selectedId;
    busyRef.current = true;
    setBusy(true);
    clearStatusMessage();
    try {
      await removeRelayTarget(targetToRemove);
      removeRelayTargetLabel(targetToRemove);
      removeRelayTargetLastPath(targetToRemove);
      if (android) {
        const currentActive = await android.getActiveRelayTargetId().catch(() => null);
        if (currentActive === targetToRemove) {
          await android.setActiveRelayTargetId(null).catch(() => {});
        }
      }
      if (!coordinator.viewLifetime.active) return;
      const nextIds = savedIds.filter((id) => id !== targetToRemove);
      setSavedIds(nextIds);
      setSelectedId(nextIds[0] ?? "");
      if (nextIds.length === 0) {
        setNeedsInvitation(true);
      }
    } catch {
      if (coordinator.viewLifetime.active) {
        setErrorMessage(uiText("Could not remove the saved connection."));
      }
    } finally {
      if (coordinator.viewLifetime.active && !coordinator.hasActiveConnectAttempt()) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const checkingSaved = !androidReady || (choosing && !pairing && savedState === "loading");
  const isChoosingSaved = choosing && !pairing && !needsInvitation && !showAddForm;
  const showSetup =
    !checkingSaved &&
    !pairing &&
    (needsInvitation || showAddForm || (choosing && savedIds.length === 0));
  const statusBanner = statusMessage ? (
    <p
      role={statusMessage.tone === "error" ? "alert" : "status"}
      data-tone={statusMessage.tone}
      className={
        statusMessage.tone === "error"
          ? "rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive-foreground"
          : "rounded-lg border border-info/40 bg-info/10 px-3.5 py-2.5 text-sm text-info-foreground"
      }
    >
      {statusMessage.text}
    </p>
  ) : progress ? (
    <p
      role="status"
      className="rounded-lg border bg-muted/40 px-3.5 py-2.5 text-sm text-muted-foreground"
    >
      {progress}
    </p>
  ) : null;
  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center gap-6 p-6 sm:p-8">
        <div className="flex flex-col gap-3">
          <p className="text-sm font-medium text-muted-foreground">
            {android ? uiText("Cafe Code Remote") : uiText("Relay preview")}
          </p>
          <h1 className="text-2xl font-semibold">
            {showSetup
              ? android
                ? uiText("Pair this phone with Cafe")
                : uiText("Start in Cafe on your computer")
              : pairing
                ? android
                  ? uiText("Pair this phone with Cafe")
                  : uiText("Pair this browser with Cafe")
                : uiText("Reconnect to your Cafe computer")}
          </h1>
          <p className="text-muted-foreground">
            {showSetup
              ? android
                ? uiText(
                    "Scan the QR code or paste a relay invitation link from Cafe on your computer.",
                  )
                : uiText(
                    "You need a pairing link from the computer running Cafe. There is no code to enter on this page yet.",
                  )
              : pairing
                ? uiText(
                    "Your invitation is ready. Connect to open Cafe from the computer that sent you this link.",
                  )
                : android
                  ? uiText("Reconnect using the connection saved in Android Keystore.")
                  : uiText("Reconnect using the connection saved in this browser tab.")}
          </p>
        </div>
        {checkingSaved ? (
          <p role="status">
            {android
              ? uiText("Checking saved connections…")
              : uiText("Checking this browser for paired computers…")}
          </p>
        ) : null}
        {showSetup ? (
          <>
            {android ? (
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void scanQrCode()}
                    className="w-full"
                  >
                    {uiText("Scan QR code")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void pasteFromClipboard()}
                    className="w-full"
                  >
                    {uiText("Paste from clipboard")}
                  </Button>
                </div>
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    acceptInvitationUrl(invitationText);
                  }}
                >
                  <label className="flex flex-col gap-2 text-sm">
                    {uiText("Relay invitation link")}
                    <Input
                      value={invitationText}
                      onChange={(event) => setInvitationText(event.target.value)}
                      placeholder={uiText("https://...")}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy}
                    />
                  </label>
                  <Button
                    type="submit"
                    variant="outline"
                    disabled={busy || !invitationText.trim()}
                    className="w-full"
                  >
                    {uiText("Use invitation link")}
                  </Button>
                </form>
                {savedIds.length > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setShowAddForm(false);
                      setNeedsInvitation(false);
                      clearStatusMessage();
                    }}
                    className="w-full"
                  >
                    {uiText("Back to saved connections")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {statusBanner}
            <ol className="list-decimal space-y-3 pl-5">
              <li>{uiText("Open a relay-enabled Cafe build on your computer.")}</li>
              <li>
                {uiText(
                  "Go to Settings → Connections, turn on Relay, then create a relay invitation.",
                )}
              </li>
              <li>
                {android
                  ? uiText(
                      "Show the QR code or copy the link. Invitations expire after five minutes.",
                    )
                  : uiText(
                      "Open the complete invitation link in this browser. It expires after five minutes.",
                    )}
              </li>
            </ol>
            {!android ? (
              <div className="rounded-xl border bg-muted/30 p-4">
                <h2 className="mb-2 font-medium">{uiText("Don't see Relay?")}</h2>
                <p className="text-sm text-muted-foreground">
                  {uiText(
                    "Use a Cafe build with relay support on the host. This browser page cannot turn on hosting for that computer.",
                  )}
                </p>
              </div>
            ) : null}
          </>
        ) : !checkingSaved ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void connect();
            }}
          >
            {isChoosingSaved ? (
              <label className="flex flex-col gap-2">
                {uiText("Paired computer")}
                <Select
                  value={selectedId}
                  onValueChange={(value) => setSelectedId(value ?? "")}
                  disabled={busy}
                  items={savedIds.map((id) => ({ value: id, label: formatRelayTargetLabel(id) }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {savedIds.map((id) => (
                      <SelectItem key={id} value={id}>
                        {formatRelayTargetLabel(id)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : null}
            {pairing && secondFactorRequired ? (
              <label className="flex flex-col gap-2">
                {uiText("Authenticator or recovery code")}
                <Input
                  value={secondFactor}
                  onChange={(event) => setSecondFactor(event.target.value)}
                  autoFocus
                  autoComplete="one-time-code"
                  maxLength={128}
                  disabled={busy}
                  required
                  aria-describedby="relay-two-factor-help"
                />
                <span id="relay-two-factor-help" className="text-sm text-muted-foreground">
                  {uiText(
                    "Use your authenticator app or a Cafe recovery code. This is separate from the pairing link.",
                  )}
                </span>
              </label>
            ) : null}
            <Button
              type="submit"
              disabled={busy || (isChoosingSaved && !selectedId)}
              className="w-full"
            >
              {busy ? uiText("Connecting…") : uiText("Connect")}
            </Button>
            {android && busy && isChoosingSaved ? (
              <Button type="button" variant="outline" onClick={cancelConnect} className="w-full">
                {uiText("Cancel")}
              </Button>
            ) : null}
            {android && isChoosingSaved ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setShowAddForm(true);
                    clearStatusMessage();
                  }}
                  className="flex-1"
                >
                  {uiText("Pair another computer")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || !selectedId}
                  onClick={() => void removeSelectedTarget()}
                >
                  {uiText("Remove")}
                </Button>
              </div>
            ) : null}
            {android && pairing ? (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  const cancelled = coordinatorRef.current?.cancelPairing(savedIds.length > 0);
                  if (!cancelled) return;
                  autoConnectAttempted.current = true;
                  expiryCleanup.current?.();
                  expiryCleanup.current = undefined;
                  void connection.current?.close();
                  connection.current = undefined;
                  pairIdentity.current = undefined;
                  pairNetwork.current = undefined;
                  intentRef.current = cancelled.intent;
                  initial = cancelled.intent;
                  setPairing(false);
                  setSecondFactor("");
                  setSecondFactorRequired(false);
                  setShowAddForm(savedIds.length === 0);
                  clearStatusMessage();
                }}
                className="w-full"
              >
                {uiText("Cancel pairing")}
              </Button>
            ) : null}
          </form>
        ) : null}
        {!showSetup ? statusBanner : null}
        <details className="border-t pt-4 text-sm text-muted-foreground">
          <summary className="cursor-pointer">{uiText("How this connection is protected")}</summary>
          <p className="mt-3">
            {uiText(
              "Your trusted Cafe host authenticates this device. Relays carry encrypted traffic and can observe connection addresses, timing and volume.",
            )}
          </p>
        </details>
      </div>
    </main>
  );
}
