# Claude Agent SDK 0.3.332 compatibility

Reviewed on December 1, 2026, JST.

Cafe's server, scripts, and staged desktop runtime select Agent SDK `0.3.332`.
Fresh managed Windows installs select Claude Code `2.1.332`. An existing
provider session uses its configured executable and the SDK from its running
Cafe runtime. [SDK release](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.332),
[CLI release](https://github.com/anthropics/claude-code/releases/tag/v2.1.332).

The complete `0.3.332` and `2.1.332` family passed inspection of its 18 wrapper
and platform archives, including both integrity hashes, embedded package
identity and architecture, and 36 signatures against npm's published registry
key. The youngest archive cleared the ordinary 24-hour hold on November 26 at
07:28:58.566 JST. The audit receipt SHA-256 is
`01e0d4430bd6a67a34ac95352a6607c9cf74d1aca80b1ffc508ba6a666e4559f`.
The standard Yarn immutable install passed with the existing Effect Vitest peer
warnings. The `0.3.333` and `2.1.333` family's latest registry publication puts
its 24-hour threshold at December 2, 04:11:21.534 JST. That family also requires
its own complete archive qualification. [Latest SDK release](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.333).

## Permission-mode confirmation

The native setter now reports the effective permission mode when its host can
name it. Cafe uses the public returned mode from the held query and current
intent. A newer independently qualified native mode observation takes
precedence. A known mismatch stops a prompt that requests a mode below Full
access. A Full access request can proceed under a stricter native mode and its
ordinary confirmation policy. A malformed result without a qualifying
observation stops the prompt. A successful legacy response without a mode permits the existing
send flow with unconfirmed mode state and no extra Cafe callback authority.
The next explicit request reconciles that policy against current native
evidence. [SDK release](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.332).

The SDK also brings improvements to idle memory use, overlapping MCP reconnects,
large session listings, and mid-turn user messages in Auto mode. Cafe still
selects MCP launch transport using its exact stable CLI version observation.
The session's configured CLI must contain the native fixes for them to apply.
[MCP transport qualification](claude-326-compatibility.md),
[SDK 0.3.329](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.329),
[SDK 0.3.330](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.330),
[SDK 0.3.331](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.331).
