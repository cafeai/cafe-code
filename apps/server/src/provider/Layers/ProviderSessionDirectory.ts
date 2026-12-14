import { defaultInstanceIdForDriver, ProviderDriverKind, type ThreadId } from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProviderSessionRuntime } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderSubagentHistoryBindingConflictError } from "../../persistence/Errors.ts";
import { ProviderSessionDirectoryPersistenceError, ProviderValidationError } from "../Errors.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
  type ProviderRuntimeBindingWithMetadata,
  type ProviderSessionDirectoryShape,
} from "../Services/ProviderSessionDirectory.ts";
const decodeProviderDriverKindValue = Schema.decodeUnknownEffect(ProviderDriverKind);
const isProviderSubagentHistoryBindingConflictError = Schema.is(
  ProviderSubagentHistoryBindingConflictError,
);

function toPersistenceError(operation: string) {
  return (cause: unknown) =>
    new ProviderSessionDirectoryPersistenceError({
      operation,
      detail: `Failed to execute ${operation}.`,
      cause,
    });
}

function decodeProviderDriverKind(
  providerName: string,
  operation: string,
): Effect.Effect<ProviderDriverKind, ProviderSessionDirectoryPersistenceError> {
  return decodeProviderDriverKindValue(providerName).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderSessionDirectoryPersistenceError({
          operation,
          detail: `Unknown persisted provider '${providerName}'.`,
          cause,
        }),
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeRuntimePayload(
  existing: unknown | null,
  next: unknown | null | undefined,
  ownerChanged: boolean,
  nativeSessionObservation: boolean,
): unknown | null {
  // Partial heartbeats intentionally preserve the current owner's process
  // evidence. A new driver/account cannot inherit that evidence merely because
  // its older/unsupported adapter omits the additive field. Remove only this
  // owner's saved policy; absence stays unknown rather than becoming known null,
  // and unrelated payload fields retain their existing merge semantics.
  let prior = existing;
  if (ownerChanged && isRecord(prior)) {
    const omitSubagentLimit = !isRecord(next) || next.maxConcurrentSubagents === undefined;
    const omitContinuationKey = !isRecord(next) || next.continuationKey === undefined;
    if (omitSubagentLimit || omitContinuationKey) {
      const retained = { ...prior };
      if (omitSubagentLimit) delete retained.maxConcurrentSubagents;
      if (omitContinuationKey) delete retained.continuationKey;
      prior = retained;
    }
  }
  // Complete admitted inventory can retire absent proof even for an unchanged
  // generation. Ordinary events also carry generation identity, so identity
  // alone is not the complete-observation discriminator. Only an actual owner
  // or generation change retires it during partial writes; null is a positive
  // omitted-key report and must not be substituted for unknown absence.
  if (
    isRecord(prior) &&
    (!isRecord(next) || next.codexAutoCompactTokenLimit === undefined) &&
    (ownerChanged ||
      nativeSessionObservation ||
      (isRecord(next) &&
        Object.hasOwn(next, "subagentRuntimeId") &&
        next.subagentRuntimeId !== prior.subagentRuntimeId))
  ) {
    const retained = { ...prior };
    delete retained.codexAutoCompactTokenLimit;
    prior = retained;
  }
  if (next === undefined) {
    return prior ?? null;
  }
  if (isRecord(prior) && isRecord(next)) {
    return { ...prior, ...next };
  }
  return next;
}

function toRuntimeBinding(
  runtime: ProviderSessionRuntime,
  operation: string,
): Effect.Effect<ProviderRuntimeBindingWithMetadata, ProviderSessionDirectoryPersistenceError> {
  return decodeProviderDriverKind(runtime.providerName, operation).pipe(
    Effect.map(
      (provider) =>
        ({
          threadId: runtime.threadId,
          provider,
          // Migration boundary only: rows written before the instance split
          // have a null provider_instance_id. Promote them as they leave
          // persistence so hot routing code never has to infer an instance
          // from a driver kind.
          providerInstanceId: runtime.providerInstanceId ?? defaultInstanceIdForDriver(provider),
          adapterKey: runtime.adapterKey,
          runtimeMode: runtime.runtimeMode,
          status: runtime.status,
          resumeCursor: runtime.resumeCursor,
          runtimePayload: runtime.runtimePayload,
          lastSeenAt: runtime.lastSeenAt,
        }) satisfies ProviderRuntimeBindingWithMetadata,
    ),
  );
}

const makeProviderSessionDirectory = Effect.gen(function* () {
  const repository = yield* ProviderSessionRuntimeRepository;

  const getBindingWithMetadata: NonNullable<
    ProviderSessionDirectoryShape["getBindingWithMetadata"]
  > = (threadId) =>
    repository.getByThreadId({ threadId }).pipe(
      Effect.mapError(toPersistenceError("ProviderSessionDirectory.getBinding:getByThreadId")),
      Effect.flatMap((runtime) =>
        Option.match(runtime, {
          onNone: () => Effect.succeed(Option.none<ProviderRuntimeBindingWithMetadata>()),
          onSome: (value) =>
            toRuntimeBinding(value, "ProviderSessionDirectory.getBinding").pipe(
              Effect.map((binding) => Option.some(binding)),
            ),
        }),
      ),
    );

  const getBinding: ProviderSessionDirectoryShape["getBinding"] = (threadId) =>
    getBindingWithMetadata(threadId);

  const getBindings: NonNullable<ProviderSessionDirectoryShape["getBindings"]> = (threadIds) =>
    Effect.gen(function* () {
      const uniqueThreadIds = [...new Set(threadIds)];
      if (uniqueThreadIds.length === 0) {
        return new Map<ThreadId, ProviderRuntimeBinding>();
      }
      if (repository.getByThreadIds) {
        const rows = yield* repository
          .getByThreadIds({ threadIds: uniqueThreadIds })
          .pipe(
            Effect.mapError(
              toPersistenceError("ProviderSessionDirectory.getBindings:getByThreadIds"),
            ),
          );
        const bindings = new Map<ThreadId, ProviderRuntimeBinding>();
        for (const row of rows) {
          const binding = yield* toRuntimeBinding(row, "ProviderSessionDirectory.getBindings");
          bindings.set(binding.threadId, binding);
        }
        return bindings;
      }
      const entries = yield* Effect.forEach(uniqueThreadIds, (threadId) => getBinding(threadId), {
        concurrency: "unbounded",
      });
      const bindings = new Map<ThreadId, ProviderRuntimeBinding>();
      for (const entry of entries) {
        if (Option.isSome(entry)) {
          bindings.set(entry.value.threadId, entry.value);
        }
      }
      return bindings;
    });

  const upsert: ProviderSessionDirectoryShape["upsert"] = Effect.fn(function* (binding) {
    const existing = yield* repository
      .getByThreadId({ threadId: binding.threadId })
      .pipe(Effect.mapError(toPersistenceError("ProviderSessionDirectory.upsert:getByThreadId")));

    const existingRuntime = Option.getOrUndefined(existing);
    const resolvedThreadId = binding.threadId ?? existingRuntime?.threadId;
    if (!resolvedThreadId) {
      return yield* new ProviderValidationError({
        operation: "ProviderSessionDirectory.upsert",
        issue: "threadId must be a non-empty string.",
      });
    }

    const now = DateTime.formatIso(yield* DateTime.now);
    const providerChanged =
      existingRuntime !== undefined && existingRuntime.providerName !== binding.provider;
    const providerInstanceId =
      binding.providerInstanceId ?? (!providerChanged ? existingRuntime?.providerInstanceId : null);
    if (providerInstanceId === null || providerInstanceId === undefined) {
      return yield* new ProviderValidationError({
        operation: "ProviderSessionDirectory.upsert",
        issue: "providerInstanceId is required for provider session runtime bindings.",
      });
    }
    // Read-side migration already promotes a legacy null instance id to this
    // driver's default account. Compare that same identity here so an explicit
    // migration publication does not revoke a legitimately same-owner policy.
    const ownerChanged =
      existingRuntime !== undefined &&
      (providerChanged ||
        (existingRuntime.providerInstanceId ?? defaultInstanceIdForDriver(binding.provider)) !==
          providerInstanceId);
    yield* repository
      .upsert({
        threadId: resolvedThreadId,
        providerName: binding.provider,
        providerInstanceId,
        adapterKey:
          binding.adapterKey ??
          (providerChanged ? binding.provider : (existingRuntime?.adapterKey ?? binding.provider)),
        runtimeMode: binding.runtimeMode ?? existingRuntime?.runtimeMode ?? "full-access",
        status: binding.status ?? existingRuntime?.status ?? "running",
        lastSeenAt: now,
        resumeCursor:
          binding.resumeCursor !== undefined
            ? binding.resumeCursor
            : (existingRuntime?.resumeCursor ?? null),
        runtimePayload: mergeRuntimePayload(
          existingRuntime?.runtimePayload ?? null,
          binding.runtimePayload,
          ownerChanged,
          binding.nativeSessionObservation === true,
        ),
      })
      .pipe(Effect.mapError(toPersistenceError("ProviderSessionDirectory.upsert:upsert")));
  });

  const getProvider: ProviderSessionDirectoryShape["getProvider"] = (threadId) =>
    getBinding(threadId).pipe(
      Effect.flatMap((binding) =>
        Option.match(binding, {
          onSome: (value) => Effect.succeed(value.provider),
          onNone: () =>
            Effect.fail(
              new ProviderSessionDirectoryPersistenceError({
                operation: "ProviderSessionDirectory.getProvider",
                detail: `No persisted provider binding found for thread '${threadId}'.`,
              }),
            ),
        }),
      ),
    );

  const remove: ProviderSessionDirectoryShape["remove"] = (threadId) =>
    repository
      .deleteByThreadId({ threadId })
      .pipe(
        Effect.mapError(toPersistenceError("ProviderSessionDirectory.remove:deleteByThreadId")),
      );

  const listThreadIds: ProviderSessionDirectoryShape["listThreadIds"] = () =>
    repository.list().pipe(
      Effect.mapError(toPersistenceError("ProviderSessionDirectory.listThreadIds:list")),
      Effect.map((rows) => rows.map((row) => row.threadId)),
    );

  const listBindings: ProviderSessionDirectoryShape["listBindings"] = () =>
    repository.list().pipe(
      Effect.mapError(toPersistenceError("ProviderSessionDirectory.listBindings:list")),
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) => toRuntimeBinding(row, "ProviderSessionDirectory.listBindings"),
          { concurrency: "unbounded" },
        ),
      ),
    );

  const listActiveBindings: NonNullable<ProviderSessionDirectoryShape["listActiveBindings"]> = () =>
    (repository.listActive
      ? repository.listActive()
      : repository.list().pipe(Effect.map((rows) => rows.filter((row) => row.status !== "stopped")))
    ).pipe(
      Effect.mapError(toPersistenceError("ProviderSessionDirectory.listActiveBindings:listActive")),
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) => toRuntimeBinding(row, "ProviderSessionDirectory.listActiveBindings"),
          { concurrency: "unbounded" },
        ),
      ),
    );

  const upsertSubagentHistoryBinding: ProviderSessionDirectoryShape["upsertSubagentHistoryBinding"] =
    (binding) =>
      repository
        .upsertSubagentHistoryBinding(binding)
        .pipe(
          Effect.mapError((cause) =>
            isProviderSubagentHistoryBindingConflictError(cause)
              ? cause
              : toPersistenceError("ProviderSessionDirectory.upsertSubagentHistoryBinding:upsert")(
                  cause,
                ),
          ),
        );

  const getSubagentHistoryBinding: ProviderSessionDirectoryShape["getSubagentHistoryBinding"] = (
    input,
  ) =>
    repository
      .getSubagentHistoryBinding(input)
      .pipe(
        Effect.mapError(
          toPersistenceError("ProviderSessionDirectory.getSubagentHistoryBinding:get"),
        ),
      );

  return {
    ...(repository.rewinds ? { rewinds: repository.rewinds } : {}),
    ...(repository.taskControls ? { taskControls: repository.taskControls } : {}),
    upsert,
    remove,
    getProvider,
    getBinding,
    getBindingWithMetadata,
    getBindings,
    listThreadIds,
    listBindings,
    listActiveBindings,
    upsertSubagentHistoryBinding,
    getSubagentHistoryBinding,
  } satisfies ProviderSessionDirectoryShape;
});

export const ProviderSessionDirectoryLive = Layer.effect(
  ProviderSessionDirectory,
  makeProviderSessionDirectory,
);

export function makeProviderSessionDirectoryLive() {
  return Layer.effect(ProviderSessionDirectory, makeProviderSessionDirectory);
}
