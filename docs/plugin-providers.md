# Add an external ACP provider

[Lantern](examples/lantern.cafe-plugin.zip) is a [server plugin](behavior-plugins.md)
that describes a locally installed Agent Client Protocol (ACP) program.
The ZIP contains two JSON files and a fictional executable path. You can import
and inspect it as supplied. Configure your real program before enabling it.

## Trust and data access

**Only approve a program you trust to run as the server's operating-system
user.** The server owner approves the exact ZIP, including the executable
path, literal arguments and allowed models. The SHA-256 digest covers the
package. A separate installer or a file change can replace the executable
without changing that digest. Protect the installation and every script or
configuration file it loads.

The program receives the assigned workspace path and text sent to that
account, including any context Cafe adds to the prompt. It can use its own
native sign-in, read local files and use the network with the permissions of
the server user. The host sends no attachments, unrelated chats, Cafe Secrets
handles, MCP servers or other providers' credentials through ACP. The native
process itself has operating-system access. Consider a separate server user
when chats need stronger isolation.

Keep secrets and private values out of the package and launch arguments.
Cafe starts the executable directly with a small set of home, path, locale
and temporary-directory variables. It supplies no shell expansion, account
environment overrides or automatic login. Argument text is visible to the
reviewing owner and may be visible to local process inspection.

## Install and select the account

1. Copy the [Lantern source folder](examples/lantern/). Keep
   [manifest.json](examples/lantern/manifest.json) at the archive root.
   In [drivers.json](examples/lantern/drivers.json), replace `executable`
   with the absolute path on the server. Set `args` to the program's literal
   ACP arguments and list its exact model IDs. Use an empty array if it
   needs no flags. Sign in with the program independently.
2. Rebuild and inspect the ZIP. From the edited example directory on macOS
   or Linux, run

   ```sh
   zip -X ../lantern-local.zip manifest.json drivers.json
   cafe-code plugins validate ../lantern-local.zip
   cafe-code plugins schema drivers
   ```

3. On the server machine, sign in as the owner. In **Settings → Plugins →
   On this server**, choose **Import server ZIP**, review the package and
   select **Install plugin**. Select **Enable** and confirm native access for
   that exact digest. Importing and enabling alone do not create an account.
4. Open **Settings → Agents → Add account**. Choose the **Lantern** entry
   with the **ACP** badge. Give it an optional display name and save it.
   In a Debug profile, the provider stays unavailable until you explicitly
   turn on **Allow shared native provider state** on its account. This adapter
   has no private Debug home.
5. Select **Refresh provider status** and pick an advertised model in a new
   chat. Send a short text prompt. Choose a default account explicitly if
   you want this provider to receive new chats automatically.

An existing account with the same ID prevents another from claiming it.
The sole account for a driver has the driver's exact ID and a server-issued
account generation. A saved account contains only its ordinary preferences
and the ACP plugin ID and protocol. Settings, the model picker and management
MCP use the reviewed name and model list. After revocation, existing chats
retain their account and model. You can still read their history or choose
another account deliberately.

## Driver contract

The manifest declares `providers.register` and
`"drivers": { "api": 1, "file": "drivers.json" }` inside `contributes`.
A package may declare one to four drivers. Each driver ID is the plugin ID
or a scoped variant such as `lantern--review`. Plugin IDs for this capability
cannot contain `--`. IDs use up to 64 lowercase letters, digits and hyphens
and start with a letter. Built-in and retired provider names are reserved.
Each driver uses protocol `acp`, up to 16 literal arguments, and 1–64 unique
model IDs. The first model is the default. The [schema](../packages/contracts/src/behaviorDriver.ts)
specifies the field limits.

Cafe owns both the session routing and child process. The backend and the
local provider daemon or supervisor read the same profile's approved
revisions. A scoped watcher checks the catalog generation every second.
Opening a session and queuing a prompt recheck the grant and original bytes.
Each child speaks newline-delimited JSON-RPC over its own inherited stdio
pipes. The daemon's existing authenticated local transport remains in use.

- An enabled account's five-second probe calls ACP `initialize` for version
  1. It creates no chat. The account advertises the reviewed model list
     after a successful probe.
- Opening requires a single absolute workspace and an exact model. Cafe
  calls `session/new` or resumes with `session/resume` or `session/load`
  when advertised. The opening deadline is 15 seconds. Resume requires the
  original chat, workspace, account generation and approved revision.
- The agent must report a model selector through `configOptions` or the ACP
  `models` field. Cafe confirms the requested model before each prompt using
  `session/set_config_option` or `session/set_model`. A failed or ambiguous
  switch retires the child before any prompt is sent.
- An account permits eight sessions and one outstanding prompt per session.
  Prompt text is limited to 1 MiB. Incoming frames are limited to 64 KiB.
  Message and thought text stream in order. The bounded buffer reserves
  space for completion and exit events even when a reader stalls.
  Healthy turns have no duration deadline.
- For replay protection, an agent may echo the prompt's `_meta["cafe/turn"]`
  and add an increasing positive integer `_meta["cafe/sequence"]` to its
  session updates. Cafe ignores duplicate or older sequence numbers and
  mismatched turns. Ordinary ordered ACP chunks may legitimately repeat
  the same text.
- Stop requests `session/cancel`. If cancellation does not settle within
  two seconds, Cafe closes the native session and terminates the child.
  Client file, shell and permission requests, attachments, model options,
  steering, rollback, session forks and automatic naming are unavailable.

## Updates and recovery

An approved replacement leaves a busy session on its original revision
until the turn finishes. Idle sessions on the previous revision close.
New sessions use the replacement. There is no cross-revision migration.
Restore and approve the original ZIP to resume its history, or start a new
chat on the replacement. A program with no native resume capability needs
a new chat after its process exits.

Disabling or removing a plugin revokes its grant and retires its sessions,
including busy ones. Re-enabling identical bytes creates a new grant.
Deleting and recreating the account also changes its generation, so an old
chat cannot open under a reused account ID. A missing model, protocol error
or failed launch leaves the provider unavailable. Check the installation,
sign-in and model IDs, then refresh in Agents. Cafe will keep the saved
selection while you fix it.

For an opt-in local smoke test from the repository root, run

```sh
nice -n 10 corepack yarn workspace @cafeai/cafe-code test:e2e:provider-daemon integration/PluginAcpDriver.e2e.test.ts
```

The test uses a temporary profile, a fixture database and a local Node
process. It verifies discovery, a completed turn, cancellation and native
process cleanup on revocation without real provider credentials.
