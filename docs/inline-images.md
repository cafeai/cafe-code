# Inline images, videos and custom instructions

Last updated: 2026-12-23 18:58:02 JST (UTC+0900)

Cafe enables assistant-local image and video publication for Codex, Claude, and Gemini. Other providers keep their existing behavior.

Codex's native `imageGeneration` items may contain inline bytes or an opaque
attachment `fileId`. Cafe retains their lifecycle presentation but does not
interpret that ID as a path, URL or download permission; the stable app-server
offers no attachment-store file-ID resolver. New input-image paths/hashes and
generated file IDs are removed from observational logs, activities and public
history copies, without changing private native decoding. Local Markdown and
independently admitted saved paths keep the authorization contract below.

## Custom instructions

Settings → Agents → Defaults → **Custom instructions** opens the selected server's existing `system-prompt.md` file. The RPC and filename remain compatible with older clients. Local desktop clients open the file in the configured editor; remote clients copy its server-side path.

Codex reads that file when Cafe materializes a session. The adapter supplies its trimmed contents separately from the user turn, and `thread/start` and `thread/resume` receive `developerInstructions` containing:

1. A Cafe `<app-context>` block advertising the implemented image contract and this chat's workspace roots.
2. The optional custom instructions in `<user-instructions>`.

Claude reads the same file at each query creation and supplies the same shared app/custom instruction text through `systemPrompt: { type: "preset", preset: "claude_code", append }`. This preserves its standard prompt, user/project/local setting sources and permission callbacks. Instructions stay separate from user input.

The file is no longer prepended to either provider's first user input, including copied-chat/provider-continuation bootstrap. Stored user messages stay unchanged. Codex Plan/Build collaboration-mode `developer_instructions` remains independent and retains its existing behavior. Empty custom instructions still leave Cafe's capability advertising enabled. Codex edits take effect at the next native session start/resume. Claude edits are supplied at the next query creation, but recorded sessions may retain their old instructions until compaction or a new native session (see below). Cafe does not interrupt an active turn or send an extra conversation message to apply them. An unreadable Claude instruction file fails with a fixed message before retiring an existing healthy query.

Remaining providers still receive the old first-user-message prefix. This change does not edit provider profiles, project instructions or global provider configuration. Instructions are per server, not automatically synchronized between saved connections. The Custom instructions setting's info tooltip explains when each provider applies changes.

## Model-facing image contract

Include ordinary Markdown in a Codex, Claude or Gemini assistant reply:

```markdown
![Chart](/absolute/workspace/path/chart.png)
![Screenshot](</absolute/workspace/path/screenshot with spaces.png>)
```

Use forward slashes for native drive paths. Image reference definitions also work. The backend parses completed Markdown nodes; code examples, ordinary links and incomplete image syntax do not authorize publication. Viewing an image with a provider tool remains separate from embedding it in the user-facing reply.

Supported formats are PNG, JPEG, GIF and WebP, identified from their bytes. Limits are 8 MiB per image, 16,384 pixels per side, 40 million pixels, and eight unique image destinations per message. Local empty-authority `file:///` URIs pointing inside the workspace roots are unwrapped to match the renderer's file URI rewrite; remote `file://host/...` authorities, SVG, raw HTML and data URLs remain unsupported by the local publication path. Existing ordinary HTTP image rendering is unchanged.

In the desktop app, right-click **Copy Image** preserves a GIF's original encoded
bytes, including all frames and timing, rather than copying its displayed frame.
The native menu reads the clicked image only after selection, with the same 8 MiB
limit and a 15-second deadline. Blob/data sources use a separate isolated Chromium
world; HTTP images use the originating window's Chromium session. Navigation,
renderer exit, document replacement and a newer context menu revoke a pending
copy. There is at most one pending read per window, and failures leave the
clipboard unchanged. Other image formats retain native image copying.

GIFs are written using the native GIF clipboard format (`com.compuserve.gif` on
macOS, `GIF` on Windows and `image/gif` on Linux). The receiving application still
determines which formats it can paste and whether it preserves animation. The
regression tests qualify the original bytes, bounded reads and menu ownership
with synthetic clipboard/session APIs; they do not qualify every native paste
destination. This path does not read the clipboard or create temporary files.

## Inline videos

Videos use the same Markdown syntax:

```markdown
![Demo](/absolute/workspace/path/demo.mp4)
```

|         |                                                                                          |
| ------- | ---------------------------------------------------------------------------------------- |
| Formats | MP4 (`.mp4`, `.m4v`), QuickTime (`.mov`) and WebM (`.webm`), identified from their bytes |
| Size    | 64 MiB per video                                                                         |
| Count   | Eight images and videos together per message                                             |
| Loading | Up to 8 MiB loads automatically; larger clips show **Play video** with their size        |

The player has the browser's own controls, including fullscreen, speed and
download. Sound never starts by itself. Whether a codec plays depends on the
viewer: H.264 MP4 works almost everywhere, while HEVC recordings may not play in
every browser. If one cannot play, Cafe offers **Download** instead.

Workspace checks, chat ownership, forks, rewinds, deletion and guest access work
as they do for images below. Cafe refuses incomplete files, audio-only files and
renamed files of another type. Saved videos are private files in Cafe's data
folder rather than database rows, and they are removed once no chat uses them.
A video must finish downloading before it plays, and scrolling far away stops it.
Videos you attach to your own messages remain file pills. See
[the decision](decisions/inline-videos.md).

## Publication, ownership and delivery

Migration 97 preserves image tables and ownership created by the former local migrations 93 and 96. Upstream migration 96 remains GeneratedVisualizations. When the exact local id-96 ChatImages entry caused that migration to be skipped, migration 97 installs its visualization schema within the migration transaction. It also installs the idempotent upstream recovery index if local migration 93 skipped it. Existing ledger entries remain unchanged; fixtures cover both local histories and upstream databases before and after migration 96.

When a complete Markdown image appears in a streaming reply, the viewer requests the message's manifest. Cafe parses the saved assistant text and can publish images immediately for Codex, Claude and Gemini. Only image nodes in that text supply file paths. A viewer cannot request an arbitrary file import.

The background worker still handles completed assistant messages through a dropping 64-entry queue, including replies with no viewer. Manifest requests also cover historical replies and races with that worker. Neither path parses Markdown or reads files on each provider token.

The server admits regular files only below the chat's worktree/project root and explicit additional workspace roots. Standalone chats use the existing identity-verified owned directory. Leaf and parent symlinks below the admitted root are rejected. Source reads are bounded and check held-file identity, size and modification timestamps plus parent namespace identity before and after reading. Platform-specific traversal qualification is recorded in `docs/windows.md`.

Migration 97 stores bounded raster bytes in `chat_image_assets`, deduplicated by SHA-256, and exact `(thread, message, source)` ownership in `chat_message_images`. Bytes and ownership commit together, avoiding a split filesystem/database publication and orphan-file cleanup. This deliberately adds bounded binary storage to Cafe's private SQLite database; no base64 or image bytes enter message projections, WebSocket snapshots or provider event journals. Large files remain unsupported. After reading the file, Cafe rechecks the assistant message, turn, provider, workspace and deletion state in the transaction that saves the bytes. If text was appended during the read, the same image source and path must still appear in the parsed Markdown. A rewrite or a closing backtick that changes the image into a code example invalidates that read.

Each message's reference is immutable. Reusing a filename in a later reply saves that later file's bytes without changing earlier replies. Published images survive source deletion and backend restart. Fork/duplicate projection copies the image binding to the copied message identity; rewind/message deletion and hard deletion release ownership, and the final reference releases the shared bytes. Images already published do not require the original workspace to remain available.

Changing the chat's selected provider does not revoke its published images. Saved
images remain visible and enlargeable, including after reopening the chat under a
different provider, through the same exact authenticated message binding. Only Codex, Claude and Gemini can publish new workspace images.

`GET /api/chat-images?threadId=…&messageId=…` returns the bounded metadata manifest. Adding `source=…` reads only that exact published message binding. Both operations authenticate through Cafe's existing server sessions. Authenticated guests retain the same read-only chat access as other chat content. Unknown/cross-chat image bindings return no bytes, and hard-deletion tombstones fence reads immediately. Responses use no-store, nosniff, restrictive CSP and the existing browser API CORS headers.

The renderer uses the selected environment's `fileRequest` transport: primary connections use cookies, saved servers use bearer headers, and secrets never appear in image URLs. Image and existing desktop-preview transfers share two active slots. Metadata reserves the image aspect ratio; bytes become a transient object URL with unmount/cancellation cleanup. Clicking an image opens the shared enlarged-image viewer used by assistant images, user attachments and composer previews. It starts fitted to the window, with Fit, original-size and zoom controls up to 800%. Wheel/trackpad pinch zoom retains the detail under the pointer; primary-pointer dragging pans within native scroll bounds, and touch retains native scrolling. Double-click toggles fit/original size. With the image viewport focused, `+`/`-` zoom, `0` fits, `1` selects original size and unmodified arrow keys pan an overflowing image in bounded instant steps. Only the exact focused viewport consumes these scrolling keys; text selections, descendant controls and modified shortcuts are not intercepted. Gallery buttons and arrow keys outside the overflowing viewport navigate images; each selection starts fitted. An overflowing viewport retains its gallery-navigation fence at a pan boundary. Escape and backdrop/close controls dismiss the viewer.

When a new image joins a pending manifest request that started before the image appeared, Cafe refreshes the manifest once if it lacks the new source. If an image transfer started during streaming and fails, Cafe gives it one more attempt at completion. A final failure shows Retry and leaves the provider turn alone.

Markdown image components and their paragraph/list/link ancestors retain their React identities across reply text updates, completion, theme changes, workspace/skill metadata and preview-callback updates. Finishing the message leaves pending transfers in progress. Loaded images keep the same DOM nodes, object URLs and measured geometry, preventing a routine update from collapsing an image-heavy row into placeholders and disturbing the virtualized scroll position. The current context still supplies fresh preview callbacks and ownership; an environment, chat, message or source change cancels the old read, releases its URL and fetches the new exact binding.

## Claude prompt lifecycle

Cafe uses the pinned `@anthropic-ai/claude-agent-sdk` 0.3.311's supported preset append:

```ts
systemPrompt: {
  type: "preset",
  preset: "claude_code",
  append: cafeCapabilitiesAndCustomInstructions,
}
```

`ClaudeAdapter.ts` reads the selected backend file before replacing a query and composes the same `CafeInstructions.ts` text used by Codex. Native start and resume options both receive the append. Image publication and rendering share the existing Codex service, ownership, authentication, format bounds and cancellation behavior; there is no separate Claude file endpoint or inference call.

New Claude sessions receive the image advertising and current custom instructions from their first request. Existing sessions may keep the system prompt recorded before this feature or before a file edit until native compaction/new-session creation. Cafe deliberately leaves `snapshot` unset, preserving the configured runtime's recording policy; it does not set `snapshot: false`, force compaction, recreate conversations, or insert synthetic user turns. Disabling recording can invalidate caches and preserved thinking. Renderer support itself works for saved Markdown image replies regardless of whether a resumed model has already received the new advertising. [Anthropic's system-prompt documentation](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts) describes append, recorded-prompt behavior and its version/account boundaries.

## Qualification

Isolated tests cover actual Markdown nodes, reference definitions and URI encoding; outside-root/symlink/non-image/size/pixel rejection; all three supported providers' exact stored bytes across filename changes, source deletion and database reopen; message identity, guest/authentication and tombstone fences; fork retention and final-owner cleanup; native start/resume instruction fields and unchanged user input. Claude fixtures additionally cover missing/blank files, reading edits at query creation and sanitized read failure before healthy-query retirement. Browser fixtures cover Claude/Codex timeline routing in local/remote environments, enlarge/retry, loading during streaming, shared manifest races, pending transfers at completion and code examples, object-URL release, narrow 80/130% layouts and the instruction-lifecycle tooltip. The shared transport's Node fixtures independently verify real cookie/bearer header behavior.

`MarkdownImage.browser.tsx` additionally covers loaded-node/URL continuity in paragraphs, lists and linked images, updated preview callbacks, and fresh authorization after each environment/chat/message/source change. `MessagesTimeline.browser.tsx` verifies saved-image routing under Grok and retains the same loaded node/blob URL, transport count and enlargement across provider changes. The isolated SQLite fixture verifies provider-independent owner/guest reads after source deletion and database reopen, retaining unsupported-provider publication rejection. `MessagesTimeline.images.browser.tsx` uses real Markdown rendering, transfer admission, ResizeObserver and LegendList with only synthetic authenticated image responses. It holds subsequent transfers to expose any placeholder collapse and checks the physical image/row positions while following the tail and after native wheel review, including a switch to Grok. These fixtures run in the existing macOS/Windows focused browser subset as well as Linux's full suite, with the original workers and deadlines. They do not alter native browser device/media policy.

Run repository format, lint, typecheck and default tests; run the focused image/Markdown browser fixtures; finish with the required forced desktop build. Synthetic/local qualification does not claim native Windows/Linux execution or a paid live-provider smoke.
