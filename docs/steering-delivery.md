# Steer delivery status

Created: 2026-10-14 01:33:41 JST (UTC+0900)
Last updated: 2026-12-14 02:24:13 JST (UTC+0900)

Live follow-ups keep their delivery status beside the saved message above the
composer. Sending means the provider has not yet confirmed acceptance. Accepted
means the exact provider call returned successfully; it does not mean the model
has processed the message. A correlated delayed-pickup observation may change
that status to Waiting. When active context compaction blocks delivery, show
Waiting for compaction and retain the message and attachments.

Once a steer leaves the shelf, look below its message for a receipt. **Picked
up** means Claude or Codex reported processing that exact input. **Submitted**
records a Gemini handoff or a Codex follow-up delivered to a new turn. A later
Gemini result can replace the submission with a finished, cancelled, declined
or unconfirmed status. When available, the time identifies the receiving
turn's start. Cafe keeps the latest 64 receipts per environment in memory
across Desk panes. Reloading clears them and leaves the saved Work log intact.

[Muse Code](muse-provider.md#live-steering) shows **Submitted to Muse Code**
only when the exact steered user item appears. Muse may insert it at the
next tool boundary or start its own continuation. The latter shows **New
turn**. The receipt follows the original Cafe account, runtime, turn,
message and intent even if another session takes over. A matching removal
on Stop shows **Cancelled**. A missing insertion at retirement stays
unconfirmed. No receipt grants permission to resend.

The Work log also exposes the concise saved **Steer delivery attempted** and
**Steer accepted** observations. They are available through the same bounded
current and historical readers as other work. A former density cleanup filtered
acceptance out of both readers and left it only in the shelf; the restored
confirmation does not require replaying old input or rewriting stored history.
Duplicate native progress, delayed-pickup polling and periodic still-running
observations remain in diagnostics rather than adding repetitive visible rows.

The orchestration command ACK is not provider acceptance. Pending state is bound
to its exact saved message and intent generation. The Gemini shelf clears a row
on an exact ACP transport submission or request outcome, and its grouped turn
can continue. Submission establishes the local handoff. A later failure or
unconfirmed result remains visible in the work log. The Codex and Claude shelves
settle an in-flight generation on exact provider processing or an explicit
correlated recovery, failure, or requeue. Compact
rejection transfers the same message to the automatic retry queue, preserving
its identity and attachments. Unknown transport ACK retains the existing
same-command reconnect policy, never an independent renderer resend. If that
bounded reconnect window ends without a known result, the direct-send row and
optimistic message remain pending instead of restoring a duplicate-send draft.
The exact admitted composer content is consumed even if processing already
settled its pending row before that error; a newer edited draft is never cleared.
Full page reload restores the durable Work log, not the volatile pending shelf;
this change does not introduce a new pending-message persistence mechanism.

During a running turn, pressing **Send** on a particular queued row checks that
row's delivery restrictions. An older rejected follow-up may still have to wait
for the next turn; it does not block an unrelated ordinary message explicitly
selected for steering. Automatic queue delivery retains its first-item ordering
and retry restrictions. The selected message still requires the existing live
session, account/priority, durable-claim and in-flight transport checks. This
does not replay the rejected input or interrupt the running provider.

Queue rows show their status as one plain-text line in a red, amber or grey
tone, and a rejected automatic steer is explained by its row and **Retry
delivery** rather than a repeated chat banner. The queued steer's chat bubble
reads **Waiting to be delivered**. See `docs/send-failure-presentation.md`.

This is presentation, not delivery authority. Existing authenticated receipt,
native correlation and recovery guards continue to own provider operations.
Canonical intent sequences and per-dispatch command identity prevent retained
older rows or late command responses from clearing a newer retry. Native legacy
processing metadata correlates the message, not a unique retry attempt; where no
explicit intent witness exists, canonical post-intent activity order remains the
legacy fallback. It is not proof against every possible delayed native same-ID
notification. No latest-intent proof is fabricated from that message token.
Collapsed work-log rows show fixed public status; private input, raw JSON and
identifiers remain behind explicit inspection. No additional provider calls,
permissions, process restarts, subscriptions or history expansion are introduced.

## Startup recovery read bounds

The accepted-steer startup prefilter selects processing observations through the
exact thread/turn/kind activity index before checking their command identities in
the orchestration event journal. Its explicit join order and command-ID index
are a liveness boundary: a reordered stream-range lookup can synchronously walk
a mature chat's entire event history, preventing the backend from answering
readiness probes and heartbeats. The reader uses existing indexes; no history
deletion, schema rebuild or larger startup timeout is required.

Index selection does not grant recovery authority. Every existing actor,
sequence, thread, turn, message, correlation and payload predicate still applies.
Processing that suppresses a retry is deliberately distinct from the stronger
evidence required to prune a durable acceptance. Command IDs are not treated as
unique: the original filtered witness lookup must still find a qualifying event.
The regression qualifies the actual compiled startup query against unrelated
same-thread history, alongside the existing delayed-ACK/Stop and provenance cases.

Credential-free unit, real SQLite and browser fixtures cover visible receipt
history, message/generation isolation, pending command ACK, compaction and
terminal-before-acceptance ordering, stale retry reconstruction and the final
unknown-ACK presentation boundary after the existing reconnect window. Use the
pinned Node/Corepack Yarn setup,
required repository checks and the forced desktop build after tests. Synthetic
fixtures do not qualify a live provider's acceptance latency or native capacity.
