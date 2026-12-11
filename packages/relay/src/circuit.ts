import type { AbortOptions, MessageStream } from "@libp2p/interface";
import type { RelayIdentity } from "./crypto.ts";
import type { RelayNoiseStream } from "./noiseStream.ts";
import type { RelayResources } from "./wire.ts";

export interface CircuitBindingOffer {
  readonly locator: string;
  readonly registrationId: string;
  readonly viewerCircuitNonce: string;
  readonly admissionPublicKey: string;
  readonly recovery: boolean;
}

/**
 * Transport-agnostic encrypted Noise circuit consumed by RelaySession.
 * Both relayed EndpointCircuit and P2P DirectCircuit implement this contract.
 */
export interface SecureCircuit {
  readonly clock: RelayResources["clock"];
  readonly offer: CircuitBindingOffer;
  readonly raw: RelayNoiseStream;
  readonly isActive: boolean;
  secure(
    identity: RelayIdentity,
    expectedHostKey?: string,
  ): Promise<{ stream: MessageStream; remotePublicKey: string }>;
  consumedPlaintext(length: number): void;
  authorize(): void;
  reserveHttpMetadata(bytes: number): (() => void) | undefined;
  retire(): void;
  close(options?: AbortOptions): Promise<void>;
}
