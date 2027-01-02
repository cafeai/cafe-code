# Provider and runtime review, January 2, 2027

This review follows [the December 26 check](provider-updates-2026-12-26.md).
It covers the protocols Cafe uses and the versions selected by this repository.
Installed CLIs, signed-in accounts and running sessions are separate.

## Provider changes

- **Codex.** [0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0)
  remains the stable pin. The computer-use and global MCP preflights now
  [request effective values without per-key origins](https://github.com/openai/codex/pull/68460).
  Each check still reads the exact working directory and honors disabled
  native registrations. The generated client already supports this flag.
- **Claude.** [Claude Code 2.1.358](https://github.com/anthropics/claude-code/releases/tag/v2.1.358)
  and [Agent SDK 0.3.358](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.358)
  remain current. When both a base model and its `[1m]` variant appear,
  Cafe takes Fast and effort limits from the exact selected
  [native model](https://code.claude.com/docs/en/agent-sdk/typescript#modelinfo).
  Older selections can still match an alias or the only available variant.
  The separate `@anthropic-ai/sdk` peer moved to 1.25.0.
- **Gemini.** [Antigravity CLI 1.6.5–1.6.7](https://antigravity.google/docs/changelog/)
  introduced visible control characters in approvals. Cafe renders its own
  approvals. It now checks the [native command](https://antigravity.google/docs/hooks/)
  before display formatting, makes invisible controls visible and declines
  missing, ambiguous, recognized sensitive or oversized commands. A title
  cannot stand in for the action. The original one-time callback still owns
  the decision. The CLI's custom status-line quota fields do not establish
  a new account-bound ACP reading.
- **Grok.** [Grok Build through 2.0.31](https://grok.com/product/build/changelog)
  separates model mode and reasoning effort. Cafe checks the target model,
  identifies the effort selector, and requires confirmation after a model
  change before sending a prompt with an explicit effort. Where the CLI
  reports effort support without a list, Cafe recognizes
  [Grok 5 beta's `max`](https://docs.grok.com/developers/model-capabilities/text/reasoning).
  Explicit native choices win. The public terminal version does not identify
  every installed ACP channel. Separate cost and speed settings need a
  confirmed ACP contract. Native capacity retries stay with the CLI.

## Dependency and packaging checks

The workspace audit reported five advisories. The updated graph uses
`ws` 8.23.4 for [decompression](https://github.com/advisories/GHSA-8862-65x6-997w)
and [frame handling](https://github.com/advisories/GHSA-25qv-j4h4-x525),
`js-yaml` 4.3.3 for [parser resource consumption](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)
and `glob` 15.0.14 for [child selection](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)
and [ignored paths](https://github.com/advisories/GHSA-w4g8-mp59-hhc3).
The glob override targets the 14.x request from `@electron/asar` 4.3.4.
Remove it when the packager itself requests a patched line. A local ASAR
round trip checked nested, hidden and Unicode names, exclusions and exact
extracted bytes.

All 90 newly resolved registry versions passed signature, SHA-512 and SHA-1
checks. 88 had settled for at least seven days. Two security updates warranted
earlier adoption. [DOMPurify 3.5.3](https://github.com/cure53/DOMPurify/releases/tag/3.5.3)
fixes XML allow-list enforcement used in Mermaid sanitization.
[Electron 45.8.3](https://github.com/electron/electron/releases/tag/v45.8.3)
includes Chromium security backports and confines ASAR links served through
`protocol.registerSource`. The immutable install and recursive advisory audit
passed. The existing Effect adapter's Vitest peer warning remains.

## Desktop migration

The [Node and Electron pins](dependency-updates.md#node-lts-synchronization)
now use Node 24.24.0. Electron's native ABI moves from 148 to 150.
The previously locked rebuild registry could not resolve Electron 45.
The qualification command now checks the registry resolved by the packager
and the installed Electron executable independently.

Text, PNG and animated GIF copies wait for the [async clipboard write](https://github.com/electron/electron/blob/v45.8.3/docs/api/clipboard.md).
Clipboard failures preserve dictation drafts. Screen capture remains outside
the microphone allow-list. [Async safe storage](https://github.com/electron/electron/blob/v45.8.3/docs/api/safe-storage.md)
on macOS and Windows reads OS-protected credentials without rotating them on
read. Linux retains Electron 45's synchronous keyring API for both operations.
The [existing KWallet reader](https://github.com/electron/electron/blob/v45.8.3/patches/chromium/revert_oscrypt_remove_sync_backend.patch)
and the [new reader](https://github.com/electron/electron/blob/v45.8.3/shell/browser/browser_process_impl.cc)
can use different key names for the same envelope version. Qualify migration of
existing Linux profiles before removing this compatibility path. Cafe rejects the
[shared POSIX fallback](https://github.com/chromium/chromium/blob/156.0.8078.159/components/os_crypt/async/browser/posix_key_provider.cc)
on both reads and writes. The separate private
file policy for ephemeral daemon startup credentials is unchanged.
Native keychain, clipboard and graphics behavior still need platform smoke checks
before release. Node 26 LTS requires a separate toolchain review.
