# Computer Use with Codex on macOS and Windows

Use **Settings → Agents → Agent access → Computer Use with Codex** to let
Codex view and control apps on the Mac or Windows PC running the selected Cafe server.
The switch starts off. A secure owner connection can change it for all
Codex accounts in that Cafe profile. It works independently of **Let agents
manage Cafe**.

**Full access can allow actions without a second prompt.** Only enable this
for work you trust. An existing session keeps the tools it started with.
Turning the switch off stops Cafe from adding the tools to future sessions.
Any Computer Use tooling configured separately in Codex stays under its own
controls.

## Setup

1. [Install ChatGPT](https://chatgpt.com/download/) on the provider computer.
   On Windows, use the Store-signed x64 or Arm64 app and run Cafe and Codex
   natively. WSL and Linux cannot use this integration. The standalone CLI
   does not include the required desktop runtime.
2. In ChatGPT, open **Settings → Computer Use → Any App** and complete
   installation. On macOS, allow Screen Recording and Accessibility for
   **Codex Computer Use** when prompted. On Windows, open a Codex chat in
   ChatGPT to finish setup if the helper is missing. See
   [OpenAI's setup guide](https://learn.chatgpt.com/docs/computer-use).
3. In Cafe, use **Check again** or the Agent access refresh button. Turn on
   **Computer Use with Codex** and start a fresh Codex chat.

**Windows uses the foreground mouse and keyboard.** Leave the computer
unlocked and the target visible. Stop work before using that desktop
yourself. On macOS Codex can use a separate pointer.

The installation check verifies signed files without reading any window or
requesting permissions. It cannot confirm OS grants, workspace eligibility
or which tools a running session loaded. A missing or incompatible helper
leaves chat usable. Update ChatGPT and repeat the Any App setup if necessary.

## What Cafe registers

Cafe uses the configured Codex CLI's [app-server](https://learn.chatgpt.com/docs/app-server)
for chat. On macOS, it checks the OpenAI signatures and expected runtime
layout in ChatGPT.app or Codex.app in /Applications or ~/Applications, plus
the installed ~/.codex/computer-use/Codex Computer Use.app service. On
Windows, Cafe checks the registered Store package and verifies the binaries
that ChatGPT staged if the protected executables are unavailable. See the
[Windows installation checks](windows.md#codex-computer-use). Only the
OpenAI MCP subprocess gets a disposable support home. The provider retains
its configured account and home. Cafe never copies the app packages or
edits config.toml.

At a new Full access opening, Cafe checks the profile's saved opt-in and
asks that app-server for managed requirements, effective project configuration
and the native MCP catalog. An existing cua_repl entry, including a disabled
one, takes precedence. Computer Use restrictions, app denials and inconclusive
checks suppress Cafe's registration. When eligible, the thread configuration
on start or resume adds OpenAI's bundled @oai/cua-repl with the computer
surface only. This is a version-sensitive integration with the installed
desktop packages. Cafe does not change sandbox or approval settings or save
an app grant.

## Seeing and stopping activity

The control above the composer follows the selected chat and its tracked
subagents. It appears for a secure owner when a live Cafe-managed Codex
session reports its state. An absent control says nothing about other
chats, independently configured tools or the system pointer.

- **Using computer…** appears in the activity line during an action and
  for up to eight seconds between actions. Questions and approval requests
  take precedence. The red **Stop** button interrupts the turn and stays
  beside Send even with a draft.
- During a longer gap, **Clear cursor** on Mac or **Release control** on
  Windows can request an early release. The turn keeps running and Codex
  can act again.
- **Releasing control…** appears if cleanup takes a moment. **Release not
  confirmed** means you should check the computer before continuing.
- Once the turn ends, a recovery button can request one reset of the
  affected REPLs. This discards temporary variables and keeps chat history
  and app permissions. **Release confirmed** means Codex acknowledged the
  request. Cafe cannot verify whether the pointer disappeared.

The activity line returns to normal when the turn ends. An unused session
or one with no remaining recovery action shows no idle badge.

Cafe sends `turn_ended` to the same native thread on completion, interruption
or subagent completion. A manual release between actions uses the same
hook. Repeating a completed hook can have no effect, so the explicit
post-turn action uses `js_reset`. A changed runtime or activity revision
invalidates the button. Neither operation can start a session, select an
app or send arbitrary input. Calls have short deadlines and Cafe never
automatically retries an uncertain cleanup. A provider can reject a call
on a child thread.

## Activity summaries in chat

Cafe asks Codex for a short public action title on each `cua_repl.js`
call. The work log can show this caption, such as “Checking the toolbar”.
It groups adjacent successful calls with the same caption in one turn,
including older calls whose titles were discarded. Running actions and
failures stay separate. Grouping preserves the original tool-call total.
Cafe filters captions and omits scripts, other arguments, screenshots and
results from projections. Protocol diagnostics also omit the caption.
Codex still receives the results and controls its own history. A caption or
information the model repeats in its answer is visible chat content.

OpenAI's `@oai/cua-repl` calls its end-of-activity marker
`::browser-complete{title="…"}` even for desktop apps. Cafe displays the title
beside **Computer Use** in Codex assistant messages. Stopped work can have
a summary too. The title comes from the model and has no effect on tool
cleanup, permissions or the status of the turn.

The marker must occupy the whole message. Main chat messages have no
separate commentary field. In subagent history Cafe also checks any supplied
phase and leaves messages with omitted content alone. The renderer holds a
possible prefix while it streams and shows incomplete text when the message
ends. Quoted examples, code blocks and user messages stay literal. Copying
the message gives the title. The original text stays in history.

The same renderer recognizes Template Creator's `::artifact-template`
paragraphs, which can follow prose or repeat in a batch. The summaries show
the display name and skill handle. They never open the directory or invoke
the skill. File citations keep their existing file-link behavior.

## Verification

The default tests use synthetic files and provider responses. On a supported
computer with the signed installation and Codex CLI, this optional check
starts Cafe's session runtime with a fresh CLI home. It checks idle status,
the native catalog, the type of `cua.getApp`, the cleanup hook and a reset
without listing apps, sending a model turn, capturing a window or
interacting with another app.

```sh
CAFE_CODE_CUA_E2E=1 nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/CodexComputerUse.e2e.test.ts
```

On Windows, set `$env:CAFE_CODE_CUA_E2E = "1"` in PowerShell and run the
command starting at `corepack`. A successful bootstrap does not test
foreground input, app approvals or pointer removal.

The macOS launch contract was verified with Codex CLI 0.180.0, ChatGPT
26.1218.51550 and @oai/cua-repl 0.1.9. Compare the installed package README
and unified-computer-use manifest when upgrading. Upstream references include
[config resolution](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/config_manager_service.rs)
and [bundled hook policy](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/plugin/src/bundled_hooks.rs).
