import {
  behaviorDenialId,
  type BehaviorCatalog,
  BehaviorPluginId,
  type BehaviorPolicy,
  type BehaviorPredicate,
  isProviderAvailable,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountRateLimitWindow,
} from "@cafecode/contracts";
import {
  deriveCodexRateLimitBuckets,
  deriveProviderRateLimitWindow,
} from "@cafecode/shared/threadResourceUsage";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { accountRateLimitsForProvider } from "../mcp/quotaMetadata.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationPolicyChangedError,
} from "../orchestration/Errors.ts";
import type {
  OrchestrationCommandReceipt,
  OrchestrationCommandReceiptRepositoryShape,
} from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";
import type { ProviderRegistryShape } from "../provider/Services/ProviderRegistry.ts";
import type { BehaviorPluginsShape } from "./BehaviorPlugins.ts";

type PlannedEvent = Omit<OrchestrationEvent, "sequence">;
type PromptEvent =
  | Omit<Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>, "sequence">
  | Omit<Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }>, "sequence">;
type Operation = BehaviorPolicy["operations"][number];
const isPluginId = Schema.is(BehaviorPluginId);

function isNewPrompt(event: PlannedEvent): event is PromptEvent {
  // Server-owned recovery continues already admitted work. A fresh user
  // retry has neither guard and must pass policy under its new command ID.
  return (
    (event.type === "thread.turn-start-requested" ||
      event.type === "thread.turn-steer-requested") &&
    !("runtimeRecovery" in event.payload && event.payload.runtimeRecovery !== undefined) &&
    !("terminalSteerRecovery" in event.payload && event.payload.terminalSteerRecovery !== undefined)
  );
}

function operation(event: PromptEvent): Operation {
  return event.type === "thread.turn-start-requested" ? "start" : "steer";
}

export function promptOperations(
  events: PlannedEvent | readonly PlannedEvent[] | undefined,
  commandType?: OrchestrationCommand["type"],
): readonly Operation[] {
  // These decisions are deferred until the writer verifies their authority.
  // The final event still selects which prepared rules can actually run.
  if (events === undefined) {
    if (commandType === "thread.follow-up.dispatch") return ["start"];
    if (commandType === "thread.turn.start" || commandType === "thread.async-question.answer")
      return ["start", "steer"];
    return [];
  }
  const batch = "type" in events ? [events] : events;
  return batch.filter(isNewPrompt).map(operation);
}

function quotaWindow(window: ServerProviderAccountRateLimitWindow | null | undefined) {
  // Never date an unstamped window from the aggregate. An unrelated limit
  // or even a credits-only update can advance that clock.
  if (!window?.observedAt) return undefined;
  const observedAtMs = Date.parse(window.observedAt);
  const usage = deriveProviderRateLimitWindow(window);
  return Number.isFinite(observedAtMs) && usage ? { ...usage, observedAtMs } : undefined;
}

function accountSnapshot(provider: ServerProvider, limitIds: ReadonlySet<string>) {
  if (!limitIds.size || !provider.enabled || !provider.installed || !isProviderAvailable(provider))
    return undefined;
  const account = accountRateLimitsForProvider(provider);
  if (!account) return undefined;
  // Match the same exact bucket IDs as the account view. Model display
  // aliases, names and adjacent buckets cannot stand in for a missing ID.
  return new Map(
    deriveCodexRateLimitBuckets(account)
      .filter((bucket) => limitIds.has(bucket.id))
      .map(
        ({ id, snapshot }) =>
          [
            id,
            {
              primary: quotaWindow(snapshot.primary),
              secondary: quotaWindow(snapshot.secondary),
            },
          ] as const,
      ),
  );
}

interface ProviderFacts {
  readonly driver: string;
  readonly account: ReturnType<typeof accountSnapshot>;
}
export interface PromptAdmission {
  readonly rules: readonly { readonly detail: string; readonly policy: BehaviorPolicy }[];
  readonly providers: ReadonlyMap<ProviderInstanceId, ProviderFacts>;
}

/** Capture one approved revision and the current generation of each provider
 * before taking the writer. getProviders reads the registry's in-memory ref.
 * This path never probes an account or retains facts for a later submission. */
export function preparePromptAdmission(
  catalog: BehaviorCatalog,
  operations: readonly Operation[],
  getProviders: Effect.Effect<readonly ServerProvider[]> | undefined,
): Effect.Effect<PromptAdmission | null> {
  return Effect.gen(function* () {
    if (catalog.recovery) return null;
    const rules: Array<{ detail: string; policy: BehaviorPolicy }> = [];
    const limitIds = new Set<string>();
    let needsDriver = false;
    for (const { enabled, plugin } of catalog.entries) {
      if (!enabled || !isPluginId(plugin.id)) continue;
      for (const policy of plugin.policies) {
        if (!policy.operations.some((op) => operations.includes(op))) continue;
        rules.push({ detail: `policy-denied:${plugin.id}`, policy });
        for (const predicate of policy.when) {
          if (predicate.fact === "quota") limitIds.add(predicate.limitId);
          if (predicate.fact === "provider") needsDriver = true;
        }
      }
    }
    if (rules.length === 0) return null;
    const providers = new Map<ProviderInstanceId, ProviderFacts>();
    if (getProviders && (needsDriver || limitIds.size > 0)) {
      for (const provider of yield* getProviders) {
        providers.set(provider.instanceId, {
          driver: provider.driver,
          account: accountSnapshot(provider, limitIds),
        });
      }
    }
    return { rules, providers };
  });
}

interface PromptFacts {
  readonly instance: ProviderInstanceId | undefined;
  readonly model: string | undefined;
  readonly provider: string | undefined;
  readonly account: ProviderFacts["account"];
  readonly nowMs: number;
}

export function withPromptAdmissionTransaction<A, E, R>(
  sql: SqlClient.SqlClient,
  input: {
    readonly plugins: BehaviorPluginsShape | undefined;
    readonly providers: ProviderRegistryShape | undefined;
    readonly operations: readonly Operation[];
    readonly receipts: OrchestrationCommandReceiptRepositoryShape;
    readonly receipt: Pick<
      OrchestrationCommandReceipt,
      "commandId" | "aggregateKind" | "aggregateId" | "resultSequence"
    >;
  },
  write: (admission: PromptAdmission | null) => Effect.Effect<A, E, R>,
) {
  const { plugins, providers, operations } = input;
  if (!plugins || operations.length === 0) return withWriteTransaction(sql, write(null));
  return Effect.gen(function* () {
    const catalog = plugins.current();
    if (catalog.recovery) return yield* withWriteTransaction(sql, write(null));
    const admission = yield* preparePromptAdmission(catalog, operations, providers?.getProviders);
    const command = write(admission);
    return yield* withWriteTransaction(
      sql,
      Effect.gen(function* () {
        // A grant may commit while this command waits for SQLite, even when
        // no rules were initially enabled. Read only the host generation,
        // never plugin data, under the lock. No later grant can interleave.
        const [row] = yield* sql<{ generation: number }>`
          SELECT generation FROM behavior_plugin_registry WHERE singleton = 1
        `;
        if (row?.generation !== catalog.generation)
          return yield* new OrchestrationPolicyChangedError();
        if (!admission) return yield* command;

        // The scheduler provisionally claims an occurrence before deciding.
        // Roll back that claim (and any other tentative writes) to a
        // savepoint on refusal. Keep the writer until the exact denial is
        // durable, so a retry can never see a partially consumed occurrence.
        const result = yield* Effect.result(sql.withTransaction(command));
        if (Result.isSuccess(result)) return result.success;
        const error = result.failure;
        if (
          !(error instanceof OrchestrationCommandInvariantError) ||
          behaviorDenialId(error.detail) === null
        )
          return yield* Effect.fail(error);
        yield* input.receipts.upsert({
          ...input.receipt,
          acceptedAt: DateTime.formatIso(yield* DateTime.now),
          status: "rejected",
          error: error.detail,
        });
        return { denial: error.detail } as const;
      }),
    );
  }).pipe(
    // A writer can release SQLite just before publishing its immutable
    // snapshot. Give it a turn and recapture outside the writer. Retry only
    // this pre-decision mismatch, never an ambiguous persistence failure.
    Effect.tapError((error) =>
      error instanceof OrchestrationPolicyChangedError ? Effect.yieldNow : Effect.void,
    ),
    Effect.retry({ times: 2, while: (error) => error instanceof OrchestrationPolicyChangedError }),
  );
}

function matches(predicate: BehaviorPredicate, facts: PromptFacts): boolean | undefined {
  if (predicate.fact !== "quota") {
    const value = facts[predicate.fact];
    if (value === undefined) return undefined;
    return predicate.op === "is" ? value === predicate.value : value !== predicate.value;
  }
  const window = facts.account?.get(predicate.limitId)?.[predicate.window];
  if (
    !window ||
    window.usedPercent === null ||
    (window.resetsAt !== null && window.resetsAt * 1000 <= facts.nowMs)
  )
    return undefined;
  const age = facts.nowMs - window.observedAtMs;
  if (age < 0 || age > predicate.maxAgeSeconds * 1000) return undefined;
  return predicate.op === "gte"
    ? window.usedPercent >= predicate.value
    : window.usedPercent <= predicate.value;
}

/** Pure host evaluation over the complete final batch, before any append.
 * No prompt, attachment, plugin message or tool argument is a rule input. */
export function promptAdmissionDenial(
  admission: PromptAdmission,
  events: readonly PlannedEvent[],
  thread: Pick<OrchestrationThread, "id" | "session" | "modelSelection"> | undefined,
  nowMs: number,
): string | null {
  for (const event of events) {
    if (!isNewPrompt(event)) continue;
    const target = thread?.id === event.payload.threadId ? thread : undefined;
    const steer = event.type === "thread.turn-steer-requested" ? event.payload : undefined;
    const selection =
      event.type === "thread.turn-start-requested"
        ? (event.payload.modelSelection ?? target?.modelSelection)
        : (steer?.scheduledFollowUp?.steerTarget?.modelOverride ?? target?.modelSelection);
    // A stale-ready Send can become a steer. Bind it to the running account
    // even if the user's draft model has since moved to another instance.
    const instance = steer
      ? (steer.expectedPrioritySession?.providerInstanceId ??
        steer.scheduledFollowUp?.steerTarget?.providerInstanceId ??
        target?.session?.providerInstanceId ??
        selection?.instanceId)
      : selection?.instanceId;
    const provider = instance === undefined ? undefined : admission.providers.get(instance);
    const facts: PromptFacts = {
      instance,
      model: selection?.instanceId === instance ? selection?.model : undefined,
      provider: provider?.driver,
      account: provider?.account,
      nowMs,
    };
    for (const { detail, policy } of admission.rules) {
      if (!policy.operations.includes(operation(event))) continue;
      // A false predicate defeats the conjunction even when another fact
      // is missing. onUnknown applies only to an otherwise unresolved match.
      if (policy.when.every((test) => matches(test, facts) ?? policy.onUnknown === "deny"))
        return detail;
    }
  }
  return null;
}
