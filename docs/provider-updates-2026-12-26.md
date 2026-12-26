# Provider compatibility review, December 12–26, 2026

This review builds on the [December 20 baseline](provider-updates-2026-12-20.md). It covers the stable interfaces Cafe uses for chat. Account-specific features still depend on the live provider.

## Codex

Cafe now generates its app-server client from [0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0) at [cc8ab2e](https://github.com/openai/codex/commit/cc8ab2ea5654c15673ca3095fee461c88429a0c3). Thread overrides and MCP App tool arguments must be JSON. The new organization-message dismissal method is available in the protocol. Cafe does not dismiss messages on the user's behalf.

For [long-running MCP tasks](https://github.com/openai/codex/pull/68972), the current progress message belongs to one call in one runtime, thread and turn. Cafe bounds and redacts it, keeps the original row position, and hides it after the tool or turn ends. An unmatched update cannot create a tool row. Native Codex handles polling and its new pre-turn context check. The additional local execution flags apply to the CLI.

## Claude

The server, scripts and staged runtime use [Agent SDK 0.3.358](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.358). The [0.3.354 fixes](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.354) cover lost replies from recently woken subagents, forks at compaction, prompt cache stability and Fast mode after model switches. The selected executable determines which native fixes are active.

Cafe distinguishes a search interrupted by another message from a search timeout using structured Grep and Glob metadata. A batch has no per-result evidence for this label. Partial results stay available and never trigger automatic replay.

## Gemini

Google's Antigravity CLI 1.6.4 changelog describes restoring compaction for eligible custom agents. Cafe uses the [ACP command list](https://antigravity.google/docs/ide/extensions/acp/) for discovery and rechecks the current session at request admission. An idle chat can send a standalone `/compact`. The native response tells the user what happened. Neither steers nor queued follow-ups can invoke this command.

The [Gemini composer](gemini-provider.md) also offers `/usage` locally. It uses the selected account's existing scoped quota subscription and context meter, so no model turn or transcript copy of a quota report is necessary.

## Grok Build

The [terminal changelog](https://grok.com/product/build/changelog) listed no new release during this window. The installed updater reported 1.0.116 as current for its channel. The separate public 2.0.13 entry is dated December 5. An isolated ACP handshake confirmed the initialization command list. Cafe applies the same size, control-character, ownership and duplicate checks to replacement catalogues. A live empty list withdraws the suggestions.

## Package verification

The managed Windows manifest pins Codex 0.180.0 and Claude Code 2.1.358. The Codex wrapper and both Windows archives, plus 18 Claude SDK and CLI packages, matched registry SHA-512 and SHA-1 digests, embedded identities, applicable platform fields and 42 registry signatures. The newest publication was December 24 at 03:50:47 UTC, more than 24 hours before review. The verification record had SHA-256 `680e54c99cbdddd4fe50ac676a28adf4ff35c539efac0d15cbf7cd283aa68ab1`.

The Windows x64 and ARM64 payloads passed Cafe's staging extractor and executable architecture checks on macOS. Native Windows execution and authenticated conversations remain separate checks.
