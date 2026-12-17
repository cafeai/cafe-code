# Desk: compact tab groups around existing chats

Decision status: Accepted. Implementation status: Implemented. Verification:
repository checks and synthetic browser coverage passed on native macOS.

Created: 2026-09-29 11:53:43 JST (UTC+0900).

Last updated: 2026-12-15 09:58:05 JST (UTC+0900).

## Context and scope

The project tree is a catalog, not a good working set for people using a few
chats across many projects. The accepted design adds a Desk/Projects sidebar
switch and compact tab groups without replacing ChatView, its composer,
provider controls, Settings, Atrium, project actions or the sidebar footer.
There is one Desk per client environment, not another workspace hierarchy.
Projectless chats require a separate backend capability and are not invented
by this presentation change. Private design artifacts stay in `.explorations/`;
production source does not import them.

## Decision

`deskModel.ts` is a pure navigation reducer; `deskStore.ts` persists a bounded,
versioned, environment-scoped local preference. Tabs reference existing server
threads or explicit draft identities. A chat has one group membership. The
split tree has at most four panes and the working set at most 256 tabs; reopen
history retains 20 references. Only selected panes mount existing ChatViews.
Each group can also hold one temporary preview. Settings → Chats selects whether
catalog/search navigation previews chats (the default) or keeps them open. With
Preview selected, an italic title marks the preview; selecting another chat in that group replaces or dismisses it.
Double-clicking a chat row/tab, choosing Keep open, or explicitly rearranging
the tab keeps it. Preview references are excluded from persisted layouts and
reopen history, including preview-only panes. A restored current URL may show
the preview again but cannot silently make it permanent. New-chat editors and
first-send promotion retain their existing ownership and permanence rules.
Single-view exception: while Desk and chat tabs are both off there is no
surface for managing open tabs, so `reduceDeskWithPolicy` makes ordinary opens
previews, ignores Keep open, and marks a selected first-send result as the
preview only after promotion has moved its identity. Because no tab bar or Desk
list distinguishes previews from kept tabs in single-view mode, the top bar
omits preview italic styling (`data-preview="false"`). Ownership, draft editors,
draft tabs and already-kept tabs are unchanged, and the policy is a non-persisted
mirror of those two settings.
Flat, identity-keyed pane placement preserves a selected view when moving it
between groups. Switching selected chats retains their existing composer store
and a bounded in-memory timeline position/follow-tail cache.

The parent chat route owns Desk rendering. Child routes retain validation and
deep-link behavior without mounting a second ChatView. Draft promotion changes
the tab identity before retiring the corresponding draft. Route writes are
serialized so a delayed route echo cannot reopen a closed tab or override a
newer selection. Reconciliation runs against a completed authoritative catalog,
not an empty reconnect placeholder. Admission still follows the existing
primary-environment route boundary.

The sidebar retains its original header/footer, project controls and search.
Desk tab strips replace the redundant chat-header row and use a taller titlebar
layout. Only top-edge panes reserve native window-control space; lower split
panes use ordinary tab spacing. Unused titlebar space remains draggable, while
tabs and actions are not. The chat title remains available to assistive
technology, and project context lives in tab hover titles and the sidebar.
Source-build status moves beside Settings in the sidebar footer. The tab's
Open submenu reuses the existing local editor/terminal launch helpers and
resolves the clicked chat's shell/draft project or worktree without subscribing
to its transcript. Pending Open choices require the original Desk snapshot and
unchanged environment/workspace; the favorite-editor shortcut stays with the
active ChatView. No provider lifecycle or operating-system launch policy changes.
Desk rows and compact tab strips use shell summaries for names/status, never
eager history subscriptions. Direct pencil/F2 rename uses the existing metadata
command. Group titles can be renamed directly. Drag-and-drop reorders tabs,
moves them between groups, splits at pane edges, and swaps groups. Menus offer
split/move/merge/focus alternatives and familiar close/close others/close right/
close group/close all/reopen actions. Closing is always a view-only operation;
it must not stop, archive or delete the chat, or clear its composer/queue.

Pointer drop previews update on both movement and target changes: dnd-kit only
emits `onDragOver` when the target ID changes, so it cannot alone track movement
between the center and edges of one pane. Preview and drop calculations share
the collision detector's viewport pointer coordinates, not scroll-adjusted drag
deltas. Tab hits must be inside their own visible strip and pane; releasing
outside a pane cannot fall back to the dragged tab's overlapping rectangle.
Tab/strip hits have a distinct insertion preview, not the pane-center overlay.
Before/after boundaries update when the pointer crosses the same tab's midpoint;
the drop consumes that exact boundary with the source-removal adjustment. The
zero-width, noninteractive insertion line does not shift measured tabs and stays
inside the visible scrolling strip. Stale target IDs are rejected during
pane-to-strip transitions, so a previous pane hit cannot flash a split preview.
Keyboard gestures retain rectangle-based targeting. Chat content is a local
stacking context so its own overlays cannot cover the sibling drop preview.
These interactions only change local navigation state, never provider state.

Desk sidebar group headings show their chat count at rest and an inline-rename
pencil on hover/keyboard focus. Enter or blur commits, Escape cancels, and IME
composition is not submission. Edits are scoped to the original environment and
group incarnation; switching environments, resetting, or rebinding the same
environment cannot apply a stale name to a replacement group with reused IDs.
Inline blur saves remain valid when unrelated pane activation leaves the exact
original group object intact. This implements the existing original-group
authority without cancelling ordinary click-away editing.

Native secondary-pointer gestures on tabs must not activate their containing
pane or transfer focus before the context menu opens. Primary-pointer, keyboard
and ordinary focus navigation retain their existing behavior. Pending menu
layout actions require the same immutable Desk snapshot and latest menu owner;
group-name dialog submissions also recheck the snapshot, not merely reusable group IDs.
Environment replacement, reset, intervening layout changes or a newer menu
invalidate that authority. Server chat actions retain their separate captured
environment/chat identity and existing confirmation/admission checks.
Sidebar rows share a latest-menu owner, retired synchronously on row/sidebar
unmount; a pending choice cannot revive after closing and reopening the same tab.

The shared chat delete action separately captures its mounted action owner and
immutable router location before waiting for session stop or deletion. After the delete
acknowledgement, fallback navigation requires that same owner, location and exact
chat/environment. Navigating away and back is new intent, not renewed authority.
Archive, Trash and shell removal leave unsent drafts and parked queue edits
available for Undo. Local cleanup requires an acknowledged permanent deletion
of that exact chat in that environment.
After the delete acknowledgement, a rejected or synchronously refused fallback
navigation is a presentation failure and cannot prevent a caller's separately
confirmed permanent purge. Chat actions leave Git worktrees intact. An archived
fork may still share the directory, a selected sibling may fail to move to
Trash, and Undo must be able to restore a chat with its original files. Mutation
failures still propagate without automatic replay. The shared recycle,
confirmation and permanent-delete entries reject an unavailable exact
environment API; another selected server is never a fallback, and missing
transport cannot report successful deletion.

Archive follows the same acknowledgement boundary: the exact environment/chat
must exist, and its server acknowledgement precedes any replacement draft.
After that acknowledgement, draft navigation requires the original mounted
owner, immutable route location and workspace incarnation as well as the same
chat/environment. A route or workspace change, even away and back, retires that
presentation authority without cancelling the admitted archive. A draft failure
does not turn an acknowledged archive into a mutation failure or invite replay.

Shared menu cleanup restores the opener for Escape or selection, but never
after an outside press/focus transfer. Replacing a menu transfers its original
focus destination without briefly refocusing another pane; retired cleanup
cannot steal focus from its successor. These are local navigation fences, not
new provider mutation permissions.

The backend-authoritative `showDeskTabs` client setting (default on) only
chooses what fills each pane's bar. Off keeps the same bar component, native
titlebar reservations and focus control, and asks ChatView for its full
header (visible title) in place of the tab strip and group grip. The title text
is the drag area, so the separating drag strip that keeps overflowing tabs
away from the actions is omitted. The tab actions menu is hidden with the tab bar.
It never rewrites the layout, tabs, previews or reopen history, and narrow web
clients keep their separate bar-free header.

Each group has an independently persisted session-rail preference. An unset
group preference inherits the existing global preference; pin/unpin creates
an explicit group override. Splits inherit the source setting and merges keep
the target setting. Existing composer task/context/quota popovers remain the
entry point when undocked or too narrow; group menus can also set the pin. Pane
width, not full-window width, controls whether the rail fits. Focusing a group
temporarily expands it without discarding the saved layout.

The shared Tasks/authored-plan column has a draggable left divider with keyboard
arrow/Home/End resizing. Its preferred width is a bounded client-local UI
preference across chats and servers. Fit the displayed width to its actual pane,
keeping room for the chat, without overwriting the wider saved preference when
the window or a split narrows. Unpinning/unmounting retires the exact pointer and
animation-frame owner; resizing never remounts chat content or changes provider work.

Divider bounds include each descendant pane's 380px width/280px height minimum
and the persisted 20–80% ratio limits. Pointer and keyboard resizing share those
bounds so a drag cannot trigger responsive isolation and unmount its own handle.
Viewport projection fits saved ratios without mutating the stored preferences;
only an explicit resize changes them. Subtree minima account for split direction
and ratio limits, including unbalanced nested layouts. Prefer the saved axes.
If they cannot fit, try turning one nested divider, then both if necessary,
while retaining the main split, child order and divider identities. At most
four groups give three alternative arrangements. These adjustments last only
for the current viewport. A vertical stack can fit below 760px wide on desktop.
Compact web navigation still shows one chat. The existing focus/restore
icon and menu use the same restoration state; an actually undersized window
disables restoration with an explanation instead of offering a no-op control.

## Runtime and safety boundaries

Mounting multiple views must not multiply input dispatch. A shared chat-layout
runtime holds queue persistence, queue snapshots, pending steer/recovery state,
Stop barriers and dispatch gates. Exactly one mounted owner handles each
thread's queue; an active/fallback owner handles queues whose tab is closed.
An empty Desk keeps one hidden, noninteractive queue host. This is UI ownership,
not provider lifecycle authority: no focus/close action creates a provider turn.
The hidden host follows an exact pending draft/server alias during promotion,
including on reload, rather than selecting a server view intentionally suppressed
until that draft is retired. Environment and authoritative deletion checks still
apply before a host is admitted.
Provider receipts, existing command identity and durable queue admission remain
authoritative. Unknown orphan queues are no longer guessed to belong to the
next opened chat in Desk mode. They retain their exact original identity.

Only the active visible pane publishes the global composer handle and debug
snapshot or handles global chat shortcuts. Local composers remain separate.
Focus changes must not pull the cursor away from a deliberately selected tab,
transcript or control. Existing shared detail retention/reconnect mechanisms
are reused rather than creating new sockets. Copy handling is confined to its
actual transcript pane.

Submission gates outlive individual pane mounts. Late acknowledgements only
clear the composer snapshot they sent, not text edited after reopening a tab.
Stop advances a shared generation; asynchronous queued preparation checks that
generation again before its immutable I/O claim. Cancellation before that claim
preserves the saved message as blocked pending input. An ambiguous post-I/O
acknowledgement does not make the message eligible for blind resending.

Persistence treats local storage as untrusted: reject oversized/corrupt graphs,
unknown versions, duplicate ownership, invalid identities, cross-environment
references and prototype-sensitive keys. It stores navigation IDs, short group
names, split ratios and pin flags, never prompts, transcript content, files,
credentials or provider configuration. Failed writes leave navigation usable in
memory. Resize writes coalesce and flush on release/page hide; normal tab actions
persist immediately. No new endpoint, privilege, dependency or provider setting
is introduced.

## Verification and consequences

Model/store tests cover hostile hydration, operation invariants, environment
isolation, promotion, close/reopen and independent rail preferences. Synthetic
browser tests cover sidebar preservation, rename, compact tab interactions,
route echoes, groups, responsive presentation and shared runtime ownership.
Full formatting, lint, typecheck, tests and a final forced desktop build are
completion gates. At 2026-09-29 12:35:49 JST (UTC+0900), those checks passed with
Node 24.13.1 and Corepack Yarn 4.17.1: 4,924 unit/integration tests passed (three
existing skips), 144 combined chat/Desk browser checks plus two original sidebar
footer checks passed, and `yarn build:desktop --force` exited successfully after
tests. Browser tests do not imply native Windows/Linux qualification or live
provider verification. Reproduce with the repository checks in `AGENTS.md` and
`yarn workspace @cafecode/web test:browser` targeting the ChatView navigation,
layout, composer and desk suites, `components/desk`, ChatPaneRuntime, SessionRail,
ComposerTaskProgress and SidebarFooterNavigation.
`components/ThreadActions.browser.tsx` exercises the real shared action hook
with synthetic transport/router boundaries, including late acknowledgements,
unmount, cross-environment navigation, session-stop waits and normal fallback.
It also verifies that both rejected and synchronously refused navigation leave
worktrees untouched and allow a separately confirmed permanent purge. It checks
missing-connection refusals through each public deletion entry point.
Archive cases additionally hold the actual dispatch acknowledgement, refuse
missing exact targets and verify post-acknowledgement draft failure and
route/workspace/unmount retirement.
Sidebar cases exercise the real Desk store for replacement and unchanged-group
edits. The same browser fixtures run in the cross-platform CI subset; no native
provider or real account is required.

The tradeoff is bounded multi-pane rendering cost and a larger UI ownership
surface. Keep unselected tabs as references, not hidden ChatViews. The only
hidden view exception is the empty-Desk queue host. Future changes should move
queue orchestration out of ChatView entirely, but must not duplicate the current
durable delivery/Stop/recovery behavior in a second implementation.
