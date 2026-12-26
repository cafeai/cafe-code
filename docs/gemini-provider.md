# Gemini in Cafe Code

1. Install the standalone [Google Antigravity CLI](https://antigravity.google/docs/install?tab=cli) on the machine running the Cafe server. Cafe supports ACP in CLI 1.5.9 and newer. Google added Gemini 4 Neon in 1.5.11. [Antigravity changelog](https://antigravity.google/docs/changelog)
2. Sign in from **Settings → Agents** using **Log in** (works for both local and remote Cafe environments: open the Google sign-in link in your browser and paste the authorization code or callback URL), or run `agy acp --login` directly on the machine running the server. If Google requires additional account verification (reported either during login/discovery or by Antigravity's eligibility check in `/usage`), Cafe marks the account as **Verification required** and exposes **Verify account** on the card to fetch a fresh Google verification link directly—or switch to a different Google account—without forcing a redundant sign-in. [Google ACP setup](https://antigravity.google/docs/ide/extensions/acp/)
3. To add a second Gemini account, open **Settings → Agents** and click **Add account** (or click the **Add another Gemini account** button on your existing Gemini card). Enter the absolute path to the standalone executable if `agy` on PATH opens the IDE. Leave **Create a private provider home** on to keep its sign-in, history, and usage limits isolated, then click **Add & log in** (or use **Log in** on the new card).
4. Refresh the provider after changing accounts, updating the CLI, or gaining access to models. Choose an available Gemini model in the composer. Atrium can filter by Gemini and shows the model, thinking setting, and permissions recorded for the turn.

### Private Google sign-in

Cafe gives each new private instance a backend-owned directory. Google sign-in,
ACP model discovery, chat and headless `/usage` use that directory through
`--gemini_dir` and request file-only storage with
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` instead of the OS keychain or credential
store. Cafe leaves the credential file to `agy`. Private Antigravity homes
require Antigravity CLI 1.5.16 or newer and work across macOS, Linux, and
Windows. Older CLI versions can use the explicit existing-home choice in Add
account. Debug requires explicit **Allow shared native provider state** for
that choice.

Native resume receipts retain the private home's scope. Existing accounts use
their saved native selection and resumable history. Resume under a different
home is refused. The local qualification used synthetic credentials and an
empty-profile control, with external network access blocked. Live two-account
OAuth, other hosts and shared-history resume are separate qualification.
[Google CLI changelog](https://antigravity.google/docs/changelog#v1516) ·
[Independent macOS sign-in verification](https://github.com/pingdotgg/t3code/pull/41982#issue-)

The model picker uses the current account’s ACP model list. Cafe confirms a switch with the CLI and checks the new model’s native effort selector before sending a selected effort. When the selected model exposes that control, Cafe shows the choices and default reported by the CLI. These are the documented choices for the Gemini 4 family. [Google’s Antigravity model guide](https://antigravity.google/docs/models) · [Gemini thinking levels](https://aistudio.google.com/docs/thinking#thinking-levels)

| Model             | Thinking levels          |
| ----------------- | ------------------------ |
| Gemini 4 Neon     | Low, Medium, High, Extra |
| Gemini 4 Carbon   | Low, Medium, High        |
| Gemini 4 Argon    | Low, Medium, High        |
| Gemini 4 Hydrogen | Low, Medium, High, Extra |

Chats support streamed replies, reasoning and tool activity, native one-time approvals, structured questions (single-select, multi-select, custom answers, and skip/dismiss via ACP form elicitation), and context usage when the CLI reports it. PNG, JPEG, and WebP attachments up to 10 MiB each (20 MiB per turn) are available when the session advertises images. Stop cancels the active work and retires the process. Reopening a native conversation requires an acknowledged ACP resume or load.

Attach files such as Markdown, source code, PDFs, and DOCX in the composer. Cafe includes a validated inventory in the prompt, and Antigravity opens those files with its available read tools and the chat’s tool permissions. When available, PDFs and DOCX also include a bounded extracted text view. Document and binary support depends on the available readers.

Use **Steer** while Gemini is working to send a follow-up to its current Antigravity session. Once Cafe submits the message to that session's transport queue, the message leaves the steering shelf and stays in the conversation. Cafe keeps the turn open until all admitted responses settle. It queues a follow-up for later if the original request is no longer available before submission. If a submitted request loses its response, Cafe records a delivery warning in the work log. [Antigravity ACP steering](https://antigravity.google/docs/ide/extensions/acp/)

Expand **Gemini thinking** in the work log to read the text Antigravity streams for the current turn. Tool entries show the native calls and their progress. When desktop notifications are enabled, Cafe can notify you that a Gemini turn finished or is waiting for tool approval while you’re away from its chat. Antigravity's terminal-specific status hints and bells are local to that terminal. [ACP session updates](https://agentclientprotocol.com/protocol/v1/prompt-turn)

With Antigravity CLI 1.5.10 or newer, Cafe shows background replies in the main chat and keeps reported running tools visible in **Tasks** and **Atrium** when the foreground turn ends. Each tool stays active until Antigravity reports that exact tool finished or its session closes. A workflow can represent several internal streams under one reported tool call. [Antigravity changelog](https://antigravity.google/docs/changelog#v1510)

With Antigravity CLI 1.5.28 or newer and a matching native record format, **Tasks** shows the individual subagents Gemini launches. Each row uses the child's assigned role and follows its native working or waiting state across turns. Idle children leave the active roster and stay in the turn's history. A child can wake and return to the roster. Open a row to see its recorded status. Cafe starts tracking from a launch it observes on the current native connection.

With Antigravity CLI 1.5.28 or newer and a matching local workflow record, **Tasks → Workflows** shows observed `run_workflow` phases, agents, and live status for launches observed on the current native connection. These workflow cards are read-only observations; if no matching workflow record is available, Cafe falls back to the ordinary reported tool row.

Cafe checks the current Gemini process for foreground work, open tools, and pending input before closing a chat for inactivity. A finished foreground response can leave those tools active. Explicit Stop still cancels the session. A fresh Gemini session gets a new Cafe management MCP connection, even when it resumes the same conversation.

**Settings → Usage** and **Atrium → Usage & Cost** include Gemini tokens from qualifying Antigravity CLI prompt responses. A response reports input, output, and, when present, cached reads and thinking tokens. Cached reads count toward input, and thinking counts toward output. Reports from overlapping steering requests cover the final response only, so Cafe marks that accounting as partial. Context-window occupancy remains in the chat’s Context window panel.

The context meter uses usage reports from the current Antigravity session during setup, between turns, and while streaming. An empty context is shown as zero when that session supplies its capacity. [Antigravity CLI 1.5.8 release notes](https://antigravity.google/docs/changelog#v158)

When the configured Antigravity CLI returns a matching built-in `/usage` report, the chat’s **Usage** popover, docked session sidebar, and **Settings → Agents** show account quota for the selected Gemini provider instance. A visible quota view on an owner connection checks on open and about once a minute while it remains visible. It reuses readings younger than a minute. Visible views and completed turns share one usage-only refresh allowance per minute for the exact provider instance. At most two view-triggered reads run at once, and a view that encounters that limit tries on its next regular check. **Refresh provider status** in Settings also requests a reading.

Cafe uses the configured CLI and its native sign-in and allows up to 15 seconds for the `/usage` report. Each model group shows the reported five-hour and weekly percentages and reset times when available. A reset time alone leaves the percentage unknown. If a refresh is inconclusive, Cafe shows the last reading from the same running provider instance with its original observation time. Cafe clears it on sign-in refusal, an explicit empty report, or replacement of the provider instance or qualified executable. This history lives in memory. CLI versions without a matching report can still chat. [Antigravity model quotas](https://antigravity.google/docs/cli/commands/usage) · [Antigravity CLI changelog](https://antigravity.google/docs/changelog#v1111)

**Full access** starts Antigravity with its native tool-approval bypass flag for the selected Gemini account. Cafe checks the process options and the CLI’s acknowledged mode before sending. An older idle session reconciles its launch options on the next send and resumes the same conversation when the CLI supports it. Turn history reports the settings recorded at the time. [Antigravity execution modes](https://antigravity.google/docs/cli/modes/) · [ACP launch flags](https://antigravity.google/docs/ide/extensions/acp/)

Cafe attaches its management MCP when it opens or resumes a Gemini session. The connection uses the chat’s exact provider instance and follows **Settings → Agents → Agent access → Let agents manage Cafe**. An already running native session gets the connection on its next stop and resume. [Cafe Code MCP](cafe-mcp.md) · [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup)

Gemini uses one workspace per session. Cafe sandbox overrides, thread goals, and Cafe Secrets are unavailable for this provider.
