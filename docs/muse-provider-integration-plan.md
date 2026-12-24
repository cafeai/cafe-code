# Muse Code subscription provider for Cafe Code

Research proposal · 2026-12-21 · Cafe source `042bd7e5` · macOS arm64 · Muse Code `1.5.1-R11278.1`

This document records the broader design and the experiments behind it.
The [current implementation and support limits](muse-provider.md) take
precedence. Cafe creates private subscription profiles and preserves a
previously configured shared CLI profile through MSP over stdio. Advanced
workflows below are future targets. The [current chat policy](muse-provider.md#chat-behavior)
supersedes the proposed separate trust decision below. Cafe automatically
trusts every Muse chat workspace and runs the host with Full access.

## Full integration target

The acceptance test is a round trip. Switch an existing Claude chat to
Muse, attach a screenshot, choose a skill and ask for an edit. Steer it
while a tool runs. Leave the chat, answer a question from another device,
inspect the diff and find any remaining agents in Atrium. Reopen the same
session, schedule a follow-up and switch back to Claude. Check that one
edit, one steer and one schedule were recorded, that the subscription used
is visible and that the schedule cannot silently move to Claude.

### Shared workflows

| Area                      | What the user should be able to do                                                                                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings → Agents         | Add and sign in to a private account on a local or remote server. Preserve previously shared CLI connections. Add a second account, rename it, set defaults, choose visible models, refresh, reauthenticate, disable or remove it. See the CLI path, version, update guidance and account-specific runtime restart. |
| Chat and Desk             | Start from a project, standalone chat or worktree. Restore drafts and tabs, split panes, move between devices and switch provider or account in either direction. Preserve the visible conversation, record the switch and send only the normal Cafe handoff to the new owner.                                      |
| Model picker              | Choose from that account’s live models and effort levels. Switch both in an existing chat, see what actually ran on each turn and get a clear recovery action if access changes. Prefer `muse-ember-1.1` for new chats only when available and no explicit choice exists.                                           |
| Composer                  | Use Cafe instructions, keyboard shortcuts, file mentions, pasted or dropped images, source files, PDFs and documents. Discover workspace skills and supported slash commands. Preserve attachments through draft, queue, steer and retry. Explain unsupported inputs before sending.                                |
| Delivery                  | Stream the answer. Edit, reorder, cancel or send a queued message. Steer an active turn, see its delivery status and stop the intended work. Distinguish an unconfirmed delivery, quota exhaustion, sign-in loss and a failed tool. Reconnect without an automatic resend.                                          |
| Work log and changes      | Read public progress summaries, plans, tool arguments with sensitive data removed, grouped shell output, exits and errors. Open files, inspect diffs, review checkpoints and see saved inline images on other devices and after reopening.                                                                          |
| Attention                 | Answer native approvals and structured questions including choices, custom text and skip where allowed. Find unresolved items in background chats, badges and desktop notifications. Resolve once across clients. Clear stale actions when their native request retires.                                            |
| Tasks and Atrium          | See todos, running tools, background work and a tree of agents with roles, status, public history and results. Follow work after the main reply ends. Filter by Muse, open the right chat and see accurate counts. Keep the machine awake according to existing preferences.                                        |
| Usage                     | See context occupancy and compaction separately from subscription tier, reported five-hour and weekly allowances and resets. Show the same account in the picker, chat rail, Usage popover and Settings. Include messages, time and token breakdowns in Settings and Atrium. Label missing prices as unpriced.      |
| Cafe tools and connectors | Let Muse manage Cafe when enabled. Let other agents select Muse, create chats, inspect status and quota, and respond to pending requests through existing management tools. Include Muse in the connector picker, global MCP configuration, OAuth and per-chat tool status.                                         |
| Cafe Secrets              | Capture and highlight references, use the private runner through normal shell permissions, and keep real values out of chat, output, history and diagnostics. Cover queued input, steering, forms and approved follow-ups.                                                                                          |
| Scheduled follow-ups      | Create schedules through Tasks or review Muse proposals in chat. Show paying account, model, effort, timing, delivery mode, pause, run history and failures. Recheck account and subscription before each run. Require renewed review if the paying profile changes.                                                |
| History                   | Rename, search, archive, restore, trash and permanently delete the Cafe chat. Preview exactly which provider histories will remain, including histories from earlier provider choices.                                                                                                                              |

Use the existing desktop, web, remote and touch interfaces. Include Muse in
provider icons, account accents, filters, menus, shortcut help, empty states,
accessible labels and English, Japanese and Korean strings. A Muse-specific
terminal pane would leave most of these workflows disconnected.

### Native features to include where the runtime proves support

These features need individual checks. The
[Codex](../apps/server/src/provider/Layers/CodexAdapter.ts),
[Claude](../apps/server/src/provider/Layers/ClaudeAdapter.ts) and
[Gemini](../apps/server/src/provider/Layers/GeminiAdapter.ts) adapters all
support live steering. Codex and Claude expose native forks. Of these three,
only Codex advertises both manual compaction and thread goals. Follow the
session's demonstrated capabilities for each action.

- **Agent controls and workflows.** Open a child’s output, message or stop
  that child, and inspect [workflow](https://dev.meta.ai/docs/muse-code/workflows)
  phases. Offer background, pause, resume or cancel only for a native object
  supporting that action. Keep the root Stop action separate.
- **Duplicate and fork.** Duplicate an idle conversation or branch at an exact
  completed turn. Label [rewind](https://dev.meta.ai/docs/muse-code/rewind)
  as a new branch with a restored draft. Keep filesystem restoration a
  separate Cafe checkpoint action. Resolve the cleanup issue below first.
- **Goals and compaction.** Show goal state, edit, pause, resume and clear,
  with a visible warning when an action can start a subscription turn. Show
  automatic compaction progress. Offer Compact now after a successful native
  test with the selected provider.
- **Inline apps and visualizations.** Use the existing
  [publication and consent rules](agent-visualizations.md) when a completed
  native tool call can be tied to the exact chat, account, tool and origin.
  Ordinary tool output must still work without interactive rendering.
- **Muse media.** Show tool progress, an inline image or a file card with
  Open and Reveal for generated [videos](https://dev.meta.ai/docs/muse-code/video-generation)
  and [3D models](https://dev.meta.ai/docs/muse-code/asset-generation). Only
  expose verified workspace outputs. These tools [share the coding
  allowance](https://dev.meta.ai/docs/muse-code/subscriptions). Keep generation
  user-directed, with no automatic generations to build previews.
- **Metadata helpers.** Keep local title fallback available. Only offer
  optional generation if Cafe can select the exact subscribed account and
  model, disable tools and honor the user's helper preference. Opening a
  picker, connecting, refreshing status and reading history spend no turns.

## Why MSP

| Route                                | What Cafe gets                                                                                                                               | Decision                                                                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Muse Code through `muse serve`       | Native tools and history, credential source, subscription status, effective permission profile, turn IDs, cancellation and recovery controls | Use this path. Budget for a Muse adapter and checks on the experimental methods.                                                   |
| Muse Code through `muse acp`         | Reuse Cafe's ACP transport and parts of the event mapping. Muse translates ACP to the same host.                                             | Suitable for an editor prototype. The advertised interface lacks equivalent billing and permission evidence. A busy prompt queues. |
| Meta Model API through another agent | Direct model access with separate metered billing                                                                                            | Outside the subscription use case.                                                                                                 |

Meta documents [subscription billing](https://dev.meta.ai/docs/muse-code/subscriptions),
the [experimental ACP bridge](https://meta-models.github.io/muse-code-sdk/1.4/guides/editors-acp/)
and [MSP over stdio](https://meta-models.github.io/muse-code-sdk/1.4/guides/msp-wire/).
The linked SDK guides describe the 1.4 line. For 1.5.1, use the installed
binary's stable and experimental `muse schema` exports and actual replies.
Avoid running both transports against a chat. The native session has a writer
lease, and switching transports after an uncertain result risks resubmission.

## What the probes established

The signed-in checks queried account, allowance, capability and model
metadata from a scratch directory. All session and turn tests used the
local echo provider in isolated homes, without any Cafe project or credentials.

- **Subscription.** `account/read` distinguished an empty home from an account
  login. `usage/refresh` reported an active subscription and a display tier
  with neither usage window present. `usage/read` initially returned an empty
  object. Show the plan with “Usage unavailable” in that state.
- **Models.** One `bundledCatalog` response contained only Ember 1.1, five
  effort levels and a High default. Later `providerCatalog` responses offered
  five models, defaulted to Wonder 1.0, and gave Ember 1.1 six levels from
  Minimal through Max, default Max. The same Ember launch argument appeared
  with both sources. A listing alone cannot prove entitlement.
- **Full access.** Setting only `approvalMode: "allowAll"` reported
  `allowAll` alongside `:auto-review`, sandboxed files, network off and
  on-request approvals. Selecting `permissionProfile: ":unrestricted"` alone
  yielded unrestricted files, enabled network, allow-all approval and no
  reviewer authority on start and resume. This tested the reported state.
  Actual model-driven shell and file behavior still needs qualification.
- **Lifecycle.** The matching TypeScript SDK's public `Connection` worked
  over a test-owned child. The stable fingerprint matched, schema version
  was 1 and compatibility epoch was 2. Echo produced a delta and final item.
  After closing and joining the child, a new process resumed the same
  session with no duplicate messages. An exact interrupt yielded
  `turn/completed` with terminal `cancelled`. Killing a separate echo child
  after `turn/started` led to a failed prior turn with `crash_inferred` on
  resume and no observed replacement turn.
- **Steering.** Two overlapping ACP prompts produced two separate turns.
  Across six MSP echo trials, `turn/steer` returned `accepted` with the steer
  command ID as its turn ID. The isolated session log recorded
  `turn_submit.rejected` with `already_terminal` for each matching command.
  No corresponding steered user item appeared. This reproduces a completion
  race on fast echo turns. It says nothing about how often Ember hits it.
  A subsequent [loopback test](../apps/server/integration/MuseSteer.e2e.test.ts)
  on 1.5.1 held the first model response open. A steer admitted against
  the original running turn reached the next request once. After a tool
  call it stayed on the same turn. After a final answer Muse started a
  continuation on the steer command ID. Interrupt alone also let pending
  input launch. Reclaiming it first prevented that launch. The adapter
  now handles all three cases, and never credits the mismatched echo ACK.
- **MCP.** The synthetic stdio server appeared in `mcpServer/list` with and
  without workspace trust. Only the trusted fixture observed initialization
  and tool discovery on both new and resumed chats. A missing required
  executable failed the trusted turn. The extra `admitSessionMcpServers`
  flag returned `session_mcp_admission_unserved`. A listing alone cannot
  qualify Cafe's management tools.
- **Skills and tasks.** `skill/list` returned user-invocable skills.
  `task/list`, `subagent/list` and `approval/listPending` all answered on
  an idle host. Empty lists leave live actions untested. Rename and effort
  changes were accepted. Real inference with the requested effort is
  unverified.
- **Branches.** From two completed turns, [session/fork](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/session-fork/)
  created a new session containing both turns. Using `cutPoint.lastTurnId`
  for the first turn produced only the first fixture on readback. An unknown
  turn was refused. `session/rewindPoints` returned two candidates. Rewind
  itself was not exercised.
- **Goals.** Setting, pausing, resuming and clearing a goal yielded active,
  paused, active and cleared states. Set and resume started two additional
  echo turns in total. `session/compact` returned `compaction_unavailable`
  on echo. Check a live subscribed host separately.
- **Concurrency.** The launcher accepted `agents.execution_capacity` values
  1, 4 and 64 and rejected 65. Neither settings read exposed the effective
  limit. [Meta counts the lead agent](https://dev.meta.ai/docs/muse-code/extending)
  in the shared 1–64 total. Applying a Cafe preference for five helpers
  verbatim could leave just four slots while the lead is active.

## Implementation order

Use one provider integration across the app. Carry the adapter’s verified
features through the [daemon contract](../packages/contracts/src/providerDaemon.ts)
and the [server snapshot](../packages/contracts/src/server.ts) to the
existing controls. For example, the daemon knows about `sessionFork` while
the current Duplicate menu checks provider names. Add a shared eligibility
check for that menu across Desk and the sidebar. Recheck the current native
session on the server when clicked. Review the explicit provider lists in
Secrets, connectors, scheduling and [visualizations](../apps/server/src/visualizations/sessionRuntime.ts)
individually. Register Muse in each service only after its requirements pass.
Keep missing capabilities disabled on older remote servers and daemons.

### 1. Prove the account and discover models before enabling sends

Use the existing [instance envelope](../packages/contracts/src/providerInstance.ts)
with driver `muse`. Add `MuseSettings` for the executable path, a client
definition in [providerDriverMeta.ts](../apps/web/src/components/settings/providerDriverMeta.ts)
and a `MuseDriver` in [builtInDrivers.ts](../apps/server/src/provider/builtInDrivers.ts).
Model discovery and status should follow the bounded scratch-process pattern
in [GeminiDriver.ts](../apps/server/src/provider/Drivers/GeminiDriver.ts).
Gate the optional helper selector in
[AgentsSettings.tsx](../apps/web/src/components/settings/AgentsSettings.tsx).

- Create a private profile for each new account. Implement Muse's native
  [device flow](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/account-loginstart/)
  including cancel, expiry and completion on the owning backend. Extend
  Cafe's [device login contract](../packages/contracts/src/server.ts) with
  the confirmed Muse origin and path. Keep codes out of logs and require a
  fresh account read after login. Require shared-state consent in Debug for
  previously shared accounts. Keep credentials in Muse.
- Follow the [Gemini account lifecycle](gemini-provider.md) and
  [data profile rules](data-profiles.md). Verify actual configuration, data,
  credential store and session locations across two private accounts and an
  existing login. A changed HOME alone is insufficient. Reuse the same
  private scope for login, probes, chats, resumed work and schedules. Never
  adopt the files of a removed instance when its display name or ID is reused.
- Present CLI compatibility, [update diagnostics](provider-update-diagnostics.md)
  and restart for the selected account. Only enable one-click updates for
  proven installations with a verified post-update version. Give manual
  instructions for other installations.
- Resolve the admitted executable and environment once per launch. The tested
  macOS `muse` entry point is an updating launcher. Set
  `MUSE_NO_AUTO_UPDATE=1` for Cafe children, exclude installer and unapproved
  endpoint, credential-path and profile overrides, and check the actual
  handshake. Spawn with an argument array, a child-local environment and no
  ambient re-merge. Launch each subscription host with
  `muse serve --provider meta --contributor-mode off`. This per-run
  [Contributor mode](https://dev.meta.ai/docs/muse-code/subscriptions)
  override opts out of model training and can reduce the allowance.
  Leave the user's saved setting alone.
- Remove inherited `META_API_KEY` and reject explicit key configuration on
  subscription accounts. [Stored keys also outrank browser login](https://dev.meta.ai/docs/muse-code/auth).
  On the chat's own host, require [account/read](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/account-read/)
  to report `credentialRequired: true` and `state: "accountLogin"`. Confirm
  `subscriptionActive: true` from [usage/refresh](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/usage-refresh/)
  before admitting subscription work. Check the credential selection around
  the read and again before submission. Invalidate on `account/changed`,
  sign-out or instance replacement. Block unknown or conflicting billing
  evidence with a specific reason. Never fall back to a key.
- Coalesce refreshes and respect the native 60-second per-host limit.
  `usage/refresh` mints a credential inside Muse. Prefer `usage/read` and
  `usage/changed` for display. Keep plan and usage observations in memory
  tied to the current owner. Preserve source timestamps. Treat absent
  percentages as unknown. Adjust [ProviderRegistry.ts](../apps/server/src/provider/Layers/ProviderRegistry.ts)
  and [providerStatusCache.ts](../apps/server/src/provider/providerStatusCache.ts)
  to avoid restoring old login evidence, limits or omitted models. Wire
  quota display into [codexRateLimits.ts](../apps/web/src/lib/codexRateLimits.ts).
- Use [model/list](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/model-list/)
  before session creation. Prefer a live catalog. Distinguish a fallback
  list, avoid silently changing a selected model or effort, and confirm
  availability on the actual host. Pass the exact `modelId` on open and
  the chosen `reasoningEffort` on `turn/start`. Publish per-model effort
  options and extend [turn configuration](../apps/server/src/orchestration/providerTurnConfiguration.ts).
  A discovery host may use `--no-session-log`. It reported every permission
  profile unavailable with `ephemeralFixed`, so qualify policy only on the
  durable chat host.

### 2. Keep native ownership in the existing provider runtime

Implement `MuseAdapter` behind [ProviderAdapter](../apps/server/src/provider/Services/ProviderAdapter.ts)
and a narrow transport under `apps/server/src/provider/muse/`. The existing
provider daemon owns the scoped child. Avoid Muse's socket daemon, attach
and join modes. Keep startup, frames, queues and shutdown bounded without
adding a wall-clock limit to normal turns.

Use the [official SDK](https://github.com/meta-models/muse-code-sdk)
and the CLI's schema exports as protocol references. The implementation
uses a bounded stdio reader and one-shot requests with UUIDv7 command IDs,
validating returned IDs where defined. The SDK's higher-level reconnect
helpers can resubmit pending commands. Keep recovery under Cafe's control. Treat
wire data as unknown, validate the required subset with Effect schemas and
never log protocol errors verbatim because they can carry entire frames.
Qualify experimental account, permission and recovery fields against the
tested handshake separately from the stable schema.

1. Install ordered listeners before `initialize`, opt into
   `experimentalApi`, verify identity and durability, then send `initialized`.
   Use an empty working directory for discovery, with no project trust,
   prompt, MCP grant or history access. Authorize the chat account before
   supplying project context.
2. Check [permissionProfile/list](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/permissionprofile-list/).
   Select `:unrestricted` on `session/start` and `session/resume` for Cafe's
   Full access workflow. Verify the returned profile, `permissionState.axes`,
   approval mode, provider, model and canonical workspace before sending.
   Stop admitting work on a managed refusal, an unconfirmed profile or
   a downgrade. Keep any native approval or question callbacks authoritative.
   Neither `host/readLimits` nor `session/readLimits` was served on stdio.
   Keep project trust separate because it loads workspace rules and hooks.
3. Bind the native session and cursor to the Cafe chat, instance generation,
   native profile, verified account scope and roots through
   [ProviderSessionDirectory](../apps/server/src/provider/Layers/ProviderSessionDirectory.ts).
   The optional account label is display data. **A stable account identity
   across external login changes is still unproven.** Withhold automatic
   cross-process continuation where ownership cannot be established. On
   cold open, read the recorded session first and require the same session
   back from [resume](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/session-resume/).
   Use `recoveryMode: "off"` on both paths and `autoRecover: false` on
   resume. Check live `session/read.recoveryObservation` where supported.
   Reconcile pending work and history without publishing replayed messages.
   Preserve uncertain sends without automatic retry or a blank chat fallback.
4. Submit one `turn/start` from idle. Bind its disposition and returned
   native turn ID to the current attempt. Keep later input in
   [Cafe's queue](../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts).
   Fold item revisions, deltas and final snapshots once into
   [runtime events](../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts).
   Repair gaps with bounded `view/page` reads. Keep context occupancy,
   token totals and subscription allowance separate. Supply instructions
   through a verified session mechanism as described below.
5. Deduplicate `approval/request` and `userInput/request` against their
   view events. The request reply only acknowledges presentation. Resolve
   the exact pending stage through `approval/decide` or `userInput/answer`
   using native IDs. Reconcile via `approval/listPending` after reconnect.
6. [Interrupt](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/turn-interrupt/)
   the exact turn. Settle once on its `turn/completed` after draining prior
   events. Both the interrupt acknowledgement and `turn/foregroundCompleted`
   can precede settlement. On Stop or transport loss, join the exact child
   before replacement. Guard [idle reaping](../apps/server/src/provider/Layers/ProviderSessionReaper.ts)
   and [daemon handoff](../apps/server/src/providerDaemon/RemoteProviderService.ts)
   with current runtime identity, pending callbacks and native work checks.
   The experimental `serve/isIdle` reports across the whole host and can
   consider a waiting question idle. Require separate callback checks.

### 3. Connect the composer, Work log and Tasks

- **Changes within a chat.** Check `session/setModel` and
  `session/setReasoningEffort` against the resulting state. If the host
  ignores an option or announces a fallback, show the actual choice and
  reconcile it before sending further work. Preserve the original choices
  on earlier turns. Test a switch in both directions with each reference
  provider. Keep native cursors, pending actions and secrets scoped to
  their own chat and runtime.
- **Input.** Resolve [skills](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/skill-list/)
  in the active workspace and refresh on `skill/changed`. Send the selected
  skill as a typed input, file mentions as `@relative/path` text and images
  through admitted native input. Reuse Cafe's bounded document inventory.
  Map commands to native operations or Cafe actions. Avoid forwarding
  terminal-only commands as ordinary prompts.
- **Steering.** Use `turn/steer` with `expectedTurnId`. Match the session,
  native turn and command ID to a `userMessage` item with `steered: true`.
  Accept the immediate native continuation only on its matching `turn/started`.
  This proves insertion. Reserve “Picked up” for actual processing evidence
  under the [delivery contract](steering-delivery.md). Queue only input
  known to be unsent. Retain the attempted message on an unknown outcome
  and prevent a second delivery through the scheduler or reconnect path.
- **Work log.** Integrate [shared work entries](../packages/shared/src/providerWorkLog.ts)
  and [live activity](live-chat-activity.md). Resolve large output and
  patches on demand using bounded native reads. Never render hidden
  reasoning, unfiltered native frames or credentials. Apply the same
  [inline image checks](inline-images.md) used by the three reference
  providers, including saved copies for authenticated remote viewers.
- **Background work.** Reconcile `task/list` and [subagent/list](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/subagent-list/)
  with observed native launches and completions. Bind each action to the
  current task or child incarnation. Use the existing [agent roster](subagent-activity.md)
  and [task controls](claude-task-controls.md). Test a child waiting for
  input while the parent finishes. Keep a chat active until remaining
  work and callbacks settle or the owner retires.
- **Agent limits.** Include account and chat preferences. Verify execution
  under load before mapping a helper count to native total capacity. Never
  clamp or assume the lead permanently occupies one slot. If no exact
  mapping is proven, [warn and continue](decisions/nonblocking-subagent-limit-preferences.md)
  under the existing owner's policy or native inheritance on a fresh open.
- **Accounting.** Map `session/contextUsage` to the live meter. Feed
  `session/tokenUsage` into [usage statistics](usage-statistics.md) once per
  observed completion using native `promptTokens` and `totalTokens`. Avoid
  adding cache and reasoning twice, summing repeated cumulative snapshots
  or counting nested agents already included in a child's usage. Mark gaps
  as partial. A monetary estimate must never appear as a subscription bill.

### 4. Connect Cafe services and history

- **Management and connectors.** Wire the [private bridge](../apps/server/src/mcp/sessionConnection.ts)
  and [global MCP servers](../packages/contracts/src/globalMcp.ts) through
  `config.mcpServers`. Exercise stdio discovery, a real tool call and HTTP
  OAuth proxy revocation on new and resumed sessions. Do not grant blanket
  workspace trust to make tools appear. Preserve existing names, per-chat
  credentials, startup revision reporting and the [management switch](cafe-mcp.md).
- **Scheduling.** Add Muse to the [session bridge](../apps/server/src/scheduledFollowups/sessionRuntime.ts)
  and [scheduler](../apps/server/src/scheduledFollowups/service.ts). Keep
  proposal and approval separate. Exercise both waiting and live delivery
  under the [follow-up rules](scheduled-followups.md). Test sign-out, profile
  substitution, a model change, a late acknowledgement and a backend restart.
  Preserve already attempted work. A goal that can start a new turn must
  pass the same subscription and busy-session checks as Send.
- **Instructions and secrets.** In 1.5.1 `config.developerPrompt` can replace
  native developer instructions or be ignored. Prove a delivery path that
  preserves existing instructions and binds the fresh runner to each open,
  resume and branch. Test a benign marker, revocation and cross-chunk
  redaction before enabling [Cafe Secrets](cafe-secrets.md) in both the
  [shared checks](../packages/shared/src/cafeSecrets.ts) and backend. Block
  secret-bearing input on unqualified hosts. Preserve ordinary chat.
- **Fork recovery.** Cafe currently requires [discardSessionFork](../apps/server/src/provider/Layers/ProviderService.ts)
  for [failed commits](../apps/server/src/orchestration/threadFork.ts).
  [Meta removed `session/delete`](https://dev.meta.ai/docs/muse-code/changelog)
  and neither inspected schema exposes it. Do not implement a no-op discard
  or directly edit native files. Prefer a supported exact cleanup operation.
  Otherwise extend the contract to retain a recoverable native branch,
  bound to the original operation, profile, workspace and target. Reconcile
  unknown commits before offering recovery. Never fork again automatically.
  Update [Duplicate](../apps/web/src/lib/threadDuplication.ts) only after
  this works. A selected-message branch additionally requires mapping to a
  proven completed native turn. Offer no arbitrary mid-turn cuts.
- **Permanent deletion.** Integrate the [deletion preview](decisions/provider-history-deletion.md).
  When native removal is unavailable, say “Muse history will be retained”
  before confirmation. Keep deletion of Cafe's copy available. Treat
  native deletion as a separate capability from creating a branch.

### 5. Verify the release as a whole

- **Required fixtures** should cover missing or changed credentials, inactive
  versus active-without-usage, catalog replacement, contradictory permissions,
  wrong-session and late events, lost acknowledgements, exact Stop and
  account replacement under the same ID. Verify both in-process and detached
  daemon paths. Exercise the day-one round trip through the existing browser
  suites and repeat provider switching with Codex, Claude and Gemini.
- **Opt-in native checks** should export both schemas and use fresh, private
  HOME and XDG directories with `muse serve --provider echo`. Compare the
  two permission requests above. Steer after admission, after `turn/started`
  and after the first `item/started` with experimental mode both on and off.
  Match receipts to the synthetic log by command ID. Repeat clean and crash
  resume. Keep live binaries and account access off the default test path.
- **Live qualification** requires a separately authorized subscription
  task in a disposable workspace. Check a real edit, a steer during a
  running tool, Stop, exact resume, child activity, usage and the Cafe
  integrations above. Test packaged desktop, each supported OS and remote
  reconnects separately. Echo cannot prove live model effects.

Start with the highest-risk checks before investing in UI polish. Prove
account continuity, steering, trusted tool delivery and instruction
preservation first. Document runtime-specific exclusions alongside the supported version
and platform for each optional native action.
