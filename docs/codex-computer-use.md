# Computer Use with Codex on macOS

Use **Settings → Agents → Agent access → Computer Use with Codex** to let
Codex view and control apps on the Mac running the selected Cafe server.
The switch starts off. A secure owner connection can change it for all
Codex accounts in that Cafe profile. It works independently of **Let agents
manage Cafe**.

**Full access can allow actions without a second prompt.** Only enable this
for work you trust. An existing session keeps the tools it started with.
Turning the switch off stops Cafe from adding the tools to future sessions.
Any Computer Use tooling configured separately in Codex stays under its own
controls.

## Setup

1. [Install ChatGPT for macOS](https://chatgpt.com/download/) on the provider
   Mac. The standalone CLI does not include the required desktop runtime.
2. In ChatGPT, open **Settings → Computer Use → Any App** and complete
   installation. Allow Screen Recording and Accessibility for **Codex
   Computer Use** in macOS when prompted. See
   [OpenAI's setup guide](https://learn.chatgpt.com/docs/computer-use).
3. In Cafe, use **Check again** or the Agent access refresh button. Turn on
   **Computer Use with Codex** and start a fresh Codex chat.

The installation check verifies signed files without reading any window or
requesting permissions. It cannot confirm macOS grants, workspace eligibility
or which tools a running session loaded. A missing or incompatible helper
leaves chat usable. Update ChatGPT and repeat the Any App setup if necessary.

## What Cafe registers

Cafe uses the configured Codex CLI's [app-server](https://learn.chatgpt.com/docs/app-server)
for chat. It checks the OpenAI signatures and expected runtime layout in
ChatGPT.app or Codex.app in /Applications or ~/Applications, plus the
installed ~/.codex/computer-use/Codex Computer Use.app service. Only the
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
desktop packages. Cafe does not change sandbox or approval settings, save
an app grant, or expose an additional Cafe desktop-control endpoint.

For live Computer Use calls, Cafe sends the turn_ended cleanup event to
the same native thread on completion, interruption or subagent completion.
Cleanup has a short deadline and never retries an uncertain call. Cafe
omits the MCP call arguments and results from its event projections and
protocol diagnostics. Codex still receives the results and controls its
own history. Information the model repeats in its answer remains chat content.

## Activity summaries in chat

OpenAI's `@oai/cua-repl` calls its end-of-activity marker
`::browser-complete{title="…"}` even for Mac apps. Cafe displays the title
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

The default tests use synthetic files and provider responses. On a Mac
with the signed installation and Codex CLI, this optional check starts
Cafe's session runtime with a fresh CLI home. It checks the native catalog
and the type of cua.getApp without listing apps, sending a model turn,
capturing a window or interacting with another app.

```sh
CAFE_CODE_CUA_E2E=1 nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config vitest.e2e.config.ts integration/CodexComputerUse.e2e.test.ts
```

The launch contract was verified with Codex CLI 0.177.3, ChatGPT
26.1209.22210 and @oai/cua-repl 0.1.8. Compare the installed package README
and unified-computer-use manifest when upgrading. Upstream references include
[config resolution](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/app-server/src/config_manager_service.rs)
and [bundled hook policy](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/plugin/src/bundled_hooks.rs).
