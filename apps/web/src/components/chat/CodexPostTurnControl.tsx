import { useId, type ReactNode } from "react";
import { DEFAULT_CODEX_POST_TURN_PERCENT } from "@cafecode/shared/codexCompaction";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import { SegmentedControl } from "../ui/segmented-control";

export type PostTurnMode = "inherit" | "native" | "custom";

/** Keep native and inheritance distinct even when the account currently
 * leaves compaction to Codex. Only inheritance follows later account edits. */
export function postTurnMode(value: number | null | undefined): PostTurnMode {
  return value == null ? "inherit" : value === 0 ? "native" : "custom";
}

/** Shared presentation, separate commit boundaries. The account saves on
 * blur while a chat can stage both policy edits for a single Save. */
export function CodexPostTurnControl(props: {
  readonly scope: "chat" | "account";
  readonly mode: PostTurnMode;
  readonly disabled?: boolean;
  readonly onModeChange: (mode: PostTurnMode) => void;
  readonly children: ReactNode;
  readonly description: ReactNode;
}) {
  const uiLocale = useUiLocale();
  const group = useId();
  const choices = [
    [
      "inherit",
      props.scope === "chat"
        ? uiText("Inherit", undefined, undefined, uiLocale)
        : uiText(
            "{percent}% default",
            { percent: DEFAULT_CODEX_POST_TURN_PERCENT },
            undefined,
            uiLocale,
          ),
    ],
    ["native", uiText("Native", undefined, undefined, uiLocale)],
    ["custom", uiText("Custom", undefined, undefined, uiLocale)],
  ] as const;
  return (
    <fieldset
      disabled={props.disabled}
      aria-describedby={`${group}-help`}
      className="grid min-w-0 gap-1.5"
    >
      <legend className="mb-1.5 text-xs font-medium text-foreground">
        {uiText("Compact after final replies", undefined, undefined, uiLocale)}
      </legend>
      <SegmentedControl<PostTurnMode>
        aria-label={uiText("Compaction mode", undefined, undefined, uiLocale)}
        value={props.mode}
        options={choices.map(([value, label]) => ({
          value,
          label,
          disabled: props.disabled === true,
        }))}
        onValueChange={props.onModeChange}
        className="h-auto w-full min-w-0 [&_[data-segment]]:h-auto [&_[data-segment]]:min-h-7 [&_[data-segment]]:min-w-0 [&_[data-segment]]:flex-1 [&_[data-segment]]:px-1 [&_[data-segment]]:whitespace-normal [&_[data-segment]]:[overflow-wrap:anywhere]"
      />
      {props.mode === "custom" ? (
        <div className="grid min-w-0 gap-1.5">
          <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] items-center gap-x-2 gap-y-1 [&>[role=alert]]:col-span-2">
            <span className="text-xs text-muted-foreground" aria-hidden="true">
              {uiText("Context used (%)", undefined, undefined, uiLocale)}
            </span>
            {props.children}
          </div>
        </div>
      ) : null}
      <div id={`${group}-help`} className="text-xs text-muted-foreground" aria-live="polite">
        {props.description}
      </div>
    </fieldset>
  );
}
