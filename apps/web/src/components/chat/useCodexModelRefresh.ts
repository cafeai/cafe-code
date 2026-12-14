import type { EnvironmentId, ProviderInstanceId } from "@cafecode/contracts";
import { normalizeModelSlug } from "@cafecode/shared/model";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useChatPane } from "../../chatPaneContext";
import { requireEnvironmentConnection } from "../../environments/runtime";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import type { ProviderInstanceEntry } from "../../providerInstances";

// Browsing an account and selecting its model can happen during the same native
// read. Join it by environment and account. The provider stream remains the
// only source of model capabilities, even if the RPC finishes before it arrives.
function modelListRequest(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  return {
    queryKey: ["composer-codex-models", environmentId, instanceId] as const,
    retry: false,
    gcTime: 0,
    networkMode: "always" as const,
    queryFn: async () => {
      try {
        await requireEnvironmentConnection(environmentId).client.server.refreshProviders({
          instanceId,
          scope: "models",
        });
      } catch {
        // Keep the previous choices through a disconnect or provider failure.
        // Don't retain a raw provider error or any account data in this cache.
      }
      return null;
    },
  };
}

function canRefresh(entry: ProviderInstanceEntry | undefined): entry is ProviderInstanceEntry {
  return (
    entry?.driverKind === "codex" &&
    entry.enabled &&
    entry.isAvailable &&
    entry.snapshot.auth.status === "authenticated"
  );
}

export function useCodexModelRefresh(input: {
  environmentId: EnvironmentId;
  connected: boolean;
  entries: ReadonlyArray<ProviderInstanceEntry>;
  selectedInstanceId: ProviderInstanceId;
  selected: ProviderInstanceEntry | undefined;
  model: string;
}) {
  const { environmentId, connected, entries, selectedInstanceId, selected, model } = input;
  const pane = useChatPane();
  const client = useQueryClient();
  const requestProviderModelsRefresh = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (!connected || !canRefresh(entries.find((entry) => entry.instanceId === instanceId)))
        return;
      return client.fetchQuery(modelListRequest(environmentId, instanceId));
    },
    [client, connected, entries, environmentId],
  );

  // A draft or restored chat may already select Astra before the account is
  // ready. Only discover missing efforts for the active pane. A native list
  // that omits Persistent is authoritative and must not cause a retry loop.
  const needsEfforts =
    connected &&
    pane.active &&
    pane.visible &&
    canRefresh(selected) &&
    selected.snapshot.codexModelCatalogSource !== "native" &&
    normalizeModelSlug(model, selected.driverKind) === "gpt-6.3-astra" &&
    selected.models.some(
      (row) =>
        row.slug === "gpt-6.3-astra" &&
        !row.isCustom &&
        row.capabilities?.optionDescriptors?.some(
          (descriptor) =>
            descriptor.id === "reasoningEffort" &&
            descriptor.type === "select" &&
            !descriptor.options.some((option) => option.id === "persistent"),
        ),
    );
  const discovery = useQuery({
    ...modelListRequest(environmentId, selectedInstanceId),
    enabled: needsEfforts,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // The provider snapshot and RPC acknowledgement travel independently.
  // Avoid flashing Retry during the normal gap between them, without delaying
  // display of the actual native choices as soon as the feed publishes them.
  const showRetry = useDelayedFlag(needsEfforts && !discovery.isFetching, { minVisibleMs: 0 });

  return {
    requestProviderModelsRefresh,
    persistentCheck: needsEfforts
      ? {
          checking: discovery.isFetching || !showRetry,
          retry: () => void discovery.refetch({ cancelRefetch: false }),
        }
      : undefined,
  };
}
