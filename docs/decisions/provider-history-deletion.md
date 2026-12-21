# Provider history on permanent chat deletion

Settings → Chat history → **Also delete provider history** sets the default for the selected server. The default is on. A server owner can change it for a single confirmation, including a group or Empty Trash. Archive, Move to Trash, Undo and Restore leave native history alone. Closing a tab or ending a provider session leaves it alone too.

## How Cafe decides which sessions to delete

A successful native creation records the provider instance, storage scope, private session ID and working directory against the Cafe chat. A chat can have several sessions after switching accounts or providers. A resume can record a reference but cannot grant ownership. A fork has its own ID. Cafe keeps shared sessions and sessions for which it lacks evidence, including older chats that only have a resume cursor. Upgrading doesn't clean up past deletions.

The read-only preview lists the affected accounts and warns about remote and nested history. A short-lived confirmation is bound to that owner's connection, chat, Trash operation, setting and exact proposed targets. A change during review invalidates the confirmation. Older clients without a confirmation can delete only the Cafe copy.

The server reserves the reviewed records in one transaction before retiring the provider. The permanent tombstone clears the records even when history cleanup is off. Cleanup runs only after the existing provider, ingestion and local purge steps succeed. The daemon never receives the confirmation or retries the provider operation. A crash or lost acknowledgement can leave a native session behind. Review the provider's own history if the result is uncertain.

## Native operations

| Provider | Operation and limits                                                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex    | A separate app-server client reads the exact ID and requests `thread/delete` in its original home. Native descendant and fork safeguards apply.                                               |
| Claude   | The Agent SDK deletes the transcript and nested agent history in a worker isolated to that profile and project.                                                                               |
| Gemini   | Antigravity previews and cleans the full conversation ID in the configured home. Cafe checks that the matching database disappeared.                                                          |
| Grok     | The sessions command can also remove remote history. Cafe requires a matching login and the CLI's exact deletion acknowledgement.                                                             |
| OpenCode | Cafe checks the original directory, server, activity and children before deletion. A child may be an independent fork, so Cafe keeps parents with children. A second read checks for absence. |
| Axiom    | The same control connection verifies the account, requests a single-thread preview and consumes the native confirmation token once.                                                           |

Provider history means the conversation accessible through the provider's supported operation. Providers control their own retention, backups and sync. A native failure never restores a permanently deleted Cafe chat.
