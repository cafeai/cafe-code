import { Clock } from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlError } from "effect/unstable/sql/SqlError";

import { classifyNodeSqliteError } from "./sqliteError.ts";

/**
 * Tracks which SQL clients currently hold an outermost `BEGIN IMMEDIATE`
 * transaction on this fiber so nested `withWriteTransaction` calls use a
 * savepoint while nesting inside a deferred `sql.withTransaction` fails closed.
 */
const ActiveWriteTransactions = Context.Service<ReadonlySet<unknown>>(
  "cafecode/persistence/ActiveWriteTransactions",
);

const nestedInsideDeferredTransactionError = () =>
  new SqlError({
    reason: classifyNodeSqliteError(
      new Error(
        "withWriteTransaction cannot be nested inside an already-open deferred transaction; " +
          "open the outermost transaction with withWriteTransaction.",
      ),
      {
        message: "withWriteTransaction cannot be nested inside a deferred transaction",
        operation: "execute",
      },
    ),
  });

/**
 * Run a read-then-write SQLite transaction that acquires the write lock up
 * front (`BEGIN IMMEDIATE`), waiting under the connection's `busy_timeout`
 * instead of failing immediately with `SQLITE_BUSY_SNAPSHOT` when another
 * connection commits between the first read and the first write.
 *
 * - Top-level: reserves the connection under a scoped permit, executes
 *   `BEGIN IMMEDIATE`, and commits or rolls back like `sql.withTransaction`
 *   (skipping `ROLLBACK` if `BEGIN IMMEDIATE` itself fails).
 * - Nested inside an outer `withWriteTransaction` on the same client:
 *   delegates to `sql.withTransaction` so SQLite uses a savepoint under the
 *   already-held write lock.
 * - Nested inside an outer deferred `sql.withTransaction` on the same client:
 *   fails closed with `SqlError`, because SQLite cannot upgrade an already-open
 *   deferred transaction to `BEGIN IMMEDIATE`.
 */
export function withWriteTransaction<A, E, R>(
  sql: SqlClient.SqlClient,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.useSpan("sql.transaction", { kind: "client" }, (span) =>
      Effect.withFiber((fiber) => {
        span.attribute("db.system.name", "sqlite");
        span.attribute("db.transaction.mode", "immediate");
        const services = fiber.context;
        const clock = fiber.getRef(Clock);
        const activeTx = Context.getOption(services, sql.transactionService);
        const activeWriteTxs = Context.getOption(services, ActiveWriteTransactions);
        const alreadyWriteLocked =
          activeWriteTxs._tag === "Some" && activeWriteTxs.value.has(sql.transactionService);

        if (activeTx._tag === "Some") {
          if (!alreadyWriteLocked) {
            return Effect.fail(nestedInsideDeferredTransactionError());
          }
          return restore(sql.withTransaction(effect));
        }

        return Effect.flatMap(Scope.make(), (scope) =>
          Effect.flatMap(Effect.exit(restore(Scope.provide(sql.reserve, scope))), (acquireExit) => {
            if (Exit.isFailure(acquireExit)) {
              return Effect.flatMap(Scope.close(scope, acquireExit), () =>
                Effect.failCause(acquireExit.cause),
              );
            }
            const conn = acquireExit.value;
            return Effect.flatMap(
              Effect.exit(conn.executeUnprepared("BEGIN IMMEDIATE", [], undefined)),
              (beginExit): Effect.Effect<A, E | SqlError, R> => {
                if (Exit.isFailure(beginExit)) {
                  return Effect.flatMap(Scope.close(scope, beginExit), () =>
                    Effect.failCause(beginExit.cause),
                  );
                }
                const nextWriteTxs = new Set(
                  activeWriteTxs._tag === "Some" ? activeWriteTxs.value : undefined,
                );
                nextWriteTxs.add(sql.transactionService);
                const txContext = services.pipe(
                  Context.add(sql.transactionService, [conn, 0] as const),
                  Context.add(ActiveWriteTransactions, nextWriteTxs),
                  Context.add(Tracer.ParentSpan, span),
                );
                return Effect.flatMap(
                  Effect.exit(Effect.provideContext(restore(effect), txContext)),
                  (exit) => {
                    let finalize: Effect.Effect<void>;
                    if (Exit.isSuccess(exit)) {
                      span.event("db.transaction.commit", clock.currentTimeNanosUnsafe());
                      finalize = Effect.orDie(
                        conn.executeUnprepared("COMMIT", [], undefined).pipe(Effect.asVoid),
                      );
                    } else {
                      span.event("db.transaction.rollback", clock.currentTimeNanosUnsafe());
                      finalize = Effect.orDie(
                        conn.executeUnprepared("ROLLBACK", [], undefined).pipe(Effect.asVoid),
                      );
                    }
                    return Effect.flatMap(
                      Effect.ensuring(finalize, Scope.close(scope, exit)),
                      () => exit,
                    );
                  },
                );
              },
            );
          }),
        );
      }),
    ),
  );
}
