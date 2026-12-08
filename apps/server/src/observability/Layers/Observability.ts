import {
  makeLocalFileTracer,
  makeTraceSink,
  type LocalFileSpanFilterInput,
} from "@cafecode/shared/observability";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import { OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/unstable/observability";

import { ServerConfig } from "../../config.ts";
import { ServerLoggerLive } from "../../serverLogger.ts";
import { BrowserTraceCollector } from "../Services/BrowserTraceCollector.ts";

const otlpSerializationLayer = OtlpSerialization.layerJson;

const HOT_LEAF_SLOW_SPAN_MS = 50;
const VERBOSE_TRACE_LEVELS = new Set<LogLevel.LogLevel>(["All", "Debug", "Trace"]);
const ROUTINE_SQL_TRANSACTION_EVENTS = new Set<string>([
  "db.transaction.commit",
  "db.transaction.savepoint",
  "sql.transaction.commit",
  "sql.transaction.savepoint",
]);
const HOT_LEAF_TRACE_SPAN_NAMES = new Set<string>([
  "sql.execute",
  "sql.transaction",
  "runProjectorForEvent",
  "runAttachmentSideEffects",
  "resolveThreadShell",
  "applyProjectsProjection",
  "applyThreadMessagesProjection",
  "applyThreadProposedPlansProjection",
  "applyThreadActivitiesProjection",
  "applyThreadSessionsProjection",
  "applyThreadGoalsProjection",
  "applyThreadTurnsProjection",
  "applyCheckpointsProjection",
  "applyPendingApprovalsProjection",
  "applyThreadsProjection",
  "applyThreadOrganizationProjection",
  "toLogMessage",
  "resolveThreadWriter",
  "write",
  "writeNativeEvent",
  "makeThreadWriter.flush",
  "commitCodexChildConversationNotification",
]);

export function shouldRecordLocalTraceSpan(
  span: LocalFileSpanFilterInput,
  minLevel: LogLevel.LogLevel,
): boolean {
  if (VERBOSE_TRACE_LEVELS.has(minLevel)) {
    return true;
  }
  if (!HOT_LEAF_TRACE_SPAN_NAMES.has(span.name)) {
    return true;
  }
  if (!Exit.isSuccess(span.exit)) {
    return true;
  }
  if (span.durationMs >= HOT_LEAF_SLOW_SPAN_MS) {
    return true;
  }
  if (span.name === "sql.transaction") {
    return span.events.some(([eventName]) => !ROUTINE_SQL_TRANSACTION_EVENTS.has(eventName));
  }
  return span.events.length > 0;
}

export const ObservabilityLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;

    const traceReferencesLayer = Layer.mergeAll(
      Layer.succeed(Tracer.MinimumTraceLevel, config.traceMinLevel),
      Layer.succeed(References.TracerTimingEnabled, config.traceTimingEnabled),
    );

    const tracerLayer = Layer.unwrap(
      Effect.gen(function* () {
        const sink = yield* makeTraceSink({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
        });
        const delegate =
          config.otlpTracesUrl === undefined
            ? undefined
            : yield* OtlpTracer.make({
                url: config.otlpTracesUrl,
                exportInterval: `${config.otlpExportIntervalMs} millis`,
                resource: {
                  serviceName: config.otlpServiceName,
                  attributes: {
                    "service.runtime": "cafe-code-server",
                    "service.mode": config.mode,
                  },
                },
              });

        const tracer = yield* makeLocalFileTracer({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
          sink,
          shouldRecordSpan: (span) => shouldRecordLocalTraceSpan(span, config.traceMinLevel),
          ...(delegate ? { delegate } : {}),
        });

        return Layer.mergeAll(
          Layer.succeed(Tracer.Tracer, tracer),
          Layer.succeed(BrowserTraceCollector, {
            record: (records) =>
              Effect.sync(() => {
                for (const record of records) {
                  sink.push(record);
                }
              }),
          }),
        );
      }),
    ).pipe(Layer.provideMerge(otlpSerializationLayer));

    const metricsLayer =
      config.otlpMetricsUrl === undefined
        ? Layer.empty
        : OtlpMetrics.layer({
            url: config.otlpMetricsUrl,
            exportInterval: `${config.otlpExportIntervalMs} millis`,
            resource: {
              serviceName: config.otlpServiceName,
              attributes: {
                "service.runtime": "cafe-code-server",
                "service.mode": config.mode,
              },
            },
          }).pipe(Layer.provideMerge(otlpSerializationLayer));

    return Layer.mergeAll(ServerLoggerLive, traceReferencesLayer, tracerLayer, metricsLayer);
  }),
);
