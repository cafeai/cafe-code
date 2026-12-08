import type { RelayNetworkSettings } from "@cafecode/contracts";

/** Validate relay network descriptors consistently across HTTP/RPC settings boundaries. */
export function validateRelayNetworkSettings(
  networks: readonly RelayNetworkSettings[],
): string | null {
  for (const network of networks) {
    let viewerUrl: URL;
    try {
      viewerUrl = new URL(network.viewerOrigin);
    } catch {
      return "Relay network viewer origin must be a valid HTTPS origin.";
    }
    if (viewerUrl.origin !== network.viewerOrigin || viewerUrl.protocol !== "https:") {
      return "Relay network viewer origin must be an exact HTTPS origin.";
    }
    for (const endpoint of network.bootstrapUrls) {
      let url: URL;
      try {
        url = new URL(endpoint);
      } catch {
        return "Relay network bootstrap URLs must be valid HTTPS /v1/network endpoints.";
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/v1/network"
      ) {
        return "Relay network bootstrap URLs must use HTTPS with path /v1/network and no credentials or query.";
      }
    }
  }
  if (new Set(networks.map((network) => network.rootPublicKey)).size !== networks.length) {
    return "Relay network root public keys must be unique.";
  }
  return null;
}
