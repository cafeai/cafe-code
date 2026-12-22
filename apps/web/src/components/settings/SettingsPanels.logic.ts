import { uiText } from "@cafecode/shared/i18n";
import type {
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ScopedThreadRef,
  ServerSettings,
  ThreadId,
  UnifiedSettings,
} from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";

function collapseOtelSignalsUrl(input: {
  readonly tracesUrl: string;
  readonly metricsUrl: string;
}): string | null {
  const tracesSuffix = "/traces";
  const metricsSuffix = "/metrics";
  if (!input.tracesUrl.endsWith(tracesSuffix) || !input.metricsUrl.endsWith(metricsSuffix)) {
    return null;
  }

  const tracesBase = input.tracesUrl.slice(0, -tracesSuffix.length);
  const metricsBase = input.metricsUrl.slice(0, -metricsSuffix.length);
  if (tracesBase !== metricsBase) {
    return null;
  }

  return `${tracesBase}/{traces,metrics}`;
}

export function formatDiagnosticsDescription(input: {
  readonly localTracingEnabled: boolean;
  readonly otlpTracesEnabled: boolean;
  readonly otlpTracesUrl?: string | undefined;
  readonly otlpMetricsEnabled: boolean;
  readonly otlpMetricsUrl?: string | undefined;
}): string {
  const mode = input.localTracingEnabled
    ? uiText("Local trace file")
    : uiText("Terminal logs only");
  const tracesUrl = input.otlpTracesEnabled ? input.otlpTracesUrl : undefined;
  const metricsUrl = input.otlpMetricsEnabled ? input.otlpMetricsUrl : undefined;

  if (tracesUrl && metricsUrl) {
    const collapsedUrl = collapseOtelSignalsUrl({ tracesUrl, metricsUrl });
    return collapsedUrl
      ? uiText("{mode}. Exporting OTEL to {url}.", { mode, url: collapsedUrl })
      : uiText("{mode}. Exporting OTEL traces to {tracesUrl} and metrics to {metricsUrl}.", {
          mode,
          tracesUrl,
          metricsUrl,
        });
  }

  if (tracesUrl) {
    return uiText("{mode}. Exporting OTEL traces to {url}.", { mode, url: tracesUrl });
  }

  if (metricsUrl) {
    return uiText("{mode}. Exporting OTEL metrics to {url}.", { mode, url: metricsUrl });
  }

  return uiText("{mode}.", { mode });
}

export function buildProviderInstanceUpdatePatch(input: {
  readonly settings: Pick<ServerSettings, "providers" | "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driver: ProviderDriverKind;
  readonly isDefault: boolean;
  readonly textGenerationModelSelection?:
    | ServerSettings["textGenerationModelSelection"]
    | undefined;
}): Partial<UnifiedSettings> {
  type LegacyProviderSettings = ServerSettings["providers"][keyof ServerSettings["providers"]];
  const legacyProviderDefaults = DEFAULT_UNIFIED_SETTINGS.providers as Record<
    string,
    LegacyProviderSettings | undefined
  >;
  const legacyProviderDefault = input.isDefault ? legacyProviderDefaults[input.driver] : undefined;
  return {
    ...(legacyProviderDefault !== undefined
      ? {
          providers: {
            ...input.settings.providers,
            [input.driver]: legacyProviderDefault,
          } as ServerSettings["providers"],
        }
      : {}),
    providerInstances: {
      ...input.settings.providerInstances,
      [input.instanceId]: input.instance,
    },
    ...(input.textGenerationModelSelection !== undefined
      ? { textGenerationModelSelection: input.textGenerationModelSelection }
      : {}),
  };
}

export type RecentlyDeletedThreadGroupForBulkAction = {
  readonly environmentId?: EnvironmentId | undefined;
  readonly project: {
    readonly environmentId: EnvironmentId;
  } | null;
  readonly threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly environmentId?: EnvironmentId | undefined;
    readonly deletedAt?: IsoDateTime | null | undefined;
  }>;
};

export interface RecentlyDeletedThreadTarget {
  readonly ref: ScopedThreadRef;
  readonly deletedAt: IsoDateTime | null;
}

export function collectRecentlyDeletedThreadTargets(
  groups: ReadonlyArray<RecentlyDeletedThreadGroupForBulkAction>,
): ReadonlyArray<RecentlyDeletedThreadTarget> {
  return groups.flatMap((group) =>
    group.threads.flatMap((thread) => {
      const environmentId =
        thread.environmentId ?? group.environmentId ?? group.project?.environmentId;
      // A projectless group must carry its real environment, never inherit an
      // arbitrary currently connected server for destructive bulk actions.
      return environmentId
        ? [{ ref: { environmentId, threadId: thread.id }, deletedAt: thread.deletedAt ?? null }]
        : [];
    }),
  );
}

export function buildEmptyRecycleBinConfirmationMessage(threadCount: number): string {
  const chatLabel = threadCount === 1 ? "chat" : "chats";
  return [
    `Delete ${threadCount} ${chatLabel} forever?`,
    uiText(
      "Their history, activity, attachments and checkpoints are removed. This cannot be undone.",
    ),
  ].join("\n");
}
