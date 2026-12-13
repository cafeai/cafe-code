import { ManagementSessionRuntimeLive } from "../mcp/sessionRuntime.ts";
import { GlobalMcpProxyRuntimeLive } from "../mcp/remoteMcpProxy.ts";
import { SchedulingSessionRuntimeLive } from "../scheduledFollowups/sessionRuntime.ts";
import { VisualizationSessionRuntimeLive } from "../visualizations/sessionRuntime.ts";
import { VisualizationArtifactsLive } from "../visualizations/service.ts";
import { ServerEnvironmentLive } from "../environment/Layers/ServerEnvironment.ts";
import { FetchHttpClient } from "effect/unstable/http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OpenCodeRuntimeLive } from "../provider/opencodeRuntime.ts";
import { ProviderAdapterRegistryLive } from "../provider/Layers/ProviderAdapterRegistry.ts";
import { ProviderEventLoggersLive } from "../provider/Layers/ProviderEventLoggers.ts";
import { ProviderInstanceRegistryHydrationLive } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { makeProviderRegistryLive } from "../provider/Layers/ProviderRegistry.ts";
import { ProviderServiceLive } from "../provider/Layers/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSupervisorRegistryLive } from "../providerSupervisor/ProviderSupervisorRegistry.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsLive } from "../serverSettings.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "../persistence/Layers/Sqlite.ts";
import { RemoteProviderServiceLive } from "./RemoteProviderService.ts";
import {
  ProviderRuntimeInventoryLocalLive,
  ProviderRuntimeInventoryRemoteSupervisorLive,
} from "./ProviderRuntimeInventory.ts";

const PersistenceLayerLive = Layer.empty.pipe(Layer.provideMerge(SqlitePersistenceLayerLive));

const ProviderSessionDirectoryLayerLive = ProviderSessionDirectoryLive.pipe(
  Layer.provide(ProviderSessionRuntimeRepositoryLive),
);

const ProviderAdapterRegistryLayerLive = ProviderAdapterRegistryLive.pipe(
  // The native adapter's version-qualified capabilities belong to this owner,
  // not the backend's independent status/cache snapshot. The same two-wide
  // registry queue admits initial/replacement probes and releases managed
  // periodic clocks. It starts in the owner's scope without delaying daemon
  // HTTP readiness; capability reads await only their exact generation.
  Layer.provideMerge(
    makeProviderRegistryLive({ statusCache: "disabled", initialAdmission: "background" }),
  ),
);

const ProviderServiceLayerLive = ProviderServiceLive.pipe(
  Layer.provide(ProviderAdapterRegistryLayerLive),
  Layer.provideMerge(ProviderSessionDirectoryLayerLive),
);

const ProviderRuntimeInventoryLayerLive = ProviderRuntimeInventoryLocalLive.pipe(
  Layer.provide(ProviderAdapterRegistryLayerLive),
);

/**
 * Local owner graph, accepting its instance registry from the enclosing runtime.
 * Both service routing and inventory share the exact same adapter/admission
 * layer object, so Effect memoization constructs one owner per instance. Tests
 * can supply synthetic managed instances to this production graph without
 * creating provider processes, credentials, homes, or application settings.
 */
export const ProviderDaemonLocalRuntimeLive = Layer.mergeAll(
  ProviderServiceLayerLive,
  ProviderRuntimeInventoryLayerLive,
  ProviderSupervisorRegistryLive,
);

const LocalProviderRuntimeLayerLive = ProviderDaemonLocalRuntimeLive.pipe(
  Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
);

const RemoteSupervisorProviderRuntimeLayerLive = Layer.mergeAll(
  RemoteProviderServiceLive,
  ProviderRuntimeInventoryRemoteSupervisorLive,
  ProviderSupervisorRegistryLive,
);

export const ProviderDaemonRuntimeLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return config.providerSupervisor === undefined
      ? LocalProviderRuntimeLayerLive
      : RemoteSupervisorProviderRuntimeLayerLive;
  }),
).pipe(
  Layer.provideMerge(ManagementSessionRuntimeLive),
  Layer.provideMerge(GlobalMcpProxyRuntimeLive),
  Layer.provideMerge(SchedulingSessionRuntimeLive),
  Layer.provideMerge(VisualizationSessionRuntimeLive),
  Layer.provideMerge(VisualizationArtifactsLive),
  Layer.provideMerge(ServerEnvironmentLive),
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provideMerge(ServerSettingsLive),
  Layer.provideMerge(ProviderEventLoggersLive),
  Layer.provideMerge(OpenCodeRuntimeLive),
  Layer.provideMerge(FetchHttpClient.layer),
);
