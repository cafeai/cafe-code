# Cafe Secrets

Cafe Secrets keeps values explicitly marked by the user out of stored chat
history and model-facing tool results. It is a best-effort text substitution
feature. It adds no provider permission, sandbox exception, global environment
variable, or persistent project configuration.

## Entering and managing values

Type `[sec:VALUE]` in the composer or a text question answer. Complete markers become opaque, random
`[CAFE_SECRET_<32 lowercase hex characters>]` references before optimistic
messages, queued sends, steering, durable dispatch or provider input. The
value is stored for that exact server/profile/chat. Repeating the same value
in a chat reuses its reference. Values are never inferred from API-key shapes.

Codex inline questions and native Codex/Claude/Gemini text-question replies (including Gemini ACP form elicitation) use the
same preparation before any durable follow-up queue, response journal or
provider submission. Unsupported, incomplete or unavailable secrets leave the
answer editable, with highlighted ranges and literal-escape guidance. Question
titles remain literal quoted context, rather than creating secrets from
provider-authored examples. A changed chat, question, provider or connection
withdraws an answer whose preparation is still pending; the independent main
composer draft is preserved. Native question answers retain JSON shape, with
at most 64 distinct secret-bearing text fields, 4,096 visited values/array slots,
16 nesting levels and 1,048,576 input characters across keys/text. Values remain references
in the reply; the provider uses its existing private runner under ordinary
shell authorization to use them. This does not add generic MCP-tool expansion.

Type `\[sec:VALUE]` for literal text. Escapes remain in the stored/wire text;
admission and retries never decode a literal marker into a secret. A closing
bracket inside a value can be written as `\]`, and a backslash as `\\`.
Incomplete and empty markers cannot be sent. Complete/incomplete raw ranges
are omitted from persisted composer drafts; unsent values remain only in the
editor's memory. Ordinary text and attachments retain their existing behavior.

Secret ranges, including incomplete markers and actual references, remain
editable but skip native spellcheck. Surrounding prose keeps ordinary spelling
checks. In your user-message history, Cafe reads the current values from that
chat's vault and presents `[sec:VALUE]` again, including when copying the message.
The stored message, queued sends, exports and provider input keep references.
Assistant/tool messages do not automatically reveal values. Escaped references
remain literal; a missing value or an unavailable vault leaves its reference.

History values live only in the mounted view's memory, scoped to the exact
chat, connection and admitted transport. A connection/owner change discards
their presentation, and late reads cannot disclose into a replacement view.
The current vault catalog bounds presentation to 64 values with four outstanding
reads across view changes; editing/removing/clearing through Secrets refreshes
the visible history without retaining the old values in browser storage.
Expanded message text is bounded to 1,048,576 UTF-16 code units; further
expansions keep their references without dropping the original message text.

The chat context menu's **Secrets…** dialog lists safe labels and references.
Add, reveal, copy, edit, remove and clear are explicit owner actions. Its raw
values stay in the dialog's local state. Closing it or opening a different
chat discards revealed values. List responses contain no values. Exports and
duplicated chats retain references and do not copy vault contents.

Unescaped actual references also require admission. A removed or foreign
reference fails before optimistic insertion or native execution. Documentation
examples such as `[CAFE_SECRET_<id>]` are ordinary text. An actual reference can
be escaped with a backslash when it is being discussed literally.

Other providers, older servers without this API, and unconfirmed capability
reads block a secret-bearing send. The composer keeps the input editable,
highlights the affected ranges in red and explains the literal escape.
Backend admission independently checks the selected configured instance's
driver. The orchestration engine rejects raw markers from callers that bypass
normalization; raw markers never enter its command queue or event journal.

## Native execution

Fresh Cafe-owned Claude, Codex, and qualified Gemini sessions receive an exact private runner
invocation. The model calls it through its ordinary native shell tool. The
provider retains sandbox, approval, timeout and process ownership. Cafe adds
no blanket helper approval or alternate native execution authority.

### Restarting or resuming a conversation

Values persist in the profile's encrypted chat vault; the runner connection is
temporary and belongs to one provider-session owner. Retiring that owner deletes
its connection file. A replacement session creates a new private connection for
the same Cafe chat and vault, so existing references keep their values without
re-entering them. Old helper invocations remain invalid and are never redirected
to another connection or recreated from transcript text.

Native conversation history can retain an old invocation. Codex can ignore a
`thread/resume` developer-instruction override when the native thread is already
loaded, so Cafe sends the current helper guidance once through the supported
`thread/inject_items` developer channel for that exact resumed thread before
publishing ready. This appends context without starting a user turn. A fresh
thread receives the helper once in its initial developer instructions. On a
native resume, explicitly selected modes also carry the current helper in
developer context to cover a refused refresh or later history compaction.
A refused or uncertain refresh emits a fixed warning, is not
retried automatically, and supplies no adoption or retry authority. Ordinary
reference-free work remains available on older or declining native runtimes.

Claude's current query supplies the invocation in its initial system prompt.
Ordinary fresh prompts omit repeated instructions. A resume, fork, clear or
compaction refreshes the guide through `SessionStart`. The next eligible
`UserPromptSubmit` and prompts containing a reference receive a short reminder
with the exact current invocation. A known resume without a startup hook gets
the full guide on the first submit.
These context hooks need no vault read, add no permission decision, and stop
publishing when their query retires or the callback is cancelled. They remain
independent of version-qualified native output replacement.

Gemini receives the current runner invocation through `_meta.antigravity.systemPrompt.append` on `session/new`, `session/resume`, and `session/load` whenever the configured Antigravity CLI advertises that capability during ACP initialization. Older or unconfirmed Gemini CLIs keep ordinary reference-free chats working, immediately dispose any unused runner connection, and fail closed on secret-bearing sends, steers, queued follow-ups, or question replies.

Current guidance explicitly supersedes earlier paths. A missing old connection
file alone is not evidence that a saved value was lost; the model should use the
new invocation. Only an unavailable reference reported by the current helper
calls for restoring that value. Builds do not refresh an already-running legacy
provider's instructions or recreate its retired connection.

The compiled server entry recognizes `--cafe-secret-exec` before loading the
backend graph. It loads only the one-shot runner, not SQLite, listeners,
profile-role guards or providers. The runner is part of the primary server
build and its application/source build receipts. Its private connection file
binds the calling chat; request JSON cannot select another chat or vault.

Supported request shapes are:

```json
{"operation":"run","argv":["node","scripts/setup.mjs"],"env":{"API_KEY":"[CAFE_SECRET_<id>]"},"stdin":"optional text","cwd":"optional absolute path"}
{"operation":"write_file","path":"/absolute/project/.env","content":"API_KEY=[CAFE_SECRET_<id>]\n"}
{"operation":"read_file","path":"/absolute/project/.env"}
```

Use actual references in requests. Expansion is literal and single-pass.
References in `argv` and paths are refused: environment, stdin and file content
are the explicit expansion channels, so Cafe never places expanded values in
its native command arguments. Files containing values are private where POSIX
permissions apply; writes refuse symlinks, non-regular files and hard links.
The helper does not change Windows ACL or user profile policy.

Each admitted operation captures its own vault snapshot. Later edits/removal
affect subsequent operations; the captured values continue to redact that
operation's result. Stdout/stderr have separate incremental UTF-8 decoders and
bounded redaction tails, including values split across native reads. Redaction
happens before native output capture/truncation and later process polling.
Cancellation signals only the exact held child and joins its native close.

Claude additionally installs query-bound hooks. Input hooks guide reference
usage to the exact current helper without expanding raw native arguments or
granting permissions. Native result replacement is enabled only for a known
stable CLI version at least 2.1.321. It preserves native output shapes and
retains a bounded set of old values through query retirement, so delayed
output can remain redacted after edits. Ordinary calls without references keep
working if the optional vault cannot be read. An unrepresentable protected
result retires its exact query rather than returning raw output. Unknown/older
native versions use the runner without claiming general hook redaction.
Codex does not depend on tool hooks; `write_stdin` reads the already-sanitized
helper output.

This release supports the runner operations above. It does not provide a
universal dispatcher for every provider-native or external MCP tool. Such a
dispatcher needs a separately qualified path through that tool's authorization
and result-recording behavior; the MCP Apps browser broker is not reused as a
generic secret proxy.

## Storage and limits

The vault is separate from event sourcing under the profile's private
`secrets/cafe-secrets` directory. Thread filenames are hashes; values are
AES-256-GCM ciphertext authenticated to their exact root and chat. The key is
a private profile-local file, not an OS keychain. Directory/file admission uses
bounded no-follow native descriptors, single-link ownership and bigint
namespace identities. Unknown/corrupt records fail closed. Publication is an
atomic private-file replacement after fsync and namespace rechecks.

Debug startup admits this exact nested vault namespace by bounded metadata
inspection. It preserves private ownership, no-follow directory identity,
single-link files, known key/ciphertext/atomic-temporary names and file-size
limits. Its entries share the existing 4096-entry secret-directory budget;
other nested directories remain refused. Startup does not read keys, decrypt
values, move the vault or repair unsafe permissions.

Each chat has at most 64 values, each at most 16,384 UTF-8 bytes, inside a
2 MiB encrypted-file allowance. The transient write owner set is bounded to
128 chats and 32 queued writes per chat. Idle locks retain no chat/root cache.
Runner requests are at most 64 KiB; file reads, expanded file/stdin/explicit
environment data and each sanitized output stream are bounded to 1 MiB.
Sanitized output reports truncation explicitly. Claude's observational
transform retains its separate 2 MiB text and 100,000-node/64-depth bounds.
Base64 raster images in tool results have their own 32 MiB budget and are still
scanned in full. A result that exceeds a bound never reaches the model: Cafe
ends that turn as failed with a fixed reason, closes the Claude session, and the
next message starts a new one.
Clear/remove preserve opaque history and stop future resolution. Permanent
chat deletion clears values before purging local data; the owner API rechecks
session/chat retirement around asynchronous operations.

## Qualification and limits

Pure tests cover syntax/escapes, exact substitution, overlaps, every stream
split, capability refusal, removal, native hook ownership and finite bounds.
Private-file tests cover encrypted persistence, concurrent writers, corruption,
unsafe permissions and linked files. Browser tests cover real user actions and
retain exact scoped render/async cleanup. Native helper qualification uses
synthetic values and the compiled entry, separately from live providers.
The restart fixture retires the original connection, reopens the same encrypted
vault and resolves the same reference through a new compiled-helper connection,
while checking that the old connection still fails. Synthetic native JSONL and
SDK-hook fixtures cover context refresh, refusal and exact-owner retirement;
they do not attest a live model's consumption of that guidance.

The credential-free compiled-helper qualification is opt-in:

```sh
nice -n 10 corepack yarn workspace @cafeai/cafe-code build
CAFE_CODE_SECRETS_E2E=1 nice -n 10 corepack yarn workspace @cafeai/cafe-code test --config ../../vitest.config.ts integration/CafeSecretsRunner.e2e.test.ts
```

It qualifies the actual compiled entry and native Node children on the current
host. It does not qualify live provider adoption, a provider's sandbox/approval
implementation, other hosts, signing or packaged-artifact policy.

Unwrapped reads, programs' own records, transformed/encoded values, images and
deliberate exfiltration remain outside the guarantee. Native Claude telemetry
may observe original output before a post-tool hook; only the runner sanitizes
output before the provider receives it. A removed value does not revoke its
upstream API credential or erase files a tool already wrote. Existing running
backends/providers do not adopt new code from a build, and no app/provider
restart is performed as part of source verification.
