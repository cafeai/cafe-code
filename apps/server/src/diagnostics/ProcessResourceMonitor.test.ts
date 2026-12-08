import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  aggregateProcessResourceHistory,
  collectMonitoredSamples,
  make,
} from "./ProcessResourceMonitor.ts";

describe("ProcessResourceMonitor", () => {
  it.effect("samples the server root process and descendants", () =>
    Effect.sync(() => {
      const sampledAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");
      const samples = collectMonitoredSamples({
        serverPid: 100,
        sampledAt,
        sampledAtMs: DateTime.toEpochMillis(sampledAt),
        rows: [
          {
            pid: 100,
            ppid: 1,
            pgid: 100,
            status: "S",
            cpuPercent: 2,
            rssBytes: 1_000,
            elapsed: "01:00",
            command: "t3 server",
          },
          {
            pid: 101,
            ppid: 100,
            pgid: 100,
            status: "S",
            cpuPercent: 10,
            rssBytes: 2_000,
            elapsed: "00:20",
            command: "codex app-server",
          },
          {
            pid: 102,
            ppid: 101,
            pgid: 100,
            status: "R",
            cpuPercent: 50,
            rssBytes: 3_000,
            elapsed: "00:05",
            command: "rg needle",
          },
          {
            pid: 200,
            ppid: 1,
            pgid: 200,
            status: "R",
            cpuPercent: 99,
            rssBytes: 9_000,
            elapsed: "00:05",
            command: "unrelated",
          },
        ],
      });

      expect(samples.map((sample) => sample.pid)).toEqual([100, 101, 102]);
      expect(samples.map((sample) => sample.depth)).toEqual([0, 1, 2]);
      expect(samples[0]?.isServerRoot).toBe(true);
      expect(samples[1]?.isServerRoot).toBe(false);
    }),
  );

  it.effect("rolls samples up by process and CPU time", () =>
    Effect.sync(() => {
      const firstAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");
      const secondAt = DateTime.makeUnsafe("2026-05-05T10:00:05.000Z");
      const samples = [
        ...collectMonitoredSamples({
          serverPid: 100,
          sampledAt: firstAt,
          sampledAtMs: DateTime.toEpochMillis(firstAt),
          rows: [
            {
              pid: 100,
              ppid: 1,
              pgid: 100,
              status: "S",
              cpuPercent: 10,
              rssBytes: 1_000,
              elapsed: "01:00",
              command: "t3 server",
            },
          ],
        }),
        ...collectMonitoredSamples({
          serverPid: 100,
          sampledAt: secondAt,
          sampledAtMs: DateTime.toEpochMillis(secondAt),
          rows: [
            {
              pid: 100,
              ppid: 1,
              pgid: 100,
              status: "S",
              cpuPercent: 30,
              rssBytes: 2_000,
              elapsed: "01:05",
              command: "t3 server",
            },
          ],
        }),
      ];

      const result = aggregateProcessResourceHistory({
        samples,
        readAt: secondAt,
        readAtMs: DateTime.toEpochMillis(secondAt),
        windowMs: 60_000,
        bucketMs: 10_000,
        lastError: null,
      });

      expect(Option.isNone(result.error)).toBe(true);
      expect(result.topProcesses).toHaveLength(1);
      expect(result.topProcesses[0]?.avgCpuPercent).toBe(20);
      expect(result.topProcesses[0]?.maxCpuPercent).toBe(30);
      expect(result.topProcesses[0]?.cpuSecondsApprox).toBe(2);
      expect(result.totalCpuSecondsApprox).toBe(2);
      expect(result.buckets.some((bucket) => bucket.maxCpuPercent === 30)).toBe(true);
    }),
  );

  it.effect("distinguishes an unsampled interval from a sample at zero CPU", () =>
    Effect.sync(() => {
      const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");
      const readAtMs = DateTime.toEpochMillis(readAt);
      const samples = collectMonitoredSamples({
        serverPid: 100,
        sampledAt: readAt,
        sampledAtMs: readAtMs,
        rows: [
          {
            pid: 100,
            ppid: 1,
            pgid: 100,
            status: "S",
            cpuPercent: 0,
            rssBytes: 1_000,
            elapsed: "01:00",
            command: "Cafe Code server",
          },
        ],
      });
      const result = aggregateProcessResourceHistory({
        samples,
        readAt,
        readAtMs,
        windowMs: 20_000,
        bucketMs: 10_000,
        lastError: null,
      });

      expect(result.buckets).toMatchObject([
        { maxProcessCount: 0 },
        { maxProcessCount: 1, avgCpuPercent: 0, maxCpuPercent: 0 },
      ]);
    }),
  );

  it.effect("keeps a process grouped when elapsed time drifts between samples", () =>
    Effect.sync(() => {
      const firstAt = DateTime.makeUnsafe("2026-05-05T10:00:00.400Z");
      const secondAt = DateTime.makeUnsafe("2026-05-05T10:00:05.900Z");
      const samples = [
        ...collectMonitoredSamples({
          serverPid: 100,
          sampledAt: firstAt,
          sampledAtMs: DateTime.toEpochMillis(firstAt),
          rows: [
            {
              pid: 100,
              ppid: 1,
              pgid: 100,
              status: "S",
              cpuPercent: 1,
              rssBytes: 1_000,
              elapsed: "01:00",
              command: "t3 server",
            },
          ],
        }),
        ...collectMonitoredSamples({
          serverPid: 100,
          sampledAt: secondAt,
          sampledAtMs: DateTime.toEpochMillis(secondAt),
          rows: [
            {
              pid: 100,
              ppid: 1,
              pgid: 100,
              status: "S",
              cpuPercent: 2,
              rssBytes: 2_000,
              elapsed: "01:06",
              command: "t3 server",
            },
          ],
        }),
      ];

      const result = aggregateProcessResourceHistory({
        samples,
        readAt: secondAt,
        readAtMs: DateTime.toEpochMillis(secondAt),
        windowMs: 60_000,
        bucketMs: 10_000,
        lastError: null,
      });

      expect(result.topProcesses).toHaveLength(1);
      expect(result.topProcesses[0]?.isServerRoot).toBe(true);
      expect(result.topProcesses[0]?.sampleCount).toBe(2);
      expect(result.topProcesses[0]?.maxRssBytes).toBe(2_000);
    }),
  );

  it.effect("returns all process summaries in the selected window", () =>
    Effect.sync(() => {
      const sampledAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");
      const samples = collectMonitoredSamples({
        serverPid: 100,
        sampledAt,
        sampledAtMs: DateTime.toEpochMillis(sampledAt),
        rows: [
          {
            pid: 100,
            ppid: 1,
            pgid: 100,
            status: "S",
            cpuPercent: 1,
            rssBytes: 1_000,
            elapsed: "01:00",
            command: "t3 server",
          },
          ...Array.from({ length: 35 }, (_, index) => ({
            pid: 200 + index,
            ppid: index === 0 ? 100 : 199 + index,
            pgid: 100,
            status: "S",
            cpuPercent: 35 - index,
            rssBytes: 2_000 + index,
            elapsed: "00:10",
            command: `worker ${index}`,
          })),
        ],
      });

      const result = aggregateProcessResourceHistory({
        samples,
        readAt: sampledAt,
        readAtMs: DateTime.toEpochMillis(sampledAt),
        windowMs: 60_000,
        bucketMs: 10_000,
        lastError: null,
      });

      expect(result.topProcesses).toHaveLength(36);
      expect(result.topProcesses.some((process) => process.command === "worker 34")).toBe(true);
    }),
  );

  it.effect("samples on demand during an active lease and stops once the lease expires", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let sampleCalls = 0;
        const monitor = yield* make({
          sampleIntervalMs: 5_000,
          activeLeaseMs: 12_000,
          readRows: () =>
            Effect.sync(() => {
              sampleCalls += 1;
              return [
                {
                  pid: process.pid,
                  ppid: 1,
                  pgid: process.pid,
                  status: "S",
                  cpuPercent: 5,
                  rssBytes: 4_096,
                  elapsed: "00:10",
                  command: "cafe server",
                },
              ];
            }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("unexpected native process spawn")),
          ),
        );

        // No background subprocess sampling should occur before diagnostics are viewed.
        yield* TestClock.adjust(Duration.seconds(30));
        expect(sampleCalls).toBe(0);

        // First read triggers an immediate sample and activates the 12s lease.
        const first = yield* monitor.readHistory({ windowMs: 60_000, bucketMs: 10_000 });
        expect(sampleCalls).toBe(1);
        expect(first.topProcesses).toHaveLength(1);

        // Samples continue at 5s and 10s while the 12s lease is active.
        yield* TestClock.adjust(Duration.seconds(5));
        expect(sampleCalls).toBe(2);
        yield* TestClock.adjust(Duration.seconds(5));
        expect(sampleCalls).toBe(3);

        // Once the lease expires (t=15s >= 12s), the polling fiber exits cleanly.
        yield* TestClock.adjust(Duration.seconds(20));
        expect(sampleCalls).toBe(3);

        // A later readHistory call immediately resumes sampling on demand.
        yield* monitor.readHistory({ windowMs: 60_000, bucketMs: 10_000 });
        expect(sampleCalls).toBe(4);
      }),
    ),
  );

  it.effect("shares one process sample across concurrent cold history reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let sampleCalls = 0;
        const monitor = yield* make({
          readRows: () =>
            Effect.gen(function* () {
              sampleCalls += 1;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return [];
            }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("unexpected native process spawn")),
          ),
        );
        const read = monitor.readHistory({ windowMs: 60_000, bucketMs: 10_000 });
        yield* Effect.all(
          [
            read,
            read,
            Deferred.await(entered).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(Deferred.succeed(release, undefined)),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(sampleCalls).toBe(1);
      }),
    ),
  );
});
