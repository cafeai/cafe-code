# Local storage management

Open **Settings → Storage** in the desktop app. The panel always describes the local Debug or Production profile, including when the active conversation is on a remote server. The desktop bridge is available to the trusted main window only. Browsers and remote agents have no cleanup RPC.

## Measuring storage

- The quick read measures database and WAL sizes and available disk space without traversing workspaces. A visible, authenticated desktop checks at launch and every 30 minutes. A low-space warning uses 10% of capacity, bounded to 2–10 GiB. Growth warnings start at 2 GiB within seven days. Up to eight daily timestamps and aggregate byte counts per category and profile are kept locally. WAL fluctuations are excluded from database growth.
- **Scan files** adds attachments, diagnostic logs, standalone directories and database maintenance proposals. Workspace growth uses complete manual scans. The list includes archived, trashed, busy, retained and unrecognized folders. Show folder reveals a reviewed local directory.
- **Scan with duplicate checks** also groups eligible archives by length and compares streaming SHA-256 digests. It reads up to 8 GiB of candidate data. The retained copy is named during confirmation and both files are checked again before the move.
- Totals are logical bytes. Hard links, shared filesystem blocks, sparse files, snapshots, concurrent writes and the system Trash affect actual free space. Scans have finite entry, depth and candidate limits. An incomplete scan is identified in the panel.

## Approval and recovery

A scan never moves files or runs maintenance. Select a proposed operation, review it, then confirm once in the native window. Cancel is the default. An approval is bound to a reviewed selection and the initiating document. Expiry, a new scan, cancellation, a failed attempt or a completed change requires a fresh review. Interrupted batches can be partially complete. Always refresh to see current state.

**Files.** Only specific generated Lean, Rust and Python build files, verified redundant archives and eligible rotated logs can be proposed. A batch lists up to eight paths. Inspect anything you need to keep, including dependencies in generated directories. Source folders, entire workspaces, active logs, attachments and shared or uncertain workspace owners are excluded from cleanup. The host rechecks ownership, activity, volume and file identities before handing paths to the system Trash. As with any path-based native move, stop independent writers first. There is no fallback to unlink. Restore via the operating system if needed.

**Chat deletion.** Permanent chat deletion, including groups and Empty Trash, keeps standalone directories and their private ownership records. Existing chat and provider-history confirmations still govern message data, attachments and provider cleanup. A newer client requires a server that supports workspace retention. Retained folders can be revealed and managed separately on the host.

**Diagnostics.** Native and canonical optional provider event logs share a 1 GiB soft allowance. Each writer process samples the profile log directories once a minute and charges queued bytes. Separate processes and buffers can temporarily overshoot. New optional recording pauses while over budget or the sample is unavailable. Operational logs, existing file rotation, security logs and durable provider data keep their existing policies. There is no automatic bulk cleanup.

## Database maintenance

Wait for active work to finish and keep a current backup before maintenance. The private worker uses a separate SQLite connection with zero busy wait, restricted write operations and an identity check at commit. A refused or interrupted operation never automatically resumes.

- **Remove unused index** drops only the original correlation ID index after confirming its definition and the separate command ID index. This one schema change can block other writers on large databases. It requires at least 16 GiB free.
- **Compact event metadata** considers at most 50,000 historical rows per review, stopping before the recent seven-day window. Only a text correlation ID identical to the command ID is encoded as a zero-length SQLite blob. Replay and private migration restore the original value. Null, empty text, distinct IDs, event ordering, message bodies and tool output remain intact. Each transaction covers up to 500 rows and checks the original IDs against the decoded result. Use an updated server to read compacted profiles. Older readers lack the decoder.
- **Prune retired journal records** permanently removes only confirmed transient progress rows from a single retired daemon per review. The daemon must have a clean retirement receipt at least seven days old and durable ingestion through its exact final cursor. Missing receipts, including legacy owners, are inconclusive. Reused identities, changed tails, private envelopes, completion and repair sources, requests, command receipts and the final cursor stay protected. The associated per-row thread mapping is removed in the same transaction. Journal review and event compaction require at least 2 GiB free.

Estimates describe logical bytes. A smaller row or a freed index page does not guarantee a smaller database file. SQLite can reuse freed space. These actions never run VACUUM, replace a database, or create a full-text index.
