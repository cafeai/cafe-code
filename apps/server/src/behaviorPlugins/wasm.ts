import { Worker } from "node:worker_threads";
import { BehaviorProgram, BehaviorProgramResult } from "@cafecode/contracts";
import * as Schema from "effect/Schema";

import { readBehaviorDocument } from "./document.ts";
import { MAX_BEHAVIOR_MODULE_BYTES, validateBehaviorModule } from "./wasmBinary.ts";
import type { BehaviorWorkerData } from "./wasmWorker.ts";

export { validateBehaviorModule };
export type BehaviorModuleResult = BehaviorProgramResult;

const MAX_REQUEST_BYTES = 24 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_EXECUTION_MS = 1000;
const MAX_RUNNING = 2;
const MAX_WAITING = 64;
const strict = { onExcessProperty: "error" } as const;
const failed = () => new Error("Behavior program failed");
const cancelled = () => new Error("Behavior program cancelled");
const timedOut = () => new Error("Behavior program timed out");

const state = BehaviorProgramResult.fields.state.check(
  Schema.makeFilter(
    (value) =>
      Buffer.byteLength(value) <= 8192 &&
      !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value),
  ),
);
const sequence = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,96}$/u));
const target = { sequence, threadId: token, turnId: token };

// Restrict even host-constructed inputs. Spreading a database row or command
// into a request must never forward its other fields to a handler.
export const BehaviorProgramRequest = Schema.Struct({
  state,
  input: Schema.Union([
    Schema.Struct({ type: Schema.Literal("initialize") }),
    Schema.Struct({
      type: Schema.Literal("migrate"),
      fromVersion: BehaviorProgram.fields.stateVersion,
    }),
    Schema.Struct({
      type: Schema.Literal("command"),
      id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
    }),
    Schema.Struct({
      type: Schema.Literal("gap"),
      sequence: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    }),
    Schema.Struct({ type: Schema.Literal("turn.reopened"), ...target }),
    Schema.Struct({
      type: Schema.Literal("turn.settled"),
      ...target,
      outcome: Schema.Literals(["completed", "interrupted", "error"]),
    }),
  ]),
});
const encodeRequest = Schema.encodeUnknownSync(Schema.fromJsonString(BehaviorProgramRequest));
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({ ...BehaviorProgramResult.fields, state }),
);

// The dispatcher serializes each plugin. Handing a freed slot directly to the
// oldest waiter prevents a plugin retry from jumping ahead of a neighbor.
let running = 0;
const waiting = new Set<() => void>();

async function acquire(signal?: AbortSignal) {
  if (running < MAX_RUNNING) {
    running++;
    return;
  }
  if (waiting.size >= MAX_WAITING) throw new Error("Behavior program queue full");
  return new Promise<void>((resolve, reject) => {
    function ready() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      if (waiting.delete(ready)) reject(cancelled());
    }
    waiting.add(ready);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function release() {
  const next = waiting.values().next().value;
  if (!next) {
    running--;
    return;
  }
  waiting.delete(next);
  next();
}

function execute(
  bytes: Uint8Array<ArrayBuffer>,
  request: Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
) {
  return new Promise<Uint8Array>((resolve, reject) => {
    let worker: Worker;
    const deadline = performance.now() + MAX_EXECUTION_MS;
    try {
      worker = new Worker(
        new URL(
          import.meta.url.endsWith(".ts") ? "./wasmWorker.ts" : "./behavior-worker.mjs",
          import.meta.url,
        ),
        {
          name: "cafe-behavior",
          workerData: {
            bytes,
            request,
            outputLimit: MAX_OUTPUT_BYTES,
          } satisfies BehaviorWorkerData,
          transferList: [bytes.buffer, request.buffer],
          env: {},
          execArgv: [],
          stdout: true,
          stderr: true,
          resourceLimits: {
            maxOldGenerationSizeMb: 32,
            maxYoungGenerationSizeMb: 8,
            stackSizeMb: 2,
          },
        },
      );
    } catch {
      reject(failed());
      return;
    }

    let failure: Error | undefined;
    let output: Uint8Array | undefined;
    function stop(error: Error) {
      if (failure) return;
      failure = error;
      // Hold the slot through actual exit. A terminate request alone does not
      // prove that native compilation or an infinite loop has stopped.
      void worker.terminate().catch(() => undefined);
    }
    const abort = () => stop(cancelled());
    // This deadline runs on the server independently of the worker event loop.
    // @effect-diagnostics-next-line globalTimers:off
    const timer = setTimeout(() => stop(timedOut()), Math.max(0, deadline - performance.now()));
    signal?.addEventListener("abort", abort, { once: true });
    worker.on("message", (value: unknown) => {
      if (
        output ||
        !(value instanceof Uint8Array) ||
        !value.length ||
        value.length > MAX_OUTPUT_BYTES
      ) {
        stop(failed());
        return;
      }
      output = value;
    });
    worker.on("messageerror", () => stop(failed()));
    worker.on("error", () => stop(failed()));
    worker.once("exit", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (performance.now() > deadline) reject(timedOut());
      else if (code !== 0 || !output) reject(failed());
      else resolve(output);
    });
    worker.stdout.resume();
    worker.stderr.resume();
  });
}

export async function runBehaviorModule(
  bytes: Uint8Array,
  request: { readonly state: string; readonly input: unknown },
  signal?: AbortSignal,
): Promise<BehaviorModuleResult> {
  if (signal?.aborted) throw cancelled();
  let snapshot: Uint8Array<ArrayBuffer>;
  let input: Uint8Array<ArrayBuffer>;
  try {
    if (bytes.byteLength > MAX_BEHAVIOR_MODULE_BYTES) throw failed();
    // Neither a queued dispatch nor a later buffer reuse can change the
    // exact bytes or input between preflight and transfer to the worker.
    snapshot = new Uint8Array(bytes);
    validateBehaviorModule(snapshot);
    input = new TextEncoder().encode(encodeRequest(request, strict));
    if (input.length > MAX_REQUEST_BYTES) throw failed();
  } catch {
    throw failed();
  }
  await acquire(signal);
  try {
    if (signal?.aborted) throw cancelled();
    const output = await execute(snapshot, input, signal);
    try {
      return decodeResult(readBehaviorDocument(output), strict);
    } catch {
      throw failed();
    }
  } finally {
    release();
  }
}
