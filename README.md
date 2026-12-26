# Cafe Code

A desktop and browser home for coding agents. Run Codex, Claude Code, Gemini,
Grok Build, OpenCode, and AstreaAI side by side using your own subscriptions, with
tabs, split panes, encrypted remote access, and sessions that keep working when
you walk away.

Made in Japan with love. [日本語](README.ja.md)

![Cafe Code single-pane workspace with the Projects sidebar, expanded agent thread group, work log, Mermaid diagram, active subagent, and docked Tasks and account usage sidebar](./docs/images/cafe-code-desktop.png)

_Current source UI with synthetic projects and conversations. Available controls
depend on the selected provider and CLI version._

## Why Cafe Code

Most coding-agent apps lock you into one vendor or bolt an entire IDE onto a
chat box. Cafe refuses both.

- **Native runtimes.** Cafe talks to Codex, Claude Code, Gemini, Grok Build,
  OpenCode, and AstreaAI over their native protocols, using your own accounts and
  CLIs. You keep each provider's skills, slash commands, subagents, and
  approvals.
- **One Full-access workflow.** Every current Cafe chat runs in Full access.
  Cafe removed Build/Plan toggles and extra permission wrappers so each
  provider's ask/deny rules and live approval prompts remain authoritative.
- **No editor, no terminal.** You already have an editor and a shell you like.
  Cafe opens local project files in your editor or file manager and leaves
  editing to them.
- **Honest state over fake polish.** Cafe separates queue acknowledgements from
  actual model pickup, labels older quota readings as historical, and stops on
  uncertain operations rather than retrying behind your back.

## What makes Cafe different

### Multi-account isolation and live quotas

Add multiple accounts for the same provider in **Settings → Agents**. New
Codex, Claude, Grok, and Gemini instances default to private backend-owned
provider homes, so work and personal logins keep separate credentials,
histories, and rate limits. Inspect five-hour, weekly, or credit allowances in
the chat usage popover and Settings, or open **Atrium** from the sidebar to see
active agents, subagents, token usage, and estimated cost across every chat.

### Encrypted remote access without tunnels

Turn on **Settings → Remote access → Relay** to reach your machine from another
Cafe desktop, a browser at `relay.cafecode.sh`, an installable custom-branded
PWA, or the in-repo Android remote client pilot at `apps/android`. Traffic runs
through end-to-end Noise XX encryption over the relay. When both peers can reach
each other, Cafe upgrades the session to a direct peer-to-peer WebRTC
DataChannel and falls back to the relay if the network drops. Direct LAN and
HTTPS connections stay available with optional TOTP two-factor authentication,
recovery codes, and owner or client roles.

Pair a second Cafe machine and a workspace selector appears in the sidebar. Your
laptop renders the UI while agents run on your desktop or Linux box. Read state
syncs across devices, and mobile notifications wait until your desktop sits idle
for 15 minutes before sending a catch-up.

### Agents that manage Cafe

**Settings → Agents → Agent access → Let agents manage Cafe** starts enabled by
default and attaches Cafe's built-in management MCP server to Codex, Claude,
Gemini, Grok, and local OpenCode sessions. A coordinator chat can create worker
chats, inspect live status and pending questions, read provider quotas, and
group workers inside collapsible **thread groups** beneath the parent chat so
swarms stay out of your top-level sidebar.

For recurring or delayed work, open **Tasks → Scheduled** in Codex, Claude,
Grok, or Gemini chats. The backend runs schedules on one-time or calendar rules.
Agents can propose schedules too, and every proposal waits until you review the
paying account and click **Approve & enable**.

### Sessions that survive disconnects, restarts, and closed lids

- **Blue/green daemon draining.** On macOS and Linux, provider sessions live in
  a separate daemon. Rebuilding or upgrading Cafe keeps the old daemon alive to
  finish active turns while a fresh daemon handles new sessions.
- **Background work and durable queues.** Subagents, background tools, and
  persisted follow-up queues keep running after a foreground reply finishes or
  your window closes.
- **macOS closed-lid work.** Turn on **Keep awake** and **Work with the lid
  closed** in **Settings → General**. When your Mac has active agent work and no
  external monitor, Cafe asks macOS to put the built-in display to sleep while
  agents keep running. Cafe releases the hold once work finishes or battery and
  thermals get tight.

### Inline secret isolation with Cafe Secrets

Type `[sec:VALUE]` in a Codex or Claude chat to keep credentials out of stored
transcripts and model context. Cafe swaps the marker for an opaque reference
before queueing or sending, stores the value in a local encrypted per-chat
vault, and attaches a private runner that injects secrets only through
environment variables, stdin, or files. That runner redacts matching bytes from
stdout and stderr across stream chunks before the provider reads output.

### Daily workspace controls

Organize project chats and repo-free standalone chats across **Desk** tabs and
split panes. Duplicate an idle Codex or Claude chat with its resumable history,
attach images and documents, zoom and pan inline assistant images, render
isolated Mermaid diagrams and math, and export diagrams or tables as PNG. Codex
and Claude chats can publish live interactive HTML visualizations and host
external MCP Apps inline. Dictate in the composer or through macOS global
dictation with an editable review window using your own OpenAI API key. Switch
the interface between English, Japanese, and Korean in **Settings → General**,
and pick a theme, accent color, custom app icon, or matched pixel-art sidebar
scene in **Settings → Appearance**.

![Cafe Code in split-pane view running Codex and Gemini side by side](./docs/images/cafe-code-split.png)

## Supported providers

Authenticate only the providers you want to use in **Settings → Agents** or from
the composer.

| Provider   | Setup                                                                                                                           | What Cafe supports                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex      | Install [Codex CLI](https://developers.openai.com/codex/cli) and sign in from Settings or with `codex login`.                   | App-server runtime, private multi-account homes, skills, service tiers, context and subagent limits, Cafe Secrets, live visualizations, scheduling.     |
| Claude     | Install [Claude Code](https://claude.com/product/claude-code) and sign in with `claude auth login`.                             | Agent SDK runtime, private multi-account homes, plan quotas, delivery and task controls, message forks, slash commands, Cafe Secrets, visualizations.   |
| Gemini     | Install [Antigravity CLI](https://antigravity.google/docs/install?tab=cli) and use **Log in** in Settings or `agy acp --login`. | Cross-OS private homes, remote OAuth and account verification, thinking levels, steering, file attachments, `/usage` quotas, scheduling, MCP, Atrium.   |
| Grok Build | Install [Grok Build](https://docs.x.ai/build/overview) and use **Log in** in Settings or `grok login`.                          | Early Access ACP runtime, device-code login, one-click CLI updates, private homes, live model/reasoning switching, thinking summaries, steering, usage. |
| OpenCode   | Install [OpenCode](https://opencode.ai/docs/) with an upstream provider, or connect an existing OpenCode server.                | Local runtimes and remote server connections, per-step cost estimates, context occupancy, management MCP for local sessions.                            |
| AstreaAI   | Install a [compatible native CLI](docs/axiom-provider.md) with encrypted content support, then click **Log In** in Cafe.        | Native encrypted history, drafts and media, authenticated image and video playback, reply verification, per-chat web search and usage.                  |

On Windows, the installer can prepare a reviewed offline Node, Codex, and Claude
runtime bundle without touching your system PATH. You still sign in to each
provider yourself. See
[Windows managed providers](docs/desktop-releases-and-updates.md#windows-managed-providers).

## Download and install

Grab the latest desktop build from
[GitHub Releases](https://github.com/cafeai/cafe-code/releases/latest).

| Platform             | Download      | Installation                                     |
| -------------------- | ------------- | ------------------------------------------------ |
| macOS, Apple Silicon | arm64 DMG     | Open the DMG and drag Cafe Code to Applications. |
| macOS, Intel         | x64 DMG       | Open the DMG and drag Cafe Code to Applications. |
| Windows, x64         | EXE installer | Run the installer for your user account.         |
| Linux, x64           | AppImage      | Make the AppImage executable and run it.         |

macOS releases are Developer ID signed and notarized. Windows and Linux
artifacts are unsigned, so Windows may show a SmartScreen prompt. Every release
includes `SHA256SUMS.txt`. Other Linux package formats and architectures exist
only as local build targets.

On Linux x64, you can install and update under your home directory without
`sudo` or Node using the
[user installer](docs/linux-packaging.md#install-or-update-with-cafe-code-up).
Run `cafe-code` to launch and `cafe-code up` to pull the next stable release.

Packaged apps check for updates and wait for your confirmation before
downloading or installing. In-app updates work on Windows, Linux AppImage, and
signed macOS builds from `v0.2.1` onward. Older macOS installs through `0.2.0`
need one manual DMG upgrade first. Source checkouts show Git branch status
instead of packaged updates.

The legacy npm package trails desktop releases. Use a GitHub release or a source
checkout.

## Build and develop from source

Install the exact Node.js LTS version in [`.node-version`](.node-version),
enable Corepack, and install your platform's C/C++ build tools. macOS builds
require Xcode Command Line Tools for the bundled Swift, Objective-C, and C
helpers. Installing Rust with `cargo` and `rustc` is optional for local source
builds. When present, the server build compiles three native helpers,
`cafe-mcp-bridge`, `cafe-process-monitor`, and `cafe-webrtc-helper`, which
otherwise fall back to JavaScript. Packaging macOS release artifacts requires
Rust.

```bash
git clone https://github.com/cafeai/cafe-code.git
cd cafe-code
corepack enable
corepack yarn install --immutable
corepack yarn prepare
corepack yarn build:desktop
corepack yarn start:desktop
```

Dependency lifecycle scripts stay off in `.yarnrc.yml`, so run
`corepack yarn prepare` after installing dependencies to apply the Effect
language-service compiler patch.

For live development watchers, run:

```bash
corepack yarn dev:desktop
```

To enable the localhost-only diagnostic endpoint on a built checkout, run:

```bash
corepack yarn start:desktop:debug
```

Every source launch, both `start:desktop` and `dev:desktop`, shares the separate
**Debug** data profile under `~/.cafe-code/.debug` on default ports `13773` and
`13775`. Installed packaged releases keep their **Production** data under
`~/.cafe-code` on ports `3773` and `3775`. On macOS, console starts follow app
logs in the terminal until you press Ctrl+C. Pass `--no-follow` to
`corepack yarn workspace @cafecode/desktop start --no-follow` when scripting.

### Local verification

Run `verify:local` for the full local check. It runs formatting, lint, the
repository audit, Effect compiler qualification, typecheck, the Node and browser
suites, and a fresh forced desktop build last:

```bash
nice -n 15 corepack yarn verify:local
```

You can also run the individual steps on macOS and Linux. Drop `nice` on
Windows, and keep the 4 GiB V8 heap override scoped to `typecheck` because cold
server compiles exceed the default 2 GiB heap:

```bash
nice -n 10 corepack yarn fmt
nice -n 10 corepack yarn lint
NODE_OPTIONS=--max-old-space-size=4096 nice -n 10 corepack yarn typecheck
nice -n 10 corepack yarn test
nice -n 10 corepack yarn build:desktop --force
```

Read [source development](docs/source-development.md),
[complete local verification](docs/test-performance.md), and
[Contributing](CONTRIBUTING.md) before opening a pull request.

## Guides

| Topic              | Documentation                                                                                                                                                                                                                                                                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace          | [Desk and tabs](docs/desk-tabs.md) · [Standalone chats](docs/standalone-chats.md) · [Settings layout](docs/settings-layout.md) · [Settings search](docs/settings-search.md) · [Keyboard shortcuts](KEYBINDINGS.md)                                                                                                                  |
| Prompts and work   | [Attachments and queues](docs/file-attachments.md) · [Steer delivery](docs/steering-delivery.md) · [Live activity](docs/live-chat-activity.md) · [Subagent activity](docs/subagent-activity.md) · [Subagent limits](docs/subagent-concurrency.md)                                                                                   |
| Providers          | [Codex](docs/codex-model-and-skill-picker.md) · [Claude tasks](docs/claude-task-controls.md) · [Claude actions](docs/claude-conversation-actions.md) · [Gemini](docs/gemini-provider.md) · [Grok Build](docs/grok-build.md) · [AstreaAI](docs/axiom-provider.md)                                                                    |
| Security           | [Cafe Secrets](docs/cafe-secrets.md) · [Encrypted relay and WebRTC P2P](docs/relay.md) · [Remote servers, HTTPS, and 2FA](docs/remote-environments.md)                                                                                                                                                                              |
| Automation         | [Scheduled follow-ups](docs/scheduled-followups.md) · [Management MCP](docs/cafe-mcp.md) · [Agent thread groups](docs/decisions/thread-groups-and-origin.md)                                                                                                                                                                        |
| Rich output        | [Inline images and videos](docs/inline-images.md) · [Mermaid and PNG export](docs/mermaid-diagrams.md) · [Math](docs/markdown-math.md) · [Markdown file actions](docs/markdown-file-actions.md) · [Visualizations and MCP Apps](docs/agent-visualizations.md)                                                                       |
| Desktop and mobile | [Releases and updates](docs/desktop-releases-and-updates.md) · [Linux packaging and `cafe-code up`](docs/linux-packaging.md) · [macOS closed-lid work](docs/decisions/macos-closed-lid-work.md) · [Notifications and multi-client](docs/notifications-and-multi-client.md) · [Desktop notifications](docs/desktop-notifications.md) |
| Preferences        | [Usage, quotas, and Atrium](docs/usage-statistics.md) · [Global dictation](docs/global-dictation.md) · [Interface languages](docs/internationalization.md) · [Web app artwork](docs/web-app-branding.md)                                                                                                                            |
| Development        | [Source setup](docs/source-development.md) · [Data profiles](docs/data-profiles.md) · [Local verification](docs/test-performance.md) · [Dependency updates](docs/dependency-updates.md) · [Blue/green daemon draining](docs/decisions/provider-daemon-blue-green-draining.md)                                                       |

<p align="center">
  <img src="./assets/app-icon/cafe-code-app-icon-1024.png" alt="Cafe Code pixel-art mascot" width="160" />
</p>

## History

Cafe Code started in May 2026 as a fork of
[T3 Code](https://github.com/pingdotgg/t3code) (`v0.0.24`), and has grown into a
very different application in both scope and architecture since then:

- **Stripped-back workflow.** Removed the in-app terminal drawer, Build/Plan
  toggles, and Cafe-side permission wrappers in favor of one Full-access
  workflow backed by each provider's native rules and live approvals.
- **Expanded native runtimes and isolation.** Added native Gemini, Grok Build,
  and AstreaAI support alongside reworked Codex, Claude, and OpenCode runtimes,
  private multi-account provider homes, live quotas, Atrium, and separate
  Debug/Production data profiles.
- **Resilient execution and remote access.** Built blue/green draining provider
  daemons, durable follow-up queues, backend scheduling, macOS closed-lid work,
  the Noise XX encrypted relay with WebRTC P2P upgrades, HTTPS and TOTP 2FA,
  cross-device notifications, and the Android remote pilot.
- **Orchestration, security, and workspace.** Added the built-in management MCP
  server and collapsible agent thread groups, Cafe Secrets, live interactive
  HTML visualizations and MCP Apps, Desk tabs and split panes, standalone chats,
  global dictation, and English, Japanese, and Korean UI support.

## License

Cafe Code uses the [AGPL-3.0-or-later](LICENSE) license. Upstream attribution
from T3 Code stays in [NOTICE.md](NOTICE.md).
