# AstreaAI integration plan

Proposed on 2026-12-25. The [current provider guide](axiom-provider.md) describes
the AstreaAI adapter. This plan covers changes to Cafe Code and the
AstreaAI native client in `axiom-desktop`.

## Implementation status

The paired worktrees implement the AstreaAI rename, native account and thread
binding, encrypted content over ACP, private drafts and follow-ups, authenticated
media, and an owner-reviewed import for eligible legacy chats. Cafe persists
structural events and references. Native presentation records preserve Cafe's
ordering, IDs and tool displays alongside the native conversation. See the
[storage and migration guide](axiom-provider.md#encrypted-chat-content),
[binding store](../apps/server/src/provider/astreaThreadStore.ts),
[event projection](../apps/server/src/provider/astreaEvents.ts) and
[restart probes](../apps/server/integration/AxiomAcpCliProbe.e2e.test.ts).

**Rollout remains separate.** A 0.2.4 CLI cannot accept the new private writes.
Its schema 12 reader cannot open the upgraded schema 13 store. The delivery
order and release criteria below remain the qualification checklist. Live
credential-backed inference, long-duration runs, all supported operating
systems and cleanup of older offline client copies require independent evidence.

## Target architecture

**Cafe owns projects and threads. AstreaAI alone persists their AstreaAI chat
content, encrypted on the host that runs the CLI.** Cafe keeps its existing
thread IDs, routes, sidebar, access controls and orchestration. Opening a saved
thread reads its content over local ACP. Closing the last viewer releases the
view without interrupting a running agent.

## What belongs where

| Owner             | Data and behavior                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cafe, durable     | Project and workspace association, thread ID, groups, pins, ordering, archive and trash state, permissions, read position, provider selection, timestamps, bounded status codes and numeric usage. Private routing records link the thread to the correct instance, native profile, account and conversation.          |
| AstreaAI, durable | Titles including manual renames, descriptions, messages, reasoning, plans, tool arguments and results, diffs, questions and answers, searchable text, drafts, queued prompts, attachment names and bytes, generated media and previews. AstreaAI also owns credentials, keys, attestation and response authentication. |
| Cafe, memory only | Authorized live events, visible history pages, resolved titles, search results, draft editing state, media buffers and object URLs. Discard on eviction, sign-out, loss of access or account change. Keep only bounded state required by live work.                                                                    |

Cafe decides which threads exist and who may open them. It drives rename,
move, archive, restore and permanent deletion. A rename writes the title through
AstreaAI. A locked thread still appears in the right project with a generic
label. Never rebuild Cafe's sidebar by importing the native account catalog.

This is a storage guarantee. Cafe and authorized viewers handle decrypted data
while in use. Project metadata, deliberate exports, clipboard contents,
workspace edits, external search and MCP traffic have separate boundaries.
AstreaAI's [encrypted storage](https://github.com/astrea-foundation/axiom-desktop/blob/v0.2.4/docs/local-storage.md)
and [inference protections](https://github.com/astrea-foundation/axiom-desktop/blob/v0.2.4/docs/privacy.md)
stay native. Cafe never reads the native database or obtains its keys.

## Starting evidence before these changes

Checked Cafe `1025d3666`, the installed AstreaAI 0.2.4 release and a separate
0.2.4 debug executable on macOS. The [native probe](../apps/server/integration/AxiomAcpCliProbe.e2e.test.ts)
failed at `desktopChat@2`. Direct initialization also reported `desktopMcp@3`.
[Cafe's negotiation](../apps/server/src/provider/acp/AxiomAcpSupport.ts) admitted
desktop chat v1 and MCP v1–2. The [login validator](../apps/server/src/provider/axiomAccount.ts)
rejected the current default origin in a synthetic sign-in check.

With the debug echo runner and isolated fixture storage, a fresh process
recovered three user messages and replies over four pages, client IDs, original
file bytes, a draft and a queued message before `session/load`. A duplicate
prompt with the same `clientItemId` was rejected and left one turn. These
checks exercise protocol behavior. Production storage, real sign-in and a
hardware-verified reply need separate qualification.

## Delivery order

### 1. Repair compatibility and rename the provider

- Display **AstreaAI** and its current icon across onboarding, picker, settings,
  composer, verification, usage, errors, accessibility labels, localized copy
  and docs. Preserve custom account names, disabled entries, overrides and
  existing thread references. Keep the stored `axiom` driver and instance IDs,
  `_axiom/*` methods, native agent identity and legacy decoding. A display change
  must never create another account or invalidate ownership records.
- Honor explicit executable paths. For automatic discovery resolve `astreaai`,
  `astrea` and the `axiomcli` alias using the existing native launch rules.
  Verify profile continuity when an alias changes. Match the CLI's default
  `https://auth.ai.astrea.systems` and configured origin exactly. Preserve
  authorization route checks and silent background Keychain probes.
- Test the [0.2.4 ACP contract](https://github.com/astrea-foundation/axiom-desktop/blob/v0.2.4/docs/acp-compatibility.md)
  feature by feature. Use durable desktop sessions, leaving temporary mode off.
  Validate the compatible MCP subset with a v3 peer before exposing v3 actions.
  Preserve reviewed selections and revision checks, including remote tools.
  Require `securityEvidence@4` and authenticated completion. Reject unsupported
  required versions with a clear explanation. Never infer compatibility from
  the product version.

**Exit test.** The release CLI initializes, the signed-out path and origin
tests pass, a prior profile upgrades without duplication, and a synthetic
session can send, cancel and resume. Keep public rollout behind the storage
checks below so fixing startup cannot silently resume writing content to Cafe.

### 2. Bind a Cafe thread to recoverable native storage

Create a durable, server-private mapping from a Cafe thread and an ordered
portion of its history to the provider instance, native profile, account
commitment and native conversation ID. Keep stable opaque operation and item
IDs for ordering and recovery. Store content ownership when each portion is
created. Changing the selected provider later cannot reclassify old content.

The existing [native history receipt](../apps/server/src/provider/nativeHistory.ts)
is best effort and supports deletion. Keep its ownership checks. A conversation
with only one stored copy requires a mandatory link before the first prompt.

1. Cafe reserves its thread ID and a random creation ID in one transaction.
2. Add a versioned AstreaAI operation that creates or finds the same encrypted
   record for that ID within the authenticated account and Cafe profile.
   Keep Cafe records distinct from independently created Desktop conversations.
3. Cafe checks the returned scope, saves the binding and only then permits a
   send. A restart can finish the same reservation. A missing or mismatched
   binding leaves the thread locked, with no replacement conversation.

Authorize every read, write and media request against the Cafe thread on the
server. Resolve native coordinates there. Check account, profile, runtime and
revision again before publishing asynchronous results. An opaque ID alone
grants no access.

**Exit test.** Crash between every pair of steps, then reopen. One Cafe
thread resolves to one intended record. A switched account, stale result or
missing native store reveals no content and starts no inference.

### 3. Prove one private turn from the first keystroke through restart

Select the storage policy before accepting a draft, upload or message, including
standalone chats before their first send. Derive it from server-owned provider
and account state. Other providers retain their current storage behavior.

Bind that policy to a draft or thread generation. The selected provider can
change while a write is pending. Check the generation again on completion.
Cover composer promotion, debounced saves, unload flushes, queue-edit backups,
revert stashes and local queue migration. A disabled server queue must never
send a native-only draft through the browser's ordinary local fallback.

| Path                                                                                                                                                                                                                                        | Required change                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Composer](../apps/web/src/composerDraftStore.ts), [browser queue](../apps/web/src/components/chat/followUpQueuePersistence.ts), [server queue](../apps/server/src/persistence/threadFollowUpQueue.ts)                                      | Use account-bound `_axiom/desktop/local-payload` for prompt and queue contents. Give pre-send drafts their own scoped IDs. Cafe manages ordering and claims by reference. Preserve web consent, command intent and reviewed Agent/MCP revisions. Add versioned native fields where today's typed envelopes lack them. |
| [Uploads](../apps/server/src/fileAttachmentStore.ts) and [images](../apps/server/src/attachmentStore.ts)                                                                                                                                    | Validate original files before native encrypted storage. Bypass Cafe staging files, browser backups and attachment caches, including aborted uploads.                                                                                                                                                                 |
| [Turn admission](../apps/server/src/orchestration/decider.ts), [event store](../apps/server/src/persistence/Layers/OrchestrationEventStore.ts) and [message projections](../apps/server/src/persistence/Layers/ProjectionThreadMessages.ts) | Introduce typed reference events containing only approved IDs, sequence and state. Keep bodies out of durable events before insertion. Resolve the exact prepared input in memory at dispatch.                                                                                                                        |
| [Daemon journal](../apps/server/src/providerDaemon/EventJournal.ts), [repair](../apps/server/src/orchestration/Layers/ProviderJournalMessageRepair.ts) and [work log](../apps/server/src/orchestration/workLogRangeQuery.ts)                | Stream live content in memory. Persist only cursors, lifecycle and reconciliation records. Recover missed text and tool activity from AstreaAI. Prevent repair or replay from repopulating Cafe text.                                                                                                                 |
| [Notifications](../apps/server/src/notifications/NotificationCoordinator.ts), search, diagnostics and helpers                                                                                                                               | Use generic notifications, native titles and scoped native search. Exclude content from indexes, analytics, logs, cached snapshots and secondary model calls. Apply the same policy to MCP, remote clients and background jobs.                                                                                       |

Stage the input in AstreaAI and wait for its durable acknowledgement before
Cafe marks it queued or ready. Bind one stable `clientItemId` to that submission
across queue claims, process changes and lost acknowledgements. Use the
native binding lookup for the accepted item and turn outcome. Reconcile uncertain sends
before offering retry. A duplicate rejection alone cannot establish completion.
Release staged content after confirmed acceptance or explicit discard. Clean
abandoned staging records only after proving they have no pending owner.

**Exit test.** Send a synthetic text turn, close both test processes and reopen
the same Cafe thread. The visible text and identity match. Test interruption
before and after native acceptance. No duplicate inference, lost acknowledged
draft or Cafe content write is permitted. This is the first usable milestone.

### 4. Restore the full conversation and media on demand

- Read `_axiom/thread/timeline` through an account-checked control connection.
  Reserve `session/load` for resuming work. Replace the [adapter's recent
  assistant-only recovery path](../apps/server/src/provider/Layers/AxiomAdapter.ts)
  for display. Render user messages, replies, reasoning, tool activity, plans,
  notices and interrupted turns. Keep user-authored text separate from
  [injected instructions and transferred context](../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts).
  Add typed native display fields for missing information.
- Add native newest-first pages and search scoped to authorized bindings.
  Current timeline v2 pages forward and catalog search matches titles and IDs.
  Validate ordering, ownership, revision and cursor progress. Paginate usage
  independently. Reconcile live events with native item IDs, refresh on gaps
  and discard stale pages. Bound memory, page bytes, concurrent reads and
  fanout separately. Opening the sidebar must never load all histories.
- Use `thread/attachments`, `image/read`, `image/resolve` and `video/read` under
  `_axiom/`. Negotiate both image and video resources. Reuse Cafe's viewers with
  short-lived authorized handles, bounded buffers, no disk cache and immediate
  revocation on access loss. Add native range reads for large clips. Keep
  [Cafe's ordinary media store](../apps/server/src/chatImages/service.ts) out
  of this path. For workspace media, import an authorized copy into AstreaAI
  when persistence is needed.
- Separate viewing from generation. Enable image tools only after capability
  checks. Video creation uses native chat tools when available. Direct
  `videoGeneration` is disabled in 0.2.4. Restore progress and completed media
  without rerunning a render.
- Preserve model and thinking selection, workspace checks, questions, approvals,
  steering, cancellation, compaction, web consent, MCP review, reported costs
  and reply verification. A loaded message, billing receipt or fresh attestation
  cannot independently confer verified reply status.

**Exit test.** Open a long saved thread without an active agent, scroll backward,
search, play media, reconnect mid-turn and resume in the correct workspace.
Changing accounts invalidates pending pages, titles and media on every viewer.

### 5. Preserve lifecycle semantics and migrate existing chats

- Moving, pinning, archiving, trashing and restoring remain Cafe operations.
  Follow [confirmed provider history deletion](decisions/provider-history-deletion.md).
  Explain when deleting native history removes the only copy. Check exact
  ownership and shared references, include associated native drafts and media,
  and report uncertain cleanup without blindly repeating it. A native deletion
  outside Cafe leaves an unavailable thread until its owner resolves it.
- Preserve each provider's history in mixed chats. Require explicit approval
  before transferring AstreaAI content to another provider or exporting a
  copy. A picker change alone transfers nothing. Duplicate and fork require
  independent native ownership or a clear unsupported state. Never route
  these actions through Cafe's ordinary transcript copier.
- Inventory legacy copies by thread and source, including old daemon journals,
  draft backups, attachments and titles. Offer a dry run. For each idle thread,
  verify native ownership and compare full ordered content, attachments and
  media. Use an encrypted native import for Cafe-only material that preserves
  display history without creating inference, executions or verification claims.
- Switch the binding atomically after read-back verification. Resume interrupted
  migrations from content-free checkpoints. Keep ambiguous or incomplete
  threads intact and clearly identified as legacy. Obtain owner approval before
  retiring old copies. Verify cleanup across Cafe stores, WAL, temporary files
  and clients. Report offline clients and older backups separately. Never
  claim that a row deletion erases historical backups.

## Release criteria

- **Storage proof.** Trace writes and scan isolated Cafe profiles with unique
  synthetic markers in messages, tools, titles, filenames, binary assets, drafts
  and queued messages. Inspect SQLite, journals, caches, browser storage,
  notifications, logs and exports during use, after failure and after restart.
  Verify markers recover only from the authorized AstreaAI store. Include a
  protected-store test with disposable keys separate from the echo fixture.
- **Failure and scale.** Cover unavailable CLI, locked store, wrong account,
  expired authorization, stale permissions, lost acknowledgements, duplicate
  clients, process exit, disk full, cancellation and interrupted migration.
  Exercise a 16+ hour turn, history beyond the existing 2,000-turn map and
  4,000-item tail, slow viewers and large media. Verify bounded memory, no
  duplicate billing, and working stop and recovery.
- **Compatibility.** Keep synthetic tests on the default path. Run opt-in
  contract and lifecycle tests against the released CLI and next candidate
  before either project ships. Test older Cafe clients and daemons against the
  new storage policy. Deny incompatible writes. Rollback preserves bindings and
  encrypted content with a locked or read-only view.
- **Product checks.** Verify localized UI in light and dark themes, at 80% and
  130%, narrow widths and reduced motion. Cover desktop and remote viewing,
  other providers and existing accounts. Qualify macOS and Linux, record Windows
  results, and separately verify native sign-in and authenticated inference
  with an authorized test account.

Ship the compatible native capabilities first. Enable the Cafe path for new
AstreaAI chats after the checks pass. Migrate existing data separately and
report its status independently. An upgrade must preserve a disabled provider.
