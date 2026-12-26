# Behavior plugins for Cafe Code

**Implementation status** — Follow the [runtime spec](behavior-plugin-runtime.md)
for update, event and handler decisions. See [the format 3 author guide](behavior-plugins.md)
for the current contract. The registry, revision grants, recovery, admission
rules, palette actions, structured panel host, workspace collections, turn
delivery and isolated [WebAssembly handlers](plugin-handlers.md) are implemented.
The native tier supports [terminal panels](plugin-terminal.md) and
[ACP provider drivers](plugin-providers.md). The design below also explores
options outside API 1, including arbitrary UI code, author-defined keyboard
shortcuts, broader event subscriptions and delivery-time checks.

The following design and test plan includes those future capabilities. The
[visual plugin system](render-plugins.md) stays device-local. Its views are
declarative. Keep executable integrations, policy decisions, action handlers
and provider drivers separate from that import path. Use the quota, terminal
and provider scenarios below as acceptance tests for the platform. Keep the
example integrations out of the built-in feature set.

Keep one Plugins page. Show **On this device** for themes and local presentation,
and **On this server** for extensions that affect work. A phone can show a
different theme and still be subject to the same server policy as the desktop.
The test for an extensible design is whether a new author can ship a distinctive
theme, an action, a view or a protocol adapter without editing Cafe's source.

## What to keep, what to change

| Area             | Current implementation                                                                                                                                                                                                                      | Proposed boundary                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package review   | [ZIP reader](../packages/shared/src/renderPluginZip.ts), [manifest resolver](../packages/shared/src/renderPluginPackage.ts), [snapshot validator](../packages/shared/src/renderPlugins.ts)                                                  | Preserve format 2, visual API 1 and the inline format 1 snapshot. Reuse the strict archive machinery for a separate, explicitly versioned extension format.       |
| Appearance       | [Semantic CSS](../apps/web/src/index.css), [visual compiler](../apps/web/src/renderPlugins/visuals.ts), [plugin surface](../apps/web/src/renderPlugins/RenderPlugins.tsx)                                                                   | Bind stable component names and semantic roles to host rendering. A compiled stylesheet handles each surface. Most new appearances require only data.             |
| Installation     | [Device writer](../apps/desktop/src/settings/DesktopDevicePreferences.ts), [renderer preferences](../apps/web/src/hooks/devicePreferencesState.ts), [management MCP](../apps/server/src/mcp/pluginTools.ts)                                 | Keep those paths visual-only. Store behavior revisions and grants with the server profile. A device preference or agent action cannot confer execution authority. |
| Prompt admission | [Orchestration engine](../apps/server/src/orchestration/Layers/OrchestrationEngine.ts), [provider reactor](../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts)                                                               | Check the final intent before commit. Recheck mutable facts at delivery for policies that promise delivery enforcement.                                           |
| Interactive UI   | [Command palette](../apps/web/src/components/CommandPalette.tsx), [file drawer host](../apps/web/src/components/chat/ChatFileArea.tsx), [chat layout](../apps/web/src/components/ChatView.tsx)                                              | Publish typed actions and view descriptors. Cafe owns placement, navigation, focus, consent and the close button.                                                 |
| Providers        | [Open driver and instance IDs](../packages/contracts/src/providerInstance.ts), [static driver list](../apps/server/src/provider/builtInDrivers.ts), [instance registry](../apps/server/src/provider/Layers/ProviderInstanceRegistryLive.ts) | Keep stable routing IDs and unavailable instances. Bridge approved external drivers through a host adapter and a negotiated protocol.                             |

## One catalog, independent permissions

A format 3 package declares a stable ID, release version, host API version,
individual contribution API versions, local resource paths and requested
capabilities. Contributions are named and namespaced by plugin ID. A manifest
describes what can be registered. A separate host record determines what may run.
Reject unknown required APIs, duplicate names, reserved IDs and missing resources
before registration. No fallback from a rejected executable package to a theme.

| Contribution          | Owner and data                                         | Activation and failure                                                                          |
| --------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Visuals               | Device renderer, validated paint and named states      | Existing opt-in. Removal restores preferences.                                                  |
| Commands and menus    | Host action registry, declared context keys            | Register metadata on enable. Invoke on user action. An unavailable command stays disabled.      |
| Policies              | Server, named operations on a redacted snapshot        | Compile on approval. A deny wins over an allow. Missing facts have a declared outcome.          |
| Events and automation | Server broker, explicitly selected summary events      | Subscribe only while enabled. Coalesce stale observations. Actions go through normal admission. |
| Views                 | Renderer panel host, instance-bound view model         | Mount on demand. Crashes retire the affected view. Host close and disable remain available.     |
| Drivers               | Provider runtime, only requests for assigned instances | Explicit native trust if needed. Drain old revisions and mark unavailable on failure.           |

**Install.** Read a bounded archive into a temporary private location, verify
paths, types, sizes and all references, then publish immutable content by
digest. Show source, version, permissions, affected server and revision changes.
The preview reads data only. No install scripts, dependency downloads, probes,
package-supplied commands or background activation during review.

**Grant.** Require an active local owner and a fresh confirmation outside
plugin-controlled content. Bind approval to the server profile, immutable
digest, plugin ID, capability set and any workspace or account restriction.
Recheck the initiating document and revision after confirmation. Desktop has
[sender checks](../apps/desktop/src/ipc/DesktopIpc.ts) and the server has
[active same-machine owner checks](../apps/server/src/ws.ts). A remote client
can see the server's effective capabilities. It cannot silently install code
on the host. Headless deployments need an explicit local owner workflow.

**Update.** Hold pending bytes in the owner's review. Keep the last approved
version until review succeeds, then swap registrations atomically against the
expected revision. A Git tag, matching ID or unchanged permission list alone
cannot approve new executable bytes. A failed activation rolls back the catalog.
Visual auto-updates keep their separate existing rules.

**Disable and remove.** Advance a generation number before detaching handlers.
Cancel subscriptions, block new operations, discard late responses, restore
keybindings and close views. Revoke grants even if cached bytes remain for
draining or history. Ordinary updates drain active providers. An emergency
revocation explicitly stops affected work and reports that outcome. Safe mode,
stop, recovery, uninstall and host approval decisions always bypass extensions.

## How behavior reaches the host

### Policies and events

The renderer can predict a refusal for quick feedback. The final decision
belongs to the server. A Send handler misses [MCP](../apps/server/src/mcp/CafeMcpServer.ts),
[schedules](../apps/server/src/scheduledFollowups/service.ts), queued dispatch,
send-now and asynchronous answers. The [decider](../apps/server/src/orchestration/decider.ts)
can turn different commands into the same start or steer.

1. Resolve immutable policy data and cache host facts outside the SQL writer.
   A small expression language can compare typed facts, combine predicates and
   return allow, warn or deny. Bound expression depth, operations and rule count.
   No network, native probes, scripts, plugin callbacks or unbounded scans in the
   transaction. Never supply the prompt, credentials or tool arguments for a
   rule that only needs account metadata.
2. Replay an existing command receipt first. After the final decision and
   schedule or queue validation, inspect the entire event batch for
   `thread.turn-start-requested` and `thread.turn-steer-requested` before the
   first append. Evaluate against the resolved instance, account generation,
   model group, clock and policy revision. A denial leaves no sent message,
   consumed schedule or partial queue mutation. Persist a stable host reason
   code. The engine records rejected invariant text, so plugin text cannot go
   directly into that error.
3. Retain a user's draft and expose the refusing plugin. Mark a refused
   [queue head](../apps/server/src/orchestration/Layers/FollowUpQueueReactor.ts)
   blocked once. Report scheduled refusals explicitly. A retry after changed
   conditions gets a new command ID. Duplicate receipts must keep their outcome.
4. For delivery-time guarantees, revalidate just before the provider operation,
   including scheduled steering, recovery and the [send-to-steer conversion](../apps/server/src/provider/Layers/ProviderService.ts).
   Never reinterpret a committed message as unsent. Record an explicit blocked
   delivery outcome. Resume only by documented retry semantics. Replay of an
   already executed operation cannot spend twice.

A percentage rule illustrates the limits. Check [account-bound usage](../apps/server/src/mcp/quotaMetadata.ts),
the provider's reporting window and reset, freshness and model scope. Require
the owner to choose what happens when a reading is absent or stale. A gate
can refuse the next prompt at a reported threshold. Concurrent admission,
delayed readings and an active 16-hour turn prevent a precise spending cap.
[Background text generation](../apps/server/src/textGeneration/TextGeneration.ts)
is a separate operation. Expose it separately if coverage is needed.

Publish selected **committed** events asynchronously. Separate observations from
commands, attach an origin chain and prevent self-triggered loops. A slow reader
loses intermediate summaries and receives a snapshot cursor for resync. Durable
actions retain idempotency keys. Never enqueue every streamed token per plugin.

### Executable extensions and views

Use a versioned message broker for code that needs more than rules. Begin with
host-rendered commands and structured view models. Give arbitrary UI code a
separate, disposable surface with denied ambient privileges and no Cafe preload.
Use a restricted execution environment with enforceable resource limits for
portable logic. Keep integrations requiring normal OS access in a separately
approved **trusted native** tier. An ordinary child process can still act with
the user's privileges. Do not promise confinement for that tier.

- Negotiate supported APIs at activation. Derive identity from the host's
  connection. Bind requests to the active revision, generation, environment,
  workspace, view or provider instance and request ID. Check every operation
  against the current grant. Use authenticated local IPC, bounded frames and
  schema-checked replies. Provide named capabilities, never a generic bridge
  to the database, Electron, shell, environment, filesystem or provider store.
- Limit startup, individual RPCs, concurrency, outstanding bytes, storage and
  restart attempts per extension. Use cancellation and health checks separate
  from the lifetime of a turn. An extension can run for hours without holding a
  database lock, UI render, provider ingestion or WebSocket send open. Discard
  stale generations. Log fixed failure categories and counters only.
- Register commands by ID with localized labels, context predicates and
  optional default keybindings. User bindings win. Resolve collisions and
  surface ownership in Cafe. A command requests a named host action, which
  runs through the same permission checks as a built-in action.
- Extract the drawer lifecycle into a common panel host. Prove it by moving
  the existing file preview behind the same interface first. Preserve the
  narrow layout, resize behavior, one active right column, Escape, focus
  restoration and teardown on chat or environment changes. Keep outside-file
  consent in the file integration. A panel slot alone grants no terminal,
  file or process access.
- The [inline MCP App bridge](../apps/web/src/components/visualizations/InlineMcpAppBridge.tsx)
  explicitly allows same-origin Full-access documents. Its message limits are
  useful, but it cannot isolate installed panel code. The [desktop visualization
  surface](../apps/desktop/src/visualizations/ElectronVisualizationSurface.ts)
  has useful patterns for ephemeral sessions, permission denial, frame identity
  and health monitoring. Only offer interactive code where the host can provide
  the specified isolation. Other clients can still render structured views.

### Provider adapters

The driver slug is open, while [hydration](../apps/server/src/provider/Layers/ProviderInstanceRegistryHydration.ts)
passes a fixed list and the registry builds its driver map once. Add an approved
catalog shared by the server and [actual runtime owner](../apps/server/src/providerDaemon/ProviderDaemonRuntime.ts).
Reconcile changes to either settings or the catalog. Reject collisions with
built-ins and retired identities. Preserve unknown instance configuration and
history as unavailable. Never fall back to a different account or model.

Implement a Cafe-owned proxy for the [driver interface](../apps/server/src/provider/ProviderDriver.ts).
The proxy handles only negotiated operations for probe, model discovery,
sessions, turn admission, event streaming, cancellation, recovery and optional
features. Validate IDs, ordering, event sizes and capabilities at the proxy.
Keep credentials, native homes, process ownership, approval decisions, durable
receipts, replay and handoff with Cafe. Disclose prompt and attachment access
for the assigned provider. A provider cannot observe unrelated conversations.

Include the approved revision in runtime identity. Route resumed sessions to the
original revision until a supported migration or drain. Feed the same advertised
metadata to [Settings](../apps/web/src/components/settings/providerDriverMeta.ts),
model selection and management MCP. Unknown capabilities remain unavailable.
Preserve Debug profile isolation and test both supervisor and local paths.

## Delivery order and acceptance tests

| Stage                               | Ship when                                                                                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Scoped themes, implemented here  | A ZIP can style the same control differently by surface and mode, coexist with old packages, preview offline, require review on expanded scope and restore preferences on disable.                                            |
| 2. Registry, grants and recovery    | A stale approval, concurrent update, remote session, MCP call or visual ZIP cannot activate behavior. Recovery works even if all plugin views fail. Test rollback and revocation across restarts.                             |
| 3. Declarative policies and actions | Equivalent intents across clients yield the same result. Exercise receipt replay, queue churn, account replacement, missing facts and cancellation. Verify zero plugin I/O in the writer.                                     |
| 4. Panel host and broker            | Existing preview tests pass through the host. Prove focus restoration, resource bounds, forged or late reply rejection, crash recovery and a sustained slow-consumer run with a synthetic extension.                          |
| 5. External driver protocol         | A synthetic driver can be discovered, disabled and removed without source changes. Exercise duplicate events, unsupported features, provider crashes, upgrade during a long turn, reconnect and unavailable-history recovery. |

Publish API schemas, a local validator, fixture host and compatibility tests
alongside each new contribution type. Keep the examples as acceptance scenarios
for the platform. No quota blocker, terminal or provider needs to ship in core.
