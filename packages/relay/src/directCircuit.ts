import type { AbortOptions, MessageStream } from "@libp2p/interface";
import type { CircuitBindingOffer, SecureCircuit } from "./circuit.ts";
import { secureChannel, type RelayIdentity } from "./crypto.ts";
import { RelayError, requireRelay } from "./errors.ts";
import { Lifetime } from "./lifetime.ts";
import { RELAY_LIMITS } from "./limits.ts";
import { RelayNoiseStream } from "./noiseStream.ts";
import type { RelayResources } from "./wire.ts";

export const RELAY_DIRECT_CHUNK_BYTES = 16_384;
export const RELAY_DIRECT_HIGH_WATER_BYTES = 512_000;
export const RELAY_DIRECT_LOW_WATER_BYTES = 256_000;

export interface DirectDataChannel {
  readonly bufferedAmount: number;
  send(bytes: Uint8Array): boolean;
  onMessage(listener: (bytes: Uint8Array) => void): void;
  onDrain(listener: () => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

export interface DirectCircuitInput {
  readonly channel: DirectDataChannel;
  readonly resources: RelayResources;
  readonly networkId: string;
  readonly offer: CircuitBindingOffer;
  readonly direction: "viewer" | "host";
}

/**
 * End-to-end Noise XX circuit running over a direct RTCDataChannel rather than
 * an outer relay leg. Preserves host pinning, budgets, and partial-record caps.
 */
export class DirectCircuit implements SecureCircuit {
  readonly clock: RelayResources["clock"];
  readonly offer: CircuitBindingOffer;
  readonly raw: RelayNoiseStream;
  private readonly lifetime: Lifetime;
  private readonly resources: RelayResources;
  private readonly networkId: string;
  private readonly direction: "viewer" | "host";
  private readonly channel: DirectDataChannel;
  private readonly release: () => void;
  private active = true;
  private secured = false;
  private cancelPartial: (() => void) | undefined;

  constructor(input: DirectCircuitInput) {
    this.clock = input.resources.clock;
    this.resources = input.resources;
    this.networkId = input.networkId;
    this.offer = input.offer;
    this.direction = input.direction;
    this.channel = input.channel;
    const owner = input.resources.owners.reserve();
    requireRelay(owner, "BUSY");
    const pending = input.resources.pending.reserve(RELAY_LIMITS.ownerPendingBytes);
    if (!pending) {
      owner();
      requireRelay(false, "BUSY");
    }
    this.release = () => {
      owner();
      pending();
    };
    this.lifetime = new Lifetime(() => this.retire(), input.resources.clock);
    this.raw = new RelayNoiseStream(
      input.direction,
      {
        write: (data) => {
          if (!this.active) throw new RelayError("UNAVAILABLE");
          if (this.channel.bufferedAmount >= RELAY_DIRECT_HIGH_WATER_BYTES) {
            return { sentBytes: 0, canSendMore: false };
          }
          const size = Math.min(data.byteLength, RELAY_DIRECT_CHUNK_BYTES);
          if (!size) return { sentBytes: 0, canSendMore: true };
          if (!this.channel.send(data.subarray(0, size))) {
            return { sentBytes: 0, canSendMore: false };
          }
          return {
            sentBytes: size,
            canSendMore: this.channel.bufferedAmount < RELAY_DIRECT_HIGH_WATER_BYTES,
          };
        },
        reset: () => this.retire(),
        pause: () => {},
        resume: () => {},
        close: async () => {
          this.retire();
        },
      },
      () => {
        this.cancelPartial?.();
        this.cancelPartial = undefined;
      },
    );
    this.channel.onDrain(() => {
      if (this.active) this.raw.onMuxerDrain();
    });
    this.channel.onMessage((bytes) => {
      if (!this.active) return;
      try {
        requireRelay(bytes.byteLength > 0 && bytes.byteLength <= RELAY_DIRECT_CHUNK_BYTES);
        this.raw.receive(bytes);
        if (this.active && this.raw.pendingRecordBytes > 0 && !this.cancelPartial) {
          this.cancelPartial = this.lifetime.later(RELAY_LIMITS.partialRecordMs, () =>
            this.retire(),
          );
        }
      } catch {
        this.retire();
      }
    });
    this.channel.onClose(() => this.retire());
  }

  async secure(
    identity: RelayIdentity,
    expectedHostKey?: string,
  ): Promise<{ stream: MessageStream; remotePublicKey: string }> {
    const deadline = this.lifetime.deadline(RELAY_LIMITS.handshakeMs);
    try {
      const result = await secureChannel({
        identity,
        stream: this.raw,
        direction: this.direction,
        context: {
          networkId: this.networkId,
          locator: this.offer.locator,
          registrationId: this.offer.registrationId,
          viewerCircuitNonce: this.offer.viewerCircuitNonce,
        },
        ...(expectedHostKey ? { expectedHostKey } : {}),
        signal: deadline.signal,
      });
      requireRelay(this.active && !deadline.signal.aborted, "UNAVAILABLE");
      this.secured = true;
      return result;
    } catch (error) {
      this.retire();
      throw error;
    } finally {
      deadline.cancel();
    }
  }

  consumedPlaintext(length: number): void {
    requireRelay(this.secured && this.active && Number.isSafeInteger(length) && length > 0);
  }

  authorize(): void {
    requireRelay(this.direction === "host" && this.active && this.secured);
  }

  reserveHttpMetadata(bytes: number): (() => void) | undefined {
    if (!this.active) return undefined;
    return this.resources.pending.reserve(bytes);
  }

  retire(): void {
    if (!this.active) return;
    this.active = false;
    this.lifetime.retire();
    this.cancelPartial?.();
    this.cancelPartial = undefined;
    this.raw.onTransportClosed(new RelayError("UNAVAILABLE"));
    try {
      this.channel.close();
    } catch {
      /* Channel close failure still frees circuit reservations. */
    }
    this.release();
  }

  async close(_options?: AbortOptions): Promise<void> {
    this.retire();
    await this.lifetime.close();
  }

  get isActive(): boolean {
    return this.active;
  }
}
