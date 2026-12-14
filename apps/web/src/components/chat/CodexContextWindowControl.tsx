import { useId, useState } from "react";
import { InfoIcon } from "lucide-react";
import { validCodexContextWindowOverride, validCodexPostTurnPercent } from "@cafecode/contracts";
import {
  DEFAULT_CODEX_POST_TURN_PERCENT,
  persistentPostTurnThreshold,
} from "@cafecode/shared/codexCompaction";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { UiMessage } from "~/i18n";
import {
  formatCodexContextWindowOverride,
  formatCodexContextCompactionEstimate,
  type CodexContextWindowPresentation,
  type CodexPostTurnPreference,
  codexContextWindowSourceLabel,
} from "../../codexContextWindow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { CodexPostTurnControl, postTurnMode } from "./CodexPostTurnControl";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";

function contextWindowHelp() {
  return uiText(
    "Shows this chat’s saved choice and recorded session configuration, not verified model capacity. Changes wait for a safe idle turn and never interrupt current work. Codex controls supported capacity, reserved headroom and compaction. Reset inherits the account default, or Codex settings when it is blank.",
  );
}

function contextCompactionEstimateHelp() {
  return uiText(
    "Estimate for the saved effective context choice at the next safe opening, not a currently applied or native-reported threshold. Uses the reviewed default total-scope 90% ceiling and any lower explicit compaction request. Actual model caps, accounting scope and buffers may differ.",
  );
}

function contextCompactionRequestHelp() {
  return uiText(
    "Matching context counts do not prove that the compaction request was applied. Missing or different recorded requests remain pending; unknown runtime support does not promise idle adoption.",
  );
}

function ContextWindowHelp({
  presentation,
}: {
  readonly presentation?: CodexContextWindowPresentation | undefined;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-5 shrink-0 rounded-sm p-0 text-muted-foreground hover:text-foreground"
            aria-label={uiText("About context-window overrides", undefined, undefined, uiLocale)}
          />
        }
      >
        <InfoIcon aria-hidden="true" className="size-3" />
      </TooltipTrigger>
      <TooltipPopup className="max-w-[min(20rem,calc(100vw-2rem))]">
        {uiPresentation.contextWindowHelp()}
        {formatCodexContextCompactionEstimate(presentation, uiLocale) !== null ? (
          <span className="mt-1 block">{uiPresentation.contextCompactionEstimateHelp()}</span>
        ) : null}
        {presentation?.pendingCompaction ? (
          <span className="mt-1 block">{uiPresentation.contextCompactionRequestHelp()}</span>
        ) : null}
        {presentation ? (
          <span className="mt-1 block">
            <UiMessage
              message={"Source: <slot1></slot1>."}
              slots={{ slot1: uiPresentation.codexContextWindowSourceLabel(presentation.source) }}
            />
          </span>
        ) : null}
      </TooltipPopup>
    </Tooltip>
  );
}

export function CodexContextWindowDetails(props: {
  readonly presentation: CodexContextWindowPresentation | null | undefined;
  readonly showHeading?: boolean;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const label = uiPresentation.formatCodexContextWindowOverride(props.presentation, uiLocale);
  const estimate = uiPresentation.formatCodexContextCompactionEstimate(
    props.presentation,
    uiLocale,
  );
  if (label === null) return null;
  return (
    <div
      data-codex-context-window-details="true"
      className="flex min-w-0 max-w-[min(20rem,calc(100vw-3rem))] items-center gap-1.5 text-xs font-medium text-foreground [overflow-wrap:anywhere]"
    >
      <div className="min-w-0">
        {/* Keep the original label's exact node/locator while the estimate stays
            quiet inline text, not a second heading or received usage claim. */}
        {props.showHeading === false ? <span>{label}</span> : <h3 className="inline">{label}</h3>}
        {estimate !== null ? (
          <>
            {" "}
            <span
              data-codex-context-compaction-estimate
              className="font-normal text-muted-foreground"
            >
              {estimate}
            </span>
          </>
        ) : null}
        {props.showHeading !== false && props.presentation?.postTurn ? (
          <span className="mt-1 block font-normal text-muted-foreground">
            {props.presentation.postTurn.supported
              ? uiText(
                  "After final replies · {percent}% requested",
                  { percent: props.presentation.postTurn.percent },
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "After final replies · {percent}% pending support",
                  { percent: props.presentation.postTurn.percent },
                  undefined,
                  uiLocale,
                )}
          </span>
        ) : null}
      </div>
      <ContextWindowHelp presentation={props.presentation ?? undefined} />
    </div>
  );
}

interface CodexContextWindowControlProps {
  readonly supported: boolean;
  readonly override: number | null | undefined;
  readonly inherited?: number | undefined;
  readonly postTurn?: CodexPostTurnPreference | undefined;
  readonly presentation: CodexContextWindowPresentation;
  readonly onChange: (
    value: number | null | undefined,
    postTurnPercent?: number | null,
  ) => Promise<void>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** Outside the transient menu portal; closing its trigger never discards the editor. */
export function CodexContextWindowControl(props: CodexContextWindowControlProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-sm">
        {props.open ? <CodexContextWindowEditor {...props} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function CodexContextWindowEditor(props: CodexContextWindowControlProps) {
  const uiLocale = useUiLocale();
  // Received metadata updates explanation only. One opening owns its unsaved input.
  const [value, setValue] = useState(() => (props.override == null ? "" : String(props.override)));
  const [initialWindow] = useState(props.override ?? null);
  const [initialPercent] = useState(props.postTurn?.chatPercent ?? null);
  const [mode, setMode] = useState(() => postTurnMode(initialPercent));
  const [custom, setCustom] = useState(() =>
    String(initialPercent || props.postTurn?.accountPercent || DEFAULT_CODEX_POST_TURN_PERCENT),
  );
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const parsed = value.trim() === "" ? null : Number(value);
  const valid = parsed === null || validCodexContextWindowOverride(parsed);
  const inputId = useId();
  const percent = mode === "inherit" ? null : mode === "native" ? 0 : Number(custom);
  const percentValid =
    mode !== "custom" || (percent !== null && percent > 0 && validCodexPostTurnPercent(percent));
  const percentChanged = percent !== initialPercent;
  const percentOnly = percentChanged && parsed === initialWindow;
  const manual = props.presentation.requestedAutoCompactTokenLimit;
  const context = parsed ?? props.inherited;
  // Check eligibility separately from the selected rule: an account with a
  // manual limit or Native selected must still offer the Custom action.
  const eligible =
    props.postTurn !== undefined &&
    persistentPostTurnThreshold({
      model: props.postTurn.model,
      options: props.postTurn.options,
      context,
    }) !== undefined;
  const preview =
    props.postTurn && percentValid
      ? persistentPostTurnThreshold({
          ...props.postTurn,
          context,
          manualLimit: manual,
          chatPercent: percent,
        })
      : undefined;
  const describePostTurn = () => {
    if (!eligible)
      return uiText(
        "Applies only to extended Astra 6.3 chats on Persistent.",
        undefined,
        undefined,
        uiLocale,
      );
    if (manual !== undefined && mode === "inherit")
      return uiText(
        "The manual token limit takes priority. Choose Custom to use both.",
        undefined,
        undefined,
        uiLocale,
      );
    if (!percentValid) return null;
    if (preview === undefined)
      return uiText("Codex chooses when to compact.", undefined, undefined, uiLocale);
    if (!props.postTurn?.supported)
      return uiText(
        "You can save {percent}%. After-reply compaction needs Codex 0.177.4 or later with runtime support.",
        { percent: preview },
        undefined,
        uiLocale,
      );
    return manual === undefined
      ? uiText(
          "Request compaction at {percent}% context use.",
          { percent: preview },
          undefined,
          uiLocale,
        )
      : uiText(
          "Request compaction at {percent}% context use. The manual token limit still applies.",
          { percent: preview },
          undefined,
          uiLocale,
        );
  };
  const commit = async (next: number | null | undefined, nextPercent?: number | null) => {
    if (pending || (next != null && !props.supported)) return;
    setPending(true);
    setFailed(false);
    try {
      // Omission preserves the other preference, including edits made in
      // another pane while this dialog was open. Reset is context-only.
      if (nextPercent !== undefined) await props.onChange(next, nextPercent);
      else await props.onChange(next);
      props.onOpenChange(false);
    } catch {
      // No provider exception strings, and redraws never replay the metadata save.
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{uiText("Context window", undefined, undefined, uiLocale)}</DialogTitle>
        <DialogDescription>
          {uiText("For this chat. Blank uses the account default.", undefined, undefined, uiLocale)}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <div className="grid gap-1.5">
          <div className="flex items-center gap-1.5">
            <label htmlFor={inputId} className="text-sm">
              {uiText("Context window (tokens)", undefined, undefined, uiLocale)}
            </label>
            {formatCodexContextWindowOverride(props.presentation, uiLocale) === null ? (
              <ContextWindowHelp presentation={props.presentation} />
            ) : null}
          </div>
          <Input
            id={inputId}
            type="number"
            min={1}
            max={Number.MAX_SAFE_INTEGER}
            step={1}
            value={value}
            disabled={pending || !props.supported}
            placeholder={uiText("Account default", undefined, undefined, uiLocale)}
            onChange={(event) => setValue(event.target.value)}
            aria-invalid={!valid}
          />
        </div>
        {!valid ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {uiText(
              "Enter a positive whole token count within the supported numeric range.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        ) : null}
        <CodexContextWindowDetails presentation={props.presentation} showHeading={false} />
        {props.postTurn && (eligible || initialPercent !== null || percentChanged) ? (
          <div className="border-t border-border-subtle pt-3">
            <CodexPostTurnControl
              scope="chat"
              mode={mode}
              disabled={pending}
              onModeChange={setMode}
              description={describePostTurn()}
            >
              <Input
                aria-label={uiText("Context used (%)", undefined, undefined, uiLocale)}
                type="number"
                min={1}
                max={100}
                step={1}
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
                aria-invalid={!percentValid}
              />
              {!percentValid ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {uiText("Enter a whole number from 1 to 100.", undefined, undefined, uiLocale)}
                </p>
              ) : null}
            </CodexPostTurnControl>
          </div>
        ) : null}
        {!props.supported ? (
          <p className="text-xs text-muted-foreground">
            {uiText(
              "This Codex runtime can’t apply an override. Reset can still clear this chat’s saved choice.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        ) : null}
        {failed ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {uiText(
              "Could not save this chat’s context override. Try again when connected.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" disabled={pending} onClick={() => void commit(null)}>
          {uiText("Reset", undefined, undefined, uiLocale)}
        </Button>
        <Button
          disabled={
            pending ||
            !valid ||
            !percentValid ||
            (percentChanged && !props.postTurn) ||
            (!percentOnly && parsed !== null && !props.supported)
          }
          onClick={() =>
            void commit(percentOnly ? undefined : parsed, percentChanged ? percent : undefined)
          }
        >
          {uiText("Save", undefined, undefined, uiLocale)}
        </Button>
      </DialogFooter>
    </>
  );
}

const UI_PRESENTATION_SOURCES = {
  contextWindowHelp,
  contextCompactionEstimateHelp,
  contextCompactionRequestHelp,
  formatCodexContextCompactionEstimate,
  formatCodexContextWindowOverride,
  codexContextWindowSourceLabel,
};
