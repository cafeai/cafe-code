# Send failure presentation

Created: 2026-12-12 01:51:20 PST (UTC-0800)

Each send problem is reported in one place, next to what it is about.

## A message that was not sent

When Cafe rejects a direct send, the message stays in the chat with a dashed
outline and one status line under it: **Not sent**, an optional Cafe-authored
reason, and **Retry**, **Edit** and **Delete**. There is no toast, no chat
banner and no copy of the text put back into the composer. The only exceptions
are failures that already have their own control (the Codex history recovery
and Claude response-limit banners), which keep that banner.

- **Retry** sends the same content again on the same bubble. It shows
  **Sending…** and the line clears when the send is admitted. A repeated
  failure shows the attempt count instead of adding another bubble. A draft
  typed in the meantime stays in the composer.
- **Edit** moves the content back into the composer and removes the row. It is
  disabled while the composer has text so it never overwrites a newer draft.
- **Delete** removes the local row. Nothing was sent, so nothing else changes.

If the user leaves the chat before the failure arrives, the optimistic row is
gone, so the content is returned to that chat's composer instead (only when the
composer is empty).

## A message that may have arrived

If the connection drops after the command was dispatched, the server may
already have the message. The line reads **May not have arrived** and asks the
user to check for a reply. **Send again** is an explicit new send; nothing is
resent automatically. If the saved message with the same id arrives, it
replaces the row.

## A response that failed

A message whose turn later failed was delivered, so the bubble is not marked.
A separate row after the output identifies the provider from that turn's
recorded settings, for example **Gemini stopped before finishing**. Without
that evidence it says **The agent stopped before finishing**. **Retry**
sends the message again as new input. Work already
done is kept. The row is hidden while Cafe's automatic recovery owns the failed
turn. After an explicit retry it reads **Sent again below**.

For a Claude refusal, the same row shows **Blocked by usage policy** and
the recognized reason key, for example `[frontier_llm]`. The key is omitted
when Claude supplies no recognized category. The row has no Retry button.
The full provider error stays behind the Work log diagnostic. Cafe never
infers a key from the text of an answer.

## Queued follow-ups and steers

Each queue row shows its preview and at most one plain-text status line, never
a button-like chip. The colour says what kind of status it is:

- red for a failed send or missing attachments;
- amber when the user has a decision to make (review, delivery paused, or
  delivery may already have happened);
- grey when the row is held (after Stop) or an automatic retry is waiting.

A rejected automatic steer is explained by its queue row and **Retry delivery**;
the chat banner is no longer repeated unless the failure has its own control or
a specific Cafe-authored reason. The steer's bubble in the chat shows **Waiting
to be delivered** while it is queued.

## Boundaries

This is renderer presentation only. Reasons are fixed Cafe copy or
Cafe-authored local errors; provider prose, request ids and raw RPC errors are
never shown. Retry and Send again are user actions that go through the normal
send path and its existing ACK, reconnect and idempotency rules. No command,
receipt, queue persistence or provider behaviour changed. Source boundaries are
`ChatView.tsx` (send/retry/edit/delete), `chat/MessagesTimeline.tsx`
(`UserMessageDeliveryStatus`, `ResponseFailureTimelineRow`),
`chat/MessagesTimeline.logic.ts` (response-failure rows), `session-logic.ts`
(undelivered-message derivation) and `chat/ChatComposer.tsx` (queue shelf).
