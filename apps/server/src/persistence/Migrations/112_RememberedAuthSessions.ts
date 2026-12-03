import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE auth_sessions
    ADD COLUMN renewable INTEGER NOT NULL DEFAULT 0 CHECK (renewable IN (0, 1))
  `;
  // Older desktop clients did not request renewal at enrollment. These are
  // the desktop bearer bootstraps, with the HTTP client metadata recorded at
  // issuance. Local CLI grants have no user agent and are recorded as bots.
  yield* sql`
    UPDATE auth_sessions
    SET renewable = 1
    WHERE method = 'bearer-session-token'
      AND revoked_at IS NULL
      AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      AND client_device_type = 'desktop'
      AND lower(client_user_agent) LIKE '%electron/%'
      AND (
        subject IN ('one-time-token', 'owner-bootstrap', 'admin-password')
        OR subject LIKE 'admin-password:%'
      )
  `;
});
