# Axiom provider

This guide describes the existing adapter. See the
[AstreaAI integration plan](astreaai-integration-plan.md) for the 0.2.4
compatibility gaps, proposed rename and encrypted content storage.

Cafe connects to a separately installed native AxiomCLI using
`axiomcli acp --frontend desktop-chat` for new interactive chats. AxiomCLI owns account credentials, its account-local
native conversation history, tool policy, provider encryption and cryptographic
attestation/reply verification. Cafe owns the provider instance, child process
scope, conversation presentation, approvals and its own local history.

## Configure and sign in

Cafe includes an enabled **Axiom** account by default in the model picker and
Settings → Agents. Leave Binary path empty to use
`axiomcli` from the backend's PATH, or select the native executable. On macOS,
the Axiom application bundles it at
`/Applications/Axiom.app/Contents/Resources/bin/axiomcli`; the installer can link
it as `/usr/local/bin/axiomcli`. A Windows configuration requires a native
executable, not a batch shim.

The default `axiom` instance is stored in `providerInstances`, rather than adding
a legacy `providers.axiom` mirror. Missing default accounts are supplied while
decoding new or existing settings; saved envelopes replace the whole default,
including disabled accounts or another driver using that slot. Setup now has a
real bounded Axiom status check to await. The picker shows its icon even when
the CLI is missing or signed out, and admits models only when the account is ready.
Additional provider entries can have separate presentation,
environments, models and processes; entries using the same native Axiom profile
share that profile's account credentials. Cafe does not create shadow auth homes.

Use **Log In** when native account status requires it. Cafe first checks the
native account; an already valid account simply refreshes provider status without
creating a second login or closing its conversations. Temporary account-check
failures are reported as unknown availability, not as signed-out accounts.
For a signed-out or expired account, Cafe starts native browser sign-in under a
provider-owned temporary process scope. Desktop-chat delegates browser opening
to Cafe, which admits only the configured authentication origin and exact native
authorization route. Tokens, the authorization URL and private login handle stay
in AxiomCLI/the server, never the renderer, diagnostics or command ledger.
Completion refreshes the main backend's provider status, which Settings observes,
even when chats run in a separate provider daemon. Sign-in's temporary connection
belongs to that same backend instance; the daemon's actual session inventory still
guards account changes. A probe begun before sign-in is drained before the fresh
completion check, so a stale signed-out result cannot satisfy the refresh.
Close this account's Cafe sessions before
changing its native sign-in. Signing in through the installed Axiom application
and refreshing the provider is also supported. Provider warnings remain inside
the chat column so that the docked Tasks panel retains its full height.

Select Axiom and a discovered model in the composer. Model selectors show the
native short model name, without a hosting-provider prefix. Thinking choices
come from the native catalog and are applied with the `thinking` configuration
option. Cafe exposes a concrete default: Medium when supported, otherwise
Enabled, then the first native choice. Explicit choices remain selected.
Discovery supports a bounded model-only refresh, without creating a chat or
running inference. Read-only account credit is optional when the native billing
contract is available; integer microUSD is displayed without decimal rounding.

On macOS, background health and catalog processes pass `--no-keychain-ui` before native
authentication starts. An unapproved or locked Keychain credential
reports unavailable instead of displaying a dialog after the short-lived probe
has exited. Main-backend and provider-daemon polling keep the same rule. Open
Axiom to authorize its saved login, then refresh Cafe's provider. Explicit
**Log In** and interactive conversation processes retain ordinary Keychain UI.
Native versions that do not recognize the flag stop before credential access;
Cafe never retries a background check with interactive permissions.

## Supported session behavior

- ACP create/load, streamed text/reasoning, tool progress/diffs, plans and
  native command discovery use Cafe's existing orchestration and work log.
- Desktop startup negotiates bootstrap and Agent support, creates the thread
  under Axiom's desktop chat root, then binds its Agent to Cafe's admitted project
  directory before accepting a prompt. The process itself launches in the Cafe
  project. Native thread IDs and account ownership stay with Axiom. On desktop
  resume (`session/load`), Cafe requests `skipHistoryReplay: true` and keeps
  server-side catalog validation enabled while skipping client-side
  `configOptions` allowlist gating so users can switch model or thinking level
  beyond `local_restore`'s single-option snapshot.
- Tool lifecycle updates retain a bounded FIFO cache of completed tool calls so
  trailing `DiffAvailable` updates (`diff` content and `locations`) emitted after
  `ToolCompleted` merge with earlier text output and reach the work log. Web tool
  presentation recognizes both current native `": "` suffixes and legacy `" · "`
  suffixes for `web_search` and `fetch_url`.
- Full access enables Agent with the native `full_access` tool policy.
- Approval replies select the exact offered option identifier. Session approval
  selects only `allow_exact_session`, never a guessed prefix grant. Cancel uses
  ACP cancellation and clears pending approvals/questions.
- Typed form questions support text, single choices and multiple choices.
  Native callback UUIDs are preserved verbatim in both success and error replies.
  Cafe maps them to private numeric IDs only inside Effect's RPC transport;
  numeric and string wire IDs remain distinct. The synthetic Axiom peer uses
  native-style UUID question and approval IDs and waits for the exact matching
  response before emitting continuation/completion. A submitted answer is not
  proof of a subsequent model response.
  Cancellation uses a JSON-RPC notification with no `id` member; an empty-string
  ID would turn it into a request and leave the native generation waiting.
  Answers remain bound to the pending native session/request and its offered
  schema. URL elicitation and client-owned terminals/filesystems are not advertised.
- Original images/files travel through Axiom attachment v2. Native limits are
  eight attachments, 5 MiB per image, 10 MiB per file and 16 MiB combined, also
  subject to Cafe's limits and the selected model's image/MIME capabilities.
  Files use exact Cafe chat ownership, metadata, size and digest admission;
  document extraction is not substituted for native file bytes.
- Stop sends native cancellation before retiring prompt ownership. Prompt
  generation has no Cafe silence deadline. Startup/control reads are bounded.
- Native RPC failures (including `-32001` authentication-required rejections) produce
  failed turns with sanitized feedback. A legacy native `end_turn` without
  authenticated completion also fails for ordinary inference; it cannot appear as
  a successful empty answer. Explicit native commands need no inference receipt,
  and cancellation remains distinct.
- A native process exit settles active work, releases pending interactions and
  leaves the durable account-bound resume cursor available for recovery.
  Loading never silently starts an unrelated native conversation.
- Desktop Agent configuration uses its native revision fence. Unchanged settings
  are read and validated without reconfiguring or clearing session approvals.
  Prompts and steering carry the exact approved Agent revision. A changed native
  revision or unexpected workspace receipt fails before a new prompt is admitted.
- Resume cursors bind native session ID and a private account commitment, with
  bounded native-to-Cafe turn associations for explicit native history reads.
  Wrong-account resume fails before loading history. Desktop v2 cursors additionally
  retain the exact native working-directory spelling and Agent revision for load.
- Web search is a globe toggle inside the composer, immediately to the right of
  the thinking control. Each new chat starts off; the setting stays on across
  sends, queueing and reloads until turned off in that chat. Account changes clear
  it, and it is never inherited by another chat. Queue entries retain their exact
  setting independently of later toggle changes through editing, claims
  and reload. Native prompts receive explicit `webEnabled` plus Agent revision.
  A steer must match the active turn's web setting; changed consent is queued for
  the next turn. This toggle does not stop web work already admitted by a turn.
- Native steering binds the exact active turn and stable message correlation;
  steering is text-only and limited to 64 KiB. Select a native command from the
  composer menu to invoke it through `_axiom/session/command`; ordinary pasted
  slash text remains model input. Selected commands retain their intent through
  queue save/edit/claim/reload, require idle work, and never become steering or
  unattended scheduled commands. Selecting `/compact` supports native focus
  arguments; the separate compaction control also requires idle work.
  Copied or cross-provider continued chats must send an ordinary message first
  to transfer their visible context; a local command cannot consume that pending
  transfer. Commands do not consume first-model-message custom instructions.
- Context use is the native replacement report from a completed request, with
  its reported capacity. It is not a draft estimate or an invented billing total.
- The composer tab contains verification and an explicit **MCP tools** control.
  It reads native connections, tests and manages local process connections,
  and reviews the thread's selected tools. Saved HTTP connections remain usable
  and show their public destination/authentication metadata; edit their remote
  transport or service sign-in in Axiom. Disabled or unselected HTTP connections
  do not block ordinary chats. Resources, prompts and MCP Apps are not advertised
  by this tool-only interface.
- MCP mutations require the exact idle account/runtime/thread/configuration and
  native revision. Secrets are write-only: blank preserves existing environment
  values, while an empty object clears them. Native credential identifiers and
  environment values are excluded from returned state. Failed/lost control
  acknowledgements are never automatically replayed. Test initializes the
  selected server and discovers its tools; it does not run model inference.
- Each ordinary message captures the reviewed MCP revision, including queue
  save/edit/claim/reload and retry paths. Prompts carry that revision and the
  native runtime rejects changed executable/tool configuration. A conversation
  with selected tools requires an explicitly reviewed revision; missing review
  fails closed. Direct-draft review is volatile and bound to the exact
  account/chat/runtime/model; a restored direct draft must review again. Queue
  entries retain their own explicit reviewed revision. Plan prompts omit MCP
  configuration entirely.
- Title, branch, commit and change-request helpers explicitly keep CLI sessions
  with the native None profile, a bounded deadline and no inference retries.
  Desktop mode cannot select None through `session/set_mode`.

Cafe transactional rewind, native conversation forks, durable thread goals and
subagent concurrency overrides remain unsupported. Native prompt revision is
not Cafe's checkpointed rewind transaction, and the reviewed contract exposes no
native fork/goals/subagent control methods. Automatic Cafe scheduling injection
remains unavailable: the reviewed native MCP API persists registrations and
environment references account-wide, and ignores standard ACP session MCP
registrations. It exposes no session-only MCP registration/cleanup contract.
Cafe does not persist its private scheduling bridge into that native profile.
Native thread list/timeline APIs exist, but importing conversations created outside
Cafe remains an integration gap. Profile/logout and billing/payment controls likewise
remain outside Cafe's current UI.
Administrative native commands are filtered from discovery where they would
take over Cafe's process, account, model or history ownership. Axiom billing and
payment management remain in Axiom's product.

## Reported token costs

Usage/overview, Atrium, model/provider totals and daily ranges include **settled
Axiom request costs**, marked **Reported**. The native activity and timeline
contracts supply exact integer microUSD strings plus input, cached input, output
and reasoning counters. Cafe preserves exact amounts in its durable ledger;
numeric chart/currency presentation is bounded separately. A zero-cost settled
receipt is measured zero, not an unpriced request. Axiom rows without a usable
receipt remain unpriced even if their model name matches another provider's
published rate. Pricing overrides never replace native receipts.

Billing is independent of the current context-window meter and response
authentication. Only terminal settled records with valid counters are admitted;
cancelled/failed partial work can have a legitimate settled charge without a
verified reply. Native title/compaction activity and metadata-helper observations
use the same request identity rules. Cache-write counters and cache savings are
not invented when the native contract does not report them.

An opaque Cafe UUID derived from private native account/thread/request coordinates
deduplicates each immutable settlement. SQLite commits the checkpoint, tokens,
reported amount and measured token share atomically. Replayed events, overlapping
provider entries using the same account and resume after a backend restart cannot
add the same receipt twice. Disabled collection advances checkpoints without
adding usage, so enabling it does not backfill suppressed observations.

Native history reads reconcile pending accounting using a first timeline read
with **both cursors omitted**, then paginate request usage independently. Recovery
is bounded to eight 500-request pages and a 15-second control budget for the
owned thread; it never starts inference. Recovered costs retain the native
completion date. The overview covers recorded requests, not account-wide spend
from Axiom's separate app/API keys or payments. Other providers retain their
standard API-rate estimates, and the mixed-cost explanation distinguishes those
estimates from reported Axiom costs.

## Verification in the composer tab

Axiom's control uses the existing curved composer tools tab. It opens an
accessible inspector with **Latest reply verification** and **Cached attestation
report**, plus explicit refresh and copy-public-report actions. Opening the
inspector only subscribes to metadata. A new native session can prewarm attestation
using only its model ID; draft text never enters that request.

The server rechecks the saved chat, selected instance/model, configured provider
and exact native runtime around each dedicated report read. Reports are volatile,
not durable authorization. Settings, account/runtime/model changes and reconnect
invalidate their ownership. Public report codecs reject malformed identities,
fingerprints, expiry, unsupported protocol pairs and failed checks. The native
runtime performs cryptographic verification; Cafe validates its public report
contract and presents **Verified by local AxiomCLI**.

A fresh report does not verify a reply. Streaming is provisional. A completed
reply requires exact-current-turn native conversation request accounting with
authenticated completion for every observed request. Cancelled/incomplete output
and later billing reconciliation cannot become verified. Expiring a cached report
does not revoke an already authenticated reply.

NEAR evidence describes its attested worker/key checks (`near-tdx-nvidia-v2`,
`near-tdx-nvidia-gateway-v1`, `near-tdx-nvidia-gateway-v2`). Tinfoil evidence
describes its SNP router and accepted build/TLS/HPKE verification chain.
AstreaAI direct evidence (`axiom-direct`, `axiom-snp-nvidia-v1` /
`axiom-pool-e2ee-v1`) describes measured AMD SEV-SNP + NVIDIA confidential GPU
worker attestation and admits only non-degraded `verified` reports. The inspector
retains the actual checks and provenance rather than claiming independently
verified GPU quotes or arbitrary model weights/source code.

Intel's exact OutOfDate posture (`Intel TDX`, `NEAR gateway (Intel TDX)`, or
gateway-v2 `Worker 2..16 (Intel TDX)`) can be accepted only after a current NEAR
warning and explicit checkbox/action for the current model/runtime. Consent
belongs to that native process and expires on restart. Accepted evidence is
degraded and retains the failed posture check. Expired evidence, invalid
signatures, key/model or TLS binding failures and other verification failures
are not overridable.

Inference encryption is separate from local storage. Axiom's encrypted native
store does not encrypt Cafe's separate conversation database, workspace files,
clipboard/exports or external tool traffic.
Enabled web searches use external tools; their queries are outside inference encryption.

## Protocol provenance and qualification

The reviewed source copy declares AxiomCLI **0.1.37** (`axiom-desktop` dev
`4d3e819`). Its source files
`apps/axiomcli/src/acp/{server,sessions,settings,prompts,security,account,catalog}.rs`,
`crates/axiom-acp-extension/src/lib.rs`, the v0.2 JSON Schema,
`crates/axiom-inference/src/{attachments,accounting}.rs`,
`crates/axiom-secure-client/src/providers/{near,tinfoil,direct}.rs` and its native
security guide define this adapter's contract. This is compatibility review, not
proof that a local source copy built a particular installed binary.

Cafe negotiates ACP v1, extension family 0, account@2, modelCatalog@1,
threadCatalog@1, timeline@2, attachments@2, activity@2, securityEvidence@4,
steering@1, compaction@1 and commandInvocation@1. New desktop sessions also
require desktopChat@1, desktopAgent@1, desktopMcp@2 and webConsent@1. Reviewed
activity and desktop MCP versions 1 and 2 are accepted; unknown versions and
missing required contracts are refused with the affected feature named.
Security evidence remains exactly version 4. AxiomCLI 0.1.37 advertises
`billing: 9`, `videoGeneration: 0`, `videoResources: 1`, `sessionContinuation: 1`,
and `composer: 1`; Cafe requests `billing: 7` for `credits@3` credit summaries and
keeps older billing@4 fallback reads while ignoring unnegotiated extensions.
Incompatible required versions fail visibly without weakening
the verification policy. The upstream ACP
runtime/package version is independent of these contract versions.

Default tests use isolated synthetic Node peers and public fixture evidence,
never installed providers, actual account credentials or paid inference. Browser
fixtures cover received report ownership, expiry, exact consent, copying,
keyboard dismissal/focus, MCP controls and reported-cost overview presentation.
MCP and billing fixtures use synthetic peers/receipts without launching real
MCP servers, reading profiles, keychains or making paid requests. They also run in the existing macOS/Windows focused
subset, with unchanged worker bounds and deadlines.
The peer's current initialization fixture is independent of Cafe's client
capabilities. See the [fixture provenance and update procedure](../apps/server/src/provider/testUtils/axiom-contract/README.md)
and [repair plan](axiom-provider-repair-plan.md). A checked-in public snapshot
qualifies that reviewed contract; the opt-in native probe qualifies the selected
binary's actual advertisement.

Opt-in native qualification against an installed release binary:

```sh
CAFE_AXIOMCLI_PATH=/Applications/Axiom.app/Contents/Resources/bin/axiomcli \
  corepack yarn workspace @cafeai/cafe-code test:e2e:axiom
```

Opt-in full non-billable lifecycle qualification including a debug `axiomcli`
build (`AXIOMCLI_TEST_RUNNER` deterministic multi-turn, `workspace_edit` +
trailing diff, `approval`, `questions`, `blocking` cancel, and cleanup):

```sh
CAFE_AXIOMCLI_PATH=/Applications/Axiom.app/Contents/Resources/bin/axiomcli \
CAFE_AXIOMCLI_DEBUG_PATH=/path/to/axiom-desktop/target/debug/axiomcli \
  corepack yarn workspace @cafeai/cafe-code test:e2e:axiom
```

Both modes replace the child environment, use temporary storage roots and
loopback origins (`https://127.0.0.1:1` or an ephemeral pinned loopback HTTPS
server), suppress macOS Keychain UI on probes, create no user-project edits,
and send no billable inference request. Note that on macOS with an isolated
temporary `HOME` (no user Keychain), release `axiomcli` fails closed at local
encrypted SQLite opening even after loopback HTTPS authentication succeeds;
the debug-runner tests pair isolated unencrypted fixture storage
(`local-test-account`) with ephemeral loopback HTTPS key validation to exercise
the persistent SQLite conversation/tool/cancel lifecycle without Keychain or
inference charges. Native sign-in, deployed
hardware verification, a real authenticated billable reply, long-running tool
cleanup and other-host behavior remain separate live qualification. Source,
synthetic and local macOS evidence do not establish native Windows/Linux provider
qualification. Required repository checks end with `yarn build:desktop --force`.

The implementation sequence is recorded in
[the integration plan](axiom-provider-integration-plan.md).
