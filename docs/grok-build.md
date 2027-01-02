# Grok Build in Cafe Code

Grok Build is a first-party provider in Cafe Code connected over the Agent Client Protocol (ACP). Cafe Code supports in-app device-code sign-in (`grok login --device-auth`), native update checks and one-click updates (`grok update --check --json` / `grok update`) for standard installations, live in-session model and reasoning switching, live thinking summaries, real-time tool lifecycle and context-window updates, mid-turn steering (`_x.ai/interject`), and additional workspace directories (`--add-dir`).

## Install and sign in

1. Install Grok Build by following the [official xAI installation guide](https://docs.x.ai/build/overview).
2. Confirm `grok --version` reports `1.0.4` or newer (`1.0.92+` recommended for live model/reasoning switching, `session/resume`, `_x.ai/billing`, and `_x.ai/interject`).
3. Open Settings → Agents → Grok Build and click **Log in** to complete device-code sign-in in your browser (or run `grok login` in a terminal). Set a binary path only if `grok` is not on the backend process `PATH`.

New Grok instances use a private provider home by default. Click **Log in** on that provider instance in Settings (or run `grok login` with `GROK_HOME` set to the instance's private directory on the backend host). To use an existing login or specify a custom Grok home, turn off **Create a private provider home** while adding the instance. The normal Grok home is used when that custom field is blank. Different homes keep their native sign-in and Cafe resume state separate. [Grok settings](https://docs.x.ai/build/settings)

For API-key authentication, add `XAI_API_KEY` as a sensitive environment entry on the Grok provider instance. Cafe selects it only when the connected CLI advertises `xai.api_key`; otherwise it uses an advertised cached noninteractive login method. Secrets remain server-side and redacted from settings responses.

## Choosing Grok 5 Beta

In **Settings → Agents → Accounts**, refresh provider status for the Grok Build account you use in Cafe. Then open the composer's model picker and select **Grok 5 Beta** (`grok-5-beta`). The optional **Event Horizon** picker in Appearance uses the same account and model list.

Cafe requests the account catalog through the same [native model listing](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/cli_models.rs) used by `grok models`. That catalog can arrive after the CLI opens its initial session. If the request fails or times out, Cafe keeps the session list. [Grok 5 Beta access](https://docs.grok.com/build/agents-window/models/grok-5-beta) depends on the signed-in account. If it is missing, check for hidden models, update Grok Build, and verify the CLI and Cafe are using the same account and provider home.

## Runtime behavior

Grok Build 1.0.116 can announce prompt commands during initialization. After the connection check succeeds, Cafe can show `/compact`, `/context`, `/session-info`, `/deep-research` and `/workflow` when advertised. A command list from the active session replaces the initial list, even if it is empty. Session and permission controls remain in Cafe.

Cafe starts one owned Grok process per materialized thread using ACP stdio, disables Grok's background updater, and disables Grok leader sharing. The process ends when Cafe stops that provider session. A durable ACP session ID lets Cafe load the same Grok conversation after a backend/provider restart while suppressing replayed historical updates.

Grok's ACP `session/prompt` call stays open until the model finishes, including for multi-hour turns. Cafe acknowledges the turn to its provider daemon as soon as the turn id is allocated, then keeps the blocking ACP call in the owned session scope while runtime events stream progress and completion. This prevents Cafe's short control-plane request timeout from becoming a Grok turn timeout. Stop first delivers standard ACP cancellation, then retires the owned child after publishing the cancelled turn; the next explicit send loads the same native conversation in a fresh process, so a delayed provider loop cannot keep editing or poison the next turn.

The model and reasoning level can change between turns without creating a new Cafe thread. Cafe starts a replacement Grok child with the requested process flags, loads the same native Grok session and transfers ownership after the replacement is ready. If startup, sandbox enforcement or resume fails, the prior idle process remains authoritative.

Chats use Full access with sandbox `off` and native `bypassPermissions`. Cafe presents confirmations Grok emits under its ask or deny rules, hooks or managed policy, including approval requests from an older active plan session.

Grok documents that a built-in sandbox may warn and continue if the host cannot enforce it. Cafe detects that startup warning for protected helpers and stops the session. On Linux, Grok uses Landlock; on macOS it uses Seatbelt. Network restrictions differ by platform, so the sandbox should not be treated as a VM or as a boundary around Grok's own in-process model/web traffic. See xAI's [sandbox documentation](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/18-sandbox.md) for the upstream details.

## Supported features and limits

The Early Access adapter supports streaming text and reasoning, structured tool/work events, provider confirmations, structured questions, approval for existing native plan sessions, prompt images, interruption, real mid-turn steering through `x.ai/interject`, resume, model and reasoning switching, model discovery, slash commands, user-invocable skills, provider-native conversation rewind, durable Grok goals, context-window percentage, inferred compaction notices, token usage where advertised, shared subscription usage remaining/reset time, and Cafe's authenticated per-thread MCP tools. Stable Grok 1.0.4 can report terminal prompt state through `_x.ai/session/update` instead of resolving the standard prompt request; Cafe accepts that exact terminal variant and, when standard last-call token metadata is absent, reads only bounded numeric inference counters for the matching session/prompt from Grok's non-symlinked unified log. Cumulative multi-call usage is never substituted for context occupancy. Grok data is projected only through Cafe's existing generic surfaces; provider cost is not exposed. Title, branch, commit, and pull-request text generation uses a separate disposable read-only Grok session without Cafe MCP access.

Cafe feature-detects Grok's official `x.ai/billing` ACP extension during provider health checks. Stable Grok 1.0.4 currently returns method-not-found on agent stdio, so Cafe falls back to the same fixed HTTPS CLI-proxy billing endpoint used by Grok itself. The fallback reads the current regular `GROK_HOME/auth.json` login credential without modifying or refreshing it, rejects symlinked auth material, and sends the bearer only in the request header. Only the unified usage percentage and period timing enter the provider snapshot; balances, on-demand usage, product cost breakdowns, top-up settings, credentials, and raw responses are discarded. Account usage refreshes on the existing provider cadence and through a throttled background usage-only refresh after a prompt completes, fails, or is interrupted.

Current limitations:

- Process-wide model, reasoning, access, Plan, and Auto changes briefly restart and resume the owned Grok process between turns; Grok ACP does not expose negotiated live setters for all of them.
- Grok goal token budgets are rejected because CLI 1.0.4 does not expose a reliable budget argument. Rich subagent topology is still flattened into the existing work log.
- The native Grok CLI handles device authorization and credential storage. Cafe does not write sign-in tokens.
- Optional private xAI extensions can vary by CLI version. Failure of usage or another optional extension does not stop standard ACP chat; unavailable behavior is not treated as a standard ACP guarantee.
- Text-only live steering uses Grok's legacy-compatible `x.ai/interject` shape. If Grok rejects an interjection, Cafe preserves it in the existing follow-up queue and delivers it after the active turn is ready.
- The implementation is qualified as Early Access. The development canary currently targets Grok `1.0.4 (d846eb93d9)` and ACP schema package `0.11.3`. Linux is covered by the local real-binary canary; macOS and Windows require their own native release canaries before Cafe makes a stronger support claim.

## Diagnostics and real-binary canary

Provider settings report whether the CLI is missing, outdated, timed out, unauthenticated, protocol-incompatible, or ready. Raw provider stderr, prompts, outputs, tool payloads, credentials, MCP headers, and full Grok-home paths are not included in user-visible diagnostics.

### Browser approval finished, but the connection is unverified

After Grok's login command succeeds, Cafe clears the code and checks the
selected account using a fresh ACP connection. **Signed in** requires a
ready, authenticated response. A timeout during `initialize` means the CLI
did not finish its first handshake. Cafe has yet to check the credentials.
Choose **Check connection** to refresh just that account without starting
another login. The account card shows the result. If Grok explicitly reports
that the account is signed out, choose **Log in** on that card.

On Windows the connection check allows up to 60 seconds for launch and
`initialize`, then 15 seconds for the rest of ACP qualification. Other hosts
retain a single 15-second ACP budget. Browser approval has its own deadline.

### CLI works, but Cafe reports a sandbox failure

Cafe's provider check defaults to a **read-only** sandbox. An ordinary
terminal `grok` session defaults to sandboxing off, so a working interactive CLI
does not prove that protected ACP startup works on the same machine.

Grok 1.0.34 refuses read-only startup when a container-runtime socket endpoint is
a symbolic link. Docker Desktop's optional `/var/run/docker.sock` link on macOS
can trigger this before ACP initialization or authentication. Cafe identifies
this as a sandbox failure, keeps authentication unknown, and reports the safe
reason instead of telling you to log in again. Other enforcement failures retain
a generic sandbox-specific message. Probe logs record only the fixed startup
phase, error tag/code, and classified reason; raw stderr and socket targets are
discarded. A fast child exit does not discard a warning already in its stderr
pipe, and Cafe never retries with weaker protection.

This endpoint refusal is present in the upstream
[runtime-socket resolver](https://github.com/xai-org/grok-build/blob/482711333c7195dc16a272777f86086d615e2afb/crates/codegen/xai-grok-sandbox/src/runtime_sockets.rs).
It cannot safely be repaired by silently switching to `off`, `workspace`, or a
custom profile that removes container-socket protection. Review your container
socket configuration or use a provider version that supports it. On Docker
Desktop for Mac, Settings → Advanced controls the optional default socket link;
disabling it is a **user decision**, since other Docker clients may depend on
that path. The Docker CLI itself can use its active context. See
[Docker's permission requirements](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/).
Cafe does not delete or modify Docker's socket, login state, or configuration.

### Explicit Full access connection checks

If you want to use Grok without changing Docker, open **Settings → Agents →
Grok Build → Use without sandbox** and read the confirmation. This saves consent
for that specific provider instance to run its connection checks outside the OS
sandbox. Checks still use Grok's native default/ask approval policy, do not send
a model prompt, and do not register Cafe's per-thread MCP tools. Missing consent
keeps protected checks; Cafe never switches automatically after a failure.

After a successful check Grok becomes selectable, with a notice that sandbox
support was **not checked**. Chats use Full access. Title, branch, commit and PR
helpers require a sandbox and may remain unavailable on the
affected host.

Choose **Use protected checks** to revoke connection-check consent for that
instance. Make provider configuration changes between sessions because saving
can reload the instance. See the [qualification decision](decisions/grok-explicit-full-access-qualification.md)
for the security boundary and failure behavior.

The normal test suite uses a mock ACP agent and needs no Grok credentials. Maintainers can run the explicit credentialed canary without adding it to the default test path:

```bash
CAFE_CODE_GROK_E2E=1 \
CAFE_CODE_GROK_BINARY_PATH=/absolute/path/to/grok \
yarn workspace @cafeai/cafe-code test:e2e:grok-acp
```

The canary uses a fixed read-only, no-tool prompt and does not print the prompt or model response. It is still a real provider request and may consume account quota.
