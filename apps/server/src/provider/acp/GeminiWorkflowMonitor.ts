import type { TurnId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import {
  readGeminiWorkflowRecords,
  type GeminiWorkflowRecord,
  type GeminiWorkflowRunStatus,
} from "./GeminiWorkflowRecords.ts";

const MAX_WORKFLOWS = 32;
const MAX_PUBLISHED_IDS = 256;
const POLL_INTERVAL_MS = 1_500;
// ACP settlement and the native trajectory/registry writes can complete in either order.
const SETTLED_READS = 20;

interface PendingWorkflow {
  readonly turnId: TurnId;
  remainingSettleReads: number | undefined;
  failed: boolean;
}

interface TrackedWorkflow {
  readonly turnId: TurnId;
  readonly callId: string;
  readonly stepIndex: number;
  record: GeminiWorkflowRecord;
  digest: string;
  acpTerminal: boolean;
  acpFailed: boolean;
  remainingSettleReads: number | undefined;
}

export type GeminiWorkflowTerminalStatus = "completed" | "failed" | "stopped";

export interface GeminiWorkflowChange {
  readonly turnId: TurnId;
  readonly record: GeminiWorkflowRecord;
  readonly first: boolean;
  readonly terminalStatus?: GeminiWorkflowTerminalStatus;
}

function workflowDigest(record: GeminiWorkflowRecord): string {
  return JSON.stringify([
    record.name ?? null,
    record.status,
    record.truncated,
    record.phases,
    record.agents,
  ]);
}

function isTerminalStatus(status: GeminiWorkflowRunStatus): status is GeminiWorkflowTerminalStatus {
  return status === "completed" || status === "failed" || status === "stopped";
}

/** Observe active `run_workflow` calls for one live Gemini ACP session owner. */
export function makeGeminiWorkflowMonitor(input: {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly readPermit: Semaphore.Semaphore;
}) {
  const pending = new Map<string, PendingWorkflow>();
  const tracked = new Map<string, TrackedWorkflow>();
  const publishedIds = new Set<string>();
  const wake = Latch.makeUnsafe();
  const readLock = Semaphore.makeUnsafe(1);
  let incomplete = false;

  const mayHaveWork = () => pending.size > 0 || tracked.size > 0;
  const blocksAutomaticReap = () => incomplete || mayHaveWork();
  const hasPublished = (callId: string) => publishedIds.has(callId);

  const recordPublished = (callId: string) => {
    if (publishedIds.has(callId)) return;
    if (publishedIds.size >= MAX_PUBLISHED_IDS) {
      const oldest = publishedIds.values().next().value;
      if (oldest !== undefined) publishedIds.delete(oldest);
    }
    publishedIds.add(callId);
  };

  const observeTool = (
    callId: string,
    turnId: TurnId,
    launch: boolean,
    terminal: boolean,
    failed = false,
  ) => {
    const active = tracked.get(callId);
    if (active) {
      if (active.turnId === turnId && terminal && !active.acpTerminal) {
        active.acpTerminal = true;
        active.acpFailed = failed;
        active.remainingSettleReads = SETTLED_READS;
        wake.openUnsafe();
      }
      return;
    }
    if (publishedIds.has(callId)) return;
    let entry = pending.get(callId);
    if (launch && !entry) {
      if (pending.size + tracked.size >= MAX_WORKFLOWS) {
        incomplete = true;
        return;
      }
      entry = { turnId, remainingSettleReads: undefined, failed: false };
      pending.set(callId, entry);
      wake.openUnsafe();
    }
    if (entry && entry.turnId === turnId && terminal && entry.remainingSettleReads === undefined) {
      entry.remainingSettleReads = SETTLED_READS;
      entry.failed = failed;
      wake.openUnsafe();
    }
  };

  const read = (
    pendingCallIds: readonly string[],
    knownWorkflows: readonly { readonly callId: string; readonly stepIndex: number }[],
  ) =>
    Effect.tryPromise(() =>
      readGeminiWorkflowRecords({
        geminiDir: input.geminiDir,
        sessionId: input.sessionId,
        pendingCallIds,
        knownWorkflows,
      }),
    ).pipe(
      Effect.orElseSucceed((): readonly GeminiWorkflowRecord[] => []),
      // Scope retirement joins the exact native read already in progress.
      Effect.uninterruptible,
    );

  const confirmIdle = (isCurrent: () => boolean) =>
    Effect.gen(function* () {
      if (blocksAutomaticReap() || !isCurrent()) return false;
      const result = yield* readLock.withPermitsIfAvailable(1)(
        Effect.sync(() => isCurrent() && !blocksAutomaticReap()),
      );
      return Option.isSome(result) && result.value;
    });

  const run = (
    isCurrent: () => boolean,
    publish: (change: GeminiWorkflowChange) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      while (isCurrent()) {
        if (pending.size === 0 && tracked.size === 0) yield* wake.await;
        wake.closeUnsafe();
        if (!isCurrent()) return;
        const pendingSnapshot = new Map(pending);
        const knownSnapshot = [...tracked.values()].map(({ callId, stepIndex }) => ({
          callId,
          stepIndex,
        }));
        const records = yield* readLock.withPermits(1)(
          input.readPermit.withPermits(1)(
            Effect.suspend(() =>
              isCurrent() ? read([...pendingSnapshot.keys()], knownSnapshot) : Effect.succeed([]),
            ),
          ),
        );
        if (!isCurrent()) return;

        const observed = new Map(records.map((record) => [record.callId, record]));

        for (const [callId, entry] of pendingSnapshot) {
          if (pending.get(callId) !== entry) continue;
          const record = observed.get(callId);
          if (record) {
            pending.delete(callId);
            recordPublished(callId);
            yield* publish({ turnId: entry.turnId, record, first: true });
            if (!isCurrent()) return;
            if (isTerminalStatus(record.status)) {
              yield* publish({
                turnId: entry.turnId,
                record,
                first: false,
                terminalStatus: record.status,
              });
              if (!isCurrent()) return;
            } else {
              tracked.set(callId, {
                turnId: entry.turnId,
                callId: record.callId,
                stepIndex: record.stepIndex,
                record,
                digest: workflowDigest(record),
                acpTerminal: entry.remainingSettleReads !== undefined,
                acpFailed: entry.failed,
                remainingSettleReads: entry.remainingSettleReads,
              });
            }
          } else if (
            entry.remainingSettleReads !== undefined &&
            --entry.remainingSettleReads <= 0
          ) {
            pending.delete(callId);
          }
        }

        for (const { callId } of knownSnapshot) {
          const entry = tracked.get(callId);
          if (!entry) continue;
          const record = observed.get(callId);
          if (record) {
            if (isTerminalStatus(record.status)) {
              tracked.delete(callId);
              entry.record = record;
              yield* publish({
                turnId: entry.turnId,
                record,
                first: false,
                terminalStatus: record.status,
              });
              if (!isCurrent()) return;
            } else {
              const nextDigest = workflowDigest(record);
              const changed = nextDigest !== entry.digest;
              entry.record = record;
              entry.digest = nextDigest;
              if (
                entry.acpTerminal &&
                entry.remainingSettleReads !== undefined &&
                --entry.remainingSettleReads <= 0
              ) {
                tracked.delete(callId);
                yield* publish({
                  turnId: entry.turnId,
                  record: entry.record,
                  first: false,
                  terminalStatus: entry.acpFailed ? "failed" : "completed",
                });
                if (!isCurrent()) return;
              } else if (changed) {
                yield* publish({ turnId: entry.turnId, record, first: false });
                if (!isCurrent()) return;
              }
            }
          } else if (
            entry.acpTerminal &&
            entry.remainingSettleReads !== undefined &&
            --entry.remainingSettleReads <= 0
          ) {
            tracked.delete(callId);
            yield* publish({
              turnId: entry.turnId,
              record: entry.record,
              first: false,
              terminalStatus: entry.acpFailed ? "failed" : "completed",
            });
            if (!isCurrent()) return;
          }
        }

        if (pending.size || tracked.size) {
          yield* wake.await.pipe(Effect.timeoutOption(POLL_INTERVAL_MS));
        }
      }
    });

  return {
    observeTool,
    hasPublished,
    mayHaveWork,
    blocksAutomaticReap,
    confirmIdle,
    run,
  };
}

export type GeminiWorkflowMonitor = ReturnType<typeof makeGeminiWorkflowMonitor>;
