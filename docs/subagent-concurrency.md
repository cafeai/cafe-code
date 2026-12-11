# Subagent concurrency and activity

Use **More composer controls → Subagent limit…** to set a chat's maximum
concurrent subagents, or Reset to remove its override. Cafe accepts whole numbers
from 1 through 64. Codex and Claude have separate saved values: changing one does
not erase the other. Model effort, including Ultra, does not select this limit.

Codex's separate [context-window override](codex-context-window.md) uses the same
chat-before-account inheritance and safe pending-change presentation. It does not
change subagent limits or replace Codex's reported context meter.

Settings → Agents offers one **Subagents at once** field per account (Defaults).
It shows the account default, or the older runtime `maxConcurrentSubagents`
value when only that is stored; Advanced no longer lists the runtime key.
Editing the field saves the account default and removes the runtime key in the
same update, so the two can no longer disagree. Removing that key changes the
account's runtime configuration and reloads it once; the field warns before that
first migration, and reading never writes. New and existing chats
without a saved override inherit this setting from their selected account. Editing
the account default updates their saved-limit display immediately; native changes
wait for the next safe idle send; saving never restarts the account except for the
one-time legacy migration above. An explicit
per-chat override takes precedence. A numeric override or inherited account
default is applied only when the configured runtime confirms support. If support
is unavailable or unconfirmed, the message still runs with the current provider
policy. A notice in the primary chat names the requested limit and explains that
it was not applied; your saved setting stays unchanged. An existing working
session keeps its current controls. Neither a missing capability nor a failed
version probe proves that Astra or another model cannot use subagents.

This fallback can permit more native workers than your saved preference. Treat
the preference as a concurrency convenience, not a universal spending or security
cap. See the [nonblocking preference decision](decisions/nonblocking-subagent-limit-preferences.md).

## Saved limit and session configuration

The context popover, pinned rail and limit editor use one compact label. Matching
current and saved numbers show **Subagent limit: N**. When a known recorded
process policy differs from the saved chat/account setting, the label shows both,
for example **Subagent limit: 5 → 15 when idle**. Active work keeps its current
configuration until the native idle boundary permits the saved change; the
immediately next turn may still be a steer rather than an idle turn.

The saved choice updates immediately with acknowledged settings. A known null
process policy means provider inheritance, not a guessed numeric default; unknown
process evidence is not treated as null or an applied number. A saved number with
unknown materialization is marked saved. Clearing/resetting a saved number still
shows any known current number while the return to inheritance is pending. If
neither numeric policy is known, the label and section are omitted. The editor
remains available. These labels describe recorded settings, not independently
verified capacity or a universal hard cap.

No separate selected/current-session or pending rows are added. The labelled
**About subagent limits** info tooltip and editor explain source, recorded process
evidence, the safe application boundary and enforcement caveat. All three surfaces
share this presentation; it adds no provider calls or runtime changes on render.

Saving during work changes durable chat metadata
only. Cafe applies a changed process limit at the next safe idle send boundary;
it does not stop running children or replay a prompt to apply a preference.
Unknown child liveness or incomplete event processing prevents replacement.
The guard covers the owned bindings and frames observed by the current runtime;
it does not prove physical idleness in unread native/OS buffers or historical
children absent from that runtime's bounded metadata.

The pure policy-change refusal preserves its finite meaning across the local
daemon boundary, allowing the existing narrowly qualified continuation with the
old recorded policy. Saved changes remain pending; mixed session changes and
unqualified failures do not gain that fallback. No active chat is restarted or
input automatically repeated. See [the transport decision](decisions/provider-reconfiguration-refusal-transport.md).

Resolution is the selected driver's chat override, then the exact selected
account's Subagents at once default, then its existing legacy runtime override,
then native configuration/environment. New chats do not copy the default into an
override, so later account edits remain inherited. Older releases copied defaults
into numeric per-chat values without recording their origin. Those values remain
overrides because Cafe cannot distinguish a copied default from a manual choice;
use Reset on such a chat to opt into live account inheritance. Reset does not edit
global provider files.
An inherited provider default is not a known numeric limit. Internally, a null
session policy records the absence of a Cafe override, while an omitted policy
records unknown process evidence; neither is a numeric default. Old snapshots
with no recorded process policy remain unknown. Requested
values survive restart, fork, and duplicate without restoring a cleared override.
Configured process evidence survives restart and native fork; a duplicate is
intentionally session-unbound until its first send.

## Native semantics

Cafe qualifies Codex CLI 0.159.0+ and Claude Code 2.1.217+ from the configured
runtime's existing health result, not model names or SDK package versions.
Unknown and prerelease versions do not qualify automatically.
The native version parser preserves prerelease identity. Malformed tokens and
build-metadata spellings that the shared version comparison does not support
remain unknown; it never strips a suffix or selects a later unrelated SDK version
to grant support.

A follow-up that keeps the identical already-recorded numeric policy on the same
owned Codex process does not apply a new limit. An updated owner can advertise the
separate Cafe `subagentPolicyContinuation` guarantee for that case. Cafe binds
delivery to the exact thread, account, native runtime generation and configured
number, rechecks them at native admission and forbids automatic process recovery
on that path. If the process changed or disappeared, the operation refuses rather
than starting an unqualified replacement. A saved number alone is insufficient;
changed limits and replacement still require native support to apply a numeric
override. When that support is unconfirmed, ordinary delivery continues under the
current provider policy with the visible warning described above. Exact-process
continuation controls retain their ownership and no-recovery fences.
See [the exact-process continuation decision](decisions/existing-runtime-subagent-policy-continuation.md).

The authenticated provider-daemon capability response preserves the selected
adapter's optional subagent-support boolean through remote result decoding.
An explicit true is required to apply a numeric override; false or omission
selects the warning-and-continue policy for an optional saved limit. This transport evidence does not bypass the native idle boundary or
prove available worker capacity. Adopting the rebuilt backend fixes reception of
an explicit true already emitted by its daemon. A daemon that omits the field
still cannot certify support; Cafe does not restart an active daemon or replay a
rejected prompt to apply this repair.

Qualification runs inside the daemon that owns the native adapter, separately
from the backend’s presentation snapshot. Both reuse the same registry-owned
two-wide initial admission policy within their own process. The daemon does not
read or write the backend’s durable status cache. Its listener can become ready
while slow account probes run; a capability read waits for the exact selected
instance’s existing admission and rechecks ownership after replacement. It does
not launch another probe, cancel the owner’s probe when the caller disconnects,
or use a different account’s result. Failed or inconclusive native version
evidence cannot grant support; a later authentication failure does not erase a
successfully observed version or certify session usability. Periodic checks begin
only after initial admission settles.

Rich daemon health and compact desktop debug include optional
`providerQualification` counts for known versions, unknown versions and explicitly
reported pending probes. These are volatile owner observations, not a capacity
claim; absence on an older daemon is unavailable evidence, not zero. They contain
no account labels, provider output or native version strings.
Reported pending counts describe retained snapshots, not necessarily unresolved
admission: a failed probe can leave pending presentation while its capability
has already settled false. Registry setup failure instead yields a fixed bounded
request failure; it never waits forever or grants unqualified support.

This initialization repair requires a rebuilt **daemon**, not only a backend/UI
reload that adopts a surviving old daemon. Cafe never interrupts active work to
apply it automatically. For a source checkout, after all provider work is safely
stopped and saved, the existing user-requested restart command replaces the
desktop/backend and provider runtimes and relaunches with debug enabled:

```sh
yarn restart:desktop -- node apps/desktop/scripts/start-electron.mjs --cafe-debug
```

This command terminates Cafe-owned processes; do not use it while work should
continue. Rejected input is never replayed automatically. See the
[runtime qualification decision](decisions/provider-runtime-qualification.md).

- Codex receives the existing structured native agent overrides: N spawned
  threads and N+1 total resident threads including the root. Completed history is
  not a concurrent-agent count; native admission and idle unloading remain owned
  by Codex.
- Claude receives `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` in that query's copied
  environment. Cafe never mutates the global process environment. Native manual,
  resume, and Ultracode/team exceptions remain native behavior; this preference
  is not a universal spending cap.

See the [live inheritance decision](decisions/live-account-subagent-default.md),
the [original implementation decision](decisions/per-chat-subagent-concurrency.md),
[Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference),
and [Claude concurrency documentation](https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit).

## Activity surfaces

Tasks and the pinned session rail show only active/waiting workers across turns.
That claim requires matching current native-runtime evidence. Saved nonterminal
rows from an older runtime, legacy rows without evidence, and stopped/error
sessions instead show **Status unavailable** in history/Atrium, without a running
clock. They are not labelled completed and remain available for authorized detail
inspection. A fresh native observation can confirm a worker again. Reconnecting
to the same surviving daemon preserves its confirmed workers; a new native
runtime cannot inherit the previous runtime's Working claims. See
[runtime-bound observation](decisions/subagent-runtime-observation.md).
An independently failed Codex root may have a freshly verified surviving native
context. Its children then remain active; the root still shows failed, not
completed or stopped. A compact notice distinguishes live agents from the root
outcome and exposes Stop during recovery. Terminal-root Stop closes that owned
session, including children; starting an intentional new turn supersedes pending
automatic recovery. Only definitive transient failures retry indefinitely with
capped jittered backoff, and no ambiguous submission is resent. Atrium failure
age/dismissal cannot hide confirmed active children. See
[persistent recovery](decisions/codex-persistent-transient-recovery.md).
Automatic continuation now follows the explicit
[failed-root session-restart policy](decisions/codex-failed-root-session-restart.md):
it retires the exact failed session and its children before reopening the same
history as a fresh native generation. Children remain visible only while their
current owner is positively observed; the new generation cannot inherit old
Working claims. This is failure recovery, not permission to interrupt work merely
to apply newly saved subagent/context defaults.
Closed, completed, failed, and stopped workers leave those active rosters.
Atrium cards start on **Active (N)**, showing confirmed active/waiting workers.
Choose **History (N)** to inspect completed, failed, stopped, or unverified workers.
Both views show at most five rows per page, adding **Previous** / **Next** controls
and a visible range/page count when more than one page is needed. History is newest
first. A card with only historical work says **No active subagents** instead of
expanding that history automatically.
Switching views returns to the first page, and live roster changes keep the
selected page within the available range.

This is presentation-only pagination of the retained roster: history and aggregate
counts are unchanged, and switching pages makes no provider request. Click a worker
to open its authorized public transcript and latest durable summary. An open detail
view stays bound to that exact worker even if it finishes or moves off the visible
page. Names can update after completion without reopening a worker or advancing
its completion clock. Cards share the Atrium's main scroll pane rather than adding
individual scrollbars.

New and reused workers follow durable event order, including when an old status
refresh and a fresh start have identical timestamps. The compact roster retains
lifecycle authority across parent turns; ordinary Work Log volume is not evidence
that a quiet worker finished. See the [ordered retention decision](decisions/subagent-lifecycle-retention.md)
for the bounded history-repair and reconnect behavior.

Elapsed time alone never proves completion. Native terminal events and bounded
authoritative child-state reconciliation update the durable lifecycle. Late tool
completion/progress notifications cannot resurrect a finished child. Transcript
selection binds the exact environment, parent, turn, child and history identity;
changing that identity clears old text before a replacement read. No new paid
model calls are used to produce these displays.

On Codex resume, one bounded latest-turn metadata read discovers referenced
children and refreshes their exact native status. It repairs those rows without
replaying old starts, scanning all history, or interpreting elapsed time as
completion. Older unreferenced rows retain their historical outcome rather than
being guessed closed, but without current-runtime confirmation they no longer
appear as actively working. Pending, unavailable, or superseded-generation discovery keeps limit
replacement fenced; a fresh explicit resume/restart is required to establish
new evidence after an inconclusive discovery.
