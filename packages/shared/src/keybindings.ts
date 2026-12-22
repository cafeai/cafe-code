import {
  KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  MAX_WHEN_EXPRESSION_DEPTH,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
  type ServerConfigIssue,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@cafecode/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

type WhenToken =
  | { type: "identifier"; value: string }
  | { type: "not" }
  | { type: "and" }
  | { type: "or" }
  | { type: "lparen" }
  | { type: "rparen" };

export const DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  { key: "enter", command: "composer.submit", when: "composerFocused" },
  { key: "mod+enter", command: "composer.steer", when: "composerFocused" },
  { key: "mod+k", command: "commandPalette.toggle" },
  { key: "mod+shift+f", command: "chat.focus" },
  { key: "mod+n", command: "chat.new" },
  { key: "mod+shift+o", command: "chat.new" },
  { key: "mod+shift+n", command: "chat.newLocal" },
  { key: "mod+shift+m", command: "modelPicker.toggle" },
  { key: "mod+o", command: "editor.openFavorite" },
  { key: "mod+shift+[", command: "thread.previous" },
  { key: "mod+shift+]", command: "thread.next" },
  ...THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+${index + 1}`,
    command,
  })),
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+${index + 1}`,
    command,
    when: "modelPickerOpen",
  })),
];

function normalizeKeyToken(token: string): string {
  if (token === "space") return " ";
  if (token === "esc") return "escape";
  return token;
}

export function parseKeybindingShortcut(value: string): KeybindingShortcut | null {
  const rawTokens = value
    .toLowerCase()
    .split("+")
    .map((token) => token.trim());
  const tokens = [...rawTokens];
  let trailingEmptyCount = 0;
  while (tokens[tokens.length - 1] === "") {
    trailingEmptyCount += 1;
    tokens.pop();
  }
  if (trailingEmptyCount > 0) {
    tokens.push("+");
  }
  if (tokens.some((token) => token.length === 0)) {
    return null;
  }
  if (tokens.length === 0) return null;

  let key: string | null = null;
  let metaKey = false;
  let ctrlKey = false;
  let shiftKey = false;
  let altKey = false;
  let modKey = false;

  for (const token of tokens) {
    switch (token) {
      case "cmd":
      case "meta":
        metaKey = true;
        break;
      case "ctrl":
      case "control":
        ctrlKey = true;
        break;
      case "shift":
        shiftKey = true;
        break;
      case "alt":
      case "option":
        altKey = true;
        break;
      case "mod":
        modKey = true;
        break;
      default: {
        if (key !== null) return null;
        key = normalizeKeyToken(token);
      }
    }
  }

  if (key === null) return null;
  return {
    key,
    metaKey,
    ctrlKey,
    shiftKey,
    altKey,
    modKey,
  };
}

function tokenizeWhenExpression(expression: string): WhenToken[] | null {
  const tokens: WhenToken[] = [];
  let index = 0;

  while (index < expression.length) {
    const current = expression[index];
    if (!current) break;

    if (/\s/.test(current)) {
      index += 1;
      continue;
    }
    if (expression.startsWith("&&", index)) {
      tokens.push({ type: "and" });
      index += 2;
      continue;
    }
    if (expression.startsWith("||", index)) {
      tokens.push({ type: "or" });
      index += 2;
      continue;
    }
    if (current === "!") {
      tokens.push({ type: "not" });
      index += 1;
      continue;
    }
    if (current === "(") {
      tokens.push({ type: "lparen" });
      index += 1;
      continue;
    }
    if (current === ")") {
      tokens.push({ type: "rparen" });
      index += 1;
      continue;
    }

    const identifier = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(expression.slice(index));
    if (!identifier) {
      return null;
    }
    tokens.push({ type: "identifier", value: identifier[0] });
    index += identifier[0].length;
  }

  return tokens;
}

export function parseKeybindingWhenExpression(expression: string): KeybindingWhenNode | null {
  const tokens = tokenizeWhenExpression(expression);
  if (!tokens || tokens.length === 0) return null;
  let index = 0;

  const parsePrimary = (depth: number): KeybindingWhenNode | null => {
    if (depth > MAX_WHEN_EXPRESSION_DEPTH) {
      return null;
    }
    const token = tokens[index];
    if (!token) return null;

    if (token.type === "identifier") {
      index += 1;
      return { type: "identifier", name: token.value };
    }

    if (token.type === "lparen") {
      index += 1;
      const expressionNode = parseOr(depth + 1);
      const closeToken = tokens[index];
      if (!expressionNode || !closeToken || closeToken.type !== "rparen") {
        return null;
      }
      index += 1;
      return expressionNode;
    }

    return null;
  };

  const parseUnary = (depth: number): KeybindingWhenNode | null => {
    let notCount = 0;
    while (tokens[index]?.type === "not") {
      index += 1;
      notCount += 1;
      if (notCount > MAX_WHEN_EXPRESSION_DEPTH) {
        return null;
      }
    }

    let node = parsePrimary(depth);
    if (!node) return null;

    while (notCount > 0) {
      node = { type: "not", node };
      notCount -= 1;
    }

    return node;
  };

  const parseAnd = (depth: number): KeybindingWhenNode | null => {
    let left = parseUnary(depth);
    if (!left) return null;

    while (tokens[index]?.type === "and") {
      index += 1;
      const right = parseUnary(depth);
      if (!right) return null;
      left = { type: "and", left, right };
    }

    return left;
  };

  const parseOr = (depth: number): KeybindingWhenNode | null => {
    let left = parseAnd(depth);
    if (!left) return null;

    while (tokens[index]?.type === "or") {
      index += 1;
      const right = parseAnd(depth);
      if (!right) return null;
      left = { type: "or", left, right };
    }

    return left;
  };

  const ast = parseOr(0);
  if (!ast || index !== tokens.length) return null;
  return ast;
}

export function compileResolvedKeybindingRule(rule: KeybindingRule): ResolvedKeybindingRule | null {
  const shortcut = parseKeybindingShortcut(rule.key);
  if (!shortcut) return null;

  if (rule.when !== undefined) {
    const whenAst = parseKeybindingWhenExpression(rule.when);
    if (!whenAst) return null;
    return {
      command: rule.command,
      shortcut,
      whenAst,
    };
  }

  return {
    command: rule.command,
    shortcut,
  };
}

export function compileResolvedKeybindingsConfig(
  config: ReadonlyArray<KeybindingRule>,
): ResolvedKeybindingsConfig {
  const compiled: ResolvedKeybindingRule[] = [];
  for (const rule of config) {
    const result = compileResolvedKeybindingRule(rule);
    if (result) {
      compiled.push(result);
    }
  }
  return compiled.slice(-MAX_KEYBINDINGS_COUNT);
}

export const DEFAULT_RESOLVED_KEYBINDINGS = compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS);

const decodeKeybindingRule = Schema.decodeUnknownResult(KeybindingRule);

function isSameKeybindingRule(left: KeybindingRule, right: KeybindingRule): boolean {
  return (
    left.command === right.command &&
    left.key === right.key &&
    (left.when ?? undefined) === (right.when ?? undefined)
  );
}

function isRemovedDiffToggleEntry(entry: unknown): boolean {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "command" in entry &&
    (entry as { readonly command?: unknown }).command === "diff.toggle"
  );
}

export function mergeWithDefaultKeybindings(
  custom: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  if (custom.length === 0) {
    return [...DEFAULT_RESOLVED_KEYBINDINGS];
  }
  const overriddenCommands = new Set(custom.map((binding) => binding.command));
  const retainedDefaults = DEFAULT_RESOLVED_KEYBINDINGS.filter(
    (binding) => !overriddenCommands.has(binding.command),
  );
  const merged = [...retainedDefaults, ...custom];
  return merged.length <= MAX_KEYBINDINGS_COUNT ? merged : merged.slice(-MAX_KEYBINDINGS_COUNT);
}

export function applyUpsertKeybindingRule(
  existingRules: ReadonlyArray<KeybindingRule>,
  input: ServerUpsertKeybindingInput,
): ReadonlyArray<KeybindingRule> {
  const rule: KeybindingRule =
    input.when === undefined
      ? { key: input.key, command: input.command }
      : { key: input.key, command: input.command, when: input.when };
  const replaceTarget: KeybindingRule | null = input.replace
    ? input.replace.when === undefined
      ? { key: input.replace.key, command: input.replace.command }
      : { key: input.replace.key, command: input.replace.command, when: input.replace.when }
    : null;
  const nextRules = [
    ...existingRules.filter((entry) =>
      replaceTarget
        ? !isSameKeybindingRule(entry, replaceTarget)
        : !isSameKeybindingRule(entry, rule),
    ),
    rule,
  ];
  return nextRules.length > MAX_KEYBINDINGS_COUNT
    ? nextRules.slice(-MAX_KEYBINDINGS_COUNT)
    : nextRules;
}

export function applyRemoveKeybindingRule(
  existingRules: ReadonlyArray<KeybindingRule>,
  input: ServerRemoveKeybindingInput,
): ReadonlyArray<KeybindingRule> {
  // Reset applies to the stored command, including aliases whose display
  // spelling differs from the saved key and when expression.
  if ("resetToDefault" in input) {
    return existingRules.filter((entry) => entry.command !== input.command);
  }
  const target: KeybindingRule =
    input.when === undefined
      ? { key: input.key, command: input.command }
      : { key: input.key, command: input.command, when: input.when };
  return existingRules.filter((entry) => !isSameKeybindingRule(entry, target));
}

export function parseKeybindingsDocument(raw: string): {
  readonly rules: ReadonlyArray<KeybindingRule>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      rules: [],
      keybindings: [...DEFAULT_RESOLVED_KEYBINDINGS],
      issues: [
        {
          kind: "keybindings.malformed-config",
          message: "Keybindings configuration is not valid JSON.",
        },
      ],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      rules: [],
      keybindings: [...DEFAULT_RESOLVED_KEYBINDINGS],
      issues: [
        {
          kind: "keybindings.malformed-config",
          message: "Keybindings configuration must be a JSON array.",
        },
      ],
    };
  }
  const rules: KeybindingRule[] = [];
  const compiled: ResolvedKeybindingRule[] = [];
  const issues: ServerConfigIssue[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index];
    if (isRemovedDiffToggleEntry(entry)) continue;
    const decoded = decodeKeybindingRule(entry);
    if (Result.isFailure(decoded)) {
      issues.push({
        kind: "keybindings.invalid-entry",
        index,
        message: `Invalid keybinding entry at index ${index}.`,
      });
      continue;
    }
    const resolved = compileResolvedKeybindingRule(decoded.success);
    if (!resolved) {
      issues.push({
        kind: "keybindings.invalid-entry",
        index,
        message: `Invalid shortcut or when-expression at index ${index}.`,
      });
      continue;
    }
    rules.push(decoded.success);
    compiled.push(resolved);
  }
  return {
    rules,
    keybindings: mergeWithDefaultKeybindings(compiled),
    issues,
  };
}
