# Provider compatibility review, December 6–20, 2026

## Codex

Cafe generates the app-server protocol from the [0.179.0 release](https://github.com/openai/codex/releases/tag/rust-v0.179.0) at [def35dc](https://github.com/openai/codex/commit/def35dcf1e9d26e96d542cbe87d9db15d088cb6b). The method list is unchanged. History readers can decode optional item revisions and the additional activity records, including tool cards. An older server can still omit revisions. A gateway spending limit never qualifies a failed turn for automatic retry.

The [0.178.0 release](https://github.com/openai/codex/releases/tag/rust-v0.178.0) changes the default model on eligible accounts. Cafe follows live model discovery and retains explicit choices. Persistent mode remains subject to runtime support. The native 0.179.0 update lets subsequent turns recover HTTP MCP tools after a temporary startup failure. Updating the generated protocol alone does not change an installed executable.

## Claude

The server, scripts and staged runtime import [Agent SDK 0.3.353](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.353). The configured executable still determines which native changes apply. The [SDK release history](https://github.com/anthropics/claude-agent-sdk-typescript/releases) includes fixes for incomplete forks after long messages, mid-reply model fallback and HTTP MCP reconnects.

Cafe uses [private initialization for inline settings](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.345) from stable CLI 2.1.327 onward. Earlier or unverified versions and incompatible launch flags retain the command-line path for typed model preferences. The independent MCP threshold remains 2.1.326. The SDK confirms private settings before releasing prompts to the CLI it launches. This says nothing about commands a CLI might launch itself.

A structured [usage-limit wait](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.348) can now show the reported reset in UTC. Only the native retry process controls waiting. A retry notice neither refreshes the quota cache nor initiates another turn.

When the SDK forks a transcript without recorded routing information it can prepend an `api-request-route` record with `unrecorded` values. The offline SDK test verifies that Cafe keeps this metadata out of the prompt map for full and partial forks and preserves the original cutoff.

## Grok Build and Gemini

The [Grok Build changelog](https://grok.com/product/build/changelog) showed no newer terminal release in this window. A local 1.0.116 handshake in an empty profile exposed initialization commands and the Grok 4.6 and 4.5 catalog. It did not establish account entitlement. [Command discovery](grok-build.md) uses session updates in preference to the startup list. Interactive authentication stays separate from background checks.

[Gemini Helium](https://antigravity.google/blog/gemini-helium-in-google-antigravity/) has four thinking levels in Antigravity. Cafe only previews these for an advertised model. The selected model's native options take precedence.

Usage estimates follow the standard per-million API rates for [Grok 4.6](https://docs.grok.com/developers/models/grok-4.6), [Grok 4.5](https://docs.grok.com/developers/models/grok-4.5) and [Helium](https://aistudio.google.com/docs/pricing#gemini-helium). Aggregate usage cannot establish a per-request long-context surcharge. User overrides and reported costs retain their existing priority.

## Package verification

The managed Windows manifest pins Codex 0.179.0 and Claude Code 2.1.353. The review covered the Codex wrapper and both Windows packages, plus all 18 Claude SDK and CLI wrapper and platform archives. The youngest publication was December 18 at 17:43:36 UTC, over 24 hours before adoption. All 21 packages matched npm SHA-512 and SHA-1 metadata, embedded names and versions, applicable platform fields and 42 registry signatures. The local verification record had SHA-256 `b6942cd8cfc95bf4cfb1d21459e8b391aef779e2aaf62b5ddbd086e4a4a86948`.

Both Windows package sets passed the real staging extractor and executable architecture checks on macOS. Windows execution and authenticated provider sessions require separate qualification.
