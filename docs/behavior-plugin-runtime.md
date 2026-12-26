# Functionality plugin runtime

This is the implementation spec for format 3 extensions. The [author guide](behavior-plugins.md)
covers installable packages. [Workspace collections](behavior-plugins.md#share-a-workspace-list)
and [WebAssembly programs](plugin-handlers.md) consume durable turn changes.
[Terminal panels](plugin-terminal.md) and [ACP providers](plugin-providers.md)
use separately approved native integrations.

## Ownership and compatibility

The connected server owns behavior. Device themes remain independent.
Manage both in Settings → Plugins. Only an active owner on the server machine
can approve bytes. Recheck that session after file review and inside the
writer. The host controls confirmations, Stop, recovery and uninstallation.
Rules can inspect account metadata only when granted. No prompt, tool
payload, credential or filesystem path goes to an extension by default.

Keep the format 3 archive, host API 1, versioned contributions and
`behaviorPlugins: 1` config. Old clients validate that literal. The server
also advertises `behaviorRuntime: 1`. A client requests `runtime: 1` on its
catalog subscription and uses the echoed version on management requests.
Only new clients see packages that depend on these additions. Keep unknown variants out of legacy
discriminated unions and keep disabled and suspended entries owner-only.
Never execute a file while inspecting a ZIP or reinterpret an invalid
behavior archive as a theme.

## Activation and replacement

| Operation                        | Visible state after success                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Review                           | The initiating Settings session holds the pending bytes, digest and observed generation. Closing review discards the candidate. |
| Install                          | A new or previously disabled ID remains disabled. Ordinary install over an active ID fails.                                     |
| Enable                           | Recheck the stored bytes, then grant this digest and mint a fresh activation ID.                                                |
| Replace active                   | Ask the owner to approve the new version, capabilities and digest. Swap the archive, grant and activation together.             |
| Disable or remove                | Revoke the activation immediately. Removal also forgets the package.                                                            |
| Disable all or explicit recovery | Revoke every grant, including dormant grants. Recovery bypasses archive decoding.                                               |

Use one generation across the registry for edit conflicts. A
`replaceActive` request carries `generation`, `previousDigest`, `digest`
and `archiveBase64`. Derive the ID from the incoming ZIP. Compare the old
ID, exact archive, digest, enabled grant and quarantine flag in the same
transaction as the generation increment. Reject identical bytes. Never grant
on ID, version or unchanged capabilities alone. Keep the previous policy
live while reviewing and on cancellation, owner loss, competing writes,
validation or storage failures. Publish one frozen snapshot after commit.
An in-flight admission uses the generation fence and retries a changed
decision. Receipt replay and the schedule-claim savepoint keep their existing
semantics.

An activation ID is an opaque handle, never authority. Renew it on every
enable, active replacement and server load. Bind a panel to its environment,
pane, thread, plugin, digest, activation and panel ID. A peer edit preserves
the panel. A revoked activation retires even if a slow client misses a
disable followed by an enable of identical bytes. Reconnect can keep a view
inert while waiting for the same activation. A different activation closes
it. A stale callback cannot resolve a fresh command target. Older servers
without the activation field retain conservative generation checks.

Check the stored digest independently of the current decoder. Preserve an
intact undecodable archive as unsupported. Quarantine damaged bytes and clear
their grant. Surface inactive entries and their lack of enforcement to the
owner. Retain their storage charge. A single unreadable package must never
disable a healthy neighbor. Reserve global recovery for explicit recovery
or an unusable registry. Never silently replace an unsupported active grant.

For quota rules, record the observation time of each window within its
provider instance, account generation and limit ID. Sparse reports refresh
only supplied windows. Missing, future, expired or stale facts use
`onUnknown`. Admission is a decision on the next start or steer. It cannot
stop a running turn at an exact spend or guarantee a later delivery check.

## Committed observations

The reference workflow is an author-supplied inbox. A selected settlement
adds a thread reference, a user can dismiss the row, and clicking its title
navigates the initiating client. The server owns the shared list and cursor.
Focus, navigation and scroll remain local. Keep workspace panels above the
active chat so navigation can leave a list open. No special inbox action or
provider belongs in Cafe.

Use a bounded server-owned sequence of projection changes. A 16-hour turn
must cost zero callbacks while streaming. Migration 130 adds the runtime tables and triggers.
Do not read full orchestration events, subscribe per plugin to the unbounded
topic, or depend on a provider's ephemeral completion message.

- Append `turn.settled` for a named pending or running turn becoming
  completed, interrupted or errored. Append `turn.reopened` on the reverse
  transition. The same turn can settle again. Ignore null placeholders.
- Capture updates in the projection transaction, including reaper SQL.
  A fork or revert that copies historical rows emits nothing. Handle a
  genuine first settlement without a running row explicitly in the live
  projection path. A later checkpoint can correct an outcome, so resolve
  the current outcome when displaying the reference.
- Persist only sequence, event kind, thread and turn IDs, outcome and time.
  Use an increasing sequence that survives deletion of the newest row.
  Keep a retention watermark independent of individual deletions. A
  lagging cursor receives a gap before resuming. Hard deletion purges
  references from the feed and all collections, including disabled ones.
  Hide archived, deleted and inaccessible threads when resolving views.
- Use a single coalesced wake-up with a periodic catch-up for silent
  repairs. Read bounded pages after each cursor. Register a new subscriber
  at the current head in the enable transaction. Keep the cursor across
  approved updates. Disable stops delivery. Re-enable starts at the head
  with a gap indication. Avoid collecting activity without subscribers.

## Reducers and views

The [collection reducer](../apps/server/src/behaviorPlugins/collections.ts)
uses bounded, typed rules. A collection declares its local ID,
selected outcomes, upsert and drop transitions, and an eviction limit.
Key entries by thread and retain the turn identity to reject a stale
dismissal. Evict oldest first and indicate overflow. The host resolves
titles and navigation at render time. Any authorized command must target
the exact server, plugin, activation and row revision that produced it.
Never let a client supply arbitrary state or a destination outside the list.

The simulator accepts one rule with `api: 1` and up to 1,024 inputs. A
collection holds at most 64 rows. Settle and reopen inputs have a strictly
increasing positive sequence, thread ID and turn ID. A settle also carries
the outcome. A dismissal references the exact row sequence, thread and turn
and leaves the cursor unchanged. Discard events at or below the cursor.
An explicit gap resets the rows. Count replays, stale commands, evictions
and gaps independently. The simulator uses synthetic references only.

The programmable interface is a pure step
`reduce(state, input) → { state, view }` plus
`migrate(state, fromVersion) → state`. Version the state independently of
the package. Use the same input names for typed and programmable reducers.
Commit state, validated view and cursor together after rechecking the
activation and prior state version. Run extension logic outside SQLite's
writer. Publish a latest-only view stream separate from the catalog. No
send, shell, network, timer, filesystem, host callback or raw UI handle is
part of this interface.

Serialize inputs per plugin. A command failure leaves state unchanged
and reports a host error without automatic retry. Retry a failed event
once in a fresh instance, then halt at its cursor with the last good view
and owner recovery controls. Migrate a copy during update. Failure retains
the previous active revision, state and cursor. A rollback that discards
later actions needs separate explicit approval.

For author-written code, use a separately versioned, import-free WebAssembly
module in a server-owned worker on the pinned Node runtime. Reject start
functions and unbounded memories. Validate binary size, memory maximum,
input and output bounds before use. Compile inside the worker. A host
watchdog terminates over-budget work. Worker heap limits alone cannot bound
module memory. Promise a wall-time limit only until instruction metering
exists. Prove termination, backoff, crash recovery and fair scheduling
before accepting executable archives. Do not evaluate package JavaScript.

## Release tests

1. Replace a live deny rule under simultaneous review, approval loss,
   malformed bytes, storage failure and restart. Verify enforcement and
   the exact surviving grant on every path.
2. Change a peer plugin, reconnect, revoke and re-enable the same bytes.
   Verify open panels, stale callbacks, old clients and unknown revisions.
3. Settle, reopen and settle a turn, including recovery with no domain
   event. Verify fork, revert, hard deletion, retention gaps and rollback.
4. Drive a ZIP-defined list on two clients. Dismiss on one, open a new
   turn in that thread, retry the old dismissal and restart the server.
5. Kill a worker mid-event, exceed each resource limit, migrate during
   a long turn and verify that Stop, recovery and other plugins still work.

Native terminal and provider contributions require a separate broker.
Use explicit native trust, authenticated local transport, bounded I/O and
owned process cleanup. Start with a host-owned ACP adapter. Keep unavailable
instance and model selections stable, refuse silent model substitution and
pin an active session to its approved revision until drain or migration.
