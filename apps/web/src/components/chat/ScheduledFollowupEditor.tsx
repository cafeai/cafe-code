import { useUiLocale, useUiPresentation } from "~/i18n";
import { containsCafeSecrets } from "@cafecode/shared/cafeSecrets";
import { uiLabelList } from "@cafecode/shared/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import {
  ScheduledFollowupDraft,
  ScheduledFollowupRecurrence,
  SCHEDULED_FOLLOWUP_MAX_NAME_CHARS,
  SCHEDULED_FOLLOWUP_MAX_PROMPT_CHARS,
  SCHEDULED_FOLLOWUP_MAX_RUNS,
  SCHEDULED_FOLLOWUP_MIN_INTERVAL_MINUTES,
  type ModelSelection,
  type ScheduledFollowupDeliveryMode,
  type ScheduledFollowupRecord,
} from "@cafecode/contracts";
import { nextScheduleOccurrences } from "@cafecode/shared/scheduledFollowups";
import * as Schema from "effect/Schema";
import { ArrowLeftIcon, ArrowRightIcon, ChevronRightIcon, Clock3Icon } from "lucide-react";
import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "../ui/button";
import { InfoTip } from "../ui/info-tip";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import type { ScheduledFollowupsContext } from "./ScheduledFollowups";
import {
  browserScheduleTimeZone,
  formatScheduleTime,
  parseScheduleNumbers,
  parseScheduleZonedInput,
  scheduleAccountLabel,
  scheduleModelLabel,
  scheduleTimeZoneOptions,
  scheduleZonedInput,
} from "./schedulePresentation";

type RepeatPreset = "once" | "interval" | "daily" | "weekdays" | "weekly" | "custom";
const decodeDraft = Schema.decodeUnknownSync(ScheduledFollowupDraft);
const decodeRecurrence = Schema.decodeUnknownSync(ScheduledFollowupRecurrence);
const WEEKDAYS = uiLabelList([
  () => uiText("Sunday"),
  () => uiText("Monday"),
  () => uiText("Tuesday"),
  () => uiText("Wednesday"),
  () => uiText("Thursday"),
  () => uiText("Friday"),
  () => uiText("Saturday"),
] as const);
const REPEAT_OPTIONS: ReadonlyArray<{ value: RepeatPreset; label: string }> = [
  {
    value: "once",
    get label() {
      return uiText("Once");
    },
  },
  {
    value: "interval",
    get label() {
      return uiText("Interval");
    },
  },
  {
    value: "daily",
    get label() {
      return uiText("Daily");
    },
  },
  {
    value: "weekdays",
    get label() {
      return uiText("Weekdays");
    },
  },
  {
    value: "weekly",
    get label() {
      return uiText("Weekly");
    },
  },
  {
    value: "custom",
    get label() {
      return uiText("Custom calendar");
    },
  },
];
const NOTIFICATION_OPTIONS: ReadonlyArray<{
  value: ScheduledFollowupDraft["notificationPolicy"];
  label: string;
}> = [
  {
    value: "changes-and-errors",
    get label() {
      return uiText("Changes and errors");
    },
  },
  {
    value: "all-runs",
    get label() {
      return uiText("Every run");
    },
  },
  {
    value: "errors-only",
    get label() {
      return uiText("Errors only");
    },
  },
];

/** A labelled dropdown for the editor's fixed choices. The trigger takes the
 * Field's id so its visible label stays the accessible name. */
function EditorSelect<Value extends string>(props: {
  id: string;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string; disabled?: boolean }>;
  onChange: (value: Value) => void;
}) {
  const selected = props.options.find((option) => option.value === props.value);
  return (
    <Select
      value={props.value}
      onValueChange={(next) => {
        const match = props.options.find((option) => option.value === next);
        if (match && !match.disabled) props.onChange(match.value);
      }}
    >
      <SelectTrigger
        id={props.id}
        size="sm"
        className="w-full min-w-0 ps-3 pe-9 [&_[data-slot=select-icon]]:pointer-events-none [&_[data-slot=select-icon]]:absolute [&_[data-slot=select-icon]]:end-2.5 [&_[data-slot=select-icon]]:top-1/2 [&_[data-slot=select-icon]]:-translate-y-1/2 [&_[data-slot=select-icon]_svg]:size-4"
      >
        <SelectValue>{selected?.label ?? props.value}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem
            hideIndicator
            key={option.value}
            value={option.value}
            disabled={option.disabled ?? false}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** The situation picker is a local walkthrough. Changing it never changes the
 * schedule or reads provider state. The radio group is the only saved choice. */
function DeliveryChoices({
  mode,
  onChange,
  override,
  supported,
}: {
  mode: ScheduledFollowupDeliveryMode;
  onChange: (mode: ScheduledFollowupDeliveryMode) => void;
  override: boolean;
  supported: boolean;
}) {
  const locale = useUiLocale();
  const group = useId();
  const previewId = useId();
  const [situation, setSituation] = useState<
    "working" | "idle" | "input" | "compact" | "unavailable"
  >("working");
  const steering = mode === "steer-if-active";
  const choices = [
    {
      value: "idle-only",
      title: uiText("Wait for idle", undefined, undefined, locale),
      description: uiText(
        "Start a new turn after the current one ends.",
        undefined,
        undefined,
        locale,
      ),
    },
    {
      value: "steer-if-active",
      title: uiText("Steer active turn", undefined, undefined, locale),
      description: uiText(
        "Send instructions into the current turn while it works.",
        undefined,
        undefined,
        locale,
      ),
    },
  ] as const;
  const situations = [
    {
      value: "working",
      label: uiText("Working", undefined, undefined, locale),
      result: steering
        ? uiText("Send one steer to this turn", undefined, undefined, locale)
        : uiText("Wait, then start a new turn", undefined, undefined, locale),
    },
    {
      value: "idle",
      label: uiText("Idle", undefined, undefined, locale),
      result: uiText("Start a new turn", undefined, undefined, locale),
    },
    {
      value: "input",
      label: uiText("Awaiting input", undefined, undefined, locale),
      result: uiText("Wait for your response", undefined, undefined, locale),
    },
    {
      value: "compact",
      label: uiText("Compacting", undefined, undefined, locale),
      result: uiText("Wait, then check again", undefined, undefined, locale),
    },
    {
      value: "unavailable",
      label: uiText("Steering unavailable", undefined, undefined, locale),
      result: uiText("Wait until idle", undefined, undefined, locale),
    },
  ] as const;
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-1.5 text-xs font-medium">
        {uiText("When a turn is active", undefined, undefined, locale)}
      </legend>
      <div className="grid gap-1.5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
        {choices.map((choice) => (
          <label
            key={choice.value}
            className="flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border border-border-subtle p-2.5 transition-colors hover:bg-muted/60 has-checked:border-primary/60 has-checked:bg-primary/5 has-focus-visible:ring-2 has-focus-visible:ring-ring"
          >
            <input
              type="radio"
              className="mt-0.5 size-3.5 shrink-0 accent-primary"
              name={group}
              value={choice.value}
              checked={mode === choice.value}
              onChange={() => onChange(choice.value)}
            />
            <span className="min-w-0">
              <span className="block text-xs font-medium">{choice.title}</span>
              <span className="mt-0.5 block text-2xs leading-relaxed text-muted-foreground">
                {choice.description}
              </span>
            </span>
          </label>
        ))}
      </div>
      <div className="rounded-lg bg-muted/50 p-2.5 text-2xs">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={previewId} className="text-muted-foreground">
            {uiText("If due while", undefined, undefined, locale)}
          </label>
          <div className="min-w-0 flex-[1_1_8rem]">
            <EditorSelect
              id={previewId}
              value={situation}
              options={situations}
              onChange={setSituation}
            />
          </div>
        </div>
        <output
          htmlFor={previewId}
          className="mt-2 flex items-center gap-1.5 font-medium text-primary"
        >
          <ArrowRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {situations.find((option) => option.value === situation)?.result}
        </output>
      </div>
      {steering ? (
        <p className="text-2xs leading-relaxed text-muted-foreground">
          {!supported
            ? uiText(
                "This provider hasn’t confirmed steering support. Follow-ups wait for idle until it does.",
                undefined,
                undefined,
                locale,
              )
            : override
              ? uiText(
                  "If the running model or its settings differ, the follow-up waits for idle.",
                  undefined,
                  undefined,
                  locale,
                )
              : uiText(
                  "Steers use the running turn’s settings. If steering is unavailable, the follow-up waits for idle.",
                  undefined,
                  undefined,
                  locale,
                )}
        </p>
      ) : null}
    </fieldset>
  );
}

function recurrencePreset(recurrence: ScheduledFollowupRecurrence | undefined): RepeatPreset {
  if (!recurrence || recurrence.kind === "interval") return "interval";
  if (recurrence.kind === "once") return "once";
  if (recurrence.months || recurrence.monthDays) return "custom";
  if (!recurrence.weekdays) return "daily";
  if (recurrence.weekdays.length === 1) return "weekly";
  return recurrence.weekdays.toSorted().join(",") === "1,2,3,4,5" ? "weekdays" : "custom";
}

function Field(props: { label: string; children: (id: string) => ReactNode; help?: string }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium">
        {props.label}
      </label>
      {props.children(id)}
      {props.help ? <p className="text-2xs text-muted-foreground">{props.help}</p> : null}
    </div>
  );
}

/** All controls edit a local draft. Polling cannot overwrite in-progress input,
 * and a save carries the revision that was actually reviewed by this user. */
export function ScheduledFollowupEditor(props: {
  context: ScheduledFollowupsContext;
  record: ScheduledFollowupRecord | null;
  saving: boolean;
  canSchedule: boolean;
  error: string | null;
  onSave: (draft: ScheduledFollowupDraft) => void;
  onCancel: () => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const { context, record } = props;
  const [openedAt] = useState(() => new Date().toISOString());
  const [name, setName] = useState(record?.name ?? "");
  const [prompt, setPrompt] = useState(record?.prompt ?? "");
  const [deliveryMode, setDeliveryMode] = useState<ScheduledFollowupDeliveryMode>(
    record?.deliveryMode ?? "idle-only",
  );
  const recurrence = record?.recurrence;
  const [repeat, setRepeat] = useState<RepeatPreset>(() => recurrencePreset(recurrence));
  const [timeZone, setTimeZone] = useState(recurrence?.timeZone ?? browserScheduleTimeZone());
  const localTimeZone = browserScheduleTimeZone();
  const timeZoneOptions = useMemo(
    () => scheduleTimeZoneOptions(timeZone, localTimeZone),
    [timeZone, localTimeZone],
  );
  const [minutes, setMinutes] = useState(
    String(recurrence?.kind === "interval" ? recurrence.everyMinutes : 5),
  );
  const [at, setAt] = useState(() =>
    scheduleZonedInput(
      recurrence?.kind === "once"
        ? recurrence.at
        : new Date(Date.parse(openedAt) + 3_600_000).toISOString(),
      timeZone,
    ),
  );
  const [time, setTime] = useState(
    recurrence?.kind === "calendar"
      ? `${String(recurrence.hour).padStart(2, "0")}:${String(recurrence.minute).padStart(2, "0")}`
      : "09:00",
  );
  const [weekday, setWeekday] = useState(
    String(recurrence?.kind === "calendar" ? (recurrence.weekdays?.[0] ?? 1) : 1),
  );
  const [weekdays, setWeekdays] = useState(
    recurrence?.kind === "calendar" ? (recurrence.weekdays?.join(",") ?? "") : "",
  );
  const [monthDays, setMonthDays] = useState(
    recurrence?.kind === "calendar" ? (recurrence.monthDays?.join(",") ?? "") : "",
  );
  const [months, setMonths] = useState(
    recurrence?.kind === "calendar" ? (recurrence.months?.join(",") ?? "") : "",
  );
  const [override, setOverride] = useState(
    record?.modelSelection !== null && record?.modelSelection !== undefined,
  );
  const [selection, setSelection] = useState<ModelSelection>(
    record?.modelSelection ?? context.modelSelection,
  );
  const [notificationPolicy, setNotificationPolicy] = useState<
    ScheduledFollowupDraft["notificationPolicy"]
  >(record?.notificationPolicy ?? "changes-and-errors");
  const [endAt, setEndAt] = useState(() => scheduleZonedInput(record?.endAt ?? null, timeZone));
  const [endAtReviewed, setEndAtReviewed] = useState(false);
  const [maxRuns, setMaxRuns] = useState(record?.maxRuns?.toString() ?? "");
  const [allowAutoFinish, setAllowAutoFinish] = useState(record?.allowAutoFinish ?? false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const originalEndAt = record?.endAt ?? null;
  // An existing UTC limit can be valid while its civil year is outside the
  // native four-digit input range (or its saved zone is unavailable). An empty
  // control in that case is not human intent to remove a paid-execution limit.
  // Require an explicit replacement/clear instead of silently saving null.
  const endAtNeedsReview =
    originalEndAt !== null &&
    !endAtReviewed &&
    scheduleZonedInput(originalEndAt, recurrence?.timeZone ?? timeZone) === "";

  const calendar = useMemo(() => {
    if (endAtNeedsReview) {
      return {
        value: null,
        occurrences: [],
        error: uiText(
          "Review the saved end date in Model and run settings: enter a new date or explicitly clear it.",
          undefined,
          undefined,
          uiLocale,
        ),
      };
    }
    try {
      let value: ScheduledFollowupRecurrence;
      if (repeat === "once") {
        // Native minute-resolution controls must not silently truncate an
        // existing second/millisecond instant when only instructions change.
        const parsed =
          recurrence?.kind === "once" &&
          timeZone === recurrence.timeZone &&
          at === scheduleZonedInput(recurrence.at, recurrence.timeZone)
            ? recurrence.at
            : parseScheduleZonedInput(at, timeZone);
        if (!parsed) throw new Error("Choose a valid date and time in the selected timezone.");
        value = { kind: "once", at: parsed, timeZone };
      } else if (repeat === "interval") {
        value = {
          kind: "interval",
          everyMinutes: Number(minutes),
          timeZone,
          anchorAt: recurrence?.kind === "interval" ? recurrence.anchorAt : openedAt,
        };
      } else {
        if (!/^\d{2}:\d{2}$/.test(time)) throw new Error("Choose a valid time.");
        const [hour, minute] = time.split(":").map(Number);
        const selectedWeekdays =
          repeat === "weekdays"
            ? [1, 2, 3, 4, 5]
            : repeat === "weekly"
              ? [Number(weekday)]
              : repeat === "custom"
                ? parseScheduleNumbers(weekdays, 0, 6)
                : undefined;
        const selectedDays =
          repeat === "custom" ? parseScheduleNumbers(monthDays, 1, 31) : undefined;
        const selectedMonths =
          repeat === "custom" ? parseScheduleNumbers(months, 1, 12) : undefined;
        value = {
          kind: "calendar",
          hour: hour!,
          minute: minute!,
          timeZone,
          ...(selectedWeekdays ? { weekdays: selectedWeekdays } : {}),
          ...(selectedDays ? { monthDays: selectedDays } : {}),
          ...(selectedMonths ? { months: selectedMonths } : {}),
        };
      }
      const validated = decodeRecurrence(value);
      const end = endAt
        ? originalEndAt &&
          timeZone === recurrence?.timeZone &&
          endAt === scheduleZonedInput(originalEndAt, recurrence.timeZone)
          ? originalEndAt
          : parseScheduleZonedInput(endAt, timeZone)
        : null;
      if (endAt && !end) throw new Error("Choose a valid end date.");
      const occurrences = nextScheduleOccurrences(validated, new Date(), 3, end);
      return {
        value: validated,
        occurrences,
        error: occurrences.length
          ? null
          : uiText(
              "There are no future runs. Check the date and calendar settings.",
              undefined,
              undefined,
              uiLocale,
            ),
      };
    } catch {
      return {
        value: null,
        occurrences: [],
        error: uiText(
          "Check the time, timezone, and recurrence fields. Intervals must be at least 5 minutes.",
          undefined,
          undefined,
          uiLocale,
        ),
      };
    }
  }, [
    repeat,
    at,
    timeZone,
    minutes,
    recurrence,
    openedAt,
    time,
    weekday,
    weekdays,
    monthDays,
    months,
    endAt,
    originalEndAt,
    endAtNeedsReview,
    uiLocale,
  ]);

  const model = context.provider?.models.find((entry) => entry.slug === selection.model);
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const setOption = (id: string, value: string | boolean) =>
    setSelection((prior) => ({
      ...prior,
      options: [...(prior.options ?? []).filter((option) => option.id !== id), { id, value }],
    }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (props.saving || !props.canSchedule) return;
    // The server refuses this too; checking here keeps the value off the wire.
    if (containsCafeSecrets(name) || containsCafeSecrets(prompt)) {
      setValidationError(
        uiText(
          "A schedule cannot store a secret value. Use the reference from this chat's Secrets menu, or escape literal text with a backslash: \\[sec:VALUE].",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    try {
      if (!calendar.value || calendar.error) throw new Error("Invalid calendar");
      const draft = decodeDraft({
        name: name.trim(),
        prompt,
        deliveryMode,
        recurrence: calendar.value,
        modelSelection: override
          ? { ...selection, instanceId: context.modelSelection.instanceId }
          : null,
        notificationPolicy,
        endAt: endAt
          ? originalEndAt &&
            timeZone === recurrence?.timeZone &&
            endAt === scheduleZonedInput(originalEndAt, recurrence.timeZone)
            ? originalEndAt
            : parseScheduleZonedInput(endAt, timeZone)
          : null,
        maxRuns: maxRuns.trim() ? Number(maxRuns) : null,
        allowAutoFinish,
      });
      setValidationError(null);
      props.onSave(draft);
    } catch {
      setValidationError(
        uiText(
          "Enter a name, instructions, valid schedule, and valid run limits before saving.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
    }
  };

  return (
    <form
      onSubmit={submit}
      aria-label={uiText("Scheduled follow-up editor", undefined, undefined, uiLocale)}
      className="min-w-0 space-y-3"
      onKeyDown={(event) => {
        // React bubbles portalled dropdown keystrokes through this form; Escape
        // inside an open Select closes only that dropdown, not the editor.
        if (
          event.target instanceof Element &&
          event.target.closest('[data-slot="select-popup"]') !== null
        ) {
          return;
        }
        if (event.key === "Escape" && !props.saving) {
          event.preventDefault();
          event.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={props.onCancel}
          disabled={props.saving}
          aria-label={uiText("Back to schedules", undefined, undefined, uiLocale)}
        >
          <ArrowLeftIcon />
        </Button>
        <h3 className="text-sm font-medium">
          {record
            ? uiText("Edit follow-up", undefined, undefined, uiLocale)
            : uiText("New follow-up", undefined, undefined, uiLocale)}
        </h3>
      </div>
      <Field label={uiText("Name", undefined, undefined, uiLocale)}>
        {(id) => (
          <Input
            id={id}
            value={name}
            maxLength={SCHEDULED_FOLLOWUP_MAX_NAME_CHARS}
            required
            onChange={(event) => setName(event.target.value)}
            placeholder={uiText("Check build results", undefined, undefined, uiLocale)}
          />
        )}
      </Field>
      <Field
        label={uiText("Instructions", undefined, undefined, uiLocale)}
        help={uiText(
          "Describe what to check, what should change, and when the task is finished.",
          undefined,
          undefined,
          uiLocale,
        )}
      >
        {(id) => (
          <Textarea
            id={id}
            value={prompt}
            maxLength={SCHEDULED_FOLLOWUP_MAX_PROMPT_CHARS}
            required
            onChange={(event) => setPrompt(event.target.value)}
            className="max-h-60 overflow-y-auto"
          />
        )}
      </Field>
      <div className={repeat === "interval" ? "grid grid-cols-2 items-end gap-2" : "min-w-0"}>
        <Field label={uiText("Repeat", undefined, undefined, uiLocale)}>
          {(id) => (
            <EditorSelect
              id={id}
              value={repeat}
              options={uiPresentation.REPEAT_OPTIONS}
              onChange={setRepeat}
            />
          )}
        </Field>
        {repeat === "interval" ? (
          <Field label={uiText("Every (minutes)", undefined, undefined, uiLocale)}>
            {(id) => (
              <Input
                id={id}
                nativeInput
                type="number"
                min={SCHEDULED_FOLLOWUP_MIN_INTERVAL_MINUTES}
                max={525600}
                step={1}
                value={minutes}
                onChange={(event) => setMinutes(event.target.value)}
                required
              />
            )}
          </Field>
        ) : null}
      </div>
      {repeat === "once" ? (
        <Field
          label={uiText("Run at", undefined, undefined, uiLocale)}
          help={uiText(
            "Time in {timeZone}. The preview below uses your local time.",
            { timeZone },
            undefined,
            uiLocale,
          )}
        >
          {(id) => (
            <Input
              id={id}
              nativeInput
              type="datetime-local"
              value={at}
              onChange={(event) => setAt(event.target.value)}
              required
            />
          )}
        </Field>
      ) : repeat !== "interval" ? (
        <Field label={uiText("Time in selected timezone", undefined, undefined, uiLocale)}>
          {(id) => (
            <Input
              id={id}
              nativeInput
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
              required
            />
          )}
        </Field>
      ) : null}
      {repeat === "weekly" ? (
        <Field label={uiText("Day", undefined, undefined, uiLocale)}>
          {(id) => (
            <EditorSelect
              id={id}
              value={weekday}
              options={uiPresentation.WEEKDAYS.map((label, index) => ({
                value: String(index),
                label,
              }))}
              onChange={setWeekday}
            />
          )}
        </Field>
      ) : null}
      <Field
        label={uiText("Timezone", undefined, undefined, uiLocale)}
        help={uiText(
          "Scheduling uses this timezone. Your computer''s local timezone is {timeZone}.",
          {
            timeZone: localTimeZone,
          },
          undefined,
          uiLocale,
        )}
      >
        {(id) => (
          <EditorSelect
            id={id}
            value={timeZone}
            options={[
              ...(!timeZoneOptions.includes(timeZone)
                ? [
                    {
                      value: timeZone,
                      label: uiText("Unavailable timezone", undefined, undefined, uiLocale),
                      disabled: true,
                    },
                  ]
                : []),
              ...timeZoneOptions.map((zone) => ({
                value: zone,
                label:
                  zone === localTimeZone
                    ? uiText(
                        "{value0} (computer local time)",
                        { value0: zone },
                        undefined,
                        uiLocale,
                      )
                    : zone,
              })),
            ]}
            onChange={setTimeZone}
          />
        )}
      </Field>
      {repeat === "custom" ? (
        <div className="animate-enter-rise space-y-3 rounded-lg border border-border-subtle p-3">
          <Field
            label={uiText("Weekdays (0–6)", undefined, undefined, uiLocale)}
            help={uiText(
              "Sunday is 0. Comma-separated; blank means every day.",
              undefined,
              undefined,
              uiLocale,
            )}
          >
            {(id) => (
              <Input
                id={id}
                value={weekdays}
                onChange={(event) => setWeekdays(event.target.value)}
                placeholder="1,3,5"
              />
            )}
          </Field>
          <Field label={uiText("Days of month (1–31)", undefined, undefined, uiLocale)}>
            {(id) => (
              <Input
                id={id}
                value={monthDays}
                onChange={(event) => setMonthDays(event.target.value)}
                placeholder={uiText("Any day", undefined, undefined, uiLocale)}
              />
            )}
          </Field>
          <Field
            label={uiText("Months (1–12)", undefined, undefined, uiLocale)}
            help={uiText(
              "Selected calendar conditions must all match. Invalid dates are skipped.",
              undefined,
              undefined,
              uiLocale,
            )}
          >
            {(id) => (
              <Input
                id={id}
                value={months}
                onChange={(event) => setMonths(event.target.value)}
                placeholder={uiText("Any month", undefined, undefined, uiLocale)}
              />
            )}
          </Field>
        </div>
      ) : null}
      <div
        className="rounded-lg bg-muted p-3 text-xs"
        aria-label={uiText("Upcoming runs", undefined, undefined, uiLocale)}
      >
        <p className="mb-1 flex items-center gap-1.5 font-medium">
          <Clock3Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
          <UiMessage
            message={"Next runs · local time · <slot1></slot1>"}
            slots={{ slot1: localTimeZone }}
          />
        </p>
        {calendar.error ? (
          <p className="text-muted-foreground">{calendar.error}</p>
        ) : (
          <ol className="space-y-1 text-muted-foreground tabular-nums [&>li:first-child]:font-medium [&>li:first-child]:text-foreground">
            {calendar.occurrences.map((instant) => (
              <li key={instant}>{formatScheduleTime(instant)}</li>
            ))}
          </ol>
        )}
      </div>
      <DeliveryChoices
        mode={deliveryMode}
        onChange={setDeliveryMode}
        override={override}
        supported={context.provider?.runtimeCapabilities?.liveSteer === "supported"}
      />
      <details className="group/run-settings rounded-lg border border-border-subtle p-3">
        <summary className="focus-ring flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-xs font-medium [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--duration-fast) ease-out group-open/run-settings:rotate-90"
          />
          {uiText("Model and run settings", undefined, undefined, uiLocale)}
        </summary>
        <div className="mt-3 min-w-0 animate-enter-rise space-y-3">
          <Field label={uiText("Model settings", undefined, undefined, uiLocale)}>
            {(id) => (
              <EditorSelect
                id={id}
                value={override ? "override" : "inherit"}
                options={[
                  {
                    value: "inherit",
                    label: uiText("Use this chat’s settings", undefined, undefined, uiLocale),
                  },
                  {
                    value: "override",
                    label: uiText("Choose settings for follow-ups", undefined, undefined, uiLocale),
                  },
                ]}
                onChange={(next) => setOverride(next === "override")}
              />
            )}
          </Field>
          {override ? (
            <>
              <Field label={uiText("Model", undefined, undefined, uiLocale)}>
                {(id) => (
                  <EditorSelect
                    id={id}
                    value={selection.model}
                    options={[
                      ...(!context.provider?.models.some((entry) => entry.slug === selection.model)
                        ? [{ value: selection.model, label: selection.model }]
                        : []),
                      ...(context.provider?.models.map((entry) => ({
                        value: entry.slug,
                        label: entry.name,
                      })) ?? []),
                    ]}
                    onChange={(model) =>
                      setSelection({
                        instanceId: context.modelSelection.instanceId,
                        model,
                      })
                    }
                  />
                )}
              </Field>
              {descriptors.map((descriptor) => (
                <Field key={descriptor.id} label={descriptor.label}>
                  {(id) =>
                    descriptor.type === "boolean" ? (
                      <input
                        id={id}
                        type="checkbox"
                        className="accent-primary"
                        checked={
                          (selection.options?.find((item) => item.id === descriptor.id)?.value ??
                            descriptor.currentValue ??
                            false) === true
                        }
                        onChange={(event) => setOption(descriptor.id, event.target.checked)}
                      />
                    ) : (
                      <EditorSelect
                        id={id}
                        value={String(
                          selection.options?.find((item) => item.id === descriptor.id)?.value ??
                            descriptor.currentValue ??
                            descriptor.options.find((item) => item.isDefault)?.id ??
                            "",
                        )}
                        options={[
                          {
                            value: "",
                            label: uiText("Provider default", undefined, undefined, uiLocale),
                            disabled: true,
                          },
                          ...descriptor.options.map((option) => ({
                            value: option.id,
                            label: option.label,
                          })),
                        ]}
                        onChange={(next) => setOption(descriptor.id, next)}
                      />
                    )
                  }
                </Field>
              ))}
            </>
          ) : (
            <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <UiMessage
                message={"Currently <slot1></slot1>"}
                slots={{ slot1: scheduleModelLabel(context.modelSelection) }}
              />
            </p>
          )}
          <Field label={uiText("Notifications", undefined, undefined, uiLocale)}>
            {(id) => (
              <EditorSelect
                id={id}
                value={notificationPolicy}
                options={uiPresentation.NOTIFICATION_OPTIONS}
                onChange={setNotificationPolicy}
              />
            )}
          </Field>
          <Field
            label={uiText("End at", undefined, undefined, uiLocale)}
            help={`Optional. Time in ${timeZone}; leave blank for no end date.`}
          >
            {(id) => (
              <Input
                id={id}
                nativeInput
                type="datetime-local"
                value={endAt}
                onChange={(event) => {
                  setEndAtReviewed(true);
                  setEndAt(event.target.value);
                }}
              />
            )}
          </Field>
          {endAtNeedsReview ? (
            <div className="space-y-2 text-xs">
              <p className="text-muted-foreground">
                <UiMessage
                  message={
                    "The saved end limit cannot be shown in its scheduling timezone. Saved limit:<slot1></slot1><slot3></slot3>"
                  }
                  slots={{ slot1: " ", slot3: formatScheduleTime(originalEndAt!) }}
                />
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setEndAtReviewed(true);
                  setEndAt("");
                }}
              >
                {uiText("Clear saved end date", undefined, undefined, uiLocale)}
              </Button>
            </div>
          ) : null}
          <Field
            label={uiText("Maximum runs", undefined, undefined, uiLocale)}
            help={uiText(
              "Optional. Each started run may use paid tokens.",
              undefined,
              undefined,
              uiLocale,
            )}
          >
            {(id) => (
              <Input
                id={id}
                nativeInput
                type="number"
                min={1}
                max={SCHEDULED_FOLLOWUP_MAX_RUNS}
                step={1}
                value={maxRuns}
                onChange={(event) => setMaxRuns(event.target.value)}
                placeholder={uiText("No limit", undefined, undefined, uiLocale)}
              />
            )}
          </Field>
          <label className="flex items-start gap-2 text-xs">
            <input
              className="mt-0.5 accent-primary"
              type="checkbox"
              checked={allowAutoFinish}
              onChange={(event) => setAllowAutoFinish(event.target.checked)}
            />
            <span>
              {uiText(
                "Allow the agent to finish this schedule when the instructions are satisfied.",
                undefined,
                undefined,
                uiLocale,
              )}
            </span>
          </label>
        </div>
      </details>
      {/* Only a supported account can pay for a new or reviewed schedule. */}
      {props.canSchedule ? (
        <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
          <span>
            <UiMessage
              message={
                "Account: <slot1></slot1>. This account will execute and pay for these follow-ups."
              }
              slots={{ slot1: scheduleAccountLabel(context.modelSelection, context.provider) }}
            />
          </span>{" "}
          <InfoTip label={uiText("About the follow-up account", undefined, undefined, uiLocale)}>
            {uiText(
              "Scheduling never changes accounts or expands permissions; an account change requires reviewing and enabling the schedule again.",
              undefined,
              undefined,
              uiLocale,
            )}
          </InfoTip>
        </p>
      ) : null}
      <p className="flex items-center gap-1 text-2xs text-muted-foreground">
        <UiMessage
          message={"Runs in this chat while its Cafe server is online.<slot1></slot1>"}
          slots={{
            slot1: (
              <InfoTip label={uiText("About follow-up runs", undefined, undefined, uiLocale)}>
                {uiText(
                  "Missed checks are combined into one follow-up. Approvals still apply. Only standalone turns can report changes or finish a schedule.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </InfoTip>
            ),
          }}
        />
      </p>
      {validationError || props.error ? (
        <p role="alert" className="break-words text-xs text-destructive-foreground">
          {validationError ?? props.error}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={props.onCancel} disabled={props.saving}>
          {uiText("Cancel", undefined, undefined, uiLocale)}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={
            props.saving || !props.canSchedule || Boolean(calendar.error) || context.unavailable
          }
        >
          {props.saving
            ? uiText("Saving…", undefined, undefined, uiLocale)
            : record?.state === "pending_confirmation"
              ? uiText("Approve & enable", undefined, undefined, uiLocale)
              : record
                ? uiText("Save changes", undefined, undefined, uiLocale)
                : uiText("Create follow-up", undefined, undefined, uiLocale)}
        </Button>
      </div>
    </form>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { NOTIFICATION_OPTIONS, REPEAT_OPTIONS, WEEKDAYS };
