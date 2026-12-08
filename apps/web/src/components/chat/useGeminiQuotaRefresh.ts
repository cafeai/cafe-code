import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@cafecode/contracts";
import { useEffect, type RefObject } from "react";

import { requireEnvironmentConnection } from "../../environments/runtime";

export interface GeminiQuotaTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}

export function geminiQuotaTarget(
  environmentId: EnvironmentId | null | undefined,
  provider: ServerProvider | null | undefined,
): GeminiQuotaTarget | undefined {
  return environmentId &&
    provider?.driver === "gemini" &&
    provider.enabled &&
    provider.auth.status === "authenticated"
    ? { environmentId, instanceId: provider.instanceId }
    : undefined;
}

/** The snapshot stream supplies the values. A visible view only keeps its
 * selected account eligible for the server's shared quota reads. */
export function useGeminiQuotaRefresh(
  ref: RefObject<HTMLDivElement | null>,
  target: GeminiQuotaTarget | undefined,
) {
  const environmentId = target?.environmentId;
  const instanceId = target?.instanceId;
  useEffect(() => {
    const container = ref.current;
    if (!container || !environmentId || !instanceId) return;

    let retired = false;
    let intersecting = false;
    let stop: (() => void) | undefined;
    const reconcile = () => {
      if (retired || !intersecting || document.visibilityState !== "visible") {
        stop?.();
        stop = undefined;
        return;
      }
      try {
        stop ??= requireEnvironmentConnection(
          environmentId,
        ).client.server.subscribeGeminiQuotaRefresh({ instanceId }, () => undefined, {
          retryNonTransportErrors: false,
        });
      } catch {
        // The environment can retire between the render and observation.
      }
    };
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      intersecting = entry?.isIntersecting === true && entry.intersectionRatio > 0;
      reconcile();
    });
    observer.observe(container);
    document.addEventListener("visibilitychange", reconcile);
    return () => {
      retired = true;
      observer.disconnect();
      document.removeEventListener("visibilitychange", reconcile);
      reconcile();
    };
  }, [environmentId, instanceId, ref]);
}
