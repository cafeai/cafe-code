# Native Codex review retirement

Cafe no longer exposes the Codex **Code review** action or starts native review
turns. An ordinary chat message asking a model to review code still works.

Earlier review messages and findings remain in chat history. Cafe rejects old
review requests and does not resend saved review intents as prompts. A review
turn already running in an existing Codex session can still finish or be stopped
through the normal chat controls.

The [original native review decision](decisions/codex-native-review.md) records
the earlier implementation and its qualification.
