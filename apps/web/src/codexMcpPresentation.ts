import { uiText } from "@cafecode/shared/i18n";
import { summarizeToolArguments } from "@cafecode/shared/toolActivity";

export type CodexMcpIcon =
  | "video"
  | "audio"
  | "computer"
  | "code"
  | "globe"
  | "memory"
  | "page"
  | "app";

export type CodexMcpAction =
  | "video_metadata"
  | "video_watch"
  | "video_frames"
  | "video_audio"
  | "video_info"
  | "video_inspect"
  | "computer_use"
  | "computer_reset"
  | "computer_finish"
  | "js_run"
  | "js_reset"
  | "js_finish"
  | "js_setup"
  | "browser_use"
  | "browser_reset"
  | "browser_finish"
  | "memory"
  | "page_create"
  | "page_read"
  | "page_edit"
  | "page_move"
  | "page_use"
  | "mcp_list_resources"
  | "mcp_list_resource_templates"
  | "mcp_read_resource"
  | "connector";

export interface CodexMcpInvocation {
  readonly kind: string;
  readonly action?: CodexMcpAction;
  readonly icon: CodexMcpIcon;
  readonly preview?: string;
  readonly previewPath?: string;
  readonly appName?: string;
  readonly actionLabel?: string;
  readonly argsOmitted?: boolean;
  readonly failed: boolean;
}

export interface CodexMcpHistoryAction {
  readonly action: CodexMcpAction;
  readonly icon: CodexMcpIcon;
  readonly preview?: string;
  readonly previewPath?: string;
  readonly appName?: string;
  readonly actionLabel?: string;
  readonly state: "running" | "completed" | "failed";
}

const MAX_VIDEO_TIMESTAMP_SECONDS = 604_800; // 7 days
const MAX_PREVIEW_TEXT_CHARS = 120;
const MAX_APP_LABEL_CHARS = 80;

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function ownObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .slice(0, Math.max(1_024, maxChars * 4))
    .replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3)}...` : normalized;
}

function humanizeActionName(raw: string): string {
  // Preserve human-written labels such as "Search documentation"; only expand
  // lowercase/snake_case identifiers from tool/action slugs.
  if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u.test(raw)) return raw;
  const words = raw.replaceAll("_", " ").trim();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : raw;
}

export function isMcpToolPayloadFailed(payload: unknown, item: unknown, server: unknown): boolean {
  const payloadStatus = own(payload, "status");
  const itemStatus = own(item, "status");
  if (
    payloadStatus === "declined" ||
    payloadStatus === "failed" ||
    itemStatus === "declined" ||
    itemStatus === "failed"
  ) {
    return true;
  }
  const result = own(item, "result");
  const error = own(item, "error");
  if (
    own(result, "isError") === true ||
    (typeof error === "string" && error.length > 0) ||
    (error !== null && typeof error === "object")
  ) {
    return true;
  }
  // OpenAI's codex_apps proxy can report a nested tool failure inside
  // structuredContent while the outer MCP call returns normally.
  if (server === "codex_apps" || (typeof server === "string" && server.startsWith("codex_apps."))) {
    const structured = ownObject(own(result, "structuredContent"));
    if (structured) {
      if (Array.isArray(own(structured, "content")) && own(structured, "isError") === true) {
        return true;
      }
      const errorData = ownObject(own(structured, "error_data"));
      if (
        typeof own(structured, "error") === "string" &&
        typeof own(structured, "error_code") === "string" &&
        own(errorData, "type") === "mcp_tool_execution_error" &&
        own(ownObject(own(errorData, "result")), "isError") === true
      ) {
        return true;
      }
    }
  }
  return false;
}

function readArguments(
  item: unknown,
  data: unknown,
  rawInput: unknown,
): { readonly omitted: boolean; readonly value: unknown } {
  const raw = own(item, "arguments") ?? own(data, "input") ?? own(rawInput, "tool_input");
  if (raw === undefined) return { omitted: true, value: undefined };
  if (typeof raw === "string") {
    try {
      return { omitted: false, value: raw.length <= 65_536 ? JSON.parse(raw) : null };
    } catch {
      return { omitted: false, value: null };
    }
  }
  return { omitted: false, value: raw };
}

function formatVideoTimestamp(seconds: number): string {
  const totalHundredths = Math.round(seconds * 100);
  const whole = Math.floor(totalHundredths / 100);
  const hundredths = totalHundredths % 100;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const base =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
      : `${minutes}:${String(secs).padStart(2, "0")}`;
  if (hundredths === 0) return base;
  const fraction = String(hundredths).padStart(2, "0").replace(/0+$/u, "");
  return `${base}.${fraction}`;
}

function readFiniteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_VIDEO_TIMESTAMP_SECONDS
    ? value
    : undefined;
}

function formatVideoRangePreview(args: unknown): string | undefined {
  const start = readFiniteNonNegativeNumber(own(args, "start"));
  const end = readFiniteNonNegativeNumber(own(args, "end"));
  if (start !== undefined && end !== undefined && end >= start) {
    return `${formatVideoTimestamp(start)}–${formatVideoTimestamp(end)}`;
  }
  if (start !== undefined) return `${formatVideoTimestamp(start)}–…`;
  if (end !== undefined) return `…–${formatVideoTimestamp(end)}`;
  return undefined;
}

function readVideoViewAction(args: unknown): {
  readonly action: CodexMcpAction;
  readonly icon: CodexMcpIcon;
} {
  const modalities = own(args, "modalities");
  if (!Array.isArray(modalities)) {
    return { action: "video_watch", icon: "video" };
  }
  const length = own(modalities, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    return { action: "video_watch", icon: "video" };
  }
  if (length === 0) {
    return { action: "video_metadata", icon: "video" };
  }
  const normalized = new Set<string>();
  const bound = Math.min(length, 8);
  for (let index = 0; index < bound; index++) {
    const entry = own(modalities, String(index));
    if (typeof entry === "string") {
      const value = entry.slice(0, 64).trim().toLowerCase();
      if (value) normalized.add(value);
    }
  }
  const hasAudio = normalized.has("audio");
  const hasFrames = normalized.has("frames") || normalized.has("video");
  if (hasAudio && !hasFrames) return { action: "video_audio", icon: "audio" };
  if (hasFrames && !hasAudio) return { action: "video_frames", icon: "video" };
  return { action: "video_watch", icon: "video" };
}

function readTitlePreview(args: unknown): string | undefined {
  const title = boundedText(own(args, "title"), MAX_PREVIEW_TEXT_CHARS);
  return title ? summarizeToolArguments(title) : undefined;
}

function readConnectorPreview(args: unknown): string | undefined {
  for (const key of ["query", "q", "title", "name", "subject", "path", "url"] as const) {
    const raw = own(args, key);
    if (typeof raw !== "string") continue;
    const bounded = raw.slice(0, 4_096).trim();
    if (!bounded || /^sediment:\/\//iu.test(bounded)) continue;
    return summarizeToolArguments(bounded);
  }
  return undefined;
}

function isCafeReservedServer(server: string): boolean {
  return (
    /^cafe[-_]code(?:[-_][a-f0-9]{16})?$/u.test(server) ||
    /^cafe[-_][A-Za-z0-9_-]{22}$/u.test(server) ||
    /^cafe[-_]visualizations[-_][A-Za-z0-9_-]{22}$/u.test(server)
  );
}

function isSearchServiceTool(server: unknown, tool: unknown, connectorId: unknown): boolean {
  if (connectorId === "connector_openai_search_service") return true;
  if (
    server === "codex_apps" &&
    typeof tool === "string" &&
    /^search_service(?:__service[a-z0-9_]*)?\./u.test(tool)
  ) {
    return true;
  }
  if (
    typeof server === "string" &&
    /^codex_apps\.search_service(?:__service[a-z0-9_]*)?$/u.test(server)
  ) {
    return true;
  }
  return false;
}

const ENCODED_VIDEO_PATTERN =
  /^(?:mcp__)?codex_apps(?:__|\.)video_understanding[._](?<action>[a-z][a-z0-9_]{0,63})$/u;
const ENCODED_CUA_PATTERN = /^(?:mcp__)?cua_repl(?:__|\.)(?<action>js|js_reset|turn_ended)$/u;
const ENCODED_NODE_REPL_PATTERN =
  /^(?:mcp__)?node_repl(?:__|\.)(?<action>js|js_reset|turn_ended|js_add_node_module_dir)$/u;
const ENCODED_DREAM_MEMORY_PATTERN =
  /^(?:mcp__)?codex_apps(?:__|\.)codex_dream_memory[._][a-z][a-z0-9_]{0,63}$/u;
const ENCODED_MCP_RESOURCE_PATTERN =
  /^(?:mcp__)?(?:codex|mcp_utils)(?:__|\.)(?<action>list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/u;

function resolvePageAction(rawAction: string | undefined): CodexMcpAction {
  const stripped = rawAction?.replace(/^(?:chatgpt_space[._]|pages_)/u, "");
  switch (stripped) {
    case "create_space":
    case "create_page":
    case "create_canvas":
    case "create_presentation":
    case "create_spreadsheet":
      return "page_create";
    case "read_page":
    case "read_page_changes":
      return "page_read";
    case "edit_page":
    case "patch_page":
      return "page_edit";
    case "move_page":
      return "page_move";
    default:
      return "page_use";
  }
}

/** Presentation only: match retained invocation metadata, never titles, detail
 * prose or result text. A recognized name or appContext grants no server or
 * tool authority. Undefined means no invocation metadata; null explicitly
 * clears a prior match. */
export function readCodexMcpInvocation(payload: unknown): CodexMcpInvocation | null | undefined {
  const itemType = own(payload, "itemType");
  if (itemType !== "mcp_tool_call" && itemType !== "dynamic_tool_call") return undefined;
  const data = own(payload, "data");
  const item = own(data, "item");
  const rawInput = own(data, "rawInput");
  const rawServer = own(item, "server") ?? own(item, "namespace");
  const rawTool = own(item, "tool");
  const rawName = own(data, "toolName") ?? own(data, "tool") ?? own(rawInput, "tool_name");
  if (rawServer === undefined && rawTool === undefined && rawName === undefined) return undefined;

  const server = typeof rawServer === "string" && rawServer.length <= 512 ? rawServer : undefined;
  const tool = typeof rawTool === "string" && rawTool.length <= 512 ? rawTool : undefined;
  const name = typeof rawName === "string" && rawName.length <= 512 ? rawName : undefined;
  const appContext = ownObject(own(item, "appContext"));
  const connectorId = boundedText(own(appContext, "connectorId"), 128);
  const appName = boundedText(own(appContext, "appName"), MAX_APP_LABEL_CHARS);
  const appActionName = boundedText(own(appContext, "actionName"), MAX_APP_LABEL_CHARS);

  if (server && isCafeReservedServer(server)) return null;
  if (isSearchServiceTool(server, tool, connectorId)) return null;

  const effectiveServer =
    server ?? (name && /^(?:mcp__)?codex_apps(?:__|\.)/u.test(name) ? "codex_apps" : undefined);
  const failed = isMcpToolPayloadFailed(payload, item, effectiveServer);
  const args = readArguments(item, data, rawInput);
  const hasStructured = rawServer !== undefined || rawTool !== undefined;

  // 1. Video Understanding (codex_apps.video_understanding.* / connector_openai_video_tool)
  let videoActionName: string | undefined;
  if (hasStructured) {
    if (
      server === "codex_apps" &&
      (tool?.startsWith("video_understanding.") || connectorId === "connector_openai_video_tool")
    ) {
      videoActionName = tool?.startsWith("video_understanding.")
        ? tool.slice("video_understanding.".length)
        : (appActionName ?? tool ?? "");
    } else if (server === "codex_apps.video_understanding" && tool !== undefined) {
      videoActionName = tool;
    }
  } else if (name) {
    videoActionName = ENCODED_VIDEO_PATTERN.exec(name)?.groups?.action;
  }
  if (videoActionName !== undefined) {
    if (videoActionName === "get_metadata") {
      if (args.omitted) {
        return {
          kind: "video_metadata",
          action: "video_metadata",
          icon: "video",
          argsOmitted: true,
          failed,
        };
      }
      const rawPath = own(args.value, "path");
      const previewPath = boundedText(rawPath, 1_024);
      return {
        kind: "video_metadata",
        action: "video_metadata",
        icon: "video",
        ...(previewPath ? { previewPath } : {}),
        failed,
      };
    }
    if (videoActionName === "video_view") {
      if (args.omitted) {
        return { kind: "video_view", icon: "video", argsOmitted: true, failed };
      }
      const { action, icon } = readVideoViewAction(args.value);
      const preview = formatVideoRangePreview(args.value);
      return {
        kind: "video_view",
        action,
        icon,
        ...(preview ? { preview } : {}),
        failed,
      };
    }
    if (videoActionName === "video_tool_info") {
      return { kind: "video_info", action: "video_info", icon: "video", failed };
    }
    return { kind: "video_inspect", action: "video_inspect", icon: "video", failed };
  }

  // 2. Codex Computer Use (cua_repl)
  let cuaAction: string | undefined;
  if (hasStructured) {
    if (server === "cua_repl" && (tool === "js" || tool === "js_reset" || tool === "turn_ended")) {
      cuaAction = tool;
    }
  } else if (name) {
    cuaAction = ENCODED_CUA_PATTERN.exec(name)?.groups?.action;
  }
  if (cuaAction !== undefined) {
    if (cuaAction === "js_reset") {
      return { kind: "computer_reset", action: "computer_reset", icon: "computer", failed };
    }
    if (cuaAction === "turn_ended") {
      return { kind: "computer_finish", action: "computer_finish", icon: "computer", failed };
    }
    if (args.omitted) {
      return {
        kind: "computer_use",
        action: "computer_use",
        icon: "computer",
        argsOmitted: true,
        failed,
      };
    }
    const preview = readTitlePreview(args.value);
    return {
      kind: "computer_use",
      action: "computer_use",
      icon: "computer",
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  // 3. Codex Node REPL (node_repl — shared JS runtime used for Sky, browser, and local scripts)
  let nodeReplAction: string | undefined;
  if (hasStructured) {
    if (
      server === "node_repl" &&
      (tool === "js" ||
        tool === "js_reset" ||
        tool === "turn_ended" ||
        tool === "js_add_node_module_dir")
    ) {
      nodeReplAction = tool;
    }
  } else if (name) {
    nodeReplAction = ENCODED_NODE_REPL_PATTERN.exec(name)?.groups?.action;
  }
  if (nodeReplAction !== undefined) {
    if (nodeReplAction === "js_reset") {
      return { kind: "js_reset", action: "js_reset", icon: "code", failed };
    }
    if (nodeReplAction === "turn_ended") {
      return { kind: "js_finish", action: "js_finish", icon: "code", failed };
    }
    if (nodeReplAction === "js_add_node_module_dir") {
      return { kind: "js_setup", action: "js_setup", icon: "code", failed };
    }
    if (args.omitted) {
      return {
        kind: "js_run",
        action: "js_run",
        icon: "code",
        argsOmitted: true,
        failed,
      };
    }
    const preview = readTitlePreview(args.value);
    return {
      kind: "js_run",
      action: "js_run",
      icon: "code",
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  // 4. Codex Browser connector (connector_openai_browser / codex_apps.browser.*)
  let browserAction: string | undefined;
  if (
    hasStructured &&
    server === "codex_apps" &&
    (connectorId === "connector_openai_browser" ||
      tool === "browser.js" ||
      tool === "browser.js_reset" ||
      tool === "browser.turn_ended")
  ) {
    const stripped = tool?.startsWith("browser.") ? tool.slice("browser.".length) : tool;
    browserAction = appActionName ?? stripped ?? "js";
  }
  if (browserAction !== undefined) {
    if (browserAction === "js_reset") {
      return { kind: "browser_reset", action: "browser_reset", icon: "globe", failed };
    }
    if (browserAction === "turn_ended") {
      return { kind: "browser_finish", action: "browser_finish", icon: "globe", failed };
    }
    if (args.omitted) {
      return {
        kind: "browser_use",
        action: "browser_use",
        icon: "globe",
        argsOmitted: true,
        failed,
      };
    }
    const preview = readTitlePreview(args.value);
    return {
      kind: "browser_use",
      action: "browser_use",
      icon: "globe",
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  // 4. Codex Dream Memory (codex_apps.codex_dream_memory.* / connector_openai_codex_dream_memory)
  const isDreamMemory = hasStructured
    ? server === "codex_apps" &&
      (connectorId === "connector_openai_codex_dream_memory" ||
        tool?.startsWith("codex_dream_memory."))
    : name !== undefined && ENCODED_DREAM_MEMORY_PATTERN.test(name);
  if (isDreamMemory) {
    return { kind: "memory", action: "memory", icon: "memory", failed };
  }

  // 5. OpenAI Pages (connector_openai_pages / codex_apps.chatgpt_space.*)
  const isPages =
    hasStructured &&
    (connectorId === "connector_openai_pages" ||
      (server === "codex_apps" &&
        tool !== undefined &&
        (tool.startsWith("chatgpt_space.") || tool.startsWith("chatgpt_space_"))));
  if (isPages) {
    const action = resolvePageAction(appActionName ?? tool);
    if (args.omitted) {
      return { kind: `page:${action}`, action, icon: "page", argsOmitted: true, failed };
    }
    const preview =
      readTitlePreview(args.value) ??
      (() => {
        const nameValue = boundedText(own(args.value, "name"), MAX_PREVIEW_TEXT_CHARS);
        return nameValue ? summarizeToolArguments(nameValue) : undefined;
      })();
    return {
      kind: `page:${action}`,
      action,
      icon: "page",
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  // 6. Codex built-in MCP resource tools (list_mcp_resources / list_mcp_resource_templates / read_mcp_resource)
  let mcpResourceAction: string | undefined;
  if (hasStructured) {
    if (
      !appContext &&
      server !== "codex_apps" &&
      (tool === "list_mcp_resources" ||
        tool === "list_mcp_resource_templates" ||
        tool === "read_mcp_resource")
    ) {
      const argServer = boundedText(own(args.value, "server"), 256);
      const matchesCodexDefault = server === "codex";
      const matchesTargetServer =
        server !== undefined &&
        (args.omitted ||
          (argServer === server &&
            (tool !== "read_mcp_resource" || typeof own(args.value, "uri") === "string")));
      if (matchesCodexDefault || matchesTargetServer) {
        mcpResourceAction = tool;
      }
    }
  } else if (name) {
    mcpResourceAction = ENCODED_MCP_RESOURCE_PATTERN.exec(name)?.groups?.action;
  }
  if (mcpResourceAction !== undefined) {
    if (mcpResourceAction === "read_mcp_resource") {
      if (args.omitted) {
        return {
          kind: "mcp_read_resource",
          action: "mcp_read_resource",
          icon: "page",
          argsOmitted: true,
          failed,
        };
      }
      const rawUri = own(args.value, "uri");
      const boundedUri = typeof rawUri === "string" ? rawUri.slice(0, 4_096).trim() : "";
      const preview =
        boundedUri && !/^sediment:\/\//iu.test(boundedUri)
          ? summarizeToolArguments(boundedUri)
          : undefined;
      return {
        kind: "mcp_read_resource",
        action: "mcp_read_resource",
        icon: "page",
        ...(preview ? { preview } : {}),
        failed,
      };
    }
    const action: CodexMcpAction =
      mcpResourceAction === "list_mcp_resource_templates"
        ? "mcp_list_resource_templates"
        : "mcp_list_resources";
    if (args.omitted) {
      const fallbackTarget =
        server && server !== "codex" && !isCafeReservedServer(server)
          ? summarizeToolArguments(server)
          : undefined;
      return {
        kind: action,
        action,
        icon: "app",
        ...(fallbackTarget ? { preview: fallbackTarget } : {}),
        argsOmitted: true,
        failed,
      };
    }
    const rawTarget =
      own(args.value, "server") ?? (server && server !== "codex" ? server : undefined);
    const boundedTarget = boundedText(rawTarget, MAX_APP_LABEL_CHARS);
    const preview =
      boundedTarget && boundedTarget !== "codex" && !isCafeReservedServer(boundedTarget)
        ? summarizeToolArguments(boundedTarget)
        : undefined;
    return {
      kind: action,
      action,
      icon: "app",
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  // 7. Generic Codex App Connector metadata (item.appContext)
  if (hasStructured && appName) {
    const actionLabel = appActionName ? humanizeActionName(appActionName) : undefined;
    const kind = `connector:${connectorId ?? appName}:${actionLabel ?? ""}`;
    if (args.omitted) {
      return {
        kind,
        action: "connector",
        icon: "app",
        appName,
        ...(actionLabel ? { actionLabel } : {}),
        argsOmitted: true,
        failed,
      };
    }
    const preview = readConnectorPreview(args.value);
    return {
      kind,
      action: "connector",
      icon: "app",
      appName,
      ...(actionLabel ? { actionLabel } : {}),
      ...(preview ? { preview } : {}),
      failed,
    };
  }

  return null;
}

export function finalizeCodexMcpAction(
  invocation: CodexMcpInvocation,
  state: "running" | "completed" | "failed",
): CodexMcpHistoryAction {
  const action: CodexMcpAction =
    invocation.action ?? (invocation.kind === "video_view" ? "video_watch" : "video_inspect");
  return {
    action,
    icon: invocation.icon,
    ...(invocation.preview ? { preview: invocation.preview } : {}),
    ...(invocation.previewPath ? { previewPath: invocation.previewPath } : {}),
    ...(invocation.appName ? { appName: invocation.appName } : {}),
    ...(invocation.actionLabel ? { actionLabel: invocation.actionLabel } : {}),
    state,
  };
}

export function codexMcpHistoryTitle(entry: CodexMcpHistoryAction): string {
  const { state } = entry;
  switch (entry.action) {
    case "video_metadata":
      return uiText(
        "{state, select, running {Reading video metadata} completed {Read video metadata} other {Could not read video metadata}}",
        { state },
      );
    case "video_watch":
      return uiText(
        "{state, select, running {Watching video} completed {Watched video} other {Could not watch video}}",
        { state },
      );
    case "video_frames":
      return uiText(
        "{state, select, running {Viewing video frames} completed {Viewed video frames} other {Could not view video frames}}",
        { state },
      );
    case "video_audio":
      return uiText(
        "{state, select, running {Listening to video audio} completed {Listened to video audio} other {Could not listen to video audio}}",
        { state },
      );
    case "video_info":
      return uiText(
        "{state, select, running {Checking video tool info} completed {Checked video tool info} other {Could not check video tool info}}",
        { state },
      );
    case "video_inspect":
      return uiText(
        "{state, select, running {Inspecting video} completed {Inspected video} other {Could not inspect video}}",
        { state },
      );
    case "computer_use":
      return uiText(
        "{state, select, running {Using computer} completed {Used computer} other {Could not use computer}}",
        { state },
      );
    case "computer_reset":
      return uiText(
        "{state, select, running {Resetting computer session} completed {Reset computer session} other {Could not reset computer session}}",
        { state },
      );
    case "computer_finish":
      return uiText(
        "{state, select, running {Finishing computer session} completed {Finished computer session} other {Could not finish computer session}}",
        { state },
      );
    case "js_run":
      return uiText(
        "{state, select, running {Running JavaScript} completed {Ran JavaScript} other {Could not run JavaScript}}",
        { state },
      );
    case "js_reset":
      return uiText(
        "{state, select, running {Resetting JavaScript session} completed {Reset JavaScript session} other {Could not reset JavaScript session}}",
        { state },
      );
    case "js_finish":
      return uiText(
        "{state, select, running {Finishing JavaScript session} completed {Finished JavaScript session} other {Could not finish JavaScript session}}",
        { state },
      );
    case "js_setup":
      return uiText(
        "{state, select, running {Configuring JavaScript session} completed {Configured JavaScript session} other {Could not configure JavaScript session}}",
        { state },
      );
    case "browser_use":
      return uiText(
        "{state, select, running {Using browser} completed {Used browser} other {Could not use browser}}",
        { state },
      );
    case "browser_reset":
      return uiText(
        "{state, select, running {Resetting browser session} completed {Reset browser session} other {Could not reset browser session}}",
        { state },
      );
    case "browser_finish":
      return uiText(
        "{state, select, running {Finishing browser session} completed {Finished browser session} other {Could not finish browser session}}",
        { state },
      );
    case "memory":
      return uiText(
        "{state, select, running {Loading Codex memory} completed {Loaded Codex memory} other {Could not load Codex memory}}",
        { state },
      );
    case "page_create":
      return uiText(
        "{state, select, running {Creating page} completed {Created page} other {Could not create page}}",
        { state },
      );
    case "page_read":
      return uiText(
        "{state, select, running {Reading page} completed {Read page} other {Could not read page}}",
        { state },
      );
    case "page_edit":
      return uiText(
        "{state, select, running {Updating page} completed {Updated page} other {Could not update page}}",
        { state },
      );
    case "page_move":
      return uiText(
        "{state, select, running {Moving page} completed {Moved page} other {Could not move page}}",
        { state },
      );
    case "page_use":
      return uiText(
        "{state, select, running {Working with page} completed {Worked with page} other {Could not work with page}}",
        { state },
      );
    case "mcp_list_resources":
      return uiText(
        "{state, select, running {Listing MCP resources} completed {Listed MCP resources} other {Could not list MCP resources}}",
        { state },
      );
    case "mcp_list_resource_templates":
      return uiText(
        "{state, select, running {Listing MCP resource templates} completed {Listed MCP resource templates} other {Could not list MCP resource templates}}",
        { state },
      );
    case "mcp_read_resource":
      return uiText(
        "{state, select, running {Reading MCP resource} completed {Read MCP resource} other {Could not read MCP resource}}",
        { state },
      );
    case "connector": {
      const app = entry.appName ?? "App";
      if (entry.actionLabel) {
        return uiText(
          "{state, select, running {Running {app} · {action}} completed {{app} · {action}} other {{app} · {action} failed}}",
          { state, app, action: entry.actionLabel },
        );
      }
      return uiText(
        "{state, select, running {Using {app}} completed {Used {app}} other {{app} failed}}",
        { state, app },
      );
    }
  }
}
