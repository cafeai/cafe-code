# Decision: inline videos in assistant replies

Decision status: Accepted
Last updated: 2026-12-23 18:58:02 JST (UTC+0900)
Decision authority: the user asked for inline video that works like inline images.
Implementation status: implemented. See [inline images and videos](../inline-images.md).

## Context

Published images live in SQLite with their ownership, so bytes and ownership
commit together. A video can be many times larger. Writing one in the same
transaction would hold the only database writer while replies are streaming, and
the backend verifies an image by reading all of it.

## Decision

- Ownership, forks, rewinds, deletion and provider rules are the existing image
  tables and triggers. A video's asset row has empty bytes. No migration.
- Video bytes are private files named by SHA-256 in `<state>/chat-videos`. Cafe
  copies through a fixed 1 MiB buffer and renames only after the source file and
  its folders pass the same checks as an image.
- SQL can release a video but cannot delete its file. One permit covers copying,
  committing and cleanup. Permanent deletion cleans up immediately. A sweep 30
  seconds after startup, then every five minutes, covers rewinds and copies left
  by a stopped process.
- Viewers read 4 MiB parts from `/api/chat-videos` and build a local object URL.
  This uses the same cookie, bearer and relay transports as images, and no
  credential enters a URL.
- Clips up to 8 MiB load like an image. Larger ones wait for Play.
- The renderer picks the route from the file extension. The server publishes only
  what its container parser recognizes as MP4, QuickTime or WebM with a video
  track. It does not decode frames, so the viewer decides whether the codec plays.

## Alternatives

- **Streaming with `<video src>` and Range requests.** Playback would start
  sooner on slow connections. Saved servers need a bearer header and the relay is
  not an HTTP origin, so both would need a second path with URL capabilities.
- **Chunked SQLite rows.** This keeps one transaction but still writes the whole
  video through the shared writer and database file.
- **Transcoding or poster frames.** Both need a bundled media decoder.

## Consequences

A large video must finish downloading before it plays. An older Cafe version
using the same database shows a message's images as unavailable if that message
also contains a video. Cafe's main desktop window may now use element
fullscreen; the dictation panel and child frames may not.
