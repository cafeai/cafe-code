# Gemini in Cafe Code

1. Install the standalone [Google Antigravity CLI](https://antigravity.google/docs/install?tab=cli) on the machine running the Cafe server. Cafe supports ACP in CLI 1.5.9 and newer. Google added Gemini 4 Neon in 1.5.11. [Antigravity changelog](https://antigravity.google/docs/changelog)
2. In **Settings → Agents**, select **Add account → Gemini** or **Add another Gemini account**. Leave **Create a separate Gemini profile** on and click **Add & log in**. Enter the absolute path to the standalone executable if `agy` on PATH opens the IDE.
3. For an existing profile, click **Log in** on its card. Open the Google sign-in link and paste the authorization code or callback URL. This works on local and remote servers. If Google asks for additional verification during login, discovery or `/usage`, click **Verify account** for a fresh link. Running `agy acp --login` without profile options signs in the terminal account. [Google ACP setup](https://antigravity.google/docs/ide/extensions/acp/)
4. Refresh the provider after changing accounts, updating the CLI, or gaining access to models. Choose an available Gemini model in the composer. Atrium can filter by Gemini and shows the model, thinking setting, and permissions recorded for the turn.

### Private Google sign-in

Each Gemini profile has its own Google sign-in and Antigravity history.
All profiles use the server user's ordinary home directory for shell tools in
both Debug and Production. Git, `gh`, SSH and Wrangler can use the same settings
and saved credentials across profiles. Check which account each tool uses
before publishing changes. Signing into the same Google account twice still
shares its service quota.

If an older Debug card has both a private profile and **Allow shared native
provider state** saved, the private profile takes precedence on the next
launch. The old switch could select the terminal's Google login instead.
The card's **Advanced** tab shows the account directory. A profile that has
never been signed in needs **Log in** on that card. To deliberately use the
terminal's Google account and history, turn off **Create a separate Gemini
profile** when adding an account.

Cafe gives each new private instance a backend-owned directory. Google sign-in,
ACP model discovery, account-status checks (`agy login --status` on CLI 1.5.28
or newer), chat and headless `/usage` use that directory through `--gemini_dir`
and request file-only storage with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` instead
of the OS keychain or credential store. Cafe leaves the credential file to
`agy`, and on CLI 1.5.28 or newer surfaces the signed-in email (redacted until
revealed in Settings) alongside the reported plan tier when available. Private
Antigravity homes require Antigravity CLI 1.5.16 or newer and work across macOS,
Linux, and Windows. Older CLI versions can use the explicit existing-home
choice in Add account. Debug requires explicit **Allow shared native provider
state** for that choice.

Deleting a Gemini account removes its configuration from Cafe. Its private
files remain on disk. Adding a private account again creates a fresh directory
and requires Google sign-in, even if you reuse the same display name or
instance ID. Renaming, disabling and re-enabling an account keeps its directory.
Accounts saved by earlier versions keep their original directory. Removing a
card that used the terminal login leaves that terminal login intact.

Native resume receipts retain the private home's scope. Existing accounts use
their saved native selection and resumable history. Resume under a different
home is refused. The local qualification used synthetic credentials and an
empty-profile control, with external network access blocked. Live two-account
OAuth, other hosts and shared-history resume are separate qualification.
[Google CLI changelog](https://antigravity.google/docs/changelog#v1516) ·
[Independent macOS sign-in verification](https://github.com/pingdotgg/t3code/pull/41982#issue-)

The model picker uses the current account’s ACP model list. Cafe confirms a switch with the CLI and checks the new model’s native effort selector before sending a selected effort. When the selected model exposes that control, Cafe shows the choices and default reported by the CLI. The table shows the documented choices for Gemini 4 and [Gemini Helium](https://antigravity.google/blog/gemini-helium-in-google-antigravity/). [Google’s Antigravity model guide](https://antigravity.google/docs/models) · [Gemini thinking levels](https://aistudio.google.com/docs/thinking#thinking-levels)

| Model             | Thinking levels          |
| ----------------- | ------------------------ |
| Gemini 4 Neon     | Low, Medium, High, Extra |
| Gemini 4 Carbon   | Low, Medium, High        |
| Gemini 4 Argon    | Low, Medium, High        |
| Gemini 4 Hydrogen | Low, Medium, High, Extra |
| Gemini Helium     | Low, Medium, High, Extra |

Enable **Settings → Appearance → Effects → Twin Suns for Gemini** to use the animated picker. This device setting starts off and works independently of Codex Celestial mode. Use the arrows to cycle through the account’s visible Neon, Carbon, Argon, Hydrogen, Helium and 3.8 Flash models. Click a thinking level or drag the slider and release to choose it. The picker keeps the native default until you select a level and hides the slider when the model offers no choice. Click the model name or use `/model` to open the full list, including other accounts and custom models. Reduced motion keeps the stars still.

Chats support streamed replies, reasoning and tool activity, native one-time approvals, structured questions (single-select, multi-select, custom answers, and skip/dismiss via ACP form elicitation), and context usage when the CLI reports it. PNG, JPEG, and WebP attachments up to 10 MiB each (20 MiB per turn) are available when the session advertises images. Stop cancels the active work and retires the process. Reopening a native conversation requires an acknowledged ACP resume or load.

Attach files such as Markdown, source code, PDFs, and DOCX in the composer. Cafe includes a validated inventory in the prompt, and Antigravity opens those files with its available read tools and the chat’s tool permissions. When available, PDFs and DOCX also include a bounded extracted text view. On CLI 1.6.1 and later, Cafe suggests using `read_file` to request just the relevant pages, spreadsheet cells, or media time range. Support varies by model and account. Cafe keeps non-image file contents out of the initial prompt.

Use **Steer** while Gemini is working to send a follow-up to its current Antigravity session. Once Cafe submits the message to that session's transport queue, the message leaves the steering shelf and stays in the conversation. Cafe keeps the turn open until all admitted responses settle. It queues a follow-up for later if the original request is no longer available before submission. If a submitted request loses its response, Cafe records a delivery warning in the work log. [Antigravity ACP steering](https://antigravity.google/docs/ide/extensions/acp/)

After submission, new foreground text starts in a separate bubble below the steer. The time beside the steer shows when Cafe observed its latest request status. Gemini can finish that request while the original turn continues streaming. The status alone cannot tell you which instructions Gemini has read.

Cafe checks the live model and thinking level again before sending. If either changes during a response, Cafe lets that response finish and defers new follow-ups while the settings differ. The same check applies to scheduled follow-ups.

Expand **Gemini thinking** in the work log to read the text Antigravity streams for the current turn. Tool entries show the native calls and their progress. When desktop notifications are enabled, Cafe can notify you that a Gemini turn finished or is waiting for tool approval while you’re away from its chat. Antigravity's terminal-specific status hints and bells are local to that terminal. [ACP session updates](https://agentclientprotocol.com/protocol/v1/prompt-turn)

With Antigravity CLI 1.5.10 or newer, Cafe shows background replies in the main chat and keeps reported running tools visible in **Tasks** and **Atrium** when the foreground turn ends. Each tool stays active until Antigravity reports that exact tool finished or its session closes. A workflow can represent several internal streams under one reported tool call. [Antigravity changelog](https://antigravity.google/docs/changelog#v1510)

With Antigravity CLI 1.5.28 or newer and a matching native record format, **Tasks** shows the individual subagents Gemini launches. Each row uses the child's assigned role and follows its native working or waiting state across turns. Idle children leave the active roster and stay in the turn's history. A child can wake and return to the roster. Open a row to see its recorded status. Cafe starts tracking from a launch it observes on the current native connection.

With Antigravity CLI 1.5.28 or newer, **Tasks → Workflows** shows the phases, agents, and live status of a `run_workflow` launch that Cafe observes on the current native connection. The cards are read-only. If Cafe can’t find a matching local workflow record, it shows the ordinary tool row.

Cafe checks the current Gemini process for foreground work, open tools, and pending input before closing a chat for inactivity. A finished foreground response can leave those tools active. Explicit Stop still cancels the session. You can also restart a Gemini account's runtime from **Settings → Agents**, which stops active sessions for that account and refreshes its provider status; subsequent turns reopen through acknowledged ACP resume or load. A fresh Gemini session gets a new Cafe management MCP connection, even when it resumes the same conversation.

**Settings → Usage** and **Atrium → Usage & Cost** include Gemini tokens from qualifying Antigravity CLI prompt responses. A response reports input, output, and, when present, cached reads and thinking tokens. Cached reads count toward input, and thinking counts toward output. Reports from overlapping steering requests cover the final response only, so Cafe marks that accounting as partial. Context-window occupancy remains in the chat’s Context window panel.

Type `/usage` in a Gemini chat to see the current context and account limits. The view uses the same data as the session sidebar. Opening it leaves your conversation history unchanged.

To ask Gemini to summarize an existing chat, choose `/compact` between turns and send it on its own. Cafe offers it when the configured CLI advertises the command. The current session must still support it when you send. Gemini can decline if the conversation is already short.

The context meter uses usage reports from the current Antigravity session during setup, between turns, and while streaming. An empty context is shown as zero when that session supplies its capacity. [Antigravity CLI 1.5.8 release notes](https://antigravity.google/docs/changelog#v158)

When the configured Antigravity CLI returns a matching built-in `/usage` report, the chat’s **Usage** popover, docked session sidebar, and **Settings → Agents** show account quota for the selected Gemini provider instance. A visible quota view on an owner connection checks on open and about once a minute while it remains visible. It reuses readings younger than a minute. Visible views and completed turns share one usage-only refresh allowance per minute for the exact provider instance. At most two view-triggered reads run at once, and a view that encounters that limit tries on its next regular check. **Refresh provider status** in Settings also requests a reading.

Cafe uses the configured CLI and its native sign-in and allows up to 15 seconds for the `/usage` report. Each model group shows the reported five-hour and weekly percentages and reset times when available. A reset time alone leaves the percentage unknown. If a refresh is inconclusive, Cafe shows the last reading from the same running provider instance with its original observation time. Cafe clears it on sign-in refusal, an explicit empty report, replacement of the provider instance or qualified executable, or when a different signed-in account email is observed. This history lives in memory. CLI versions without a matching report can still chat. [Antigravity model quotas](https://antigravity.google/docs/cli/commands/usage) · [Antigravity CLI changelog](https://antigravity.google/docs/changelog#v1111)

**Full access** starts Antigravity with its native tool-approval bypass flag for the selected Gemini account. Cafe checks the process options and the CLI’s acknowledged mode before sending. An older idle session reconciles its launch options on the next send and resumes the same conversation when the CLI supports it. Turn history reports the settings recorded at the time. [Antigravity execution modes](https://antigravity.google/docs/cli/modes/) · [ACP launch flags](https://antigravity.google/docs/ide/extensions/acp/)

Cafe attaches its management MCP when it opens or resumes a Gemini session. The connection uses the chat’s exact provider instance and follows **Settings → Agents → Agent access → Let agents manage Cafe**. An already running native session gets the connection on its next stop and resume. [Cafe Code MCP](cafe-mcp.md) · [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup)

Cafe Secrets is supported when the configured Antigravity CLI advertises `_meta.antigravity.systemPrompt.append` capability during ACP initialization. On open and resume/load, Cafe attaches a fresh chat-bound private runner invocation through `_meta.antigravity.systemPrompt.append`. Gemini calls the runner through its ordinary shell tool and permission policy without any blanket approval. Composer sends, steering, queued follow-ups, and structured ACP form elicitation free-text answers all participate; older or unconfirmed CLIs fail closed on secret-bearing messages while keeping reference-free chats available. [Cafe Secrets](cafe-secrets.md)

### Antigravity CLI updates

On CLI 1.6.0 and later, Cafe runs the headless quota check with `--no-server` so a terminal’s shared server setting cannot redirect the check. This leaves interactive settings unchanged. If model discovery fails after a successful version check, Settings still shows the version observed during that check. Sign-in and model availability require separate confirmation.

Cafe disables Antigravity CLI background auto-updates (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) for live ACP sessions, login, quota, and version probes so the binary is never replaced underneath an active process. Instead, Cafe checks for newer Antigravity CLI releases against Google's official per-platform release manifest (or Homebrew's `antigravity-cli` cask metadata for canonical Homebrew Caskroom installs) and surfaces update advisories in the launch notification, sidebar, and **Settings → Agents**.

When the configured executable resolves to a qualified standalone installation (`~/.local/bin/agy` on macOS/Linux or `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows), **Update now** runs that exact binary's `agy update` command (with `AGY_CLI_DISABLE_AUTO_UPDATE` cleared for the update process) and verifies the refreshed CLI version. When it resolves canonically into a known Homebrew `antigravity-cli` Caskroom installation on macOS or Linux, **Update now** runs `brew upgrade --cask antigravity-cli`. Custom or unrecognized paths remain manual-only while still showing version advisories. [Provider update diagnostics](provider-update-diagnostics.md)

Gemini uses one workspace per session. Cafe sandbox overrides and thread goals are unavailable for this provider.
