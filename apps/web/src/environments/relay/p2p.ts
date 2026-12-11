import { randomOpaque } from "@cafecode/relay/bytes";
import type { connectViewer } from "@cafecode/relay/client";
import type { RelayIdentity } from "@cafecode/relay/crypto";
import {
  DirectCircuit,
  RELAY_DIRECT_CHUNK_BYTES,
  RELAY_DIRECT_HIGH_WATER_BYTES,
  RELAY_DIRECT_LOW_WATER_BYTES,
  type DirectDataChannel,
} from "@cafecode/relay/directCircuit";
import { RelayError } from "@cafecode/relay/errors";
import { Lifetime } from "@cafecode/relay/lifetime";
import {
  P2pAcceptMetadata,
  readP2pSignals,
  RELAY_P2P_CHANNEL_LABEL,
  RELAY_P2P_LIMITS,
  RELAY_P2P_SIGNAL_PATH,
  type P2pSignalMessage,
  writeP2pSignal,
} from "@cafecode/relay/p2p";
import { canonicalBytes, readCanonical } from "@cafecode/relay/protocol";
import { RelaySession, type RelayStream } from "@cafecode/relay/session";
import { relayResources } from "@cafecode/relay/wire";

const MAX_EARLY_DATA_CHUNKS = 64;
const MAX_EARLY_DATA_BYTES = 512 * 1024;

export interface P2pDialerInput {
  readonly session: RelaySession;
  readonly target: {
    readonly networkId: string;
    readonly hostPublicKey: string;
    readonly environmentId: string;
    readonly locator: string;
    readonly preferredNodeId: string;
    readonly bearerToken: string;
  };
  readonly identity: RelayIdentity;
  readonly admissionIdentity: RelayIdentity;
  readonly signal: AbortSignal;
}

export type P2pUpgradeResult = Awaited<ReturnType<typeof connectViewer>>;
export type P2pDialer = (input: P2pDialerInput) => Promise<P2pUpgradeResult>;

export class BrowserDirectDataChannel implements DirectDataChannel {
  private readonly pc: RTCPeerConnection;
  private readonly dc: RTCDataChannel;
  private readonly earlyData: Uint8Array[] = [];
  private earlyDataBytes = 0;
  private closed = false;
  private closeNotified = false;
  private messageListener: ((bytes: Uint8Array) => void) | undefined;
  private drainListener: (() => void) | undefined;
  private closeListener: (() => void) | undefined;
  private readonly onPcStateChange: () => void;

  constructor(pc: RTCPeerConnection, dc: RTCDataChannel) {
    this.pc = pc;
    this.dc = dc;
    this.dc.binaryType = "arraybuffer";
    this.dc.bufferedAmountLowThreshold = RELAY_DIRECT_LOW_WATER_BYTES;

    this.onPcStateChange = () => {
      if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") {
        this.close();
      }
    };
    this.pc.addEventListener("connectionstatechange", this.onPcStateChange);

    this.dc.onmessage = (event) => {
      if (this.closed) return;
      let bytes: Uint8Array;
      if (event.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(event.data);
      } else if (ArrayBuffer.isView(event.data)) {
        bytes = new Uint8Array(
          event.data.buffer,
          event.data.byteOffset,
          event.data.byteLength,
        ).slice();
      } else {
        this.close();
        return;
      }
      if (bytes.byteLength === 0 || bytes.byteLength > RELAY_DIRECT_CHUNK_BYTES) {
        this.close();
        return;
      }
      if (this.messageListener) {
        this.messageListener(bytes);
        return;
      }
      if (
        this.earlyData.length >= MAX_EARLY_DATA_CHUNKS ||
        this.earlyDataBytes + bytes.byteLength > MAX_EARLY_DATA_BYTES
      ) {
        this.close();
        return;
      }
      this.earlyData.push(bytes);
      this.earlyDataBytes += bytes.byteLength;
    };
    this.dc.onbufferedamountlow = () => {
      if (!this.closed) this.drainListener?.();
    };
    this.dc.onclose = () => this.close();
    this.dc.onerror = () => this.close();
  }

  get bufferedAmount(): number {
    return this.dc.bufferedAmount;
  }

  send(bytes: Uint8Array): boolean {
    if (
      this.closed ||
      this.dc.readyState !== "open" ||
      bytes.byteLength === 0 ||
      bytes.byteLength > RELAY_DIRECT_CHUNK_BYTES ||
      this.dc.bufferedAmount >= RELAY_DIRECT_HIGH_WATER_BYTES
    ) {
      return false;
    }
    try {
      this.dc.send(bytes.slice().buffer);
      return true;
    } catch {
      return false;
    }
  }

  onMessage(listener: (bytes: Uint8Array) => void): void {
    this.messageListener = listener;
    if (this.earlyData.length > 0 && !this.closed) {
      const queued = this.earlyData.splice(0);
      this.earlyDataBytes = 0;
      for (const chunk of queued) {
        if (this.closed) break;
        listener(chunk);
      }
    }
  }

  onDrain(listener: () => void): void {
    this.drainListener = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
    if (this.closed && !this.closeNotified) {
      this.closeNotified = true;
      queueMicrotask(() => listener());
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.earlyData.length = 0;
    this.earlyDataBytes = 0;
    this.pc.removeEventListener("connectionstatechange", this.onPcStateChange);
    this.dc.onmessage = null;
    this.dc.onbufferedamountlow = null;
    this.dc.onclose = null;
    this.dc.onerror = null;
    try {
      this.dc.close();
    } catch {
      /* Ignore already-closed DataChannel. */
    }
    try {
      this.pc.close();
    } catch {
      /* Ignore already-closed PeerConnection. */
    }
    if (this.closeListener && !this.closeNotified) {
      this.closeNotified = true;
      this.closeListener();
    }
  }
}

export async function upgradeSessionToP2p(input: P2pDialerInput): Promise<P2pUpgradeResult> {
  if (typeof RTCPeerConnection === "undefined" || input.signal.aborted) {
    throw new RelayError("UNAVAILABLE");
  }

  const handshakeLifetime = new Lifetime();
  const deadline = handshakeLifetime.deadline(RELAY_P2P_LIMITS.handshakeMs);
  const controller = new AbortController();
  const abortHandshake = () => controller.abort(new RelayError("UNAVAILABLE"));
  input.signal.addEventListener("abort", abortHandshake, { once: true });
  deadline.signal.addEventListener("abort", abortHandshake, { once: true });

  let stream: RelayStream | undefined;
  let pc: RTCPeerConnection | undefined;
  let channel: BrowserDirectDataChannel | undefined;
  let directSession: RelaySession | undefined;
  let succeeded = false;

  try {
    stream = await input.session.open(
      "rpc",
      { method: "GET", path: RELAY_P2P_SIGNAL_PATH, headers: [] },
      controller.signal,
    );
    const accept = readCanonical(P2pAcceptMetadata, canonicalBytes(await stream.metadata));
    if (controller.signal.aborted) throw new RelayError("UNAVAILABLE");

    pc = new RTCPeerConnection({
      iceServers: accept.stunUrls.length ? [{ urls: [...accept.stunUrls] }] : [],
    });
    const dc = pc.createDataChannel(RELAY_P2P_CHANNEL_LABEL, { ordered: true });
    channel = new BrowserDirectDataChannel(pc, dc);

    let resolveDcOpen!: () => void;
    let rejectDcOpen!: (err: Error) => void;
    const dcOpen = new Promise<void>((resolve, reject) => {
      resolveDcOpen = resolve;
      rejectDcOpen = reject;
    });
    void dcOpen.catch(() => {});

    const onEarlyClose = () => rejectDcOpen(new RelayError("UNAVAILABLE"));
    const onDcOpen = () => {
      dc.removeEventListener("close", onEarlyClose);
      dc.removeEventListener("error", onEarlyClose);
      resolveDcOpen();
    };
    if (dc.readyState === "open") {
      resolveDcOpen();
    } else {
      dc.addEventListener("open", onDcOpen, { once: true });
      dc.addEventListener("close", onEarlyClose, { once: true });
      dc.addEventListener("error", onEarlyClose, { once: true });
    }

    const activePc = pc;
    const activeStream = stream;
    const viewerNonce = randomOpaque(16);
    let offerSent = false;
    let signalingEnded = false;
    let sentCandidates = 0;
    const queuedLocal: P2pSignalMessage[] = [];
    const flushLocal = async (msg: P2pSignalMessage, fin = false) => {
      if (signalingEnded || controller.signal.aborted || !activeStream.active) return;
      await writeP2pSignal(activeStream, msg, fin);
      if (fin) signalingEnded = true;
    };

    activePc.onicecandidate = (event) => {
      if (signalingEnded || controller.signal.aborted) return;
      let message: P2pSignalMessage | undefined;
      if (event.candidate) {
        if (!event.candidate.candidate || sentCandidates >= RELAY_P2P_LIMITS.maxCandidates) {
          return;
        }
        sentCandidates += 1;
        message = {
          type: "candidate",
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid ?? null,
          sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
        };
      } else {
        message = { type: "end" };
      }
      if (!offerSent) {
        queuedLocal.push(message);
        return;
      }
      void flushLocal(message, message.type === "end").catch(() => {});
    };

    const offer = await activePc.createOffer();
    await activePc.setLocalDescription(offer);
    const localSdp = activePc.localDescription?.sdp ?? offer.sdp;
    if (!localSdp || localSdp.length > RELAY_P2P_LIMITS.maxSdpBytes || controller.signal.aborted) {
      throw new RelayError("UNAVAILABLE");
    }

    let gotAnswer = false;
    let remoteDescSet = false;
    let remoteCandidates = 0;
    const queuedRemote: RTCIceCandidateInit[] = [];
    const readLoop = readP2pSignals(
      activeStream,
      async (msg) => {
        if (controller.signal.aborted) throw new RelayError("UNAVAILABLE");
        if (msg.type === "answer") {
          if (gotAnswer) throw new RelayError("PROTOCOL_ERROR");
          gotAnswer = true;
          await activePc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
          remoteDescSet = true;
          for (const pending of queuedRemote.splice(0)) {
            await activePc.addIceCandidate(pending);
          }
          return;
        }
        if (msg.type === "candidate") {
          remoteCandidates += 1;
          if (remoteCandidates > RELAY_P2P_LIMITS.maxCandidates) {
            throw new RelayError("PROTOCOL_ERROR");
          }
          const candidateInit: RTCIceCandidateInit = {
            candidate: msg.candidate,
            ...(msg.sdpMid !== null ? { sdpMid: msg.sdpMid } : {}),
            ...(msg.sdpMLineIndex !== null ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
          };
          if (remoteDescSet) {
            await activePc.addIceCandidate(candidateInit);
          } else {
            queuedRemote.push(candidateInit);
          }
          return;
        }
        if (msg.type === "end") {
          return;
        }
        if (msg.type === "abort") {
          throw new RelayError("UNAVAILABLE");
        }
        throw new RelayError("PROTOCOL_ERROR");
      },
      controller.signal,
    );
    void readLoop.catch(() => {});

    await writeP2pSignal(activeStream, {
      type: "offer",
      sdp: localSdp,
      viewerNonce,
      admissionPublicKey: input.admissionIdentity.publicKey,
    });
    offerSent = true;
    for (const queued of queuedLocal.splice(0)) {
      await flushLocal(queued, queued.type === "end");
    }

    const abortedPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new RelayError("UNAVAILABLE"));
        return;
      }
      controller.signal.addEventListener("abort", () => reject(new RelayError("UNAVAILABLE")), {
        once: true,
      });
    });
    void abortedPromise.catch(() => {});

    const readFailed = readLoop.then(
      () =>
        gotAnswer ? new Promise<never>(() => {}) : Promise.reject(new RelayError("INCOMPLETE")),
      (error) => Promise.reject(error),
    );
    void readFailed.catch(() => {});

    await Promise.race([dcOpen, readFailed, abortedPromise]);
    if (controller.signal.aborted) throw new RelayError("UNAVAILABLE");

    signalingEnded = true;
    activePc.onicecandidate = null;

    const circuit = new DirectCircuit({
      channel,
      resources: relayResources(),
      networkId: input.target.networkId,
      offer: {
        locator: input.target.locator,
        registrationId: accept.directNonce,
        viewerCircuitNonce: viewerNonce,
        admissionPublicKey: input.admissionIdentity.publicKey,
        recovery: false,
      },
      direction: "viewer",
    });

    directSession = await RelaySession.open({
      circuit,
      direction: "viewer",
      identity: input.identity,
      expectedHostKey: input.target.hostPublicKey,
    });

    const auth = await directSession.authenticate({
      environmentId: input.target.environmentId,
      operation: "resume",
      credential: input.target.bearerToken,
    });
    if (input.signal.aborted) throw new RelayError("UNAVAILABLE");
    if (auth.environmentId !== input.target.environmentId) {
      throw new RelayError("ENVIRONMENT_MISMATCH");
    }

    succeeded = true;
    const ownedSession = directSession;
    const ownedPc = pc;
    return {
      session: ownedSession,
      close: async () => {
        await ownedSession.close();
        try {
          ownedPc.close();
        } catch {
          /* Ignore already-closed PeerConnection. */
        }
      },
      nodeId: input.target.preferredNodeId,
      registrationId: accept.directNonce,
      admissionIdentity: input.admissionIdentity,
    };
  } finally {
    deadline.cancel();
    input.signal.removeEventListener("abort", abortHandshake);
    deadline.signal.removeEventListener("abort", abortHandshake);
    stream?.retire();
    if (!succeeded) {
      try {
        await directSession?.close();
      } catch {
        /* Ignore failed close on cleanup. */
      }
      channel?.close();
      try {
        pc?.close();
      } catch {
        /* Ignore already-closed PeerConnection. */
      }
    }
    await handshakeLifetime.close();
  }
}
