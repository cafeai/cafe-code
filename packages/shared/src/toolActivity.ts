import type { ToolLifecycleItemType, WorkLogWebAction } from "@cafecode/contracts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const TOOL_ARGUMENT_PREVIEW_MAX_CHARS = 400;
const TOOL_ARGUMENT_PREVIEW_MAX_DEPTH = 4;
const TOOL_ARGUMENT_PREVIEW_MAX_KEYS = 16;
const TOOL_ARGUMENT_PREVIEW_MAX_ARRAY_ITEMS = 12;

// cua_repl.js has a dedicated, model-written public caption. Only admit a
// short line of prose. A path, URL, code fragment, control, credential-shaped
// value or oversized title loses the whole caption, never just its suffix.
export function computerUseCaption(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 120 ||
    !/^\p{L}[\p{L}\p{M}\p{N} '’–—,-]*$/u.test(value) ||
    /(?:[A-Za-z0-9-]{24}|\d{5}|\b(?:bearer|authorization|password|passcode|secret|token|api[ -]?key|otp|sk-\w+|ghp)\b)/iu.test(
      value,
    )
  )
    return;
  return value.trim().replace(/ +/gu, " ");
}

function isSensitiveToolArgumentKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/giu, "").toLowerCase();
  return (
    normalized === "auth" ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized === "headers" ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("credential") ||
    normalized.endsWith("credentials") ||
    normalized.endsWith("password") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("token")
  );
}

function sanitizeToolArgumentText(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .replace(/(authorization:\s*bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu, "$1[redacted]")
    .replace(/\b(?:npm_|sk-)[A-Za-z0-9_-]{16,}\b/gu, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim();
}

function sanitizeToolArgumentPreview(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "string") {
    return sanitizeToolArgumentText(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[circular]";
  }
  if (depth >= TOOL_ARGUMENT_PREVIEW_MAX_DEPTH) {
    return Array.isArray(value) ? "[array omitted]" : "[object omitted]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const preview = value
      .slice(0, TOOL_ARGUMENT_PREVIEW_MAX_ARRAY_ITEMS)
      .map((entry) => sanitizeToolArgumentPreview(entry, depth + 1, seen));
    if (value.length > TOOL_ARGUMENT_PREVIEW_MAX_ARRAY_ITEMS) {
      preview.push(`[${value.length - TOOL_ARGUMENT_PREVIEW_MAX_ARRAY_ITEMS} more items]`);
    }
    return preview;
  }

  const preview: Record<string, unknown> = {};
  const entries = Object.entries(value);
  for (const [key, entryValue] of entries.slice(0, TOOL_ARGUMENT_PREVIEW_MAX_KEYS)) {
    preview[key] = isSensitiveToolArgumentKey(key)
      ? "[redacted]"
      : sanitizeToolArgumentPreview(entryValue, depth + 1, seen);
  }
  if (entries.length > TOOL_ARGUMENT_PREVIEW_MAX_KEYS) {
    preview.omittedKeyCount = entries.length - TOOL_ARGUMENT_PREVIEW_MAX_KEYS;
  }
  return preview;
}

/**
 * Builds a compact user-visible preview of provider tool arguments.
 *
 * Provider MCP/dynamic-tool inputs are untrusted and can contain both very
 * large values and credentials. Keep this presentation bounded and redact
 * common secret-bearing keys before it is copied into the durable work log.
 */
export function summarizeToolArguments(
  value: unknown,
  maxChars = TOOL_ARGUMENT_PREVIEW_MAX_CHARS,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const record = asRecord(value);
  if (record && Object.keys(record).length === 0) {
    return undefined;
  }
  if (Array.isArray(value) && value.length === 0) {
    return undefined;
  }
  const sanitized = sanitizeToolArgumentPreview(value, 0, new WeakSet<object>());
  const serialized =
    typeof sanitized === "string" ? sanitized : (JSON.stringify(sanitized) ?? undefined);
  const normalized = asTrimmedString(serialized);
  if (!normalized) {
    return undefined;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3)}...` : normalized;
}

function normalizeCommandValue(value: unknown): string | undefined {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts = value
    .map((entry) => asTrimmedString(entry))
    .filter((entry): entry is string => entry !== undefined);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function stripTrailingExitCode(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code \d+>)\s*$/iu.exec(trimmed);
  const output = match?.groups?.output?.trim() ?? trimmed;
  return output.length > 0 ? output : undefined;
}

function trimMatchingOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    const unquoted = trimmed.slice(1, -1).trim();
    return unquoted.length > 0 ? unquoted : trimmed;
  }
  return trimmed;
}

function executableBasename(value: string): string | null {
  const trimmed = trimMatchingOuterQuotes(value);
  if (trimmed.length === 0) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const last = segments.at(-1)?.trim() ?? "";
  return last.length > 0 ? last.toLowerCase() : null;
}

function splitExecutableAndRest(value: string): { executable: string; rest: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed.charAt(0);
    const closeIndex = trimmed.indexOf(quote, 1);
    if (closeIndex <= 0) {
      return null;
    }
    return {
      executable: trimmed.slice(0, closeIndex + 1),
      rest: trimmed.slice(closeIndex + 1).trim(),
    };
  }

  const firstWhitespace = trimmed.search(/\s/);
  if (firstWhitespace < 0) {
    return {
      executable: trimmed,
      rest: "",
    };
  }

  return {
    executable: trimmed.slice(0, firstWhitespace),
    rest: trimmed.slice(firstWhitespace).trim(),
  };
}

const SHELL_WRAPPER_SPECS = [
  {
    executables: ["pwsh", "pwsh.exe", "powershell", "powershell.exe"],
    wrapperFlagPattern: /(?:^|\s)-command\s+/i,
  },
  {
    executables: ["cmd", "cmd.exe"],
    wrapperFlagPattern: /(?:^|\s)\/c\s+/i,
  },
  {
    executables: ["bash", "sh", "zsh"],
    wrapperFlagPattern: /(?:^|\s)-(?:l)?c\s+/i,
  },
] as const;

function findShellWrapperSpec(shell: string) {
  return SHELL_WRAPPER_SPECS.find((spec) =>
    (spec.executables as ReadonlyArray<string>).includes(shell),
  );
}

function unwrapCommandRemainder(value: string, wrapperFlagPattern: RegExp): string | null {
  const match = wrapperFlagPattern.exec(value);
  if (!match) {
    return null;
  }

  const command = value.slice(match.index + match[0].length).trim();
  if (command.length === 0) {
    return null;
  }

  const unwrapped = trimMatchingOuterQuotes(command);
  return unwrapped.length > 0 ? unwrapped : null;
}

/** Show the command itself instead of the shell that launched it. */
export function unwrapKnownShellCommandWrapper(value: string): string {
  const split = splitExecutableAndRest(value);
  if (!split || split.rest.length === 0) {
    return value;
  }

  const shell = executableBasename(split.executable);
  if (!shell) {
    return value;
  }

  const spec = findShellWrapperSpec(shell);
  if (!spec) {
    return value;
  }

  return unwrapCommandRemainder(split.rest, spec.wrapperFlagPattern) ?? value;
}

function extractCommandFromTitle(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const backtickMatch = /`([^`]+)`/u.exec(title);
  return backtickMatch?.[1]?.trim() || undefined;
}

/**
 * One inert line naming saved work: the description or command its full row
 * shows, else its detail. Pass invocation fields only, never output.
 */
export function toolActivityPreviewLine(
  input: {
    readonly description?: string | null;
    readonly command?: string | null;
    readonly detail?: string | null;
  },
  maxLength: number,
): string | undefined {
  const command = asTrimmedString(input.command);
  const source =
    asTrimmedString(input.description) ??
    // Unwrap before shortening, while the wrapper still has its closing quote.
    (command
      ? unwrapKnownShellCommandWrapper(command)
      : stripTrailingExitCode(input.detail ?? undefined));
  return toolTextPreviewLine(source, maxLength);
}

function toolTextPreviewLine(source: string | undefined, maxLength: number): string | undefined {
  const line = source && sanitizeToolArgumentText(source);
  if (!line) return undefined;
  if (line.length <= maxLength) return line;
  // Do not leave half of a surrogate pair in front of the ellipsis.
  const prefix = line.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/u, "");
  return `${prefix.trimEnd()}…`;
}

function ownValue(value: unknown, key: string | number): unknown {
  if (
    value === null ||
    typeof value !== "object" ||
    (Array.isArray(value) && typeof key !== "number")
  ) {
    return undefined;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function boundedTrimmedString(value: unknown, maxLength: number): string | undefined {
  const trimmed = asTrimmedString(value);
  return trimmed !== undefined && trimmed.length <= maxLength ? trimmed : undefined;
}

const MCP_TOOL_NAME_MAX_CHARS = 160;
const ACP_MCP_IDENTIFIER_MAX_CHARS = 512;

export interface AcpMcpToolCall {
  readonly server: string;
  readonly tool: string;
  readonly arguments?: unknown;
}

function extractDirectToolCommand(data: Record<string, unknown> | undefined): string | undefined {
  const item = asRecord(ownValue(data, "item"));
  const itemInput = asRecord(ownValue(item, "input"));
  const itemResult = asRecord(ownValue(item, "result"));
  const rawInput = asRecord(ownValue(data, "rawInput"));
  const candidates = [
    normalizeCommandValue(ownValue(item, "command")),
    normalizeCommandValue(ownValue(itemInput, "command")),
    normalizeCommandValue(ownValue(itemInput, "CommandLine")),
    normalizeCommandValue(ownValue(itemResult, "command")),
    normalizeCommandValue(ownValue(data, "command")),
    normalizeCommandValue(ownValue(rawInput, "command")),
    normalizeCommandValue(ownValue(rawInput, "CommandLine")),
    normalizeCommandValue(ownValue(rawInput, "commandLine")),
    normalizeCommandValue(ownValue(rawInput, "command_line")),
  ];
  const direct = candidates.find((candidate) => candidate !== undefined);
  if (direct) {
    return direct;
  }
  const executable = asTrimmedString(ownValue(rawInput, "executable"));
  const args = normalizeCommandValue(ownValue(rawInput, "args"));
  if (executable && args) {
    return `${executable} ${args}`;
  }
  if (executable) {
    return executable;
  }
  return undefined;
}

/**
 * Antigravity CLI routes lazy MCP tool calls through `call_mcp_tool` with ACP
 * `kind: "execute"` and PascalCase `{ ServerName, ToolName, Arguments }` in
 * `rawInput`. Recognize that structured wrapper only when no shell command
 * fields are present so real command executions can never be misclassified.
 */
export function extractAcpMcpToolCall(data: unknown): AcpMcpToolCall | undefined {
  const record = asRecord(data);
  if (!record || extractDirectToolCommand(record) !== undefined) {
    return undefined;
  }
  const rawInput = asRecord(ownValue(record, "rawInput"));
  if (!rawInput) {
    return undefined;
  }
  const server = boundedTrimmedString(
    ownValue(rawInput, "ServerName"),
    ACP_MCP_IDENTIFIER_MAX_CHARS,
  );
  const tool = boundedTrimmedString(ownValue(rawInput, "ToolName"), ACP_MCP_IDENTIFIER_MAX_CHARS);
  if (!server || !tool) {
    return undefined;
  }
  const args = ownValue(rawInput, "Arguments");
  return {
    server,
    tool,
    ...(args !== undefined ? { arguments: args } : {}),
  };
}

export function formatMcpToolCallDetail(input: {
  readonly server?: string | undefined;
  readonly tool?: string | undefined;
  readonly arguments?: unknown;
}): string | undefined {
  const parts = [input.server, input.tool]
    .map((part) => (part ? sanitizeToolArgumentText(part) : undefined))
    .filter((part): part is string => Boolean(part));
  const rawName = parts.join(".");
  const toolName =
    rawName.length === 0
      ? undefined
      : rawName.length <= MCP_TOOL_NAME_MAX_CHARS
        ? rawName
        : `${rawName
            .slice(0, MCP_TOOL_NAME_MAX_CHARS - 1)
            .replace(/[\uD800-\uDBFF]$/u, "")
            .trimEnd()}…`;
  const argumentsPreview = summarizeToolArguments(input.arguments);
  if (toolName && argumentsPreview) {
    return `${toolName}: ${argumentsPreview}`;
  }
  return toolName ?? argumentsPreview;
}

function extractToolCommand(data: Record<string, unknown> | undefined, title: string | undefined) {
  const direct = extractDirectToolCommand(data);
  if (direct) {
    return direct;
  }
  if (extractAcpMcpToolCall(data) !== undefined) {
    return undefined;
  }
  return extractCommandFromTitle(title);
}

function maybePathLike(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value.startsWith(".") ||
    /\.(?:[a-z0-9]{1,12})$/iu.test(value)
  ) {
    return value;
  }
  return undefined;
}

function collectPaths(value: unknown, paths: string[], seen: Set<string>, depth: number): void {
  if (depth > 4 || paths.length >= 8) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPaths(entry, paths, seen, depth + 1);
      if (paths.length >= 8) {
        return;
      }
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  for (const key of [
    "path",
    "Path",
    "filePath",
    "relativePath",
    "filename",
    "newPath",
    "oldPath",
  ]) {
    const candidate = maybePathLike(asTrimmedString(record[key]));
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    paths.push(candidate);
    if (paths.length >= 8) {
      return;
    }
  }
  for (const nestedKey of ["locations", "item", "input", "result", "rawInput", "data", "changes"]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectPaths(record[nestedKey], paths, seen, depth + 1);
    if (paths.length >= 8) {
      return;
    }
  }
}

function extractPrimaryPath(data: Record<string, unknown> | undefined): string | undefined {
  const paths: string[] = [];
  collectPaths(data, paths, new Set<string>(), 0);
  return paths[0];
}

function normalizeEquivalentValue(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed) {
    return undefined;
  }
  return trimmed
    .replace(/\s+/gu, " ")
    .replace(/\s+(?:complete|completed|started)\s*$/iu, "")
    .trim();
}

function isEquivalent(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = normalizeEquivalentValue(left)?.toLowerCase();
  const normalizedRight = normalizeEquivalentValue(right)?.toLowerCase();
  return normalizedLeft !== undefined && normalizedLeft === normalizedRight;
}

function webInput(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, 4_096).trim() || undefined : undefined;
}

function webPageLocation(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//iu.test(value)) return undefined;
  try {
    const url = new URL(value);
    // Do not echo credentials, signed query parameters or fragment data.
    return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

/** Codex calls every native browsing step webSearch. Its top-level query is
 * display prose (even a quoted pattern or a shortened batch). Read the actual
 * request, never results, for both live and retained work. */
export function readCodexWebActivity(
  item: unknown,
  maxLength = TOOL_ARGUMENT_PREVIEW_MAX_CHARS,
):
  | {
      readonly action: WorkLogWebAction;
      readonly detail: string | undefined;
    }
  | undefined {
  if (ownValue(item, "type") !== "webSearch") return undefined;
  const action = ownValue(item, "action");
  const query = webInput(ownValue(item, "query"));
  const type = ownValue(action, "type");
  switch (type) {
    case "search": {
      const queries = ownValue(action, "queries");
      const batch: string[] = [];
      if (Array.isArray(queries)) {
        // As with web.run, preview at most three queries. The saved work
        // reader selects only these indices, even for a very large batch.
        for (let i = 0; i < 3; i++) {
          const text = webInput(ownValue(queries, i));
          if (text) batch.push(text);
        }
      }
      return {
        action: type,
        detail: toolTextPreviewLine(
          batch.join(" · ") || webInput(ownValue(action, "query")) || query,
          maxLength,
        ),
      };
    }
    case "openPage":
      return {
        action: type,
        detail: toolTextPreviewLine(
          webPageLocation(webInput(ownValue(action, "url")) ?? query),
          maxLength,
        ),
      };
    case "findInPage":
      return {
        action: type,
        detail: toolTextPreviewLine(webInput(ownValue(action, "pattern")) ?? query, maxLength),
      };
    default:
      // Starts can lack an action. Older records may still have a query.
      return { action: "browse", detail: toolTextPreviewLine(query, maxLength) };
  }
}

export type SearchToolCategory = "web_search" | "web_fetch" | "file_search";

const FILE_SEARCH_TOOL_NAMES = new Set([
  "search_text",
  "grep",
  "find",
  "glob",
  "rg",
  "ripgrep",
  "grep_search",
  "find_by_name",
  "find_files",
  "search_files",
  "list_files",
  "search_file_content",
]);

const WEB_SEARCH_TOOL_NAMES = new Set([
  "web_search",
  "search_web",
  "google_web_search",
  "websearch",
  "x_search",
]);

const WEB_FETCH_TOOL_NAMES = new Set([
  "fetch_url",
  "web_fetch",
  "webfetch",
  "read_url_content",
  "open_web_page",
  "browse_page",
]);

const FILE_SEARCH_INPUT_KEYS = [
  "pattern",
  "Pattern",
  "glob",
  "Glob",
  "filePattern",
  "file_pattern",
  "include",
  "Includes",
  "path",
  "Path",
  "filePath",
  "directory",
  "dir",
  "SearchPath",
  "SearchDirectory",
  "searchPath",
  "searchDirectory",
  "root",
  "cwd",
  "workspace",
  "Query",
] as const;

const WEB_SEARCH_TITLE_PATTERN =
  /(?:^|[\s:·/_-])(?:web[\s_-]?search|search[\s_-]?(?:the[\s_-]?)?web|google[\s_-]?(?:web[\s_-]?)?search|x[\s_-]?search|websearch|googlesearch|searched\s+the\s+web|searching\s+the\s+web)(?:$|[\s:·/_-])/u;

const WEB_FETCH_TITLE_PATTERN =
  /(?:^|[\s:·/_-])(?:fetch[\s_-]?url|web[\s_-]?fetch|webfetch|read_url_content|open(?:ed|ing)?\s+web\s+page)(?:$|[\s:·/_-])/u;

function hasOwnDefinedStringOrValue(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): boolean {
  if (!record) {
    return false;
  }
  return keys.some((key) => {
    const value = record[key];
    return (
      value !== undefined &&
      value !== null &&
      (typeof value !== "string" || value.trim().length > 0)
    );
  });
}

function hasExplicitFileSearchTitle(normalizedTitle: string | undefined): boolean {
  if (!normalizedTitle) {
    return false;
  }
  if (FILE_SEARCH_TOOL_NAMES.has(normalizedTitle)) {
    return true;
  }
  for (const prefix of [
    "grep ",
    "grep:",
    "grep_search",
    "find ",
    "find_by_name",
    "find_files",
    "glob ",
    "search files",
    "find files",
    "search text",
    "search_text",
  ]) {
    if (normalizedTitle.startsWith(prefix)) {
      return true;
    }
  }
  return (
    normalizedTitle.endsWith(" · search_text") ||
    normalizedTitle.endsWith(" · grep") ||
    normalizedTitle.endsWith(" · find") ||
    normalizedTitle.endsWith(" · glob") ||
    normalizedTitle.endsWith(" · find_files") ||
    normalizedTitle.endsWith(" · grep_search") ||
    normalizedTitle.endsWith(" · find_by_name")
  );
}

/**
 * Distinguishes web search, web page fetches, and local workspace/file search
 * across ACP and persisted `web_search` tool records without treating every
 * ACP `kind: "search"` tool call as a local file search.
 */
export function classifySearchToolActivity(input: {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | null | undefined;
  readonly data?: unknown;
}): SearchToolCategory | null {
  const data = asRecord(input.data);
  const rawInput = asRecord(data?.rawInput);
  const nestedToolInput = asRecord(rawInput?.tool_input);
  const rawOutput = asRecord(data?.rawOutput);
  const rawOutputAction = asRecord(rawOutput?.action);
  const kind = asTrimmedString(data?.kind)?.toLowerCase();
  const normalizedTitle = asTrimmedString(input.title)?.toLowerCase();

  if (input.itemType && input.itemType !== "web_search" && input.itemType !== "dynamic_tool_call") {
    return null;
  }

  const toolNameCandidates = [
    asTrimmedString(data?.nativeToolName),
    asTrimmedString(rawInput?.variant),
    asTrimmedString(rawInput?.tool_name),
    asTrimmedString(rawInput?.toolName),
    asTrimmedString(data?.toolName),
    asTrimmedString(data?.tool),
  ]
    .filter((value): value is string => value !== undefined)
    .map((value) => value.toLowerCase());

  const hasExplicitFileToolName = toolNameCandidates.some((name) =>
    FILE_SEARCH_TOOL_NAMES.has(name),
  );
  const hasExplicitWebSearchName = toolNameCandidates.some((name) =>
    WEB_SEARCH_TOOL_NAMES.has(name),
  );
  const hasExplicitWebFetchName = toolNameCandidates.some((name) => WEB_FETCH_TOOL_NAMES.has(name));
  const hasExplicitWebSearchTitle =
    normalizedTitle !== undefined && WEB_SEARCH_TITLE_PATTERN.test(normalizedTitle);
  const hasExplicitWebFetchTitle =
    normalizedTitle !== undefined && WEB_FETCH_TITLE_PATTERN.test(normalizedTitle);

  const inSearchScope =
    input.itemType === "web_search" ||
    kind === "search" ||
    kind === "fetch" ||
    normalizedTitle === "find" ||
    normalizedTitle === "grep" ||
    hasExplicitFileToolName ||
    hasExplicitWebSearchName ||
    hasExplicitWebFetchName ||
    hasExplicitFileSearchTitle(normalizedTitle) ||
    hasExplicitWebSearchTitle ||
    hasExplicitWebFetchTitle;

  if (!inSearchScope) {
    return null;
  }

  // 1. Explicit file-search signals win before web-search heuristics when kind !== "fetch"
  // so grepping source files for terms like "web_search" stays classified as file search.
  if (kind !== "fetch") {
    const hasFileSignals =
      hasExplicitFileToolName ||
      hasOwnDefinedStringOrValue(rawInput, FILE_SEARCH_INPUT_KEYS) ||
      hasOwnDefinedStringOrValue(nestedToolInput, FILE_SEARCH_INPUT_KEYS) ||
      (Array.isArray(data?.locations) && data.locations.length > 0) ||
      typeof rawOutput?.totalFiles === "number" ||
      Array.isArray(rawOutput?.files) ||
      Array.isArray(rawOutput?.matches) ||
      hasExplicitFileSearchTitle(normalizedTitle);
    if (hasFileSignals) {
      return "file_search";
    }
  }

  // 2. Explicit web-fetch tools & ACP kind: "fetch"
  const rawOutputActionType = asTrimmedString(rawOutputAction?.type)?.toLowerCase();
  if (
    kind === "fetch" ||
    hasExplicitWebFetchName ||
    hasExplicitWebFetchTitle ||
    rawOutputActionType === "open_page" ||
    rawOutputActionType === "fetch"
  ) {
    return "web_fetch";
  }

  // 3. Explicit web-search signals
  const hasWebQuery =
    asTrimmedString(rawInput?.query) !== undefined ||
    asTrimmedString(nestedToolInput?.query) !== undefined ||
    asTrimmedString(rawInput?.q) !== undefined;
  if (
    hasExplicitWebSearchName ||
    rawOutputActionType === "search" ||
    hasExplicitWebSearchTitle ||
    asTrimmedString(rawInput?.domain) !== undefined ||
    ((kind === "search" || input.itemType === "web_search") && hasWebQuery)
  ) {
    return "web_search";
  }

  // 4. URL input without file signals
  if (
    (kind === "search" || input.itemType === "web_search") &&
    (asTrimmedString(rawInput?.url) !== undefined ||
      asTrimmedString(rawInput?.Url) !== undefined ||
      asTrimmedString(nestedToolInput?.url) !== undefined ||
      asTrimmedString(nestedToolInput?.Url) !== undefined)
  ) {
    return "web_fetch";
  }

  // 5. Canonical non-ACP web_search (e.g. Codex/Claude) without ACP kind
  if (input.itemType === "web_search" && kind === undefined) {
    return "web_search";
  }

  // 6. Remaining generic search fallback
  return "file_search";
}

function classifyToolAction(input: {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | undefined;
  readonly data?: Record<string, unknown> | undefined;
}):
  | "mcp_tool_call"
  | "command"
  | "read"
  | "file_change"
  | "web_search"
  | "web_fetch"
  | "file_search"
  | "other" {
  const itemType = input.itemType ?? undefined;
  const kind = asTrimmedString(input.data?.kind)?.toLowerCase();
  const title = asTrimmedString(input.title)?.toLowerCase();
  if (extractAcpMcpToolCall(input.data) !== undefined) {
    return "mcp_tool_call";
  }
  if (itemType === "command_execution" || kind === "execute" || title === "terminal") {
    return "command";
  }
  if (kind === "read" || title === "read file") {
    return "read";
  }
  if (
    itemType === "file_change" ||
    kind === "edit" ||
    kind === "move" ||
    kind === "delete" ||
    kind === "write"
  ) {
    return "file_change";
  }
  return classifySearchToolActivity(input) ?? "other";
}

export interface ToolActivityPresentationInput {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly data?: unknown;
  readonly fallbackSummary?: string | null | undefined;
}

export interface ToolActivityPresentation {
  readonly summary: string;
  readonly detail?: string | undefined;
}

export function deriveToolActivityPresentation(
  input: ToolActivityPresentationInput,
): ToolActivityPresentation {
  const title = asTrimmedString(input.title);
  const detail = stripTrailingExitCode(asTrimmedString(input.detail));
  const fallbackSummary = asTrimmedString(input.fallbackSummary) ?? "Tool";
  const data = asRecord(input.data);
  const rawInput = asRecord(data?.rawInput);
  const nestedToolInput = asRecord(rawInput?.tool_input);
  const rawOutput = asRecord(data?.rawOutput);
  const rawOutputAction = asRecord(rawOutput?.action);
  const acpMcpTool = extractAcpMcpToolCall(data);
  const command = extractToolCommand(data, title);
  const primaryPath = extractPrimaryPath(data);
  const action = classifyToolAction({
    itemType: input.itemType,
    title,
    data,
  });

  if (action === "mcp_tool_call" && acpMcpTool) {
    const mcpDetail = formatMcpToolCallDetail(acpMcpTool);
    return {
      summary: "MCP tool call",
      ...(mcpDetail ? { detail: mcpDetail } : {}),
    };
  }

  if (action === "command") {
    return {
      summary: "Ran command",
      ...(command ? { detail: command } : {}),
    };
  }

  if (action === "read") {
    if (primaryPath) {
      return {
        summary: "Read file",
        detail: primaryPath,
      };
    }
    return {
      summary: "Read file",
    };
  }

  if (action === "file_change") {
    return {
      summary: "Changed files",
      ...(primaryPath ? { detail: primaryPath } : {}),
    };
  }

  if (action === "web_search") {
    const query = summarizeToolArguments(
      asTrimmedString(rawInput?.query) ??
        asTrimmedString(rawInput?.searchTerm) ??
        asTrimmedString(rawInput?.q) ??
        asTrimmedString(nestedToolInput?.query) ??
        asTrimmedString(nestedToolInput?.searchTerm) ??
        asTrimmedString(nestedToolInput?.q) ??
        // Grok 1.0.4's completed web-search update keeps the query beside the
        // sources in rawOutput.action rather than repeating it in rawInput.
        asTrimmedString(rawOutputAction?.query),
    );
    return {
      summary: "Searched the web",
      ...(query ? { detail: query } : {}),
    };
  }

  if (action === "web_fetch") {
    const target = summarizeToolArguments(
      asTrimmedString(rawInput?.url) ??
        asTrimmedString(rawInput?.Url) ??
        asTrimmedString(rawInput?.uri) ??
        asTrimmedString(rawInput?.Uri) ??
        asTrimmedString(nestedToolInput?.url) ??
        asTrimmedString(nestedToolInput?.Url) ??
        asTrimmedString(rawOutputAction?.url) ??
        asTrimmedString(rawInput?.query) ??
        asTrimmedString(rawInput?.prompt),
    );
    return {
      summary: "Opened web page",
      ...(target ? { detail: target } : {}),
    };
  }

  if (action === "file_search") {
    const query = summarizeToolArguments(
      asTrimmedString(rawInput?.pattern) ??
        asTrimmedString(rawInput?.Pattern) ??
        asTrimmedString(rawInput?.query) ??
        asTrimmedString(rawInput?.Query) ??
        asTrimmedString(rawInput?.searchTerm) ??
        asTrimmedString(nestedToolInput?.pattern) ??
        asTrimmedString(nestedToolInput?.query) ??
        asTrimmedString(nestedToolInput?.searchTerm) ??
        asTrimmedString(rawOutputAction?.query),
    );
    return {
      summary: "Searched files",
      ...(query ? { detail: query } : {}),
    };
  }

  if (detail && !isEquivalent(detail, title) && !isEquivalent(detail, fallbackSummary)) {
    return {
      summary: title ?? fallbackSummary,
      detail,
    };
  }

  const nestedToolArguments = summarizeToolArguments(rawInput?.tool_input);
  if (nestedToolArguments) {
    return {
      summary: title ?? fallbackSummary,
      detail: nestedToolArguments,
    };
  }

  return {
    summary: title ?? fallbackSummary,
  };
}
