import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText, uiFormatList } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import {
  ChevronDownIcon,
  CircleXIcon,
  CopyIcon,
  EllipsisIcon,
  FileJsonIcon,
  InfoIcon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import {
  type KeybindingCommand,
  type KeybindingWhenNode,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@cafecode/contracts";

import { isElectron } from "../../env";
import { openInPreferredEditor } from "../../editorPreferences";
import { formatShortcutLabel } from "../../keybindings";
import { cn } from "../../lib/utils";
import { ensureWorkspaceApi } from "../../environments/workspaceApi";
import { getLocalShellCapabilities } from "../../localCapabilities";
import {
  removeDeviceKeybinding,
  upsertDeviceKeybinding,
  useDeviceKeybindings,
  useDeviceKeybindingsConfigPath,
} from "../../hooks/deviceKeybindingsState";
import { useServerKeybindings, useServerKeybindingsConfigPath } from "../../rpc/serverState";
import { Button } from "../ui/button";
import { Empty, EmptyDescription } from "../ui/empty";
import { Input } from "../ui/input";
import { Kbd, KbdGroup } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle } from "../ui/toggle";
import { toastManager } from "../ui/toast";
import {
  buildKeybindingRows,
  buildKeybindingCommandOptions,
  buildWhenVariableOptions,
  commandLabel,
  DEFAULT_WHEN_VARIABLE,
  isKnownWhenVariable,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  parseWhenExpressionDraft,
  type KeybindingCommandOption,
  type KeybindingRow,
  type WhenVariableOption,
  unknownWhenVariables,
  whenAstToExpression,
} from "./KeybindingsSettings.logic";
import { BusyButtonLabel, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function KeybindingPill({ value }: { value: string }) {
  const uiLocale = useUiLocale();

  const parts = value.split("+");
  return (
    <KbdGroup className="bg-transparent p-0 shadow-none">
      {parts.map((part) => (
        <Kbd key={part} className="min-w-6 justify-center px-1.5">
          {part === "mod"
            ? navigator.platform.toLowerCase().includes("mac")
              ? uiText("⌘", undefined, undefined, uiLocale)
              : uiText("Ctrl", undefined, undefined, uiLocale)
            : part === "shift"
              ? uiText("⇧", undefined, undefined, uiLocale)
              : part === "alt"
                ? navigator.platform.toLowerCase().includes("mac")
                  ? uiText("⌥", undefined, undefined, uiLocale)
                  : uiText("Alt", undefined, undefined, uiLocale)
                : part === "ctrl"
                  ? uiText("⌃", undefined, undefined, uiLocale)
                  : part.length === 1
                    ? part.toUpperCase()
                    : part}
        </Kbd>
      ))}
    </KbdGroup>
  );
}

function ExpandableHeaderSearch({
  query,
  onChange,
  isOpen,
  onOpenChange,
  inputRef,
  collapsedAccessory,
}: {
  query: string;
  onChange: (next: string) => void;
  isOpen: boolean;
  onOpenChange: (next: boolean) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  collapsedAccessory?: ReactNode;
}) {
  const uiLocale = useUiLocale();

  if (!isOpen) {
    return (
      <>
        {collapsedAccessory}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                onClick={() => onOpenChange(true)}
                aria-label={uiText("Search keybindings", undefined, undefined, uiLocale)}
              >
                <SearchIcon className="size-3" />
              </Button>
            }
          />
          <TooltipPopup side="top">
            {uiText("Search keybindings", undefined, undefined, uiLocale)}
          </TooltipPopup>
        </Tooltip>
      </>
    );
  }

  return (
    <div className="relative">
      <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
      <input
        ref={inputRef}
        autoFocus
        type="text"
        value={query}
        onChange={(event) => onChange(event.currentTarget.value)}
        onBlur={() => {
          if (query.length === 0) onOpenChange(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onChange("");
            onOpenChange(false);
          }
        }}
        placeholder={uiText("Search keybindings", undefined, undefined, uiLocale)}
        aria-label={uiText("Search keybindings", undefined, undefined, uiLocale)}
        className="h-6 w-44 rounded-md border border-input bg-background pl-7 pr-2 text-2xs text-foreground outline-none placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24"
      />
    </div>
  );
}

type BooleanOperator = "and" | "or";

function flattenWhenChildren(
  node: KeybindingWhenNode,
  operator: BooleanOperator,
): KeybindingWhenNode[] {
  if (node.type !== operator) return [node];
  return [
    ...flattenWhenChildren(node.left, operator),
    ...flattenWhenChildren(node.right, operator),
  ];
}

function buildWhenExpressionGroup(
  children: readonly KeybindingWhenNode[],
  operator: BooleanOperator,
): KeybindingWhenNode | undefined {
  const first = children[0];
  if (!first) return undefined;
  return children.slice(1).reduce<KeybindingWhenNode>(
    (left, right) => ({
      type: operator,
      left,
      right,
    }),
    first,
  );
}

function conditionParts(node: KeybindingWhenNode): { identifier: string; negated: boolean } | null {
  if (node.type === "identifier") return { identifier: node.name, negated: false };
  if (node.type === "not" && node.node.type === "identifier") {
    return { identifier: node.node.name, negated: true };
  }
  return null;
}

function setConditionIdentifier(node: KeybindingWhenNode, identifier: string): KeybindingWhenNode {
  const parts = conditionParts(node);
  if (!parts) return node;
  const next: KeybindingWhenNode = { type: "identifier", name: identifier };
  return parts.negated ? { type: "not", node: next } : next;
}

function setConditionNegated(node: KeybindingWhenNode, negated: boolean): KeybindingWhenNode {
  const parts = conditionParts(node);
  if (!parts) return negated ? { type: "not", node } : node;
  const identifier: KeybindingWhenNode = { type: "identifier", name: parts.identifier };
  return negated ? { type: "not", node: identifier } : identifier;
}

function defaultWhenCondition(): KeybindingWhenNode {
  return { type: "identifier", name: DEFAULT_WHEN_VARIABLE };
}

function defaultWhenGroup(operator: BooleanOperator = "and"): KeybindingWhenNode {
  return {
    type: operator,
    left: defaultWhenCondition(),
    right: { type: "not", node: defaultWhenCondition() },
  };
}

function UnknownWhenVariableWarning({
  identifiers,
  focusable = true,
}: {
  identifiers: ReadonlyArray<string>;
  focusable?: boolean;
}) {
  const uiLocale = useUiLocale();

  if (identifiers.length === 0) return null;
  const label =
    identifiers.length === 1
      ? uiText("Unknown condition: {condition}", { condition: identifiers[0] }, undefined, uiLocale)
      : uiText(
          "Unknown conditions: {conditions}",
          {
            conditions: uiFormatList(identifiers, { type: "unit" }),
          },
          undefined,
          uiLocale,
        );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={focusable ? 0 : undefined}
            aria-label={label}
            className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm text-warning outline-none transition-colors hover:bg-warning/10 focus-visible:ring-[3px] focus-visible:ring-warning/25"
          >
            <TriangleAlertIcon className="size-3.5" />
          </span>
        }
      />
      <TooltipPopup side="top" className="max-w-72 whitespace-normal leading-relaxed">
        {uiText(
          "Cafe Code doesn''t know this condition. You can save it, but it only matches if something provides it.",
          undefined,
          undefined,
          uiLocale,
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

function KeybindingConflictWarning({ labels }: { labels: ReadonlyArray<string> }) {
  const uiLocale = useUiLocale();

  if (labels.length === 0) return null;
  const description =
    labels.length === 1
      ? uiText("Conflicts with {label}.", { label: labels[0] }, undefined, uiLocale)
      : labels.length > 3
        ? uiText(
            "Conflicts with {labels}, and more.",
            {
              labels: uiFormatList(labels.slice(0, 3), { type: "unit" }),
            },
            undefined,
            uiLocale,
          )
        : uiText(
            "Conflicts with {labels}.",
            { labels: uiFormatList(labels, { type: "unit" }) },
            undefined,
            uiLocale,
          );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            aria-label={description}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-warning outline-none transition-colors hover:bg-warning/10 focus-visible:ring-[3px] focus-visible:ring-warning/25"
          >
            <TriangleAlertIcon className="size-3.5" />
          </span>
        }
      />
      <TooltipPopup side="top" className="max-w-72 whitespace-normal leading-relaxed">
        <UiMessage
          message={
            "<slot1></slot1> The most recent matching binding wins when both conditions can apply."
          }
          slots={{ slot1: description }}
        />
      </TooltipPopup>
    </Tooltip>
  );
}

function WhenVariableSelect({
  value,
  variables,
  unknownIdentifiers,
  onChange,
}: {
  value: string;
  variables: ReadonlyArray<WhenVariableOption>;
  unknownIdentifiers?: ReadonlyArray<string>;
  onChange: (value: string) => void;
}) {
  const uiLocale = useUiLocale();

  const selected = variables.find((option) => option === value);
  const options =
    selected || variables.some((option) => option === value) ? variables : [value, ...variables];

  return (
    <Select value={value} onValueChange={(nextValue) => nextValue && onChange(nextValue)}>
      <SelectTrigger
        size="xs"
        className="h-7 min-h-7 min-w-0 flex-1 rounded-md font-mono text-xs sm:h-7"
      >
        <SelectValue
          placeholder={uiText("Condition", undefined, undefined, uiLocale)}
          className="leading-7"
        />
        {unknownIdentifiers && unknownIdentifiers.length > 0 ? (
          <UnknownWhenVariableWarning identifiers={unknownIdentifiers} focusable={false} />
        ) : null}
      </SelectTrigger>
      <SelectContent
        alignItemWithTrigger={false}
        matchTriggerWidth={false}
        popupClassName="w-fit"
        className="max-h-72 w-fit min-w-44"
      >
        {options.map((option) => (
          <SelectItem key={option} value={option} className="min-h-7 w-full py-1 font-mono text-xs">
            <span className="truncate">{option}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function WhenExpressionNodeEditor({
  node,
  variables,
  depth = 0,
  onChange,
  onRemove,
}: {
  node: KeybindingWhenNode;
  variables: ReadonlyArray<WhenVariableOption>;
  depth?: number;
  onChange: (node: KeybindingWhenNode) => void;
  onRemove?: () => void;
}) {
  const uiLocale = useUiLocale();

  const condition = conditionParts(node);

  if (condition) {
    const unknownIdentifiers = isKnownWhenVariable(condition.identifier)
      ? []
      : [condition.identifier];

    return (
      <div className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2 py-2">
        <Toggle
          pressed={condition.negated}
          onPressedChange={(pressed) => onChange(setConditionNegated(node, pressed))}
          aria-label={uiText(
            "Negate {value0}",
            { value0: condition.identifier },
            undefined,
            uiLocale,
          )}
          variant="outline"
          size="xs"
          className="h-7 min-w-10 px-2 text-2xs sm:h-7"
        >
          {uiText("Not", undefined, undefined, uiLocale)}
        </Toggle>
        <WhenVariableSelect
          value={condition.identifier}
          variables={variables}
          unknownIdentifiers={unknownIdentifiers}
          onChange={(value) => onChange(setConditionIdentifier(node, value))}
        />
        {onRemove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 sm:size-7"
            aria-label={uiText("Remove condition", undefined, undefined, uiLocale)}
            onClick={onRemove}
          >
            <MinusIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
    );
  }

  if (node.type === "not") {
    return (
      <div
        className={cn(
          "space-y-2 rounded-lg border border-border bg-muted/20 p-2",
          depth > 0 && "border-border-subtle bg-background/50",
        )}
      >
        <div className="flex items-center gap-2">
          <Toggle
            pressed
            onPressedChange={(pressed) => onChange(pressed ? node : node.node)}
            aria-label={uiText("Negate group", undefined, undefined, uiLocale)}
            variant="outline"
            size="xs"
            className="h-7 min-w-10 px-2 text-2xs sm:h-7"
          >
            {uiText("Not", undefined, undefined, uiLocale)}
          </Toggle>
          {onRemove ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="ml-auto size-7 sm:size-7"
              aria-label={uiText("Remove negated group", undefined, undefined, uiLocale)}
              onClick={onRemove}
            >
              <MinusIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <div className="relative pl-4">
          <span className="absolute top-0 bottom-0 left-1.5 w-px bg-border-subtle" aria-hidden />
          <span className="absolute top-4 left-1.5 h-px w-2.5 bg-border-subtle" aria-hidden />
          <WhenExpressionNodeEditor
            node={node.node}
            variables={variables}
            depth={depth + 1}
            onChange={(next) => onChange({ type: "not", node: next })}
          />
        </div>
      </div>
    );
  }

  const operator: BooleanOperator = node.type === "or" ? "or" : "and";
  const children = flattenWhenChildren(node, operator);
  const childKeyCounts = new Map<string, number>();
  const childEntries = children.map((child) => {
    const baseKey = `${child.type}-${whenAstToExpression(child)}`;
    const count = childKeyCounts.get(baseKey) ?? 0;
    childKeyCounts.set(baseKey, count + 1);
    return { child, key: count === 0 ? baseKey : `${baseKey}-${count}` };
  });

  const updateChild = (target: KeybindingWhenNode, next: KeybindingWhenNode) => {
    let didUpdate = false;
    const nextChildren = children.map((child) => {
      if (!didUpdate && child === target) {
        didUpdate = true;
        return next;
      }
      return child;
    });
    const nextNode = buildWhenExpressionGroup(nextChildren, operator);
    if (nextNode) onChange(nextNode);
  };

  const removeChild = (target: KeybindingWhenNode) => {
    let didRemove = false;
    const nextChildren = children.filter((child) => {
      if (!didRemove && child === target) {
        didRemove = true;
        return false;
      }
      return true;
    });
    const nextNode = buildWhenExpressionGroup(nextChildren, operator);
    if (nextNode) {
      onChange(nextNode);
    } else {
      onChange(defaultWhenCondition());
    }
  };

  const setOperator = (nextOperator: BooleanOperator) => {
    if (nextOperator === operator) return;
    const nextNode = buildWhenExpressionGroup(children, nextOperator);
    if (nextNode) onChange(nextNode);
  };

  const addCondition = () => {
    const nextNode = buildWhenExpressionGroup([...children, defaultWhenCondition()], operator);
    if (nextNode) onChange(nextNode);
  };

  const addGroup = () => {
    const nestedOperator: BooleanOperator = operator === "and" ? "or" : "and";
    const group: KeybindingWhenNode = {
      type: nestedOperator,
      left: defaultWhenCondition(),
      right: { type: "not", node: defaultWhenCondition() },
    };
    const nextNode = buildWhenExpressionGroup([...children, group], operator);
    if (nextNode) onChange(nextNode);
  };

  return (
    <div
      className={cn(
        "space-y-2 rounded-lg border border-border-subtle bg-muted/10 p-2",
        depth > 0 && "border-border bg-background/55",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select value={operator} onValueChange={(value) => setOperator(value as BooleanOperator)}>
          <SelectTrigger size="xs" className="h-7 min-h-7 w-24 rounded-md text-xs sm:h-7">
            <SelectValue />
          </SelectTrigger>
          <SelectContent
            alignItemWithTrigger={false}
            matchTriggerWidth={false}
            popupClassName="w-fit"
            className="w-fit min-w-24"
          >
            <SelectItem value="and" className="min-h-7 py-1 font-mono text-xs">
              {uiText("and", undefined, undefined, uiLocale)}
            </SelectItem>
            <SelectItem value="or" className="min-h-7 py-1 font-mono text-xs">
              {uiText("or", undefined, undefined, uiLocale)}
            </SelectItem>
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="h-7 sm:h-7"
          onClick={addCondition}
        >
          <PlusIcon className="size-3.5" />
          {uiText("Condition", undefined, undefined, uiLocale)}
        </Button>
        <Button type="button" variant="outline" size="xs" className="h-7 sm:h-7" onClick={addGroup}>
          <PlusIcon className="size-3.5" />
          {uiText("Group", undefined, undefined, uiLocale)}
        </Button>
        {onRemove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="ml-auto size-7 sm:size-7"
            aria-label={uiText("Remove group", undefined, undefined, uiLocale)}
            onClick={onRemove}
          >
            <MinusIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <div className="space-y-2">
        {childEntries.map(({ child, key }) => (
          <div key={key} className="relative pl-4">
            <span
              className={cn(
                "absolute top-0 bottom-0 left-1.5 w-px",
                depth === 0 ? "bg-border" : "bg-border-subtle",
              )}
              aria-hidden
            />
            <span
              className={cn(
                "absolute top-4 left-1.5 h-px w-2.5",
                depth === 0 ? "bg-border" : "bg-border-subtle",
              )}
              aria-hidden
            />
            <WhenExpressionNodeEditor
              node={child}
              variables={variables}
              depth={depth + 1}
              onChange={(next) => updateChild(child, next)}
              onRemove={() => removeChild(child)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function WhenExpressionBuilder({
  value,
  variables,
  onChange,
  onValidityChange,
}: {
  value: KeybindingWhenNode | undefined;
  variables: ReadonlyArray<WhenVariableOption>;
  onChange: (value: KeybindingWhenNode | undefined) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const expression = whenAstToExpression(value);
  const [expressionDraft, setExpressionDraft] = useState(expression);
  const parseResult = useMemo(
    () => uiPresentation.parseWhenExpressionDraft(expressionDraft),
    [expressionDraft, uiPresentation],
  );
  const parseError = parseResult.ok ? null : parseResult.message;
  const unknownIdentifiers = parseResult.ok ? unknownWhenVariables(parseResult.value) : [];
  const onValidityChangeRef = useRef(onValidityChange);
  useEffect(() => {
    onValidityChangeRef.current = onValidityChange;
  }, [onValidityChange]);
  useEffect(
    () => () => {
      // Unmounting discards any unapplied invalid draft and reverts to the last
      // valid AST in parent state, so clear stale invalidity.
      onValidityChangeRef.current?.(true);
    },
    [],
  );

  const updateExpressionDraft = (nextExpression: string) => {
    setExpressionDraft(nextExpression);
    const nextResult = uiPresentation.parseWhenExpressionDraft(nextExpression);
    onValidityChange?.(nextResult.ok);
    if (nextResult.ok) {
      onChange(nextResult.value);
    }
  };

  const updateExpressionValue = (nextValue: KeybindingWhenNode | undefined) => {
    setExpressionDraft(whenAstToExpression(nextValue));
    onValidityChange?.(true);
    onChange(nextValue);
  };

  const addRootCondition = () => {
    if (!value) {
      updateExpressionValue(defaultWhenCondition());
      return;
    }
    updateExpressionValue({ type: "and", left: value, right: defaultWhenCondition() });
  };

  const addRootGroup = () => {
    const group = defaultWhenGroup("or");
    if (!value) {
      updateExpressionValue(group);
      return;
    }
    updateExpressionValue({ type: "and", left: value, right: group });
  };

  return (
    <div className="w-[min(34rem,calc(100vw-2rem))] space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">
            {uiText("When", undefined, undefined, uiLocale)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 sm:h-7"
            onClick={addRootCondition}
          >
            <PlusIcon className="size-3.5" />
            {uiText("Condition", undefined, undefined, uiLocale)}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 sm:h-7"
            onClick={addRootGroup}
          >
            <PlusIcon className="size-3.5" />
            {uiText("Group", undefined, undefined, uiLocale)}
          </Button>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="relative">
          <Input
            value={expressionDraft}
            onChange={(event) => updateExpressionDraft(event.currentTarget.value)}
            placeholder={uiText("Always", undefined, undefined, uiLocale)}
            aria-invalid={Boolean(parseError)}
            aria-label={uiText("When expression", undefined, undefined, uiLocale)}
            className={cn(
              "h-7 rounded-md font-mono text-xs leading-7 sm:h-7 sm:leading-7",
              unknownIdentifiers.length > 0 && "pr-9",
              parseError && "border-destructive",
            )}
          />
          {unknownIdentifiers.length > 0 ? (
            <span className="absolute inset-y-0 right-2 flex items-center">
              <UnknownWhenVariableWarning identifiers={unknownIdentifiers} />
            </span>
          ) : null}
        </div>
        {parseError ? (
          <div className="flex items-center gap-1.5 text-2xs text-destructive-foreground">
            <CircleXIcon className="size-3.5" />
            {parseError}
          </div>
        ) : null}
      </div>

      <div className="relative">
        {value ? (
          <WhenExpressionNodeEditor
            node={value}
            variables={variables}
            onChange={updateExpressionValue}
            onRemove={() => updateExpressionValue(undefined)}
          />
        ) : (
          <div className="rounded-md border border-dashed border-border bg-muted/15 p-3">
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="xs" className="h-7 sm:h-7" onClick={addRootCondition}>
                <PlusIcon className="size-3.5" />
                {uiText("Condition", undefined, undefined, uiLocale)}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 sm:h-7"
                onClick={addRootGroup}
              >
                <PlusIcon className="size-3.5" />
                {uiText("Group", undefined, undefined, uiLocale)}
              </Button>
            </div>
          </div>
        )}
        {parseError ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg border border-destructive bg-background/75 p-4 text-center text-xs text-destructive-foreground backdrop-blur-[1px]">
            {uiText(
              "Fix the expression above to continue editing visually.",
              undefined,
              undefined,
              uiLocale,
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

type KeybindingRowDraftState = {
  keyDraft: string;
  whenDraft: KeybindingWhenNode | undefined;
  isRecording: boolean;
  isWhenDraftValid: boolean;
};

function createKeybindingRowDraft(row: KeybindingRow): KeybindingRowDraftState {
  return {
    keyDraft: row.key,
    whenDraft: row.binding.whenAst,
    isRecording: false,
    isWhenDraftValid: true,
  };
}

function keybindingRowDraftReducer(
  state: KeybindingRowDraftState,
  patch: Partial<KeybindingRowDraftState>,
): KeybindingRowDraftState {
  return { ...state, ...patch };
}

function rowKeybindingTarget(row: KeybindingRow): ServerRemoveKeybindingInput {
  return {
    command: row.command,
    key: row.key,
    ...(row.when.trim().length > 0 ? { when: row.when } : {}),
  };
}

function KeybindingTableRow({
  row,
  allRows,
  variables,
  isSaving,
  onSave,
  onReset,
  onRemove,
}: {
  row: KeybindingRow;
  allRows: ReadonlyArray<KeybindingRow>;
  variables: ReadonlyArray<WhenVariableOption>;
  isSaving: boolean;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onReset: (row: KeybindingRow) => void;
  onRemove: (row: KeybindingRow) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [draft, setDraft] = useReducer(keybindingRowDraftReducer, row, createKeybindingRowDraft);
  const { keyDraft, whenDraft, isRecording, isWhenDraftValid } = draft;
  const whenDraftExpression = whenAstToExpression(whenDraft);
  const isDirty = keyDraft !== row.key || whenDraftExpression !== row.when;
  const displayShortcut = uiPresentation.formatShortcutLabel(row.binding.shortcut);
  const canReset = row.source === "Custom" && row.defaultKey !== null;
  const canRemove = row.source !== "Default";
  const hasRowActions = canReset || canRemove;
  const showPill = !isRecording && keyDraft === row.key && row.key.length > 0 && !isDirty;
  const conflictLabels = uiPresentation.keybindingConflictLabels(allRows, {
    rowId: row.id,
    key: keyDraft,
    when: whenDraftExpression,
  });

  const save = () => {
    onSave({
      command: row.command,
      key: keyDraft,
      when: whenDraftExpression.trim().length > 0 ? whenDraftExpression : undefined,
      replace: rowKeybindingTarget(row),
    });
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    if (event.key === "Escape") {
      setDraft({ keyDraft: row.key, isRecording: false });
      return;
    }
    const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform);
    if (!next) return;
    setDraft({ keyDraft: next, isRecording: false });
  };

  return (
    <div className="grid grid-cols-[minmax(190px,1.1fr)_minmax(220px,0.85fr)_minmax(210px,1fr)_60px] items-center px-4 py-1.5 text-sm even:bg-muted/15 hover:bg-accent/40">
      <div className="min-w-0 pr-4">
        <div className="flex min-w-0 items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              delay={500}
              render={<div className="truncate text-ui font-medium text-foreground" />}
            >
              {uiPresentation.commandLabel(row.command)}
            </TooltipTrigger>
            <TooltipPopup side="top" className="font-mono">
              {row.command}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-2 pr-4">
        {showPill ? (
          <button
            type="button"
            onClick={() => setDraft({ isRecording: true })}
            aria-label={uiText(
              "Edit shortcut for {value0}",
              { value0: uiPresentation.commandLabel(row.command) },
              undefined,
              uiLocale,
            )}
            className="group inline-flex h-7 items-center gap-1.5 rounded-md border border-transparent px-1.5 outline-none transition-colors hover:border-border hover:bg-background focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24"
          >
            <KeybindingPill value={row.key} />
            <span className="text-2xs text-transparent transition-colors duration-(--duration-fast) group-hover:text-subtle-foreground group-focus-visible:text-subtle-foreground">
              {uiText("Edit", undefined, undefined, uiLocale)}
            </span>
          </button>
        ) : (
          <Input
            autoFocus={isRecording}
            aria-label={uiText(
              "Keybinding for {value0}",
              { value0: uiPresentation.commandLabel(row.command) },
              undefined,
              uiLocale,
            )}
            value={isRecording ? "" : keyDraft}
            placeholder={
              isRecording
                ? uiText("Press shortcut", undefined, undefined, uiLocale)
                : uiText("Unassigned", undefined, undefined, uiLocale)
            }
            className={cn(
              "h-7 w-44 rounded-md font-mono text-xs sm:h-7",
              isRecording && "border-primary bg-primary/5",
            )}
            onFocus={() => setDraft({ isRecording: true })}
            onBlur={() => setDraft({ isRecording: false })}
            onChange={(event) => setDraft({ keyDraft: event.currentTarget.value })}
            onKeyDown={captureKeybinding}
          />
        )}
        {isDirty ? (
          <Button
            size="xs"
            className="h-7 sm:h-7"
            disabled={isSaving || keyDraft.trim().length === 0 || !isWhenDraftValid}
            aria-busy={isSaving || undefined}
            onClick={save}
          >
            <BusyButtonLabel busy={isSaving} spinnerClassName="size-3.5">
              {uiText("Save", undefined, undefined, uiLocale)}
            </BusyButtonLabel>
          </Button>
        ) : null}
      </div>
      <div className="pr-4">
        <Popover>
          <PopoverTrigger
            className={cn(
              "inline-flex h-7 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 text-left font-mono text-xs text-foreground shadow-xs/5 outline-none transition-colors hover:bg-accent focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24",
              !whenDraftExpression && "text-muted-foreground",
            )}
            aria-label={uiText(
              "Edit when clause for {value0}",
              {
                value0: uiPresentation.commandLabel(row.command),
              },
              undefined,
              uiLocale,
            )}
          >
            <span className="truncate">
              {whenDraftExpression || uiText("Always", undefined, undefined, uiLocale)}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6}>
            <WhenExpressionBuilder
              value={whenDraft}
              variables={variables}
              onChange={(nextWhenDraft) => setDraft({ whenDraft: nextWhenDraft })}
              onValidityChange={(nextIsValid) => setDraft({ isWhenDraftValid: nextIsValid })}
            />
          </PopoverContent>
        </Popover>
      </div>
      <div className="flex items-center justify-end gap-1">
        <KeybindingConflictWarning labels={conflictLabels} />
        {hasRowActions ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-muted-foreground hover:text-foreground sm:size-7"
                  disabled={isSaving}
                  aria-label={uiText(
                    "Actions for {value0}",
                    { value0: uiPresentation.commandLabel(row.command) },
                    undefined,
                    uiLocale,
                  )}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-36">
              {canReset ? (
                <MenuItem disabled={isSaving} onClick={() => onReset(row)}>
                  {uiText("Reset to default", undefined, undefined, uiLocale)}
                </MenuItem>
              ) : null}
              {canRemove ? (
                <MenuItem variant="destructive" disabled={isSaving} onClick={() => onRemove(row)}>
                  {uiText("Remove", undefined, undefined, uiLocale)}
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
        <span className="sr-only">{displayShortcut}</span>
      </div>
    </div>
  );
}

function NewKeybindingTableRow({
  commandOptions,
  allRows,
  variables,
  isSaving,
  onSave,
  onCancel,
}: {
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  allRows: ReadonlyArray<KeybindingRow>;
  variables: ReadonlyArray<WhenVariableOption>;
  isSaving: boolean;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onCancel: () => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [commandDraft, setCommandDraft] = useState<KeybindingCommand | "">("");
  const [draft, setDraft] = useReducer(keybindingRowDraftReducer, {
    keyDraft: "",
    whenDraft: undefined,
    isRecording: false,
    isWhenDraftValid: true,
  });
  const { keyDraft, whenDraft, isRecording, isWhenDraftValid } = draft;
  const whenDraftExpression = whenAstToExpression(whenDraft);
  const conflictLabels = uiPresentation.keybindingConflictLabels(allRows, {
    rowId: "new",
    key: keyDraft,
    when: whenDraftExpression,
  });
  const commandLabelText = commandDraft
    ? uiPresentation.commandLabel(commandDraft)
    : "new keybinding";

  const save = () => {
    if (!commandDraft) return;
    onSave({
      command: commandDraft,
      key: keyDraft,
      ...(whenDraftExpression.trim().length > 0 ? { when: whenDraftExpression } : {}),
    });
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    if (event.key === "Escape") {
      setDraft({ keyDraft: "", isRecording: false });
      return;
    }
    const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform);
    if (!next) return;
    setDraft({ keyDraft: next, isRecording: false });
  };

  return (
    <div className="grid grid-cols-[minmax(190px,1.1fr)_minmax(220px,0.85fr)_minmax(210px,1fr)_60px] items-center px-4 py-1.5 text-sm even:bg-muted/15 hover:bg-accent/40">
      <div className="min-w-0 pr-4">
        <Select
          value={commandDraft}
          onValueChange={(value) => setCommandDraft(value as KeybindingCommand)}
        >
          <SelectTrigger
            size="xs"
            className="h-7 min-h-7 w-full max-w-60 rounded-md text-xs sm:h-7"
          >
            <SelectValue placeholder={uiText("Command", undefined, undefined, uiLocale)} />
          </SelectTrigger>
          <SelectContent
            alignItemWithTrigger={false}
            matchTriggerWidth={false}
            className="max-h-72 w-fit min-w-56"
          >
            {commandOptions.map((command) => (
              <SelectItem key={command} value={command} className="min-h-7 w-full py-1 text-xs">
                <span className="truncate">{uiPresentation.commandLabel(command)}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex min-w-0 items-center gap-2 pr-4">
        <Input
          aria-label={uiText(
            "Keybinding for {value0}",
            { value0: commandLabelText },
            undefined,
            uiLocale,
          )}
          value={isRecording ? "" : keyDraft}
          placeholder={
            isRecording
              ? uiText("Press shortcut", undefined, undefined, uiLocale)
              : uiText("Unassigned", undefined, undefined, uiLocale)
          }
          className={cn(
            "h-7 w-44 rounded-md font-mono text-xs sm:h-7",
            isRecording && "border-primary bg-primary/5",
          )}
          onFocus={() => setDraft({ isRecording: true })}
          onBlur={() => setDraft({ isRecording: false })}
          onChange={(event) => setDraft({ keyDraft: event.currentTarget.value })}
          onKeyDown={captureKeybinding}
        />
        <Button
          size="xs"
          className="h-7 sm:h-7"
          disabled={isSaving || !commandDraft || keyDraft.trim().length === 0 || !isWhenDraftValid}
          aria-busy={isSaving || undefined}
          onClick={save}
        >
          <BusyButtonLabel busy={isSaving} spinnerClassName="size-3.5">
            {uiText("Save", undefined, undefined, uiLocale)}
          </BusyButtonLabel>
        </Button>
      </div>
      <div className="pr-4">
        <Popover>
          <PopoverTrigger
            className={cn(
              "inline-flex h-7 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 text-left font-mono text-xs text-foreground shadow-xs/5 outline-none transition-colors hover:bg-accent focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24",
              !whenDraftExpression && "text-muted-foreground",
            )}
            aria-label={uiText(
              "Edit when clause for {value0}",
              { value0: commandLabelText },
              undefined,
              uiLocale,
            )}
          >
            <span className="truncate">
              {whenDraftExpression || uiText("Always", undefined, undefined, uiLocale)}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6}>
            <WhenExpressionBuilder
              value={whenDraft}
              variables={variables}
              onChange={(nextWhenDraft) => setDraft({ whenDraft: nextWhenDraft })}
              onValidityChange={(nextIsValid) => setDraft({ isWhenDraftValid: nextIsValid })}
            />
          </PopoverContent>
        </Popover>
      </div>
      <div className="flex items-center justify-end gap-1">
        <KeybindingConflictWarning labels={conflictLabels} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 text-muted-foreground hover:text-foreground sm:size-7"
                disabled={isSaving}
                aria-label={uiText("Cancel new keybinding", undefined, undefined, uiLocale)}
                onClick={onCancel}
              />
            }
          >
            <XIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">{uiText("Cancel", undefined, undefined, uiLocale)}</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}

export function KeybindingsSettingsPanel() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const hasDesktopLegacyOnlyStub =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    typeof window.desktopBridge.getDeviceKeybindings !== "function";
  const deviceKeybindings = useDeviceKeybindings();
  const deviceConfigPath = useDeviceKeybindingsConfigPath();
  const serverKeybindings = useServerKeybindings();
  const serverConfigPath = useServerKeybindingsConfigPath();
  const keybindings = hasDesktopLegacyOnlyStub ? serverKeybindings : deviceKeybindings;
  const keybindingsConfigPath = deviceConfigPath ?? serverConfigPath;
  const nativeEnvironmentId = useWorkspaceEnvironmentId();
  const canOpenLocalEditor = getLocalShellCapabilities(nativeEnvironmentId).canOpenLocalEditor;
  const [query, setQuery] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [savingCommand, setSavingCommand] = useState<KeybindingCommand | null>(null);
  const [isAddingBinding, setIsAddingBinding] = useState(false);
  const allRows = useMemo(
    () => uiPresentation.buildKeybindingRows(keybindings, ""),
    [keybindings, uiPresentation],
  );
  const rows = useMemo(
    () =>
      query.trim().length === 0 ? allRows : uiPresentation.buildKeybindingRows(keybindings, query),
    [allRows, keybindings, query, uiPresentation],
  );
  const commandOptions = useMemo(
    () => uiPresentation.buildKeybindingCommandOptions(keybindings),
    [keybindings, uiPresentation],
  );
  const whenVariables = useMemo(() => buildWhenVariableOptions(), []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const isMod = event.metaKey || event.ctrlKey;
      if (!isMod || event.altKey || event.key.toLowerCase() !== "f") return;

      const target = event.target;
      if (
        target !== searchInputRef.current &&
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }

      event.preventDefault();
      setIsSearchOpen(true);
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const openKeybindingsFile = useCallback(() => {
    if (!keybindingsConfigPath) return;
    if (!canOpenLocalEditor) {
      void Promise.resolve()
        .then(() => copyTextToClipboard(keybindingsConfigPath))
        .then(
          () => {
            toastManager.add({
              title: uiText("Path copied", undefined, undefined, uiLocale),
              description: keybindingsConfigPath,
              type: "success",
            });
          },
          (error: unknown) => {
            toastManager.add({
              title: uiText("Unable to copy keybindings path", undefined, undefined, uiLocale),
              description:
                error instanceof Error
                  ? error.message
                  : uiText("The keybindings path was not copied.", undefined, undefined, uiLocale),
              type: "error",
            });
          },
        );
      return;
    }
    void openInPreferredEditor(ensureWorkspaceApi(), keybindingsConfigPath).catch(
      (error: unknown) => {
        toastManager.add({
          title: uiText("Unable to open keybindings file", undefined, undefined, uiLocale),
          description:
            error instanceof Error
              ? error.message
              : uiText("The keybindings file was not opened.", undefined, undefined, uiLocale),
          type: "error",
        });
      },
    );
  }, [canOpenLocalEditor, keybindingsConfigPath, uiLocale]);

  const saveKeybinding = useCallback(
    (input: ServerUpsertKeybindingInput) => {
      setSavingCommand(input.command);
      const payload: ServerUpsertKeybindingInput = {
        command: input.command,
        key: input.key.trim(),
        ...(input.when?.trim() ? { when: input.when.trim() } : {}),
        ...(input.replace ? { replace: input.replace } : {}),
      };
      const savePromise = hasDesktopLegacyOnlyStub
        ? ensureWorkspaceApi().server.upsertKeybinding(payload)
        : upsertDeviceKeybinding(payload);
      void savePromise
        .then(() => {
          setIsAddingBinding(false);
        })
        .catch((error: unknown) => {
          toastManager.add({
            title: uiText("Unable to save keybinding", undefined, undefined, uiLocale),
            description:
              error instanceof Error
                ? error.message
                : uiText("The keybinding was not saved.", undefined, undefined, uiLocale),
            type: "error",
          });
        })
        .finally(() => {
          setSavingCommand(null);
        });
    },
    [hasDesktopLegacyOnlyStub, uiLocale],
  );

  const removeKeybindingTarget = useCallback(
    (target: ServerRemoveKeybindingInput) =>
      hasDesktopLegacyOnlyStub
        ? ensureWorkspaceApi().server.removeKeybinding(target)
        : removeDeviceKeybinding(target),
    [hasDesktopLegacyOnlyStub],
  );

  const removeKeybinding = useCallback(
    (row: KeybindingRow) => {
      setSavingCommand(row.command);
      void removeKeybindingTarget(rowKeybindingTarget(row))
        .catch((error: unknown) => {
          toastManager.add({
            title: uiText("Unable to remove keybinding", undefined, undefined, uiLocale),
            description:
              error instanceof Error
                ? error.message
                : uiText("The keybinding was not removed.", undefined, undefined, uiLocale),
            type: "error",
          });
        })
        .finally(() => {
          setSavingCommand(null);
        });
    },
    [removeKeybindingTarget, uiLocale],
  );

  const resetKeybinding = useCallback(
    (row: KeybindingRow) => {
      if (!row.defaultKey) return;
      const targets: ServerRemoveKeybindingInput[] = [];
      const seen = new Set<string>();
      for (const candidate of allRows) {
        if (candidate.command !== row.command) continue;
        const target = rowKeybindingTarget(candidate);
        const signature = `${target.command}\u0000${target.key}\u0000${target.when ?? ""}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        targets.push(target);
      }
      if (targets.length === 0) {
        targets.push(rowKeybindingTarget(row));
      }
      setSavingCommand(row.command);
      void (async () => {
        for (const target of targets) {
          await removeKeybindingTarget(target);
        }
      })()
        .catch((error: unknown) => {
          toastManager.add({
            title: uiText("Unable to remove keybinding", undefined, undefined, uiLocale),
            description:
              error instanceof Error
                ? error.message
                : uiText("The keybinding was not removed.", undefined, undefined, uiLocale),
            type: "error",
          });
        })
        .finally(() => {
          setSavingCommand(null);
        });
    },
    [allRows, removeKeybindingTarget, uiLocale],
  );

  const bindingsCount = (
    <span className="text-2xs text-muted-foreground">
      {rows.length + (isAddingBinding ? 1 : 0)}{" "}
      {rows.length + (isAddingBinding ? 1 : 0) === 1
        ? uiText("binding", undefined, undefined, uiLocale)
        : uiText("bindings", undefined, undefined, uiLocale)}
    </span>
  );

  return (
    <SettingsPageContainer title={uiText("Keyboard", undefined, undefined, uiLocale)} width="wide">
      <SettingsSection
        headerAction={
          <div className="flex items-center gap-1.5">
            <ExpandableHeaderSearch
              query={query}
              onChange={setQuery}
              isOpen={isSearchOpen}
              onOpenChange={setIsSearchOpen}
              inputRef={searchInputRef}
              collapsedAccessory={bindingsCount}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                    onClick={() => setIsAddingBinding(true)}
                    aria-label={uiText("Add keybinding", undefined, undefined, uiLocale)}
                  >
                    <PlusIcon className="size-3" />
                  </Button>
                }
              />
              <TooltipPopup side="top">
                {uiText("Add keybinding", undefined, undefined, uiLocale)}
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                    disabled={!keybindingsConfigPath}
                    onClick={openKeybindingsFile}
                    aria-label={
                      canOpenLocalEditor
                        ? uiText("Open keybindings.json", undefined, undefined, uiLocale)
                        : uiText("Copy keybindings.json path", undefined, undefined, uiLocale)
                    }
                  >
                    {canOpenLocalEditor ? (
                      <FileJsonIcon className="size-3" />
                    ) : (
                      <CopyIcon className="size-3" />
                    )}
                  </Button>
                }
              />
              <TooltipPopup side="top">
                {canOpenLocalEditor
                  ? uiText("Open keybindings.json", undefined, undefined, uiLocale)
                  : uiText("Copy keybindings.json path", undefined, undefined, uiLocale)}
              </TooltipPopup>
            </Tooltip>
          </div>
        }
      >
        {!isElectron ? (
          <div className="flex items-start gap-2 border-b border-border-subtle bg-warning/5 px-4 py-2 text-xs text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
            <p>
              {uiText(
                "The browser may take some shortcuts first; the desktop app handles more of them.",
                undefined,
                undefined,
                uiLocale,
              )}
            </p>
          </div>
        ) : null}

        <ScrollArea
          chainVerticalScroll
          scrollFade
          hideScrollbars
          className="w-full max-w-full rounded-none"
        >
          <div className="grid min-w-[680px] grid-cols-[minmax(190px,1.1fr)_minmax(220px,0.85fr)_minmax(210px,1fr)_60px] border-b border-border-subtle bg-muted/25 px-4 py-2 text-2xs font-medium text-muted-foreground">
            <div>{uiText("Command", undefined, undefined, uiLocale)}</div>
            <div>{uiText("Keybinding", undefined, undefined, uiLocale)}</div>
            <div>{uiText("When", undefined, undefined, uiLocale)}</div>
            <div>{uiText("Status", undefined, undefined, uiLocale)}</div>
          </div>
          <div className="min-w-[680px] divide-y divide-border-subtle">
            {isAddingBinding ? (
              <NewKeybindingTableRow
                commandOptions={commandOptions}
                allRows={allRows}
                variables={whenVariables}
                isSaving={savingCommand !== null}
                onSave={saveKeybinding}
                onCancel={() => setIsAddingBinding(false)}
              />
            ) : null}
            {rows.map((row) => (
              <KeybindingTableRow
                key={row.id}
                row={row}
                allRows={allRows}
                variables={whenVariables}
                isSaving={savingCommand === row.command}
                onSave={saveKeybinding}
                onReset={resetKeybinding}
                onRemove={removeKeybinding}
              />
            ))}
            {rows.length === 0 && !isAddingBinding ? (
              <Empty className="md:p-10">
                <EmptyDescription>
                  {query.trim().length > 0
                    ? uiText("No keybindings match your search.", undefined, undefined, uiLocale)
                    : uiText("No keybindings.", undefined, undefined, uiLocale)}
                </EmptyDescription>
              </Empty>
            ) : null}
          </div>
        </ScrollArea>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  buildKeybindingCommandOptions,
  buildKeybindingRows,
  commandLabel,
  formatShortcutLabel,
  keybindingConflictLabels,
  parseWhenExpressionDraft,
};
