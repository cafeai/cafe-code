# Scheduled follow-ups

Scheduled follow-ups run instructions in an existing Cafe chat using **Codex, Claude, Grok, or Gemini**. Open **Tasks → Scheduled → New follow-up**. The Tasks button is available even before the chat has a plan or subagents. Chats without a project are supported too. Gemini schedules use the current Full access workflow and the chat's configured Gemini account.

Ask Codex, Claude, Grok or Gemini to propose a follow-up in this chat. Review the delivery mode and paying account in Tasks, then choose **Approve & enable**.

Saved follow-ups also appear as cards at the bottom of the conversation, even when Tasks is closed. Proposals are shown first with **Needs your approval** and **Won’t run until you approve**. Choose **Review schedule** to open the same review form used by Tasks, already filled with the saved instructions and timing. Opening a card does not approve, enable or run anything. You must still review the paying account and choose **Approve & enable** yourself.

The conversation shows three cards at a time, with controls to see the rest. These are live views of saved schedules, not permanent copies attached to an assistant message: approval, pauses, completion and deletion are reflected in both views. Saved proposals reappear after reopening the chat. Updates refresh approximately every 15 seconds while the view is visible and on reconnection; failed refreshes show last-known status rather than claiming it is current. Reading older messages does not force the conversation to scroll to a new proposal.

## Creating and managing a follow-up

Give the follow-up a short name and instructions explaining what to check and what counts as a meaningful change. Choose once, an interval of at least five minutes, daily, weekdays, weekly, or a custom calendar. The **Timezone** dropdown offers standard IANA timezones and UTC, defaulting to your computer's local zone. **Run at**, calendar times and optional **End at** dates use the selected scheduling timezone; changing that selection reinterprets the entered wall-clock time. One-time and end dates are stored as exact UTC instants. Absolute Run at/End at inputs reject invalid dates and daylight-saving gaps; a newly entered repeated fall-back time selects its first occurrence. Calendar rules instead skip gap occurrences and run once during an overlap. Editing instructions without changing the date or timezone preserves the original instant, including its seconds and milliseconds. A saved end limit that cannot be displayed requires an explicit replacement or clear; a blank control never silently removes it. A schedule cannot store a secret value: Cafe refuses `[sec:VALUE]` in its name or instructions. Use the reference of a secret saved in this chat, or write `\[sec:VALUE]` for literal text.

The next three occurrences, saved cards and run history display in **your computer's local timezone**, independently of the scheduling timezone or a remote backend's location. Each displayed timestamp includes a timezone label, such as JST, EDT or GMT+9 as supported by your locale. The preview explicitly names the computer-local zone; cards separately identify the schedule's timezone. Custom weekday, month-day, and month selections are intersections, not alternatives.

By default, each run uses the chat's current model and settings on its saved provider profile. A same-profile model/settings override applies only to that follow-up. Changing profiles requires reviewing and resuming the follow-up. Schedules approved under a retired access mode or the Plan workflow require renewed review before they can run with Full access. Reconfiguring or signing into an existing profile follows Cafe's ordinary provider behavior. Schedules use the credentials configured for that profile when they run.

Optional limits include an end date, maximum number of attempted runs, and permission to finish automatically when the requested goal is met. A failed or uncertain attempted submission counts toward the run limit. Finishing automatically is off unless you enable it.

Cards show the next run, recurrence/timezone, profile/model, and latest outcome. **Edit**, **Pause**, **Resume**, **Run now**, and **Delete** are explicit actions. **Delete** opens a confirmation: choose **Keep schedule** to cancel, or **Delete schedule** to stop future runs and remove the schedule from the list. Deletion does not interrupt an already accepted turn. The history view uses bounded pages rather than rendering every old run. Old completed results remain available while the schedule exists.

## When a turn is active

Both modes start a new turn when the chat is idle. Pick a mode for each follow-up, including proposals from agents. Use **If due while** to preview different situations without changing the schedule.

- **Wait for idle** starts a new turn after the current one ends. This is the default for both new and existing schedules.
- **Steer active turn** sends one set of instructions to the current turn. The schedule keeps its cadence during a long foreground turn. If the provider cannot steer, or an explicit model override differs from the running settings, Cafe waits for idle. A steer never changes accounts, permissions or model settings.

Both modes wait for outstanding approvals and questions. Cafe checks again after compaction. Missed intervals count as one follow-up. An earlier unresolved scheduled delivery still takes precedence.

**Steer accepted** means the provider accepted the instructions. It does not guarantee the model acted on them. The original turn keeps its normal notifications. Only a separate scheduled turn can report changes or finish the schedule automatically. **Delivery unconfirmed** requires review and never triggers an automatic resend.

## Busy chats, closing Cafe, and restart

**Waiting for this chat** is not a failed provider run. It means the occurrence has not been submitted because Cafe still has active or pending work, approvals/input, or an unresolved earlier scheduled submission for that chat. Definitive terminal evidence for the exact latest native turn clears a retained running-session barrier only when it is at least as recent as the session publication; startup, newer work and missing evidence remain blocked. After a failed run, review its run history and resume the schedule before requesting a fresh run. Cafe never automatically replays a submission whose acceptance is unknown.

Schedules and run history live in Cafe's database, not the browser or window. Closing a Tasks panel, disconnecting a renderer, or restarting Cafe does not erase them. The backend owns the timer and resumes from durable records after startup. Missed recurring occurrences are coalesced into one catch-up run rather than replaying every missed interval.

Execution requires the owning backend to be running and the computer awake. On macOS, closing the Cafe window normally leaves that backend running. Explicitly quitting/stopping the backend or sleeping/shutting down the computer stops new execution until it is available again. This feature does not install an OS service or wake the computer. A saved remote environment runs schedules on its own backend, not on the viewer's computer.

Waiting past an end date does not authorize a late run. **Stop**, archive, and delete actions revoke future scheduled execution as part of the same durable control operation; reopening the chat does not silently resume paused schedules.

Failed schedule cards show a short reason and recovery guidance; run history retains the reason for each affected occurrence. An unavailable account or model can stop a run before submission; check the saved account/model in Settings and review the schedule before enabling it again. A normal live provider snapshot may omit its optional availability field; Cafe follows the shared contract and does not treat that omission as unavailability. Explicitly unavailable, disabled, missing or uninstalled providers remain blocked. For a one-time follow-up whose date has passed, choose a new future **Run at** date in the review form before enabling it. Updating Cafe does not automatically replay an existing failed occurrence.

After a crash or missing provider acknowledgement, Cafe reconciles the exact recorded occurrence. An uncertain attempt is marked **Status unconfirmed / Needs attention**, not submitted again under a new ID. This intentionally favors avoiding duplicate external actions and charges over automatic retry. A normal known provider failure also needs review; the scheduler does not repeatedly restart failing work or impose a silence timeout on long reasoning/tool activity. Unknown error classifications show safe generic guidance rather than raw provider text or private diagnostic payloads.

## Notifications and agent-created proposals

Choose notifications for every run, changes and errors, or errors only. Cafe reads a bounded structured result from the exact scheduled turn's final assistant message. A malformed/missing result cannot be treated as proof of “no changes.” Errors and uncertain completion are not concealed by quiet mode. If you steer a scheduled turn yourself, it is treated as user-directed work for notification purposes. Metadata is hidden from rendered Markdown but the original provider message is retained unchanged.

The MCP tool `request_scheduled_followup` accepts `deliveryMode` with the values `idle-only` (default) and `steer-if-active`. Agents using Cafe's MCP can **propose**, list, and pause follow-ups. A proposal is not active until you choose **Approve & enable** in Tasks. Changes proposed by an agent also need renewed approval. Internal connections are limited to the exact chat and account; switching accounts invalidates the old connection and requires reviewing existing schedules, even if you switch back before the next run. Normal session restart/resume connects the new account. Optional external management MCP uses its existing owner credentials and is not needed internally. Neither connection can enable/resume, run immediately, or submit another run's result using a public ID.

After updating Cafe, already-running old sessions may need normal rebuilt-runtime adoption and restart/resume to receive these tools. Cafe does not interrupt work to install them. Native provider tool-approval policies still apply; their permissions are never silently weakened.

## Operational limits

- At most 100 nondeleted schedules per chat, one unfinished occurrence per schedule, and one admitted scheduled turn per chat.
- Due, waiting, and reconciliation scans are bounded; busy chats do not block all other schedules.
- The scheduler checks approximately every 15 seconds while the backend is active. It is not a hard-real-time alarm.
- Model/catalog availability and native provider permissions remain authoritative. Creating a schedule does not change provider configuration or security approvals.
- No prompt, output, private provider configuration, or credentials are added to scheduler logs.

See [the architecture decision](decisions/scheduled-followups.md) for ownership, delivery guarantees, and verification boundaries.
