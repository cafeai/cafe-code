# Muse Code in Cafe Code

Muse uses the existing Muse Code subscription on the machine running the Cafe
server. One Cafe account can use that CLI profile. Each active chat has its
own native process and conversation.

## Set up

1. Install [Muse Code](https://dev.meta.ai/docs/muse-code/auth) on the server.
   The tested CLI is 1.5.1 on Apple silicon. Cafe checks the stable and
   experimental protocol fingerprints. A CLI with a different protocol
   needs a compatibility review before it can open chats.
2. Run `muse login` there and select the browser sign-in for your
   [subscription](https://dev.meta.ai/docs/muse-code/subscriptions). Remove
   any stored pay-as-you-go key from the selected Muse profile. A stored
   key can take precedence over your subscription.
3. In **Settings → Agents → Add account**, select **Muse Code**. Debug
   requires **Allow shared native provider state**. That shares your CLI
   login, settings and history with the terminal and any other Cafe profile
   using that login. Set the binary path if the CLI is outside the server's
   PATH. Refresh the account after a sign-in or CLI change.
4. Select Muse in the composer. Cafe puts Ember 1.1 first when available.
   The selected login supplies the models, effort choices and defaults.
   A model or effort change can reopen the conversation in a fresh process.

## Subscription and privacy

Cafe launches Muse with automatic updates disabled and Contributor mode off.
The latter can reduce the allowance compared with a terminal that opted in.
Neither choice changes saved Muse settings. Cafe removes inherited Meta and
Muse overrides, rejects configured key overrides and requires both browser
login and active subscription evidence. Discovery does not send a model prompt.
It runs on setup, manual refresh and a five-minute interval. A chat verifies
the login separately. Each host uses at most one subscription refresh per
minute and invalidates its prior reading on a failed account check.

An active plan can omit both usage windows. Cafe shows the plan and leaves
missing percentages unavailable. Context usage and counted model tokens are
separate from the subscription allowance. Cafe has no separate API billing
fallback or automatic Muse title generation.

Resume follows the shared CLI profile, Cafe account generation, chat and
workspace. A changed account label invalidates continuation. Muse does not
supply a stable individual identity through the inspected account response.
Two external logins can have the same or missing label. Stop active chats
before changing the terminal login and use a fresh chat after a switch.
Removing a Cafe account or deleting a Cafe chat leaves native Muse history
on the server.

## Chat behavior

- Chats use Cafe Full access. Muse must confirm unrestricted filesystem and
  network access and the requested approval policy. Cafe does not turn on
  workspace trust to load additional project hooks.
- Send text, workspace file references and stored file attachments. PNG,
  JPEG and WebP images are limited to 10 MiB each and 20 MiB per message.
- Replies stream into the normal transcript. Work log entries use bounded
  native tool metadata and progress. Approvals apply to one exact action.
  Questions support native choices and custom answers. Unsupported approval
  requests and missed native event ranges stop the turn safely.
- Opening a saved conversation requires that exact session to resume.
- This integration excludes private profiles, in-app login,
  schedules, Cafe Secrets, Cafe-managed MCP connections, native branch
  management, goals and manual compaction. See the
  [integration research](muse-provider-integration-plan.md) for future work.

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
