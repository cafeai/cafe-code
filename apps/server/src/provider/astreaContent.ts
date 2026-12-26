import type { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Data from "effect/Data";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AcpErrors from "effect-acp/errors";
import { AxiomAccount, axiomAccountKey, decodeAxiom } from "./acp/AxiomAcpSupport.ts";
import { historyDigest } from "./nativeHistory.ts";

// Keep all transport, account and decoding errors behind one data-free boundary.
// In particular, neither payloads nor a native JSON-RPC error can enter logging.
export class AstreaContentError extends Data.TaggedError("AstreaContentError")<{
  readonly code: "unavailable" | "conflict";
}> {
  constructor(code: "unavailable" | "conflict" = "unavailable") {
    super({ code });
  }
  override get message() {
    return "AstreaAI encrypted content is unavailable.";
  }
}
export const astreaContentScope = ({
  profileId,
  accountKey,
}: {
  readonly profileId: string;
  readonly accountKey: string;
}) => historyDigest(["astrea-content-scope-v1", profileId, accountKey]);
const unavailable = () => new AstreaContentError();
type Result<T> = Effect.Effect<T, AstreaContentError>;
const ID = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,256}$/u));
const isId = Schema.is(ID);
const Revision = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const Text = Schema.String.check(Schema.isMaxLength(16 * 1024 * 1024));
const Value = Schema.Struct({ kind: Schema.Literals(["json", "text", "binary"]), data: Text });
const RecordSchema = Schema.Struct({
  id: ID,
  revision: Revision,
  value: Schema.optional(Value),
  snippet: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
});
const Response = Schema.Struct({
  accountId: Schema.String,
  profileId: Schema.String,
  namespace: Schema.String,
  records: Schema.Array(RecordSchema).check(Schema.isMaxLength(128)),
  nextId: Schema.optional(ID),
});
export type AstreaRecord = typeof RecordSchema.Type;
export type AstreaValue = typeof Value.Type;
export interface AstreaRevision {
  readonly id: string;
  readonly expectedRevision: number;
}
export interface AstreaWrite extends AstreaRevision {
  readonly value: AstreaValue;
  readonly searchText?: string;
}
export interface AstreaContent {
  readonly accountKey: string;
  readonly profileId: string;
  readonly put: (
    threadId: ThreadId,
    records: readonly AstreaWrite[],
  ) => Result<readonly AstreaRecord[]>;
  readonly get: (threadId: ThreadId, ids: readonly string[]) => Result<readonly AstreaRecord[]>;
  readonly remove: (
    threadId: ThreadId,
    records: readonly AstreaRevision[],
  ) => Result<readonly AstreaRecord[]>;
  readonly clear: (threadId: ThreadId) => Result<void>;
  readonly search: (
    threadId: ThreadId,
    query: string,
    limit?: number,
    afterId?: string,
  ) => Result<readonly AstreaRecord[]>;
  readonly putBytes: (threadId: ThreadId, id: string, bytes: Uint8Array) => Result<void>;
  readonly getBytes: (threadId: ThreadId, id: string) => Result<Uint8Array>;
  readonly media: (input: AstreaMediaRequest) => Result<unknown>;
  readonly verify: (creationId: string, nativeId: string) => Result<void>;
  readonly adopt: (creationId: string, nativeId: string) => Result<void>;
}
export interface AstreaMediaRequest {
  readonly threadId: string;
  readonly creationId: string;
  readonly resource:
    | { readonly kind: "image" | "video"; readonly id: string; readonly sha256: string }
    | { readonly kind: "attachment"; readonly itemId: string; readonly index: number };
  readonly action:
    | { readonly kind: "metadata" }
    | { readonly kind: "read"; readonly offset: number; readonly length: number };
}
const encodeTransport = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const bindingResult = Schema.Struct({
  accountId: Schema.String,
  profileId: Schema.String,
  creationId: Schema.String,
  threadId: Schema.String,
});
type Action =
  | { readonly kind: "put"; readonly records: readonly AstreaWrite[] }
  | { readonly kind: "get"; readonly ids: readonly string[] }
  | { readonly kind: "remove"; readonly records: readonly AstreaRevision[] }
  | { readonly kind: "clear" }
  | {
      readonly kind: "search";
      readonly query: string;
      readonly limit: number;
      readonly afterId?: string;
    };
type Request = (method: string, params: unknown) => Effect.Effect<unknown, AcpErrors.AcpError>;
type Control = { readonly request: Request; readonly features: Readonly<Record<string, number>> };
interface Owner {
  readonly profileId: string;
  readonly acquire: (expectedAccountKey?: string) => Result<AstreaContent>;
}
// The backend and provider daemon each own an isolated driver registry and
// SQLite service. Never resolve a request across services, even for identical
// instance slugs. Overlap during driver replacement admits neither generation.
const owners = new WeakMap<SqlClient.SqlClient, Map<ProviderInstanceId, Set<Owner>>>();
export const isAstreaInstance = (sql: SqlClient.SqlClient, instanceId: ProviderInstanceId) =>
  !!owners.get(sql)?.get(instanceId)?.size;

export const astreaContent = (
  sql: SqlClient.SqlClient,
  instanceId: ProviderInstanceId,
  expectedAccountKey?: string,
  expectedProfileId?: string,
): Result<AstreaContent> =>
  Effect.suspend(() => {
    const entries = owners.get(sql)?.get(instanceId);
    const active = entries?.size === 1 ? entries.values().next().value : undefined;
    if (!active || (expectedProfileId !== undefined && active.profileId !== expectedProfileId))
      return Effect.fail(unavailable());
    return active.acquire(expectedAccountKey);
  });

const isRequestError = Schema.is(AcpErrors.AcpRequestError);
const publicFailure = (error: unknown) =>
  isRequestError(error) && error.code === -32018
    ? new AstreaContentError("conflict")
    : unavailable();

export function registerAstreaContent(input: {
  readonly sql: SqlClient.SqlClient;
  readonly instanceId: ProviderInstanceId;
  readonly profileId: string;
  readonly enabled: boolean;
  readonly open: Effect.Effect<Control, AcpErrors.AcpError, Scope.Scope>;
}) {
  return Effect.gen(function* () {
    const { sql, instanceId, profileId } = input;
    const lifetime = yield* Effect.scope;
    const gate = yield* Semaphore.make(1);
    const registry = owners.get(sql) ?? new Map<ProviderInstanceId, Set<Owner>>();
    const entries = registry.get(instanceId) ?? new Set<Owner>();
    // Discovery and credential controls may observe account changes while a
    // request is waiting for its turn. Fence both the queued work and its reply.
    let generation = 0;
    let observedAccount: string | null | undefined;
    let connection:
      | (Control & { readonly scope: Scope.Closeable; lastAccess: number; accountId?: string })
      | undefined;
    const current = (expected: number) =>
      input.enabled &&
      observedAccount !== null &&
      expected === generation &&
      lifetime.state._tag !== "Closed" &&
      entries.size === 1 &&
      entries.has(owner);
    const close = Effect.suspend(() => {
      const scope = connection?.scope;
      connection = undefined;
      return scope ? Scope.close(scope, Exit.void) : Effect.void;
    });
    // One control child per active instance. The gate bounds in-flight response
    // size, and failed calls never retry a possibly committed mutation.
    const run = <T>(
      expected: number,
      work: (control: Control) => Effect.Effect<T, AcpErrors.AcpError | AstreaContentError>,
    ): Result<T> =>
      gate
        .withPermits(1)(
          Effect.gen(function* () {
            if (!current(expected)) return yield* unavailable();
            if (!connection) {
              const scope = yield* Scope.fork(lifetime, "sequential");
              const opened = yield* input.open.pipe(
                Effect.provideService(Scope.Scope, scope),
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
                ),
              );
              connection = { ...opened, scope, lastAccess: yield* Clock.currentTimeMillis };
            }
            if (
              !current(expected) ||
              connection.features.cafeContent !== 1 ||
              connection.features.threadBinding !== 1
            )
              return yield* unavailable();
            const result = yield* work(connection);
            if (!current(expected)) return yield* unavailable();
            connection.lastAccess = yield* Clock.currentTimeMillis;
            return result;
          }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? close : Effect.void))),
        )
        .pipe(Effect.timeout("25 seconds"), Effect.mapError(publicFailure));
    const acquire = (expectedAccountKey?: string): Result<AstreaContent> =>
      Effect.gen(function* () {
        const expected = generation;
        const accountId = yield* run(expected, ({ request }) =>
          Effect.gen(function* () {
            // An existing owner pins the expected account. Every native request
            // checks that account again, so successive video chunks can reuse it.
            // New owners always read a fresh status before reserving a namespace.
            if (
              expectedAccountKey &&
              connection?.accountId &&
              axiomAccountKey(connection.accountId) === expectedAccountKey
            )
              return connection.accountId;
            const { status } = yield* request("_axiom/account/status", {}).pipe(
              Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)),
            );
            if (
              status.state !== "valid" ||
              !status.account ||
              (observedAccount !== undefined && observedAccount !== status.account.id) ||
              (expectedAccountKey !== undefined &&
                axiomAccountKey(status.account.id) !== expectedAccountKey)
            )
              return yield* unavailable();
            if (connection) connection.accountId = status.account.id;
            return status.account.id;
          }),
        );
        // Native storage authenticates accountId on every transaction. Reuse
        // this expectation for the whole batch, including media range requests.
        const binding = (kind: "verify" | "adopt", creationId: string, nativeId: string) =>
          run(expected, ({ request }) =>
            Effect.gen(function* () {
              const bound = yield* request("_axiom/thread/binding", {
                accountId,
                profileId,
                creationId,
                action: { kind, threadId: nativeId },
              }).pipe(Effect.flatMap((value) => decodeAxiom(bindingResult, value)));
              if (
                bound.creationId !== creationId ||
                bound.accountId !== accountId ||
                bound.profileId !== profileId ||
                bound.threadId !== nativeId
              )
                return yield* unavailable();
            }),
          );
        const exchange = (threadId: ThreadId, action: Action): Result<readonly AstreaRecord[]> =>
          run(expected, ({ request }) =>
            Effect.gen(function* () {
              const namespace = historyDigest(["cafe-content-v1", threadId]);
              const ids =
                action.kind === "get"
                  ? action.ids
                  : action.kind === "put" || action.kind === "remove"
                    ? action.records.map((item) => item.id)
                    : undefined;
              if (
                !threadId ||
                (ids &&
                  (!ids.length ||
                    ids.length > 128 ||
                    !ids.every(isId) ||
                    new Set(ids).size !== ids.length))
              )
                return yield* unavailable();
              if (
                (action.kind === "put" || action.kind === "remove") &&
                action.records.some(
                  (record) =>
                    !Number.isSafeInteger(record.expectedRevision) || record.expectedRevision < 0,
                )
              )
                return yield* unavailable();
              if (
                action.kind === "put" &&
                action.records.some(
                  (record) =>
                    Buffer.byteLength(record.value.data) > 16 * 1024 * 1024 ||
                    Buffer.byteLength(record.searchText ?? "") > 16 * 1024 * 1024,
                )
              )
                return yield* unavailable();
              if (
                action.kind === "search" &&
                (!action.query ||
                  Buffer.byteLength(action.query) > 512 ||
                  !Number.isInteger(action.limit) ||
                  action.limit < 1 ||
                  action.limit > 128 ||
                  (action.afterId !== undefined && !isId(action.afterId)))
              )
                return yield* unavailable();
              const params = { accountId, profileId, namespace, action };
              if (
                action.kind === "put" &&
                Buffer.byteLength(encodeTransport(params)) > 24 * 1024 * 1024
              )
                return yield* unavailable();
              const response = yield* request("_axiom/desktop/cafe-content", params).pipe(
                Effect.flatMap((value) => decodeAxiom(Response, value)),
              );
              const records = response.records;
              if (
                response.accountId !== accountId ||
                response.profileId !== profileId ||
                response.namespace !== namespace ||
                (ids &&
                  (ids.length !== records.length ||
                    records.some((record, index) => record.id !== ids[index]))) ||
                (action.kind === "clear" && records.length !== 0) ||
                (action.kind === "search" &&
                  (records.length > action.limit ||
                    records.some(
                      (r, i) => r.id <= (records[i - 1]?.id ?? action.afterId ?? ""),
                    ))) ||
                records.some(
                  (record, index) =>
                    (record.value !== undefined &&
                      (action.kind !== "get" || record.revision === 0)) ||
                    (record.snippet !== undefined && action.kind !== "search") ||
                    ((action.kind === "put" || action.kind === "remove") &&
                      record.revision !== action.records[index]!.expectedRevision + 1),
                )
              )
                return yield* unavailable();
              return records;
            }),
          );
        return {
          profileId,
          accountKey: axiomAccountKey(accountId),
          put: (threadId, records) => exchange(threadId, { kind: "put", records }),
          get: (threadId, ids) => exchange(threadId, { kind: "get", ids }),
          remove: (threadId, records) => exchange(threadId, { kind: "remove", records }),
          clear: (threadId) => exchange(threadId, { kind: "clear" }).pipe(Effect.asVoid),
          search: (threadId, query, limit = 25, afterId) =>
            exchange(threadId, { kind: "search", query, limit, ...(afterId ? { afterId } : {}) }),
          putBytes: (threadId, id, bytes) =>
            exchange(threadId, {
              kind: "put",
              records: [
                {
                  id,
                  expectedRevision: 0,
                  value: { kind: "binary", data: Buffer.from(bytes).toString("base64") },
                },
              ],
            }).pipe(Effect.asVoid),
          getBytes: (threadId, id) =>
            exchange(threadId, { kind: "get", ids: [id] }).pipe(
              Effect.flatMap(([record]) => {
                const value = record?.value;
                if (value?.kind !== "binary") return Effect.fail(unavailable());
                const bytes = Buffer.from(value.data, "base64");
                return bytes.toString("base64") === value.data
                  ? Effect.succeed(bytes)
                  : Effect.fail(unavailable());
              }),
            ),
          adopt: (creationId, nativeId) => binding("adopt", creationId, nativeId),
          verify: (creationId, nativeId) => binding("verify", creationId, nativeId),
          media: (params) =>
            run(expected, ({ request, features }) =>
              features.mediaRanges === 1
                ? request("_axiom/thread/media", { ...params, accountId, profileId })
                : Effect.fail(unavailable()),
            ),
        } satisfies AstreaContent;
      });
    const owner: Owner = { profileId, acquire };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        entries.delete(owner);
        if (!entries.size) registry.delete(instanceId);
      }),
    );
    entries.add(owner);
    registry.set(instanceId, entries);
    owners.set(sql, registry);
    if (input.enabled)
      yield* Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep("30 seconds");
          yield* gate.withPermits(1)(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (connection && now - connection.lastAccess >= 60_000) yield* close;
            }),
          );
        }
      }).pipe(Effect.forkScoped);
    return (account: string | null) =>
      Effect.suspend(() => {
        const previous = observedAccount ?? connection?.accountId;
        observedAccount = account;
        if (previous === account || (!previous && account !== null)) return Effect.void;
        generation++;
        return gate.withPermits(1)(close);
      });
  });
}
