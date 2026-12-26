import type { WorkLogWebAction } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { summarizeToolArguments } from "@cafecode/shared/toolActivity";
import { isMcpToolPayloadFailed } from "./codexMcpPresentation";

type WebAction = WorkLogWebAction | "images" | "open" | "click" | "find" | "screenshot" | "time";
export interface WebInvocation {
  readonly action?: WebAction;
  readonly preview?: string;
  readonly failed: boolean;
}
export interface WebHistoryAction {
  readonly action: WebAction;
  readonly preview?: string;
  readonly state: "running" | "completed" | "failed";
}

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

const encodedSearchServicePattern =
  /^(?:mcp__)?codex_apps(?:__|\.)search_service(?:__service[a-z0-9_]*)?[._]web_run$/u;
const structuredSearchToolPattern = /^search_service(?:__service[a-z0-9_]*)?\.web_run$/u;
const structuredSearchServerPattern = /^codex_apps\.search_service(?:__service[a-z0-9_]*)?$/u;
const commands = [
  ["system2_search_query", "search", "q"],
  ["search_query", "search", "q"],
  ["image_query", "images", "q"],
  ["open", "open", "ref_id"],
  ["click", "click", undefined],
  ["find", "find", "pattern"],
  ["screenshot", "screenshot", undefined],
  ["time", "time", "utc_offset"],
] as const;

/** Presentation only: match retained invocation metadata, never titles, detail
 * prose or result text. A recognized name grants no server or tool authority.
 * Undefined means no invocation metadata; null explicitly clears a prior match. */
export function readWebMcpInvocation(payload: unknown): WebInvocation | null | undefined {
  const itemType = own(payload, "itemType");
  if (itemType !== "mcp_tool_call" && itemType !== "dynamic_tool_call") return undefined;
  const data = own(payload, "data");
  const item = own(data, "item");
  const rawInput = own(data, "rawInput");
  const server = own(item, "server") ?? own(item, "namespace");
  const tool = own(item, "tool");
  const appContext = own(item, "appContext");
  const connectorId = own(appContext, "connectorId");
  const name = own(data, "toolName") ?? own(data, "tool") ?? own(rawInput, "tool_name");
  if (server === undefined && tool === undefined && name === undefined) return undefined;
  const recognized =
    server !== undefined || tool !== undefined
      ? (server === "codex_apps" &&
          ((typeof tool === "string" && structuredSearchToolPattern.test(tool)) ||
            connectorId === "connector_openai_search_service")) ||
        (typeof server === "string" &&
          structuredSearchServerPattern.test(server) &&
          tool === "web_run")
      : typeof name === "string" && encodedSearchServicePattern.test(name);
  if (!recognized) return null;

  const effectiveServer =
    server ??
    (typeof name === "string" && /^(?:mcp__)?codex_apps(?:__|\.)/u.test(name)
      ? "codex_apps"
      : undefined);
  const failed = isMcpToolPayloadFailed(payload, item, effectiveServer);
  let args = own(item, "arguments") ?? own(data, "input") ?? own(rawInput, "tool_input");
  // Some retained providers encode arguments as JSON. Bound parsing and never
  // reconstruct an invocation by parsing its already-truncated display detail.
  if (typeof args === "string") {
    try {
      args = args.length <= 65_536 ? JSON.parse(args) : null;
    } catch {
      args = null;
    }
  }
  // Terminal snapshots can omit arguments; preserve the prior admitted action
  // when folding that same operation instead of replacing it with generic copy.
  if (args === undefined) return { failed };
  const active = commands.filter(([key]) => {
    const entries = own(args, key);
    const length = own(entries, "length");
    return Array.isArray(entries) && typeof length === "number" && length > 0;
  });
  const actions = new Set(active.map(([, action]) => action));
  if (actions.size !== 1) return { action: "browse", failed };
  const action = active[0]![1];
  const previews: string[] = [];
  for (const [key, , field] of active) {
    if (!field) continue;
    const entries = own(args, key);
    for (let index = 0; index < 3 && previews.length < 3; index++) {
      const value = own(own(entries, String(index)), field);
      if (typeof value !== "string") continue;
      const bounded = value.slice(0, 4_096).trim();
      if (!bounded) continue;
      // Native reference IDs are useful in inspection, not compact row copy.
      if (action === "open" && !/^https?:\/\//iu.test(bounded)) continue;
      previews.push(bounded);
    }
  }
  const preview = summarizeToolArguments(previews.join(" · "));
  return { action, failed, ...(preview ? { preview } : {}) };
}

export function webHistoryTitle({ action, state }: WebHistoryAction): string {
  switch (action) {
    case "search":
      return uiText(
        "{state, select, running {Searching the web} completed {Searched the web} other {Web search}}",
        { state },
      );
    case "images":
      return uiText(
        "{state, select, running {Searching for images} completed {Searched for images} other {Image search}}",
        { state },
      );
    case "openPage":
      return uiText(
        "{state, select, running {Opening web page} completed {Opened web page} other {Web page request}}",
        { state },
      );
    case "findInPage":
      return uiText(
        "{state, select, running {Searching the page} completed {Searched the page} other {Find in page}}",
        { state },
      );
    case "open":
      return uiText(
        "{state, select, running {Opening web pages} completed {Opened web pages} other {Web page request}}",
        { state },
      );
    case "click":
      return uiText(
        "{state, select, running {Following web links} completed {Followed web links} other {Web link navigation}}",
        { state },
      );
    case "find":
      return uiText(
        "{state, select, running {Searching within web pages} completed {Searched within web pages} other {Search within web pages}}",
        { state },
      );
    case "screenshot":
      return uiText(
        "{state, select, running {Taking page screenshots} completed {Took page screenshots} other {Page screenshot request}}",
        { state },
      );
    case "time":
      return uiText(
        "{state, select, running {Checking the time} completed {Checked the time} other {Time check}}",
        { state },
      );
    case "browse":
      return uiText(
        "{state, select, running {Browsing the web} completed {Browsed the web} other {Web browsing}}",
        { state },
      );
  }
}
