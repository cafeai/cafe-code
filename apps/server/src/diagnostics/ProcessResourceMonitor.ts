import type {
  ServerProcessResourceHistoryBucket,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProcessResourceHistorySummary,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  buildDescendantEntries,
  isDiagnosticsQueryProcess,
  type ProcessRow,
  readProcessRows,
} from "./ProcessDiagnostics.ts";

const SAMPLE_INTERVAL_MS = 5_000;
const ACTIVE_MONITORING_LEASE_MS = 5 * 60_000;
const RETENTION_MS = 60 * 60_000;
const MAX_RETAINED_SAMPLES = 20_000;

export interface ProcessResourceSample {
  readonly sampledAt: DateTime.Utc;
  readonly sampledAtMs: number;
  readonly processKey: string;
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly depth: number;
  readonly isServerRoot: boolean;
}

interface MonitorState {
  readonly samples: ReadonlyArray<ProcessResourceSample>;
  readonly lastSampledAtMs: number | null;
  readonly lastError: string | null;
}

export interface ProcessResourceMonitorOptions {
  readonly sampleIntervalMs?: number;
  readonly activeLeaseMs?: number;
  readonly readRows?: () => Effect.Effect<ReadonlyArray<ProcessRow>, Error>;
}

export interface ProcessResourceMonitorShape {
  readonly readHistory: (
    input: ServerProcessResourceHistoryInput,
  ) => Effect.Effect<ServerProcessResourceHistoryResult>;
}

export class ProcessResourceMonitor extends Context.Service<
  ProcessResourceMonitor,
  ProcessResourceMonitorShape
>()("cafecode/diagnostics/ProcessResourceMonitor") {}

function dateTimeFromMillis(ms: number): DateTime.Utc {
  return DateTime.makeUnsafe(ms);
}

function sampleKey(row: Pick<ProcessRow, "pid" | "command">): string {
  return `${row.pid}:${row.command}`;
}

function findServerRootRow(rows: ReadonlyArray<ProcessRow>, serverPid: number): ProcessRow | null {
  return rows.find((row) => row.pid === serverPid) ?? null;
}

export function collectMonitoredSamples(input: {
  readonly rows: ReadonlyArray<ProcessRow>;
  readonly serverPid: number;
  readonly sampledAt: DateTime.Utc;
  readonly sampledAtMs: number;
}): ReadonlyArray<ProcessResourceSample> {
  const rows = input.rows.filter((row) => !isDiagnosticsQueryProcess(row, input.serverPid));
  const root = findServerRootRow(rows, input.serverPid);
  const descendants = buildDescendantEntries(rows, input.serverPid);
  const samples: ProcessResourceSample[] = [];

  if (root) {
    samples.push({
      sampledAt: input.sampledAt,
      sampledAtMs: input.sampledAtMs,
      processKey: sampleKey(root),
      pid: root.pid,
      ppid: root.ppid,
      command: root.command,
      cpuPercent: root.cpuPercent,
      rssBytes: root.rssBytes,
      depth: 0,
      isServerRoot: true,
    });
  }

  for (const process of descendants) {
    samples.push({
      sampledAt: input.sampledAt,
      sampledAtMs: input.sampledAtMs,
      processKey: sampleKey(process),
      pid: process.pid,
      ppid: process.ppid,
      command: process.command,
      cpuPercent: process.cpuPercent,
      rssBytes: process.rssBytes,
      depth: process.depth + 1,
      isServerRoot: false,
    });
  }

  return samples;
}

function trimSamples(
  samples: ReadonlyArray<ProcessResourceSample>,
  nowMs: number,
): ReadonlyArray<ProcessResourceSample> {
  const minSampledAtMs = nowMs - RETENTION_MS;
  const retained = samples.filter((sample) => sample.sampledAtMs >= minSampledAtMs);
  return retained.length <= MAX_RETAINED_SAMPLES
    ? retained
    : retained.slice(retained.length - MAX_RETAINED_SAMPLES);
}

function summarizeProcesses(
  samples: ReadonlyArray<ProcessResourceSample>,
): ReadonlyArray<ServerProcessResourceHistorySummary> {
  const groups = new Map<string, ProcessResourceSample[]>();
  for (const sample of samples) {
    const processSamples = groups.get(sample.processKey) ?? [];
    processSamples.push(sample);
    groups.set(sample.processKey, processSamples);
  }

  return [...groups.entries()]
    .map(([processKey, processSamples]) => {
      const sorted = processSamples.toSorted((left, right) => left.sampledAtMs - right.sampledAtMs);
      const first = sorted[0]!;
      const latest = sorted[sorted.length - 1]!;
      const cpuPercentTotal = sorted.reduce((total, sample) => total + sample.cpuPercent, 0);
      const maxCpuPercent = Math.max(...sorted.map((sample) => sample.cpuPercent));
      const maxRssBytes = Math.max(...sorted.map((sample) => sample.rssBytes));
      const cpuSecondsApprox = sorted.reduce(
        (total, sample) => total + (sample.cpuPercent / 100) * (SAMPLE_INTERVAL_MS / 1_000),
        0,
      );

      return {
        processKey,
        pid: latest.pid,
        ppid: latest.ppid,
        command: latest.command,
        depth: latest.depth,
        isServerRoot: latest.isServerRoot,
        firstSeenAt: first.sampledAt,
        lastSeenAt: latest.sampledAt,
        currentCpuPercent: latest.cpuPercent,
        avgCpuPercent: cpuPercentTotal / sorted.length,
        maxCpuPercent,
        cpuSecondsApprox,
        currentRssBytes: latest.rssBytes,
        maxRssBytes,
        sampleCount: sorted.length,
      } satisfies ServerProcessResourceHistorySummary;
    })
    .toSorted((left, right) => right.cpuSecondsApprox - left.cpuSecondsApprox);
}

function buildBuckets(input: {
  readonly samples: ReadonlyArray<ProcessResourceSample>;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly bucketMs: number;
}): ReadonlyArray<ServerProcessResourceHistoryBucket> {
  const bucketMs = Math.max(1_000, input.bucketMs);
  const windowStartMs = input.nowMs - input.windowMs;
  const buckets: ServerProcessResourceHistoryBucket[] = [];

  for (let startedAtMs = windowStartMs; startedAtMs < input.nowMs; startedAtMs += bucketMs) {
    const endedAtMs = Math.min(input.nowMs, startedAtMs + bucketMs);
    const bucketSamples = input.samples.filter(
      (sample) =>
        sample.sampledAtMs >= startedAtMs &&
        (endedAtMs === input.nowMs
          ? sample.sampledAtMs <= endedAtMs
          : sample.sampledAtMs < endedAtMs),
    );
    const samplesByRead = new Map<number, ProcessResourceSample[]>();
    for (const sample of bucketSamples) {
      const samplesAtTime = samplesByRead.get(sample.sampledAtMs) ?? [];
      samplesAtTime.push(sample);
      samplesByRead.set(sample.sampledAtMs, samplesAtTime);
    }

    const readTotals = [...samplesByRead.values()].map((samplesAtTime) => ({
      cpuPercent: samplesAtTime.reduce((total, sample) => total + sample.cpuPercent, 0),
      rssBytes: samplesAtTime.reduce((total, sample) => total + sample.rssBytes, 0),
      processCount: samplesAtTime.length,
    }));
    const avgCpuPercent =
      readTotals.length === 0
        ? 0
        : readTotals.reduce((total, read) => total + read.cpuPercent, 0) / readTotals.length;

    buckets.push({
      startedAt: dateTimeFromMillis(startedAtMs),
      endedAt: dateTimeFromMillis(endedAtMs),
      avgCpuPercent,
      maxCpuPercent: readTotals.length ? Math.max(...readTotals.map((read) => read.cpuPercent)) : 0,
      maxRssBytes: readTotals.length ? Math.max(...readTotals.map((read) => read.rssBytes)) : 0,
      maxProcessCount: readTotals.length
        ? Math.max(...readTotals.map((read) => read.processCount))
        : 0,
    });
  }

  return buckets;
}

export function aggregateProcessResourceHistory(input: {
  readonly samples: ReadonlyArray<ProcessResourceSample>;
  readonly readAt: DateTime.Utc;
  readonly readAtMs: number;
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly lastError: string | null;
}): ServerProcessResourceHistoryResult {
  const windowMs = Math.max(1_000, input.windowMs);
  const bucketMs = Math.max(1_000, input.bucketMs);
  const minSampledAtMs = input.readAtMs - windowMs;
  const samples = input.samples.filter((sample) => sample.sampledAtMs >= minSampledAtMs);
  const topProcesses = summarizeProcesses(samples);
  const totalCpuSecondsApprox = samples.reduce(
    (total, sample) => total + (sample.cpuPercent / 100) * (SAMPLE_INTERVAL_MS / 1_000),
    0,
  );

  return {
    readAt: input.readAt,
    windowMs,
    bucketMs,
    sampleIntervalMs: SAMPLE_INTERVAL_MS,
    retainedSampleCount: input.samples.length,
    totalCpuSecondsApprox,
    buckets: buildBuckets({ samples, nowMs: input.readAtMs, windowMs, bucketMs }),
    topProcesses,
    error: input.lastError ? Option.some({ message: input.lastError }) : Option.none(),
  };
}

export const make = Effect.fn("makeProcessResourceMonitor")(function* (
  options?: ProcessResourceMonitorOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  const sampleIntervalMs = Math.max(1, options?.sampleIntervalMs ?? SAMPLE_INTERVAL_MS);
  const activeLeaseMs = Math.max(
    sampleIntervalMs,
    options?.activeLeaseMs ?? ACTIVE_MONITORING_LEASE_MS,
  );
  const state = yield* Ref.make<MonitorState>({
    samples: [],
    lastSampledAtMs: null,
    lastError: null,
  });
  const sampleSemaphore = yield* Semaphore.make(1);
  // On-demand polling lease: avoid spawning ps/PowerShell every 5s when nobody
  // is viewing Process Diagnostics. Opening diagnostics triggers an immediate
  // sample and keeps sampling for `activeLeaseMs`, then automatically parks.
  const leaseState = yield* Ref.make<{
    activeUntilMs: number;
    loopRunning: boolean;
    loopGeneration: number;
  }>({
    activeUntilMs: 0,
    loopRunning: false,
    loopGeneration: 0,
  });

  const sampleOnce = sampleSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const sampledAt = yield* DateTime.now;
      const sampledAtMs = DateTime.toEpochMillis(sampledAt);
      const { lastSampledAtMs } = yield* Ref.get(state);
      if (
        lastSampledAtMs !== null &&
        sampledAtMs >= lastSampledAtMs &&
        sampledAtMs - lastSampledAtMs < sampleIntervalMs
      )
        return;
      const rows = yield* options?.readRows
        ? options.readRows()
        : readProcessRows().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
      const samples = collectMonitoredSamples({
        rows,
        serverPid: process.pid,
        sampledAt,
        sampledAtMs,
      });
      yield* Ref.update(state, (current) => ({
        samples: trimSamples([...current.samples, ...samples], sampledAtMs),
        lastSampledAtMs: sampledAtMs,
        lastError: null,
      }));
    }).pipe(
      Effect.catch((error: unknown) =>
        Effect.gen(function* () {
          const failedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* Ref.update(state, (current) => ({
            ...current,
            lastSampledAtMs: failedAtMs,
            lastError:
              error instanceof Error ? error.message : "Failed to sample process resources.",
          }));
        }),
      ),
    ),
  );

  const pollingLoop = (generation: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(sampleIntervalMs);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const shouldContinue = yield* Ref.modify(leaseState, (current) => {
          if (current.loopGeneration !== generation) {
            return [false, current] as const;
          }
          if (nowMs < current.activeUntilMs) {
            return [true, current] as const;
          }
          return [false, { ...current, loopRunning: false }] as const;
        });
        if (!shouldContinue) {
          return;
        }
        yield* sampleOnce;
      }
    }).pipe(
      Effect.ensuring(
        Ref.update(leaseState, (current) =>
          current.loopGeneration === generation ? { ...current, loopRunning: false } : current,
        ),
      ),
    );

  const activateLease = (nowMs: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const generationToStart = yield* Ref.modify(leaseState, (current) => {
        const nextActiveUntilMs = Math.max(current.activeUntilMs, nowMs + activeLeaseMs);
        if (current.loopRunning) {
          return [null, { ...current, activeUntilMs: nextActiveUntilMs }] as const;
        }
        const nextGeneration = current.loopGeneration + 1;
        return [
          nextGeneration,
          { activeUntilMs: nextActiveUntilMs, loopRunning: true, loopGeneration: nextGeneration },
        ] as const;
      });
      if (generationToStart !== null) {
        yield* Effect.forkIn(pollingLoop(generationToStart), scope);
      }
    }).pipe(Effect.uninterruptible);

  const readHistory: ProcessResourceMonitorShape["readHistory"] = (input) =>
    Effect.gen(function* () {
      const requestedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* activateLease(requestedAtMs);
      yield* sampleOnce;
      const readAt = yield* DateTime.now;
      const readAtMs = DateTime.toEpochMillis(readAt);
      const current = yield* Ref.get(state);
      return aggregateProcessResourceHistory({
        samples: current.samples,
        readAt,
        readAtMs,
        windowMs: input.windowMs,
        bucketMs: input.bucketMs,
        lastError: current.lastError,
      });
    });

  return ProcessResourceMonitor.of({ readHistory });
});

export const layer = Layer.effect(ProcessResourceMonitor, make());
