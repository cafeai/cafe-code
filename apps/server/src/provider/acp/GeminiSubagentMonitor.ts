import type { TurnId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { readGeminiSubagentRecords, type GeminiSubagentRecord } from "./GeminiSubagentRecords.ts";

const MAX_PENDING_SPAWNS = 64;
const MAX_CHILDREN = 4_096;
const READ_BATCH = 64;
const RUNNING_INTERVAL_MS = 1_000;
const IDLE_INTERVAL_MS = 4_000;
// ACP delivery and the native trajectory/registry writes can settle in either order.
const SETTLED_SPAWN_READS = 30;

interface PendingSpawn {
  readonly turnId: TurnId;
  remainingReads: number | undefined;
}

interface ChildBinding {
  readonly turnId: TurnId;
  readonly record: GeminiSubagentRecord;
}

export interface GeminiSubagentChange extends ChildBinding {
  readonly first: boolean;
}

/** This observer owns presentation for launches admitted on one live ACP connection. */
export function makeGeminiSubagentMonitor(input: {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly readPermit: Semaphore.Semaphore;
}) {
  const pending = new Map<string, PendingSpawn>();
  // Iteration order rotates after each bounded read, including for idle children that can wake.
  const children = new Map<string, ChildBinding>();
  const wake = Latch.makeUnsafe();
  const readLock = Semaphore.makeUnsafe(1);
  let incomplete = false;
  const mayHaveWork = () =>
    pending.size > 0 || children.values().some(({ record }) => record.status !== "idle");
  const blocksAutomaticReap = () => incomplete || mayHaveWork();

  const observeTool = (callId: string, turnId: TurnId, launch: boolean, terminal: boolean) => {
    let spawn = pending.get(callId);
    if (launch && !spawn) {
      if (pending.size >= MAX_PENDING_SPAWNS) {
        incomplete = true;
        return;
      }
      spawn = { turnId, remainingReads: undefined };
      pending.set(callId, spawn);
      wake.openUnsafe();
    }
    if (spawn && spawn.turnId === turnId && terminal && spawn.remainingReads === undefined) {
      spawn.remainingReads = SETTLED_SPAWN_READS;
      wake.openUnsafe();
    }
  };

  const read = (pendingSpawnCallIds: readonly string[], knownChildIds: readonly string[]) =>
    Effect.tryPromise(() =>
      readGeminiSubagentRecords({
        geminiDir: input.geminiDir,
        sessionId: input.sessionId,
        pendingSpawnCallIds,
        knownChildIds,
      }),
    ).pipe(
      Effect.orElseSucceed((): readonly GeminiSubagentRecord[] => []),
      // Scope retirement joins the exact native read already in progress.
      Effect.uninterruptible,
    );

  // The native reaper may run between a child's idle and wake observations.
  // Read the exact current children again before allowing automatic retirement.
  const confirmIdle = (isCurrent: () => boolean) =>
    Effect.gen(function* () {
      if (blocksAutomaticReap() || !isCurrent()) return false;
      if (!children.size) return true;
      const result = yield* readLock.withPermitsIfAvailable(1)(
        input.readPermit.withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            const ids = [...children.keys()];
            for (let start = 0; start < ids.length; start += READ_BATCH) {
              if (!isCurrent() || blocksAutomaticReap()) return false;
              const batch = ids.slice(start, start + READ_BATCH);
              const records = yield* read([], batch);
              if (
                records.length !== batch.length ||
                records.some(({ status }) => status !== "idle")
              ) {
                wake.openUnsafe();
                return false;
              }
            }
            return isCurrent() && !blocksAutomaticReap();
          }),
        ),
      );
      return Option.isSome(result) && Option.isSome(result.value) && result.value.value;
    });

  const run = (
    isCurrent: () => boolean,
    publish: (change: GeminiSubagentChange) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      while (isCurrent()) {
        if (pending.size === 0 && children.size === 0) yield* wake.await;
        wake.closeUnsafe();
        if (!isCurrent()) return;
        const spawns = new Map(pending);
        const known = [...children.keys().take(READ_BATCH)];
        const records = yield* readLock.withPermits(1)(
          input.readPermit.withPermits(1)(
            Effect.suspend(() =>
              isCurrent() ? read([...spawns.keys()], known) : Effect.succeed([]),
            ),
          ),
        );
        if (!isCurrent()) return;

        const observed = new Map(records.map((record) => [record.childId, record]));
        const resolved = new Set<string>();
        for (const record of records) {
          const callId = record.spawnCallId;
          if (!callId) continue;
          const spawn = spawns.get(callId);
          if (!spawn || spawn !== pending.get(callId)) continue;
          if (!children.has(record.childId)) {
            if (children.size >= MAX_CHILDREN) {
              incomplete = true;
              continue;
            }
            const binding = { turnId: spawn.turnId, record };
            children.set(record.childId, binding);
            yield* publish({ ...binding, first: true });
            if (!isCurrent()) return;
            if (record.status === "stopped") {
              yield* publish({ ...binding, first: false });
              children.delete(record.childId);
              if (!isCurrent()) return;
            }
          }
          resolved.add(callId);
        }
        for (const [id, spawn] of spawns) {
          if (resolved.has(id)) {
            pending.delete(id);
          } else if (spawn.remainingReads !== undefined && --spawn.remainingReads <= 0) {
            // Retire the repeated lookup, but missing evidence cannot authorize
            // automatic cleanup of a process that still owns native workers.
            incomplete = true;
            pending.delete(id);
          }
        }
        for (const id of known) {
          const previous = children.get(id);
          if (!previous) continue;
          const record = observed.get(id) ?? { ...previous.record, status: "unknown" as const };
          const binding = { turnId: previous.turnId, record };
          children.delete(id);
          if (record.status !== "stopped") children.set(id, binding);
          if (
            record.status !== previous.record.status ||
            record.role !== previous.record.role ||
            record.typeName !== previous.record.typeName
          ) {
            yield* publish({ ...binding, first: false });
            if (!isCurrent()) return;
          }
        }
        if (pending.size || children.size) {
          // Launches coalesce to a single wake. Status-only reads never emit identical rows.
          yield* wake.await.pipe(
            Effect.timeoutOption(mayHaveWork() ? RUNNING_INTERVAL_MS : IDLE_INTERVAL_MS),
          );
        }
      }
    });

  return { observeTool, mayHaveWork, blocksAutomaticReap, confirmIdle, run };
}

export type GeminiSubagentMonitor = ReturnType<typeof makeGeminiSubagentMonitor>;
