# Agent-created thread groups and thread origin metadata

Status: implemented (source). Supersedes the earlier generic user-created
folder idea, which is not implemented.

## Problem

Swarms are a coordinator chat that uses Cafe's management tools to create and
check worker chats. Every worker was a top-level chat, so repeated
`[MANAGED …]` titles filled the sidebar, and nobody could tell who created a
chat or why.

## Decision

- **Groups belong to a parent thread.** A group is sidebar containment owned by
  exactly one thread and is shown as an indented agent row directly beneath
  it. Members are rendered only inside their group. Members can own groups of
  their own: thread → group → member → group …
- **Cafe-launched workers default to their own parent's Agents group.**
  The management server advertises this rule in initialization instructions
  and the tool description. A signed launch plus an omitted `groupId` and
  no `topLevel: true` adds a private candidate ID to the create command.
  The serialized decision looks up the normalized title only among that
  launch chat's live groups. On a miss it plans group creation followed by
  ordinary membership in one transaction, under the same command ID. The
  thread remains the receipt target. Concurrent siblings share one group.
  An unavailable ancestor or exceeded bound refuses the operation. Renamed
  and trashed groups keep their identities and membership. Replaying old
  events never applies this default retroactively.
- **Only the management tool creates groups.** The renderer has no "New group"
  or "Add to group" entry point and `thread.group.create` is absent from the
  client command unions. This is product routing, not proof that a caller is
  an AI: manual owner clients may call the tool. No human/agent security or
  ownership gate exists.
- **A thread may own several named groups** (recommended default). Titles are
  unique among an owner's live groups. A thread belongs to at most one group.
  `thread.create.groupId` sets initial membership; `thread.metadata.update.groupId`
  moves an existing chat, and explicit `null` returns it to top level. Its owned
  groups and descendants stay attached, with their exact owners and memberships.
  The serialized decider validates the destination's live, unarchived ancestry,
  rejects self/descendant cycles and checks depth 16 against the whole retained
  subtree, including archived/deleted descendants that might later be restored.
  Restore and unarchive the moving chat first; detaching needs no old-parent
  authority. No project or worktree is changed by a group move.
- **People browse and delete.** Groups start collapsed (expansion is a bounded
  client-local preference) and the path to the open chat is always shown.
  In Desk and Projects, right-clicking a header or using its actions button
  offers Move group to Trash and Delete permanently. Both keep the parent.
- **No swarm policy.** There is no scheduler and no worker or concurrency cap.
  The only new bounds are data-structure bounds: nesting depth 16 (traversal),
  128 live groups per owner (owner shell frame size), 200-character titles and
  2,000-character descriptions. Group membership is unlimited.

## Origin, provenance and description

- `provenance` is recorded once by the server at creation and never accepted
  from a caller. The client dispatch normalizer always overwrites it with
  `cafe-ui`; first-send bootstrap records `cafe-ui`; startup bootstrap records
  `server`; fork/duplicate record their source thread.
- A management call with a verified signed launch claim records `mcp-launch`
  with the claim's Cafe chat as `originThreadId`. The claim identifies a Cafe
  chat, never a native provider subagent: an inherited child using the same
  connection is attributed to that chat. A manual/external owner bearer records
  `mcp-owner-client` and is deliberately neither human nor agent.
- `origin.classification` (Human / Agent / Unknown) is an editable label. Its
  recorded default comes from provenance; an explicit UI or MCP correction sets
  `source: "user"` and never rewrites provenance. Missing provenance (all
  historical chats) is Unknown.
- `description` is optional untrusted text, multi-line, without other control
  or bidi characters. It appears in authenticated UI and management discovery,
  never in logs or compact diagnostics, and is not carried on shell frames.
- Group membership, origin and provenance grant no permission, native
  ownership, retry authority or isolation.

## Persistence

Migration 108 is schema-only: sidecar `projection_thread_metadata` (keyed by
thread, so the hot `projection_threads` upsert path is unchanged) and
`projection_thread_groups`, each with hard-delete tombstone triggers. The
existing `projection.threads` projector applies the new events, so no new
projector replays history at startup. Group events are filed on the owner's
event stream. The engine command read model carries every retained group
(including soft-deleted ones) so restore works after a restart; client
snapshots carry live summaries on the owner shell and deleted summaries only in
the Recycle Bin snapshot.

## Deletion, restore and parent operations

- The sidebar requests the server's live subtree before confirmation. This
  includes nested groups, filtered chats and archived members. The dialog
  reports running chats using turn evidence. The command worker recomputes
  membership, title, owner and counts before committing any deletion. A stale
  review is refused, including a same-size membership swap. Separate reviewed
  RPCs prevent older servers from silently ignoring these checks.
- `thread.group.delete` emits one batch: `thread.group-deleted` for the group
  and every live nested group, and the ordinary `thread.deleted` for every live
  member, all tagged with one deletion ID (the command ID). The parent is not
  included. Deleting a parent cascades through its groups in the same way.
- Each `thread.deleted` keeps the existing `ThreadDeletionReactor` stop
  request. That is a requested native stop, not finished cleanup; tool results
  say `recorded` and count `stopRequested`.
- Commands are serialized by the engine: a create or move into a group decided
  before a delete is in that delete's closure; one decided after is refused.
  A chat moved out before deletion is outside the old group's closure. Archive
  races use the same current tree: moves after source/destination archive are
  refused, without implicitly unarchiving anything. Turn starts and steers
  on a chat in the Recycle Bin are refused on every path.
- Pending approvals/questions are not answered by deletion; stopping retires
  native callbacks and restore does not revive them. Drafts and queued input
  stay local. Worktrees are kept.
- `thread.group.restore` is bounded twice: only rows reachable downward from
  that group, and only rows still carrying its exact deletion ID. A sibling
  group deleted by the same parent cascade is not restored; a member restored
  and deleted again later has a newer ID and stays deleted. The parent must be
  live. Restoring a thread restores its own subtree under the same rule.
- Restoring a single member restores its group shell when the parent is live,
  otherwise returns the member to top level.
- Undo and the new Trash snapshots identify the exact group deletion command.
  The timestamp fallback for older Trash snapshots only matches members and
  groups that both lack a deletion ID.
- Permanent deletion reviews the provider history choice once, then moves a
  live group to Trash under the command ID used for that review. Each member
  follows the ordinary permanent deletion path, children first. A restored or
  re-deleted member is skipped. An uncertain failure stops the operation and
  the user can inspect Trash. Reviewed mutations never retry automatically.
- After all reviewed members are purged, `thread.group.purge` removes the
  deleted group from the parent's available groups and prevents restoring it.
  The command and SQL projection both require the matching deletion ID and
  an empty batch. Independently trashed members keep their own history and
  return to the top level. The parent's historical events remain intact.
  The older timestamp-only Trash path has no authority to purge a group record.
- Archiving a parent archives its group members with a cascade ID; unarchiving
  the parent reverses only that cascade. Moving a parent changes no member's
  project (execution context). Fork/duplicate copy neither groups nor
  membership.

## Management tools

`create_thread_group`, `list_thread_groups`, `delete_thread_group`,
`restore_thread_group`; `create_thread` accepts `groupId` and `description`;
`update_thread` accepts `description`, nullable `groupId` and
`originClassification` (`human` / `agent` / `unknown`); omitted fields stay
unchanged. Membership and label/description changes in one call share one
`thread.metadata.update` command and `thread.metadata-updated` event, so an
invalid move cannot partially change the label. Other existing `update_thread`
settings remain separate commands and can partially apply on failure.
The event patches the existing metadata sidecar and engine read model,
refreshes shell and detail subscriptions and changes MCP status observation
tokens. It emits no provider/work command: chat identity, messages, execution
context, root turn, session and live child work are preserved. A group move
alone preserves the label, including unrecorded historical origin.
`list_threads` filters by `groupId` /
`topLevelOnly`; `get_cafe_context` returns a bounded first page of
`ownedGroups` with `hasMore`/`nextCursor`/`totalMatches`.

Organization updates use the ordinary bearer-scoped `requestId` receipts.
They report `recorded`; a repeated successful request returns its old receipt
without reapplying a move after a later edit. Failed/unconfirmed receipts never
authorize retries. This is sidebar containment and classification, not native
provider subagent conversion or new authority. Source/build qualification does
not attest adoption by an already-running backend or MCP connection.

A tracked create derives its target ID from the bearer scope, request ID and
tool, so `get_operation.plannedTargets` can name it and the engine refuses a
second creation of that ID. This is a reconciliation aid only: finding the
target confirms the action, but **not finding it is not proof** that the
originally admitted, possibly delayed action cannot still create it. Absent,
unconfirmed, failed or expired receipts and scope rotation never authorize
automatic replay or a replacement request.

## Limits

- Each Desk pane anchors groups to its open chats. The sidebar uses the
  catalog tree for the entire group, including unopened members and nested
  groups. An open member also anchors its group when the owner has no tab.
  Browsing the tree uses shell summaries. Clicking a member uses Desk's
  normal selection or Preview/Open action.
- Group rename is supported by the server command but has no UI yet.
- Collapsed project status summaries count only that project's top-level
  chats; group members are summarized on their group row.
- An older renderer connected to a newer server ignores group fields and shows
  members flat.
