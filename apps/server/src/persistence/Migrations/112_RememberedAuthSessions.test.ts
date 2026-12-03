import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("recognizes valid saved desktop sign-ins without changing other grants", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 111 });
    const issued = "2026-01-01T00:00:00.000Z";
    const active = "2199-02-01T00:00:00.000Z";
    const electron = "Mozilla/5.0 Electron/42.0";
    yield* sql`
      INSERT INTO auth_sessions (
        session_id, subject, role, method, issued_at, expires_at,
        client_user_agent, client_device_type, revoked_at
      ) VALUES
        ('saved', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('cookie', 'admin-password', 'owner', 'browser-session-cookie',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('cli', 'admin-password', 'owner', 'bearer-session-token',
          ${issued}, ${active}, NULL, 'bot', NULL),
        ('relay', 'relay-pairing', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('expired', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${issued}, ${electron}, 'desktop', NULL),
        ('revoked', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', ${issued})
    `;
    expect(yield* runMigrations({ toMigrationInclusive: 112 })).toEqual([
      [112, "RememberedAuthSessions"],
    ]);
    expect(
      yield* sql`SELECT session_id, expires_at FROM auth_sessions WHERE renewable = 1`,
    ).toEqual([{ session_id: "saved", expires_at: active }]);
    expect(yield* runMigrations({ toMigrationInclusive: 112 })).toEqual([]);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
