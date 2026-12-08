# OpenCode text retention under pressure

OpenCode can deliver whole text parts and append-only deltas before Cafe has
received the message's role. Previously admitting part 2,049 could evict the
first part. A later role notification then published an apparently ordinary,
but incomplete, reply. Raising the count would just move the point of loss.

Cafe retains at most 2,048 scoped text/reasoning entries and 4 Mi UTF-16 code
units of part text per context. Pending parts keep first-arrival order and
accumulate text deltas without publishing them. Only already settled parts
can make room through ordinary pruning. The buffer retains scalar part fields
and excludes native tool metadata and thinking signatures.

If a whole part still cannot fit, Cafe may read one exact buffered message's
role for the current active turn through [OpenCode’s API](https://opencode.ai/docs/server/).
The installed v2 compatibility SDK uses `GET /session/{sessionID}/message/{messageID}`;
[OpenCode 1.18.3 `MessageV2.get`](https://github.com/anomalyco/opencode/blob/127bdb30784d508cc556c71a0f32b508a3061517/packages/opencode/src/session/message-v2.ts)
matches both identities in storage. Cafe checks both again in `info` and
discards the rest of the response. The read uses the current session SDK
client and directory, refuses redirects, and takes at most 2.5 seconds and
2 MiB of response bytes before parsing. Each adapter admits at most two
concurrent reads. A successful read only releases parts already received for
that role/turn in their original first-seen order. It grants no replay or
provider lifecycle authority. Stop or retirement cancels the exact read.

If native idle arrives while parts still await role evidence, Cafe holds that
turn open for up to 250 ms. The event pump can publish a matching assistant
role's buffered text during that window. If evidence never arrives, Cafe
reports the gap before publishing the native turn's completion.

Completed text parts keep 4,096 exact IDs. A lazily allocated 128 KiB
probabilistic filter remembers older IDs for the rest of the native context.
A possible replay outside the exact window is suppressed with a warning about
incomplete output because the filter can also match an unseen part.

When the bounds still cannot admit output, retain known prefixes and publish
one **OpenCode reply incomplete** warning in the affected turn’s Work Log.
After refusal, subsequent deltas cannot bridge a text gap. A later ordinary
whole part can fill a gap only through matching prefix evidence. A provider
success, interruption, or failure still determines the turn’s lifecycle.
This does not fetch a transcript, change shared projection caps, or authorize
resubmission. The bounds cover retained adapter text and the exceptional
read, not the provider's native heap or the SDK’s ordinary SSE decoder.
