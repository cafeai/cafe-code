import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Reserve a single fresh daemon journal before the server opens it. Only the
 * profiled bootstrap lifecycle can supply a retirement witness. A direct host,
 * unproved launch, or second use of a daemon ID must revoke any earlier proof
 * too, including the ability of a still-running first owner to mint one later.
 *
 * A NULL date always means unavailable. While NULL, zero is the unique fresh
 * claim and -1 permanently disqualifies a reused or ambiguous identity. One
 * writer statement handles both the existing-event probe and the reservation.
 * Failure to invalidate old evidence must prevent the new journal from opening.
 */
export const reserveJournalRetirement = (
  sql: SqlClient.SqlClient,
  rawOwnerKey: string,
  verifiedLifecycle: boolean,
) =>
  Effect.gen(function* () {
    // Match EventJournal's normalization when revoking evidence, but never
    // grant retirement to a spelling that only matches after normalization.
    const owner = rawOwnerKey.trim();
    if (!/^provider-daemon:[0-9a-f]{16}$/.test(owner)) return null;
    const eligible = verifiedLifecycle && rawOwnerKey === owner;
    const [claim] = yield* sql<{ readonly cursor: number }>`
      INSERT INTO storage_journal_retirements (owner_key, last_cursor, retired_at)
      VALUES (
        ${owner},
        CASE WHEN ${eligible ? 1 : 0} = 1 AND NOT EXISTS (
          SELECT 1 FROM provider_daemon_events WHERE owner_key = ${owner}
        ) THEN 0 ELSE -1 END,
        NULL
      )
      ON CONFLICT (owner_key) DO UPDATE SET last_cursor = -1, retired_at = NULL
      RETURNING last_cursor AS cursor
    `.pipe(Effect.orDie);
    if (!eligible || claim?.cursor !== 0) return null;

    // The server calls this only after the scoped runtime, including its sole
    // writer and maintenance fibers, has closed cleanly. Bind to the highest
    // cursor actually witnessed by that writer. A concurrent append, deletion
    // or owner replacement invalidates the receipt instead of advancing it.
    return (cursor: number) =>
      Effect.gen(function* () {
        if (!Number.isSafeInteger(cursor) || cursor < 0) return;
        const retiredAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE storage_journal_retirements
          SET last_cursor = ${cursor}, retired_at = ${retiredAt}
          WHERE owner_key = ${owner} AND last_cursor = 0 AND retired_at IS NULL
            AND ${cursor} = COALESCE((
              SELECT MAX(cursor) FROM provider_daemon_events WHERE owner_key = ${owner}
            ), 0)
        `;
      }).pipe(
        // Missing proof keeps this owner outside maintenance. Never prolong
        // retirement with retries or log exception text or owner identifiers.
        Effect.catch(() => Effect.logWarning("provider journal retirement remains unconfirmed")),
      );
  });
