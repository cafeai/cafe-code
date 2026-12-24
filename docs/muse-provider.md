# Muse Code in Cafe Code

Each new Muse Code account gets its own profile on the Cafe server. You
can keep work and personal subscriptions signed in at the same time. Each
active chat has its own native process and conversation.

## Set up

1. Install [Muse Code](https://dev.meta.ai/docs/muse-code/auth) on the server.
   Private profiles require 1.5.1, tested on Apple silicon macOS. Cafe
   checks the native version, both protocol fingerprints and the reported
   data directory. Set the binary path under **Advanced** if needed.
2. In **Settings → Agents → Add account**, select **Muse Code**. Give the
   account a name and choose **Add & log in**. **Add account** alone
   saves the profile without starting sign-in.
3. Select **Open verification page** and confirm the displayed code in
   your browser. Approve only a code you requested. Closing the dialog
   cancels a pending request. The server checks the login and
   [subscription](https://dev.meta.ai/docs/muse-code/subscriptions)
   before confirming success. Repeat for another private profile.
4. Select Muse in the composer. Cafe puts Ember 1.1 first when available.
   The selected login supplies the models, effort choices and defaults.
   A model or effort change can reopen the conversation in a fresh process.

## Account management

The account card shows the Muse display name or a click-to-reveal email
and the plan when available. Use **Sign in again** to reauthenticate.
The server owner can choose **Sign out** in the card menu. This clears
the selected native login and keeps the Cafe account and its chats.
**Remove account** leaves native files on disk. Sign out first if you want
to clear the login. Adding the same name or ID again creates a fresh
private directory.

**Add account** always creates a private Muse profile. Cafe never searches
for terminal logins. If a previously saved account shares the server’s CLI
profile, it keeps that connection. Only one account per server can share it.
Debug requires **Allow shared native provider state** for that account.
Changing a shared login affects the terminal and other apps using it. Cafe
asks for confirmation on each shared change. Very old entries without an
account generation require managing the shared login in the terminal.
Remove any stored API key in Muse before using a subscription. Cafe won't
replace or clear that key.

Close active native sessions for the selected account before changing its
sign-in. The backend and chat daemon hold shared chat locks or an exclusive
account-change lock until the native child closes. These locks coordinate
the same Cafe data profile on local storage. They cannot lock other apps or
another Cafe installation. Paired clients and owners can sign in over
HTTPS or on the same machine. Only the requesting connection gets the
device code and verification link. A disconnect never replays the command.

## Subscription and privacy

Cafe launches Muse with automatic updates disabled and Contributor mode off.
The latter can reduce the allowance compared with a terminal that opted in.
Neither choice changes saved Muse settings. Cafe removes inherited Meta,
Muse and TBH overrides and rejects configured credential overrides. Private
hosts set `TBH_CREDENTIAL_BACKEND=file` as in
[Meta’s isolated host example](https://meta-models.github.io/muse-code-sdk/1.4/generated/examples/shared-harness/).
Muse manages its own credential file under the private home. Its shell tools
also use that home, so global Git and SSH configuration can differ. Full
access still allows tools to access files available to the server user.

Discovery uses an ephemeral host and sends no model prompt. Cafe checks on
setup, after a sign-in change, on manual refresh and every five minutes.
Live usage changes and terminal turns also request a fresh account check,
at most once a minute per instance for these events. The daemon sends only
a refresh signal. The backend reads the current profile again. Each chat
verifies its login separately and each native host attempts at most one
subscription refresh per minute.

When Muse reports usage, Cafe shows the remaining allowance and reset times
for the current window (usually five hours) and week. The timestamp comes
from Muse. An active plan can omit both windows. Cafe shows the plan and
leaves missing percentages unavailable. Context usage and counted model tokens are
separate from the subscription allowance. Cafe has no separate API billing
fallback or automatic Muse title generation.

Resume follows the selected Muse profile, Cafe account generation, chat and
workspace. A changed account label invalidates continuation. Muse does not
supply a stable individual identity through the inspected account response.
Two external logins can have the same or missing label. Stop active chats
before changing the terminal login and use a fresh chat after a switch.
Removing a Cafe account or deleting a Cafe chat leaves native Muse history
on the server.

## Chat behavior

- Every new or resumed Muse chat trusts its workspace and runs with **Full
  access**. Cafe starts the chat host with `--trust-workspace` and
  [`--disable-sandbox`](https://dev.meta.ai/docs/muse-code/permissions).
  It requests `:unrestricted` on both start and resume and checks the native
  filesystem, network, approval and reviewer settings before sending.
  If Muse refuses Full access, Cafe leaves the message unsent.
- Send text, workspace file references and stored file attachments. PNG,
  JPEG and WebP images are limited to 10 MiB each and 20 MiB per message.
- Replies stream into the normal transcript. Work log entries use bounded
  native tool metadata and progress. Approvals apply to one exact action.
  Questions support native choices and custom answers. Unsupported approval
  requests and missed native event ranges stop the turn safely.
- Opening a saved conversation requires that exact session to resume.
- This integration excludes the separate scheduling and visualization bridges,
  Cafe Secrets, global MCP connectors, native branch
  management, goals and manual compaction. See the
  [integration research](muse-provider-integration-plan.md) for future work.

**Only open projects whose code you trust.** Muse can run project hooks and
load rules, skills and [MCP servers](https://meta-models.github.io/muse-code-sdk/next/guides/extend/mcp-servers/)
automatically. Shell commands can access the network and files outside the
workspace with the server user's permissions. Any folder opened as the
primary workspace gets the same behavior. Muse allows access to
[additional roots](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/session-start/)
but does not automatically load their project instructions as primary rules.
The flags apply to the chat process only. Catalog checks and sign-in stay
isolated, and Cafe leaves the CLI's saved trust settings alone.

## Cafe management tools

Cafe automatically supplies a new private [management connection](cafe-mcp.md)
bound to the chat and Muse account on each start and resume. Ask Muse to
identify its Cafe chat with `get_cafe_context`. Muse includes the tool
definitions in the model request.

Turning off **Settings → Agents → Agent access → Let agents manage Cafe**
rejects new management requests immediately across all providers. Workspace
trust and Full access remain in effect.

## Live steering

While Muse works, press **Cmd+Enter** on macOS or **Ctrl+Enter** elsewhere
to steer it. This uses the configurable **Composer: Steer Active Turn**
shortcut. Plain Enter queues a follow-up. **Send** on a compatible queued
message can steer it into the running turn. Changes to the selected account,
model or effort need an ordinary turn.

Cafe sends [turn/steer](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/turn-steer/)
to the current native turn after checking the chat, subscription and live
session. Muse can incorporate the instruction at a tool boundary. If the
answer finishes first, Muse may start its own continuation. Cafe follows
that exact command under the same running chat turn and labels it **New
turn**. It never sends the prompt again to start that continuation.

- **Submitted to Muse Code** means Muse recorded a completed, steered user
  message for the exact command. This does not establish that the model
  followed the instruction.
- **Stop** asks Muse to reclaim pending steers before interrupting the
  current native turn. **Cancelled** requires Muse's matching removal event.
  If reclamation is uncertain, Cafe closes that chat's private host.
- Only a follow-up known to be unsent can return to the queue. If a command
  was written and remains unconfirmed, check the conversation before trying
  again. Cafe keeps the saved message and does not automatically resend it.

## Verification

With the Cafe MCP bridge built, the opt-in management test uses the installed
CLI, an isolated profile, a local model endpoint and the real Cafe tool
catalog. It checks the result of `get_cafe_context` for a synthetic launch
chat before and after resume, with distinct session grants.

```sh
CAFE_MUSE_MANAGEMENT_BINARY="$(command -v muse)" nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/MuseSteer.e2e.test.ts
```

The opt-in profile test opens two temporary accounts, checks an invalid
synthetic key is rejected only in its own profile and reopens the first.
Set `CAFE_MUSE_DEVICE_BINARY` to the CLI path as well to contact Meta,
start a real device flow and cancel it without approval.

```sh
CAFE_MUSE_PROFILES_BINARY="$(command -v muse)" nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/MuseProfiles.e2e.test.ts
```

The ordinary test suite uses a synthetic Node peer and needs no native
account. The optional test below runs the installed CLI with fresh temporary
home and workspace directories, substitutes the account and catalog replies,
and requires the local echo provider before sending any synthetic text.
It exercises real MSP initialization, permissions, streaming, child close
and resume. It does not validate a paid model or its tools.

```sh
CAFE_MUSE_ECHO_BINARY="$(command -v muse)" nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/MuseEcho.e2e.test.ts
```

The steering test uses the installed CLI with an isolated profile, synthetic
subscription data and an unauthenticated model endpoint bound to loopback.
It holds a model response open, checks the steered input reaches the next
primary request exactly once, and exercises both same-turn insertion and
native continuation. A third case checks that Stop reclaims the pending
input and no successor request reaches the endpoint.

```sh
CAFE_MUSE_STEER_BINARY="$(command -v muse)" nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/MuseSteer.e2e.test.ts
```
