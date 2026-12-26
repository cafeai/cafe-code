# Server plugins

Use **Settings → Plugins → On this server** to install rules, commands,
panels, WebAssembly programs and native integrations. The selected server stores its own catalog. Everyone connected to it
uses the same active rules, including people with different [visual plugins](render-plugins.md).
Only a signed-in owner connecting on that machine can change the catalog.
The section appears when the server advertises behavior API 1.
The [example index](plugin-platform.md) lists ready-to-import ZIPs with their sources.

## Try Compass

1. Download [Compass](examples/compass.cafe-plugin.zip) or inspect the
   [three source files](examples/compass/). This example adds a chat inspector.
   It requests no prompt or quota access.
2. Choose **Import server ZIP**. Check the target server, name, ID, version,
   capabilities, SHA-256 and package contents. Select **Install plugin**.
3. Select **Enable** and confirm the exact revision. Open a chat, then use the
   command palette to run **Inspect this chat**. The panel shows live provider,
   model and activity facts. Try its sidebar button.
4. Disable Compass. Its commands disappear and any open Compass panel closes.
   Opening a file or switching chats also dismisses the panel.

To publish a change, edit the source files, bump the version and create a
classic ZIP with `manifest.json` at its root. A single enclosing folder also
works. For example, from this repository on macOS or Linux, run

```sh
(cd docs/examples/compass && zip -X ../compass-local.zip manifest.json commands.json panels.json)
cafe-code plugins validate docs/examples/compass-local.zip
```

The validator reads the archive offline and prints its identity, digest,
capabilities and contribution counts. To generate an editor schema for a
specific document, run one of these commands. The validator also checks
cross-file references, archive rules, reserved names and capability coverage.

```sh
cafe-code plugins schema manifest > manifest.schema.json
cafe-code plugins schema commands > commands.schema.json
cafe-code plugins schema panels > panels.schema.json
cafe-code plugins schema policies > policies.schema.json
cafe-code plugins schema collections > collections.schema.json
cafe-code plugins schema drivers > drivers.schema.json
```

Keep editor schemas outside the ZIP. Every data file must have one reference.
The [contract definitions](../packages/contracts/src/behaviorPlugins.ts) are
shared across the validator, host and renderer.

## Share a workspace list

Install [Review inbox](examples/review-inbox.cafe-plugin.zip) and enable it.
Run **Open review inbox** in the command palette, even from an empty Desk.
Finish a chat turn. Open the inbox on a second client connected to the same
server. Both show the result. Selecting the title opens the chat on that
client. Dismissing the row clears it for everyone. A click from an old view
cannot dismiss a newer result for the same chat.

The [manifest](examples/review-inbox/manifest.json) declares `turns.observe`,
`commands.register` and `panels.open`. Reference a `collections` file using
`api: 1`. The file holds one to four [rules](examples/review-inbox/collections.json).
A `collection` block in a workspace panel references the local `collectionId`.
Each rule's `dismiss` names the action used by the host's dismissal control.
Declare a panel for every collection.

The server saves a thread reference per result. Cafe looks up the current
outcome and the viewer's chat title. Archived or unavailable chats stay
hidden. Hard deletion purges references from the feed and every collection.
A later checkpoint may correct the displayed outcome. The update feed holds
the latest 4,096 transitions. A lost interval clears affected lists and the
panel reports the gap. New installs start with the next event. Re-enabling
skips the disabled interval and starts a new list. Approved replacements
retain the cursor and compatible collection IDs.

## Try a collection offline

Test how a list changes as turns finish, reopen and finish again. The
[review inbox fixture](examples/review-inbox.simulation.json) contains a
rule and six synthetic inputs. From a build with the simulator, run

```sh
cafe-code plugins schema simulation
cafe-code plugins simulate docs/examples/review-inbox.simulation.json
```

The first dismissal targets an older result for the same turn. The
simulator ignores it. The second dismissal removes thread `b`. Expect
one row for `a`, a cursor of 4 and one stale command. The simulator runs
offline. Use the same rule format for an installed collection. The fixture
uses different outcome choices to exercise stale dismissal handling.

Choose `upsert`, `drop` or `ignore` for each of `completed`, `interrupted`
and `error`. An upsert moves that thread to the front. A drop removes
its entry. Ignore leaves it alone. Use `limit` from 1 to 64. The oldest
row is evicted when a new thread exceeds the limit. Use the declared
`dismiss` command ID and the exact row's thread, turn and sequence.
A reopen removes only the matching turn. Replaying an earlier sequence
has no effect. An explicit `gap` clears the list and advances the cursor.

Use fictional IDs. The output contains the final references, cursor and
counts of evictions, gaps, replays and stale commands. The simulator accepts
one strict JSON document up to 256 KiB with 1–1,024 inputs. It rejects
duplicate keys, undeclared commands and fields outside the schema.

## Package contract

Format 3 uses a strict UTF-8 JSON manifest. For example, the [Compass manifest](examples/compass/manifest.json)
maps commands and panels to two files. A package that only supplies rules
can instead use this manifest.

```json
{
  "format": 3,
  "hostApi": 1,
  "id": "model-policy",
  "name": "Model policy",
  "version": "1.0.0",
  "capabilities": ["prompts.admit"],
  "contributes": {
    "policies": { "api": 1, "file": "policies.json" }
  }
}
```

- Use one to 64 lowercase letters, digits or hyphens per ID, starting with a
  letter. The plugin names `builtin`, `cafe`, `core` and their hyphenated
  prefixes are reserved. Each contribution type has a private namespace per
  plugin. IDs must be unique inside it.
- Version numbers have three decimal components. Names are at most 80 characters.
  An optional `description` can contain up to 512 characters. Use plain, single-line
  labels. Cafe treats the strings as literal text.
- A JSON contribution file contains a nonempty array. Declare exactly the capabilities
  used. Extra keys, duplicate JSON properties, unsupported API versions,
  missing resources and unreferenced data fail review.
- The archive and its expanded contents each have a 256 KiB limit. Use up to
  32 entries, a manifest up to 16 KiB, and lowercase relative paths. A
  `program` references a single `.wasm` file. Other contributions use `.json`.
  The [ZIP reader](../packages/shared/src/renderPluginZip.ts) also accepts
  common root documentation such as `README.md` and `LICENSE`.
  Each server holds up to 32 plugins and 1 MiB of packages, counting the
  largest of ZIP, resolved entry and expanded data per revision. Each active
  plugin also has one host-issued UUID. Suspended packages count toward the
  limit. Cafe reserves 256 KiB for each unsupported revision when checking
  incoming ZIPs because its expanded size is unknown.

## Prompt admission

[Quota guard](examples/quota-guard.cafe-plugin.zip) blocks new Codex starts
and steers at 90% primary usage if the `codex` bucket has a reading from
the last five minutes. Its [rule](examples/quota-guard/policies.json) allows
unknown or old readings. Edit the bucket, freshness window and threshold
to match your provider before packaging your own policy.

The following `policies.json` refuses the synthetic model `example-preview`.
No rules ship enabled.

```json
[
  {
    "id": "preview",
    "operations": ["start", "steer"],
    "when": [{ "fact": "model", "op": "is", "value": "example-preview" }],
    "onUnknown": "allow"
  }
]
```

Each of up to 32 rules selects `start`, `steer` or both. One matching rule denies
the whole request. All predicates inside a rule must match. Use one to eight.

| Fact       | Comparison      | Source                                      |
| ---------- | --------------- | ------------------------------------------- |
| `provider` | `is` or `isNot` | Driver ID of the selected provider instance |
| `instance` | `is` or `isNot` | Resolved server instance ID                 |
| `model`    | `is` or `isNot` | Selected model for that instance            |
| `quota`    | `gte` or `lte`  | Reported percent **used**, from 0 to 100    |

String comparisons are exact. A quota predicate also requires `usage.read`,
the exact account bucket `limitId`, a `window` of `primary` or `secondary` and
`maxAgeSeconds` from 1 to 86400. Use the same bucket IDs as the server's
[cached account report](../apps/server/src/mcp/quotaMetadata.ts). The check
does no network refresh. Each window ages from its own observation. A
different bucket or window can update without refreshing this one. A window
with no observation time counts as unknown.

A false predicate makes the rule fail even when another value is missing.
With no false predicate, a missing, stale, expired or future-dated fact uses
the rule's required `onUnknown` value. Choose `deny` to block when a reading
is unavailable or `allow` to let the other rules decide. Include a provider or
instance predicate to limit a quota policy to the intended accounts.

Cafe checks final start and steer intents generated by the server, including
queued, scheduled, MCP and asynchronous answer paths. Rules receive no prompt
body or credentials. A refusal records a host reason with the plugin ID and
leaves the prompt unsent. A queued head stays blocked for review. Schedule
history records a refusal and the occurrence does not dispatch. Resending the
same command ID replays the original outcome. Use a new command ID to retry.
Stop and server recovery stay available.

**This is an admission check.** Already accepted work continues. Concurrent
requests can see the same reported usage. Delayed provider updates and ongoing
turns can exceed a chosen threshold. There is no precise spending limit,
delivery-time recheck or filtering of background text generation.

## Commands and panels

Declare `commands.register` for up to 32 [palette commands](examples/compass/commands.json).
Every command has an ID, title and one named action. An unavailable command stays disabled.

| Action kind     | Effect                                               |
| --------------- | ---------------------------------------------------- |
| `openPanel`     | Open the plugin's `panelId` in its chat or workspace |
| `invoke`        | Send this command's ID to the plugin's program       |
| `closePanel`    | Close the current panel if this plugin owns it       |
| `toggleSidebar` | Toggle the workspace sidebar                         |

Declare `panels.open` for up to 16 [panels](examples/compass/panels.json).
Include an open command for each. Use a title and 1–64 blocks. A `heading`
or `text` block displays its `text`. A `fact` block shows a `label` and one
of `provider`, `model` or `status`. A `command` block renders a button for a
local `commandId`. The host owns focus, sizing, Escape and the close button.
A chat panel replaces the file preview in the same column. Changes to a
different plugin leave the panel open. During a temporary reconnect, Cafe
can keep the panel visible with its actions disabled. The actions return
when the same activation is confirmed. Disabling, replacing or re-enabling
the plugin and restarting the server retire the old panel. Servers without
activation IDs close panels on any catalog change or reconnect.

Use `scope: "workspace"` for a panel that opens without a chat and stays
open across same-server navigation on wide screens. A narrow overlay closes
on navigation to reveal the chat. A workspace panel can display one
`collection` or `program` block. Chat-specific `fact` and `terminal` blocks
require `scope: "chat"`, the default. Each chat panel supports one terminal.

## Executable integrations

- [WebAssembly programs](plugin-handlers.md) use `program.run`. They can
  update bounded state and render shared text. A program can subscribe
  to turn outcomes with `turns.observe`. It receives opaque thread and
  turn tokens. No plugin JavaScript runs in the browser or server.
- [Terminal panels](plugin-terminal.md) use `terminal.open`. Only a local
  owner can start and use the shell. The ZIP controls neither input nor
  output. The shell runs with local account permissions.
- [Provider drivers](plugin-providers.md) use `providers.register`. Each
  driver names an already installed executable and fixed arguments. Check
  those values before approval. The program can access local files and
  receives assigned prompts and workspace paths. Use trusted programs only.

The last two require an extra native confirmation for every grant or
active replacement. Installing a ZIP never starts a process. A separate
program update on the host can change what the executable does.

## Updates and recovery

Reviewing a new archive leaves the installed revision active. For an active
plugin, select **Update and enable**. Check the old and new versions, server,
permissions and SHA-256 in the confirmation. Approval replaces the archive
and its grant in one transaction. Cancellation, a stale approval or a failed
write leaves the active version in place. Losing owner access discards the
pending review. Older servers require a server update for this operation.
**Replace plugin** on a disabled plugin leaves the new version disabled.

On restart the server verifies stored ZIPs and grants again. A package this
server cannot decode stays suspended. A compatible version can resume an
intact grant. Damaged bytes are quarantined and lose their grant. Other
plugins keep running. **Suspended rules cannot block prompts.** Remove the
suspended entry before replacing it. Remote viewers receive enabled
descriptors only. Leave confidential data out of package files.

Use **Disable all** to revoke all grants, including dormant ones. For startup recovery, launch the
server with `CAFE_CODE_DISABLE_BEHAVIOR_PLUGINS=1`. It revokes grants without
reading package bytes and keeps server plugins unavailable for that run.
Remove the variable for the next normal launch, then enable revisions individually.

The program state version can increase independently of the package version.
An update migrates a copy before the swap. Failure preserves the old grant
and data. The host refuses a state version downgrade. A failed command
leaves state unchanged. A failed event gets one retry, then the panel keeps
the last good view and offers recovery to the local owner. Removal forgets
the state. See the [runtime spec](behavior-plugin-runtime.md) for details.
