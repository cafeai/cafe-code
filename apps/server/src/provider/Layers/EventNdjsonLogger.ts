// @effect-diagnostics nodeBuiltinImport:off
/**
 * Provider event logger helper.
 *
 * Best-effort writer for observability logs. Each record is formatted as a
 * single effect-style text line in a thread-scoped file. Failures are
 * downgraded to warnings so provider runtime behavior is unaffected.
 */
import fs from "node:fs";
import path from "node:path";

import type { ThreadId } from "@cafecode/contracts";
import { RotatingFileSink } from "@cafecode/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

import { toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 10;
const DEFAULT_BATCH_WINDOW_MS = 200;
const DEFAULT_MAX_ACTIVE_WRITERS = 32;
const MAX_FAILED_SEGMENTS = 256;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";

export type EventNdjsonStream = "native" | "canonical" | "orchestration";

export interface EventNdjsonLogger {
  readonly filePath: string;
  write: (event: unknown, threadId: ThreadId | null) => Effect.Effect<void>;
  close: () => Effect.Effect<void>;
}

export interface EventNdjsonLoggerOptions {
  // The live layer owns one allowance for both optional event streams.
  readonly budget?: {
    readonly available: () => boolean;
    readonly reserve: (bytes: number) => boolean;
  };
  readonly stream: EventNdjsonStream;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly batchWindowMs?: number;
  readonly maxActiveWriters?: number;
  readonly globalThreadSegment?: string;
}

interface ThreadWriterState {
  readonly filePath: string;
  readonly sink: RotatingFileSink;
  pendingLines: string[];
}

interface FlushFailure {
  readonly filePath: string;
  readonly error: unknown;
}

function logWarning(message: string, context: Record<string, unknown>): Effect.Effect<void> {
  return Effect.logWarning(message, context).pipe(Effect.annotateLogs({ scope: LOG_SCOPE }));
}

function resolveThreadSegment(
  raw: string | null | undefined,
  globalSegment: string = GLOBAL_THREAD_SEGMENT,
): string {
  const normalized = typeof raw === "string" ? toSafeThreadAttachmentSegment(raw) : null;
  return normalized ?? globalSegment;
}

function resolveStreamLabel(stream: EventNdjsonStream): string {
  switch (stream) {
    case "native":
      return "NTIVE";
    case "canonical":
    case "orchestration":
    default:
      return "CANON";
  }
}

const toLogMessage = Effect.fn("toLogMessage")(function* (
  event: unknown,
): Effect.fn.Return<string | undefined> {
  const serialized = yield* Effect.sync(() => {
    try {
      return { ok: true as const, value: JSON.stringify(event) };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  if (!serialized.ok) {
    yield* logWarning("failed to serialize provider event log record", {
      error: serialized.error,
    });
    return undefined;
  }

  if (typeof serialized.value !== "string") {
    return undefined;
  }

  return serialized.value;
});

function flushWriterSync(writer: ThreadWriterState): FlushFailure | undefined {
  if (writer.pendingLines.length === 0) {
    return undefined;
  }
  const lines = writer.pendingLines;
  writer.pendingLines = [];
  try {
    writer.sink.writeRecords(lines);
    return undefined;
  } catch (error) {
    return { filePath: writer.filePath, error };
  }
}

export const makeEventNdjsonLogger = Effect.fn("makeEventNdjsonLogger")(function* (
  filePath: string,
  options: EventNdjsonLoggerOptions,
): Effect.fn.Return<EventNdjsonLogger | undefined> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
  const maxActiveWriters = Math.max(1, options.maxActiveWriters ?? DEFAULT_MAX_ACTIVE_WRITERS);
  const globalSegment = options.globalThreadSegment ?? GLOBAL_THREAD_SEGMENT;
  const streamLabel = resolveStreamLabel(options.stream);
  const baseDir = path.dirname(filePath);

  const directoryReady = yield* Effect.sync(() => {
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      return true;
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  if (directoryReady !== true) {
    yield* logWarning("failed to create provider event log directory", {
      filePath,
      error: directoryReady.error,
    });
    return undefined;
  }

  const lock = yield* Semaphore.make(1);
  const threadWriters = new Map<string, ThreadWriterState>();
  const failedSegments = new Set<string>();
  let flushFiber: Fiber.Fiber<void> | null = null;
  let flushGeneration = 0;

  const logFlushFailures = (failures: ReadonlyArray<FlushFailure>) =>
    Effect.forEach(
      failures,
      (failure) =>
        logWarning("provider event log batch flush failed", {
          filePath: failure.filePath,
          error: failure.error,
        }),
      { discard: true },
    );

  const flushAllLocked = Effect.gen(function* () {
    const failures = yield* Effect.sync(() => {
      const nextFailures: FlushFailure[] = [];
      for (const writer of threadWriters.values()) {
        const failure = flushWriterSync(writer);
        if (failure) {
          nextFailures.push(failure);
        }
      }
      return nextFailures;
    });
    if (failures.length > 0) {
      yield* logFlushFailures(failures);
    }
  });

  const runScheduledFlush = (generation: number) =>
    Effect.sleep(Duration.millis(batchWindowMs)).pipe(
      Effect.andThen(
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (generation !== flushGeneration) {
              return;
            }
            flushFiber = null;
            yield* flushAllLocked;
          }),
        ),
      ),
    );

  const resolveThreadWriterLocked = Effect.fn("resolveThreadWriter")(function* (
    threadSegment: string,
  ): Effect.fn.Return<ThreadWriterState | undefined> {
    if (failedSegments.has(threadSegment)) {
      return undefined;
    }

    const existing = threadWriters.get(threadSegment);
    if (existing) {
      // Refresh LRU position so active threads stay cached while idle segments evict first.
      threadWriters.delete(threadSegment);
      threadWriters.set(threadSegment, existing);
      return existing;
    }

    const targetPath = path.join(baseDir, `${threadSegment}.log`);
    const sinkResult = yield* Effect.sync(() => {
      try {
        return {
          ok: true as const,
          sink: new RotatingFileSink({
            filePath: targetPath,
            maxBytes,
            maxFiles,
            throwOnError: true,
          }),
        };
      } catch (error) {
        return { ok: false as const, error };
      }
    });

    if (!sinkResult.ok) {
      if (failedSegments.size >= MAX_FAILED_SEGMENTS) {
        failedSegments.clear();
      }
      failedSegments.add(threadSegment);
      yield* logWarning("failed to initialize provider thread log file", {
        filePath: targetPath,
        error: sinkResult.error,
      });
      return undefined;
    }

    const writer: ThreadWriterState = {
      filePath: targetPath,
      sink: sinkResult.sink,
      pendingLines: [],
    };
    threadWriters.set(threadSegment, writer);

    if (threadWriters.size > maxActiveWriters) {
      const evictionFailures = yield* Effect.sync(() => {
        const failures: FlushFailure[] = [];
        while (threadWriters.size > maxActiveWriters) {
          const oldestKey = threadWriters.keys().next().value;
          if (oldestKey === undefined || oldestKey === threadSegment) {
            break;
          }
          const oldestWriter = threadWriters.get(oldestKey);
          threadWriters.delete(oldestKey);
          if (oldestWriter) {
            const failure = flushWriterSync(oldestWriter);
            if (failure) {
              failures.push(failure);
            }
          }
        }
        return failures;
      });
      if (evictionFailures.length > 0) {
        yield* logFlushFailures(evictionFailures);
      }
    }

    return writer;
  });

  const write = Effect.fn("write")(function* (event: unknown, threadId: ThreadId | null) {
    // Skip serialization when diagnostics are paused. Never block ingestion on a scan.
    if (options.budget && !options.budget.available()) return;
    const threadSegment = resolveThreadSegment(threadId, globalSegment);
    const message = yield* toLogMessage(event);
    if (!message) {
      return;
    }
    const observedAtIso = DateTime.formatIso(yield* DateTime.now);
    const line = `[${observedAtIso}] ${streamLabel}: ${message}\n`;

    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        // Reserve the exact UTF-8 line (including timestamp and newline) before
        // creating or rotating a sink. A failed write stays charged until refresh.
        if (options.budget && !options.budget.reserve(Buffer.byteLength(line))) return;
        const writer = yield* resolveThreadWriterLocked(threadSegment);
        if (!writer) {
          return;
        }
        writer.pendingLines.push(line);

        if (batchWindowMs <= 0) {
          const failure = yield* Effect.sync(() => flushWriterSync(writer));
          if (failure) {
            yield* logFlushFailures([failure]);
          }
          return;
        }

        if (flushFiber === null) {
          flushGeneration += 1;
          const generation = flushGeneration;
          flushFiber = yield* Effect.forkDetach(runScheduledFlush(generation));
        }
      }),
    );
  });

  const close = Effect.fn("close")(function* () {
    const fiberToInterrupt = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        flushGeneration += 1;
        const activeFiber = flushFiber;
        flushFiber = null;
        yield* flushAllLocked;
        threadWriters.clear();
        failedSegments.clear();
        return activeFiber;
      }),
    );
    if (fiberToInterrupt !== null) {
      yield* Fiber.interrupt(fiberToInterrupt);
    }
  });

  return {
    filePath,
    write,
    close,
  } satisfies EventNdjsonLogger;
});
