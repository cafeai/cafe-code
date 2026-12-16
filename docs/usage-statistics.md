# Usage statistics

Last updated 2026-12-16 (JST).

Settings → Usage has one date-range selector for its reporting statistics. The default is 30 days. Selecting 7 days, 30 days, 90 days or All updates generated tokens, messages sent, generating time, estimated USD cost, provider/model breakdowns, token composition, cache savings, cost quality and usage charts together. Activity always shows all recorded daily history, independently of this selector. Cost/Tokens changes the graph's measurement without changing the selected period. Atrium and Settings use the same dashboard and date ranges. Atrium's ambient counters remain lifetime totals.

In Atrium, select **Usage** to jump directly to the report. **Back to work** returns to the task overview. **Activity totals** shows messages sent, time generating and output tokens for the selected period, including today. Drag, hover or use the arrow keys to inspect one day on the chart while the period totals stay visible. **Today** follows the server calendar again. Each line is scaled to its own peak. With **All** selected, the totals cover all recorded usage and the chart plots the most recent 90 days.

The provider filter above the report controls the work cards and running count. Cache and output on the overview cover all accounts and all recorded time. In the report, **Cost** shows the priced daily subtotal in USD. **Partial** flags incomplete coverage and **Unpriced** means the recorded tokens lack a usable price. **Tokens** shows the selected range total. On the all-time chart, dates keep their calendar spacing even across gaps in the ledger. Hovering a single recorded day reveals the value for that date.

If a refresh fails, both views keep the last successful report and mark it out of date. A replacement connection for the same environment owns new reports. Late replies from the previous connection cannot update them. Settings also listens for live totals. Atrium uses the shared five-second refresh while visible.

Time generating measures provider activity. It cannot measure how long a person spent typing a prompt. Each sent message counts separately, including multiple messages in one chat. The collection switch stays in Settings.

## Claude plan quotas

Settings → Agents and a chat’s session rail/context popover read allowances through the configured instance’s installed Claude CLI, using its existing selected login and one control-only get_usage request. Only visible surfaces refresh, sharing one 60-second per-instance cache. Cold login selection has its own nine-second envelope; the quota child retains a separate four-second budget. Cafe reads no credentials or private OAuth endpoints, sends no prompt or automatic /usage command, and starts no background allowance scheduler.

The bounded report preserves reported rows and unknown versus empty levels. The compact view shows remaining percentages and viewer-local reset times; a selected Fable model uses its reported scoped weekly allowance. Old observations and passed resets remain labelled stale, never refilled or retimestamped. Reported enabled extra usage appears as a percentage below the bars. Context tokens and recorded API-equivalent costs remain separate.

If native collection is unavailable, an exact current primary session can supply a structured report already received from a user-requested /usage. Anonymous sparse rate-limit events cannot fill missing rows. Configuration, account selection, runtime, workspace and environment changes fence the old scope; queryless chats accept native account reports only. Reports are volatile, not restored from transcripts. This binding is not proof of the provider’s authenticated principal or upstream freshness. Unsupported providers, network failures or missing native quota data can still produce an unavailable level. Content-free debug categories distinguish source selection from native startup/response failures without disclosing account data.

See the [quota report decision](decisions/claude-account-quota-report.md) and [cold-selection successor](decisions/claude-quota-cold-selection.md).

## OpenCode tokens, cost and context

OpenCode records the primary chat's completed model steps, including tool-call
rounds and compaction steps, in the same daily and model usage ledger. Input
includes native cache reads/writes; output includes native reasoning tokens.
OpenCode reports those as separate buckets, so Cafe combines them once and
retains the cache/reasoning breakdown. Repeated native parts and replay after a
backend restart settle through the same opaque step checkpoint rather than
adding the usage again. The bounded in-memory join retains at most 1,024 message
model identities, 256 unmatched numeric steps and 2,048 recent step receipts;
old receipt eviction does not remove durable deduplication. Only observed root
steps are recorded; child sessions and unobserved historical work are not
reconstructed. Unsupported or missing model labels retain their numeric usage
in the existing “Model not reported” category. Metadata helpers also record the completed steps returned by
their prompt response, even when the text fails structured-output validation.

The installed OpenCode 1.18.3 compatibility API exposes a USD cost estimate on
each `step-finish`. Cafe uses that estimate, rounded once per step to integer
micro-USD, instead of applying another provider's bundled rates. This can
preserve OpenCode's configured model/cache/context-tier pricing. It remains an
OpenCode-reported estimate, not an invoice: OpenCode can return zero for free or
subscription models and when its pricing metadata is missing. A zero estimate
is retained as reported; missing, negative or nonfinite costs leave those
tokens unpriced. The assistant's separate cumulative cost is never added too.

The chat context meter uses the latest nonempty assistant call's input, cache,
output and reasoning sum, matching OpenCode's own context presentation. It is a
last-reported occupancy snapshot, not accumulated processed volume or a live
token estimate. A later call or compaction may reduce it. One optional,
session-scoped provider inventory request supplies the actual serving model's
context ceiling. Missing/unavailable limits retain the count without inventing
a percentage; context updates never bill tokens again. Existing chats acquire
these observations with their next native usage reports, without scanning their
saved transcripts or restarting a running provider.

Source semantics were checked against the pinned upstream
[usage normalization and cost calculation](https://github.com/anomalyco/opencode/blob/127bdb30784d508cc556c71a0f32b508a3061517/packages/opencode/src/session/session.ts#L338-L406),
[completed-step publication](https://github.com/anomalyco/opencode/blob/127bdb30784d508cc556c71a0f32b508a3061517/packages/opencode/src/session/processor.ts#L435-L456)
and [context calculation](https://github.com/anomalyco/opencode/blob/127bdb30784d508cc556c71a0f32b508a3061517/packages/app/src/components/session/session-context-metrics.ts#L28-L59).

## Resuming a Grok chat

Grok carries previous token totals into a resumed chat. Cafe subtracts the
saved input, output, cache read, cache write and reasoning counts before
crediting new work to the current model. The context meter still shows the
last call. If the saved counts are missing or invalid, Cafe uses the first
cumulative report as a starting point. This can omit work before that report.
Previously saved usage stays unchanged.

## Calendar and data boundaries

A finite period includes the server's current local day and the preceding N−1 calendar days. It is anchored to `today.day` in the detailed usage response, not the browser's timezone. Quiet days count toward the range and appear as zero activity. All includes all recorded history, including authoritative lifetime counters whose older daily or model detail may be unavailable.

`apps/web/src/components/stats/usageRange.ts` derives the selected view from the existing decoded usage response. It independently sums generating time, chats, input/output and cache/reasoning counters, then aggregates only model observations within the same daily bounds. Cache reads and writes are subsets of input; reasoning is a subset of output and is never added again to processed tokens. Range changes reset period-specific numeric animations and generation-time floors so values from a larger period cannot briefly masquerade as a smaller period's usage. Activity instead uses the unfiltered response and All calendar bounds. Its current-day time floor, colors and scroll position survive range changes; the daily floor resets only when the detailed response advances the server calendar day.

The existing shared detail resource single-flights one refresh every five seconds while visible consumers exist, and refreshes after transport reconnection. Counted dashboard figures derive from the same detailed response, including its provider/model observations. Between detailed reads in Settings, the aggregate stream supplies current generation status and the server's measured change to today's time. The headline duration and Activity update with those observations. A delayed stream leaves the last reported duration on screen until a newer server observation arrives. Atrium reuses its five-second detail subscription for the entire report. Both surfaces keep usable data through a failed refresh and explain a failed initial read. Date-range presentation adds no polling loop, provider calls, credentials or persistent renderer cache; prospective model timing uses the additive storage and detailed-response dimension described below.

Live numeric changes in the detailed cost view use the same eased ticker as the
headline counts: model cost, exact/compact token counts, recorded generation
duration, reasoning tokens, cache savings and quality/input percentages. All
counters share one animation-frame scheduler and one reduced-motion listener;
there is no per-row timer, added polling or model-time extrapolation. Easing uses
actual elapsed frame time, so delayed frames or a background pause catch up to
the reported target instead of leaving the counter behind. Reduced
motion shows each new value directly. A selected-period change still remounts the
period-specific counters, rather than animating unrelated date ranges into each
other. Unknown, unpriced and “Not recorded” values remain explicit text states.

## Time spent generating per model

The shared Settings/Atrium model table includes time spent generating alongside estimated cost and tokens. It measures recorded interactive active-turn elapsed time from observed start through completion, abortion or session exit, using the same definition as the headline timer. Tool execution and approval waits are included. Concurrent chats contribute independently: two chats active for ten minutes record twenty minutes of combined work, not ten minutes of unique elapsed screen time. This is not pure model inference time, latency per token or an API billing duration.

Migration 79 adds `usage_stats_model_generating_time_days` and stable tracking-start metadata. No existing aggregate or token history is rewritten. The optional `modelGeneratingTime` object on `UsageStatsGetResult` carries the persistent start, provider/model totals and local-day rows; older saved servers can omit it. The service hydrates the numeric ledger once and includes unflushed/current intervals in detailed reads from memory. Reads do not commit or re-add time, and the high-rate aggregate stream does not acquire a model-cardinality payload. No extra provider calls or inference tokens are needed.

The timer settles an elapsed interval before its attribution changes, so a model reroute does not recolor earlier work. Collection toggles settle under the previous enabled value and advance cursors through disabled intervals without counting them. Aggregate, model-time and token deltas flush in the same SQLite transaction; failed batches retain all three for retry. Admitted flushes settle before honoring cancellation, avoiding replay if a transaction committed just before the waiter stopped. Invalid tracking metadata or unsafe summed durations suppress only the optional timing detail rather than guessing a partial value. Only canonical driver and bounded model labels are stored, never account ids, native session/request ids, prompts, output or credentials. With healthy storage, a clean shutdown waits for the admitted flush and performs the final flush; a hard stop or persistently failing storage can lose unflushed intervals and does not reconstruct missing observed work after restart.

Time follows the same 7/30/90/All calendar bounds, independently of token observations. A model can have measured time without reported tokens, for example an in-flight or aborted turn; those rows remain available in the table without inflating token totals or cost quality. Model rows refresh with the existing atomic detail response rather than extrapolating a model share from the headline timer or adding per-row animation loops.

“Not recorded” means no measured duration is available for that model in the selected period, not zero work. This includes older history, older servers and token-only metadata helpers/subagent observations whose interactive durations were not collected. The table identifies when tracking began; even All covers only recorded time since that point. Historical turn projections or token shares cannot truthfully recover discarded model timings, so no retrospective backfill is performed. See the [model-time decision](decisions/model-generation-time.md) for storage, coverage and compatibility rationale.

## Metadata helper settings

Automatic chat titles and temporary worktree branch names share the text-generation
selection in **Settings → Source Control → Generated Text**. When both labels are
needed for the first message, Cafe requests them together in one inference. The
Codex helper default is **GPT-6.1 Sol, Medium reasoning effort**; Reset restores
that selection, while explicit saved models and effort choices remain unchanged.
An existing Codex helper selection without an effort uses Medium. Other providers
retain their existing helper defaults. The helper setting does not change an
interactive chat's model, provider-managed compaction or agent progress summaries.
Service tier remains independently configurable, including the legacy Fast
choice. Omission still follows the provider's native service-tier configuration;
Cafe does not automatically activate an advertised paid tier.

## Persistent mode and cache usage

Codex offers **Persistent** when the selected account's model list includes it.
**Persistent (saved)** means the chat has a saved Astra 6.3 selection and Cafe
is still waiting for confirmation of the available efforts. Choose a different
effort to change the request. Switching models does not opt the next model
into Persistent. [Persistent work](https://learn.chatgpt.com/docs/long-running-work)
can involve many requests. Time spent resting between checks adds no model tokens.

Cafe counts Codex cache writes from cumulative reports. A single request's
write count can appear on the context meter while the total is missing.
The next cumulative report covers that interval. Estimated full windows
do not reset the totals. Changing provider starts a separate counter baseline.
These rules apply to new observations and leave previously saved usage intact.

The [Astra 6.3 standard estimate](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
uses $8 per million fresh input tokens, $0.40 for reads, $10 for 30-minute
writes and $40 for output. Persistent alone does not establish the request's
context length, cache lifetime or speed tier.

For Claude messages with several server-side tool iterations, the last
valid message iteration at the end of the report determines current context
occupancy. Processing totals still include all iterations. When Claude reports
only part of a cache lifetime breakdown, confirmed writes keep their reported
duration. The remaining writes keep the estimate for unknown duration.

## Estimates and missing history

Codex subagent tokens are recorded prospectively from independently owned child
counters, in addition to the existing root usage. The first child observation in
each native runtime is a subtract-only baseline: preexisting, resumed or inherited
history is not billed again. Subsequent validated increments count once through
the durable accounting ledger, even if the backend replays notifications. The
first response, unavailable ancestry/counters, ambiguous resets or model-switch
intervals may therefore be missing. This is explicitly partial coverage, not a
complete native billing total or a reconstruction of earlier child work.

Only the child's reported model is used; a missing model remains unpriced rather
than borrowing the parent's selection. Child tokens do not change the main chat's
context-window meter and do not fabricate per-model generating time. New accounting
adopts through the normal rebuilt native runtime lifecycle; no live session is
restarted by opening Usage. See the [child accounting decision](decisions/codex-child-usage-accounting.md).

The cost table's tokens are **processed tokens**: recorded input plus output.
Input already includes cache reads/writes, and output already includes reasoning;
neither subset is added again. The headline Tokens generated counts only recorded
output, so a model's share of it need not match its processed-token or
estimated-cost share. Settings no longer shows a separate output-by-model
breakdown; the cost table and headline cover the same data without repeating it.

Models with recorded input but zero recorded output stay in the cost table with
their processed volume and contribute zero to output totals. This does not mean
the model generated nothing: Claude can publish a known input/cache lower bound
before validated terminal model totals become available. Missing/inconclusive
results or an unavailable resumed cumulative baseline can retain that input-only
observation. Cafe does not guess missing output, reconstruct it from cost/input
shares, retry inference, or rewrite historical usage to make the tables match. A
later detailed response with confirmed output replaces the input-only row
normally. Aggregate usage rows cannot identify which of these causes affected one
historical observation; diagnosing a missing terminal event requires separate
evidence.

Usage recorded without any provider/model attribution, such as pre-attribution
history, appears in the cost table as one **Unattributed usage** row: counted,
labelled Unpriced, and explained in an info tooltip. It is never assigned to a
guessed model.

Settings Activity adapts to the available card width: square cells grow within a
readable cap, shorter calendars are centered, and the color legend stays aligned
with the calendar rather than the card's far edge. Very short calendars remain
compact instead of stretching a handful of days into huge squares. Long or
overflowing calendars keep compact cells and horizontal scrolling. The default
heatmap layout remains compact for other consumers; this is presentation only,
with no fabricated history, added polling or changed collection/accounting.

Long activity histories retain their complete scrollable extent while rendering only visible week columns plus a small overscan. This bounds page content even for an unusually old calendar, without imposing a historical date cutoff or hiding older records.

Money is an API-equivalent USD estimate using the shared pricing table or explicit user overrides, not a subscription invoice. Long-context and speed-tier adjustments cannot be reconstructed from aggregate counters and remain excluded. Unknown model rates and missing model attribution remain unpriced; the priced/unpriced percentages include the recorded unattributed gap. The cost table shows unattributed usage as its own unpriced row.

Gemini estimates price fresh input, cache reads and output (including thinking) separately.
Third-party models served by Antigravity keep their token counts and remain
unpriced unless a provider receipt or user rate supplies the price.
Cafe uses the recorded local usage day for the December 1, 2026 rate change for Gemini 4
Carbon and Argon and the January 1, 2027 change for Gemini 3.8 Flash. Older usage without
a recorded day stays unpriced for those models unless a user override supplies a rate.
Neon and Hydrogen have a single published rate each. The token ledger excludes
cache storage time and separately billed tools. These estimates can compare the
usage recorded by two installations. Measuring each person's share of a subscription
quota requires additional information from the provider. [Google's standard API rates](https://aistudio.google.com/docs/pricing).

Known historical Daybreak aliases and GPT-5.6 Cyber have specific standard-rate
entries rather than the generic GPT fallback. Their currently documented alias
mappings are pricing inputs only, not model availability or routing authority;
deprecated aliases stay out of picker fallbacks. User-entered rates remain
authoritative, and a rate for an underlying model is not automatically an
override for a differently named alias. The shorter documented cache-write
baseline is used; aggregate usage cannot identify 12-hour writes or recover
the price charged for a historical request. See the
[coordinated provider audit](provider-updates-2026-10-22.md#model-pricing-recheck).

Each surface labels the currency once (for example "Cost (USD)") and keeps the `$` on individual figures. Token totals show the full comma-separated count on top and a smaller `K`/`M`/`B` abbreviation below. Both lines use the same animated value; the abbreviation is hidden only from screen readers to avoid repeating the total. Provider totals and the range total use the same shared ticker as composition and model figures. The long-context/speed-tier exclusion sits in an info tooltip beside the estimate, while "Estimates from recorded usage; may be incomplete." stays visible.

“Model not reported” means the provider is known but the effective serving model is absent from the recorded observation. One-shot Codex `exec --json` helpers report terminal token counts without authoritative model attribution; requested model settings and generic reroute text cannot reliably assign aggregate usage. Older ordinary records can also lack a model. The cost table explains this category on hover. Its tokens stay counted and unpriced by default, unless the user explicitly supplies a custom rate for that category; the UI never hides them or relabels historical usage with a guessed model. The [pinned Codex exec event definitions](https://github.com/openai/codex/blob/ff6aec96948b70d94983af2641a6b67c94faeff5/codex-rs/exec/src/exec_events.rs#L36-L68) and [terminal/reroute mapping](https://github.com/openai/codex/blob/ff6aec96948b70d94983af2641a6b67c94faeff5/codex-rs/exec/src/event_processor_with_jsonl_output.rs#L473-L514) document this attribution limitation.

Older servers may omit daily model attribution. Finite ranges still show their recorded aggregate counters, but cannot assign costs by borrowing lifetime model shares. Similarly, old history may contain output without input/cache/reasoning measurements. Missing dimensions are not fabricated or backfilled. All's lifetime total can exceed the daily graph when historical daily detail is unavailable; the graph remains a daily-ledger view rather than inventing dates or rates for that difference. Interrupted requests may not report complete usage, so cost-quality percentages cover recorded counters only.

## Verification and replay

Use the repository-pinned Node and Corepack Yarn versions, existing lockfile and synthetic fixtures. No authenticated provider is needed:

```sh
corepack yarn workspace @cafecode/web test src/components/stats/usageRange.test.ts
corepack yarn workspace @cafecode/web test src/components/settings/usageStatsPresentation.test.ts
corepack yarn workspace @cafecode/contracts test src/usageStats.test.ts
corepack yarn workspace @cafeai/cafe-code test src/persistence/Migrations/079_UsageStatsModelGeneratingTime.test.ts src/persistence/Layers/UsageStats.test.ts src/usageStats/Layers/UsageStatsService.test.ts
corepack yarn workspace @cafeai/cafe-code test src/textGeneration/auxiliaryUsage.test.ts
corepack yarn workspace @cafecode/web test:browser src/components/settings/UsageStatsPanel.browser.tsx src/components/stats/ActivityHeatmap.browser.tsx
corepack yarn fmt
corepack yarn lint
corepack yarn typecheck
corepack yarn test
corepack yarn build:desktop --force
```

The focused checks exercise inclusive date boundaries, sparse calendars, absent attribution, historical lifetime gaps, range-wide statistics changes with independent full-history Activity, multi-year scroll persistence, missing-model explanations and responsive layouts. Model-time checks cover additive old-server decoding, migration without historical fabrication, stable metadata, atomic storage, live/flush/restart behavior, model transitions, collection toggles, concurrent turns, day boundaries, missing measurements and time-only table rows. Run the forced desktop build after the tests as the final software verification step. Public usage diagnostics retain numeric/account-aggregated metadata only; this feature does not introduce prompt, output or account-identity logging.
