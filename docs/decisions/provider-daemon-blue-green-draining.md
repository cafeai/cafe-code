# Provider Daemon Blue/Green Draining

## Context

Restarting or rebuilding Cafe Code on POSIX platforms previously retired an older incompatible `provider-daemon` immediately on startup whenever `application-version`, `runtime-build`, or `cafeMcpPort` changed. When active provider turns, pending approvals, user-input prompts, or child subagents were still running, immediate retirement terminated live sessions mid-flight.

## Decision

Keep the active old `provider-daemon` ("blue") alive to finish its existing sessions while launching a fresh primary `provider-daemon` ("green") and multiplexing backend + persistence ownership across both until blue drains and exits.

### 1. Eligibility & Fail-Closed Handshake

1. Blue/green draining runs only for POSIX IPC daemons (`transport: "ipc"`) when compatibility mismatches on `application-version`, `runtime-build`, or `cafe-mcp-port`, `activeSessionCount > 0`, and blue's authenticated `/api/provider-daemon/health` response advertises `protocolVersion: 1`, `retirementProtocol: 1`, and `drainProtocol: 1` (with no upstream supervisor or supervisor process).
2. Idle upgrades (`activeSessionCount === 0`) keep the fast single-request cooperative `POST /api/provider-daemon/retire` path before spawning green.
3. Legacy daemons omitting `drainProtocol: 1` fail closed into existing startup retirement/recovery; draining is never inferred from marker fields or PIDs alone.
4. `POST /api/provider-daemon/drain` is reserved exclusively for the private bootstrap root credential (absent from `ProviderDaemonCapability`). Each attempt validates a 64-hex `nonce`, `pid`, canonical UTC `startedAt`, `runtimeBuildId`, `daemonId`, `dataProfile`, and `dataProfileId`.
5. Exactly one drain request is sent per `drainReservation`; timeouts, aborts, or malformed acknowledgements never authorize a second `POST /drain`, automatic retirement, or competing spawn.
   The daemon undoes a drain or retire reservation when the requesting connection closes before its acknowledgement was sent, so a lost caller cannot leave the daemon refusing work. After a failed drain, the desktop may start a replacement only once the old daemon's exit is confirmed.
6. Live draining daemons are capped at `MAX_DRAINING_PROVIDER_DAEMONS = 8`. If reached, startup refuses replacement (`compatibility` recovery) rather than silently interrupting active sessions.

### 2. Per-Generation IPC & Private Storage Layout

1. Each freshly spawned daemon mints a 16-hex `daemonId` and listens on `<stateDir>/provider-daemon-ipc/d-<daemonId>.sock` (`0700` directory); legacy `<stateDir>/provider-daemon-ipc/provider-daemon.sock` remains recognized for adoption/retirement.
2. Drained daemons are recorded under `<stateDir>/provider-daemon-draining/` (`0700`, verified via `lstat` and `O_NOFOLLOW | O_DIRECTORY`):
   - `<daemonId>.token.bin` (`0600`)
   - `<daemonId>.json` (`0600`, `draining: true`, `credentialPath` pointing to `<daemonId>.token.bin`)
3. Primary `provider-daemon.json` and `provider-daemon-token.bin` remain untouched until green writes its own marker, preserving crash recovery: if startup crashes while `health.draining === true`, reopening never adopts blue as primary and resumes green spawn instead.
4. Draining files and sockets are deleted only after `observeProviderDaemonProcess(pid) === "exited"` (`ESRCH`) and `O_NOFOLLOW` / `nlink === 1` / owner-`uid` / `0600` checks pass.

### 3. Daemon Self-Drain Behavior & SQLite Isolation

1. Once drained, blue marks `draining: true` (reflected in `/liveness` and `/health`), returns `503` on `/startup-readiness`, stops `ServerSettingsService`, rejects `forkSession`, `loginProvider`, and `startSession` for non-owned threads, and continues serving active turns, steers, approvals, user-inputs, interactions, subagent reads, and interrupts.
2. `drainMonitorLoop` checks live sessions: once a session is idle (no active turn, not running, no pending prompts/approvals/interactions/recovery) for `drainIdleSessionGraceMs` (default `2000ms`), blue reaps it via `ProviderService.reapIdleSessionForDrain`.
3. Once `listSessions().length === 0`, `runningRpcCount === 0`, `journalWriteState === "ready"`, and the connected backend stream has synced `>= eventCursor` for `drainExitGraceMs` (default `3000ms`) — or after the `drainNoClientExitMs` (default `60000ms`) orphan fallback — blue retires and exits cleanly.
4. Multiple live daemons sharing the same SQLite database isolate their shared tables cleanly:
   - `ProviderEventLoggers` isolates `_global` JSONL logs to `_global-<daemonId>`.
   - `ProviderService.runStopAll` and `restartProviderRuntime` check `runtimeOwnerId` before expiring `provider_session_runtime` rows so blue/green exits never expire another live daemon's sessions.
   - `EventJournal` and `CommandLedger` key storage rows by `provider-daemon:<daemonId>`.
   - `scheduling_session_active_runtimes` and `visualization_session_active_runtimes` (Migration `114`) key runtime rows by `daemon_id` and preserve `drainingDaemonIds` across primary startup.
   - Backend cursor persistence keys `projection_state` per daemon (`provider-daemon-runtime-events:<daemonId>`) and reads both primary and `drainingProviderDaemons` concurrently in `RemoteProviderService`.

### 4. Releasing cached routes after the old daemon exits

Idle reaping can close an adapter's event source before it delivers `session.exited`. The last durable event can be `turn.completed` even though the daemon subsequently reaped the idle session and exited. A cached thread used to keep the departed daemon in every inventory read, blocking even the first message of an unrelated chat.

Desktop now carries an optional `drainingPid` in each private draining connection. It comes from the authenticated IPC health response for the same daemon ID, profile and PID as the private draining marker. Both the marker and the responding process must attest draining. The primary and supervisor use their unchanged connection schema.

After an IPC ENOENT or clean stream end, the backend checks the socket path with `lstat` and observes only the supplied process with signal zero. Only a missing socket and ESRCH allow it to retire a handle with cached sessions. A live or reused PID, a permission error, a present socket, or an inconclusive observation keeps the handle. Legacy connections without a PID retain their empty-cache requirement. Authentication, timeout and decode failures cannot establish exit.

The bridge drops only that handle's routes. It continues the usual reads against the primary and other draining daemons, including when a lookup started on a cached route. Late replies and buffered events cannot reinstall retired routes. Already admitted events still pass through ordered ingestion. This changes no native process, private recovery file, journal cursor or mutation receipt. Failed sends remain under user control.

### 5. Quit, Updates & Documented Limits

1. `resolveProviderDaemonQuitAction` aggregates active sessions across primary and live draining daemons (`refreshActiveSessionCount`).
2. `prepareForUpdate` verifies `verifyDrainingDaemonUpdateReadiness` read-only without mutating files or calling `/retire`; `stop()` retires both primary and live draining daemons and confirms `ESRCH` exit before cleanup.
3. Limits:
   - POSIX desktop IPC mode only; Windows (`makeWindowsDesktopProviderDaemonManager`) preserves its single-daemon process-identity lifecycle unchanged.
   - A draining daemon spawned under an older `cafeMcpPort` keeps that port for its remaining live sessions until those turns finish or move to green on the next session start.
   - Standalone/supervisor modes without desktop-managed draining metadata retain single-daemon lifecycle.
