import { uiText } from "@cafecode/shared/i18n";
import { extractAcpMcpToolCall, summarizeToolArguments } from "@cafecode/shared/toolActivity";
import { isMcpToolPayloadFailed } from "./codexMcpPresentation";

/** Presentation only. Recognizing an invocation name never authenticates its
 * server, grants management authority or confirms native/provider adoption. */
const ACTIONS = {
  list_projects: "projects",
  get_project: "project",
  list_threads: "threads",
  get_thread: "thread",
  get_cafe_context: "context",
  get_thread_status: "status",
  wait_for_thread: "wait",
  get_thread_usage: "usage",
  get_provider_usage: "providerUsage",
  list_providers: "providers",
  list_provider_models: "models",
  get_provider_settings: "settings",
  get_operation: "receipt",
  list_thread_questions: "questions",
  get_thread_question: "question",
  create_project: "createProject",
  update_project: "updateProject",
  delete_project: "deleteProject",
  create_thread: "createThread",
  update_thread: "updateThread",
  archive_thread: "archiveThread",
  unarchive_thread: "unarchiveThread",
  delete_thread: "deleteThread",
  restore_thread: "restoreThread",
  create_thread_group: "createGroup",
  list_thread_groups: "groups",
  delete_thread_group: "deleteGroup",
  restore_thread_group: "restoreGroup",
  send_message: "message",
  interrupt_thread: "interrupt",
  set_provider_settings: "updateSettings",
  list_plugins: "plugins",
  install_plugin: "installPlugin",
  set_plugin_enabled: "togglePlugin",
  remove_plugin: "removePlugin",
  restart_cafe_code: "restartDesktop",
  restart_provider: "restart",
  restart_provider_and_resume: "restartResume",
  answer_thread_question: "answer",
  skip_thread_question: "skip",
  clear_thread_question: "dismiss",
  list_scheduled_followups: "schedules",
  request_scheduled_followup: "schedule",
  pause_scheduled_followup: "pauseSchedule",
  publish_visualization: "publishVisualization",
} as const;
export type CafeMcpTool = keyof typeof ACTIONS;
export interface CafeMcpHistoryAction {
  readonly tool: CafeMcpTool;
  readonly preview?: string;
  readonly state: "running" | "completed" | "failed";
}

const SCHEDULING_TOOLS = new Set<string>([
  "list_scheduled_followups",
  "request_scheduled_followup",
  "pause_scheduled_followup",
]);

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}
const managementNamespace = /^cafe[-_]code(?:[-_][a-f0-9]{16})?$/u;
// Session-scoped scheduling attaches as `cafe-<22 base64url chars>` (see
// apps/server/src/scheduledFollowups/sessionRuntime.ts).
const schedulingNamespace = /^cafe[-_][A-Za-z0-9_-]{22}$/u;
// Session-scoped visualizations attach as `cafe-visualizations-<22 base64url chars>`
// (see apps/server/src/visualizations/sessionRuntime.ts).
const visualizationNamespace = /^cafe[-_]visualizations[-_][A-Za-z0-9_-]{22}$/u;
const encodedManagement =
  /^(?:mcp__)?(?<server>cafe[-_]code(?:[-_][a-f0-9]{16})?)(?:__|[._])(?<tool>[a-z][a-z0-9_]{0,95})$/u;
const encodedScheduling =
  /^(?:mcp__)?(?<server>cafe[-_][A-Za-z0-9_-]{22})(?:__|[._])(?<tool>list_scheduled_followups|request_scheduled_followup|pause_scheduled_followup)$/u;
const encodedVisualization =
  /^(?:mcp__)?(?<server>cafe[-_]visualizations[-_][A-Za-z0-9_-]{22})(?:__|[._])(?<tool>publish_visualization)$/u;

function resolveCafeToolForServer(server: string, tool: string): CafeMcpTool | null {
  if (managementNamespace.test(server)) {
    return tool !== "publish_visualization" && Object.hasOwn(ACTIONS, tool)
      ? (tool as CafeMcpTool)
      : null;
  }
  if (visualizationNamespace.test(server)) {
    return tool === "publish_visualization" ? "publish_visualization" : null;
  }
  if (schedulingNamespace.test(server)) {
    return SCHEDULING_TOOLS.has(tool) ? (tool as CafeMcpTool) : null;
  }
  return null;
}

function readVisualizationTitlePreview(
  item: unknown,
  data: unknown,
  rawInput: unknown,
): string | undefined {
  let args =
    own(item, "arguments") ??
    own(data, "input") ??
    own(rawInput, "tool_input") ??
    own(rawInput, "Arguments");
  if (typeof args === "string") {
    try {
      args = args.length <= 65_536 ? JSON.parse(args) : null;
    } catch {
      args = null;
    }
  }
  const title = own(args, "title");
  if (typeof title !== "string") return undefined;
  const bounded = title.slice(0, 1_024).trim();
  return bounded ? summarizeToolArguments(bounded, 120) : undefined;
}

/** Read only retained invocation metadata: Codex's structured item, Claude's
 * toolName, OpenCode's tool, or ACP's rawInput.tool_name. Titles, arguments,
 * result prose and root completion cannot invent an invocation or success. */
export function readCafeMcpInvocation(
  payload: unknown,
): { tool: CafeMcpTool | null; preview?: string; failed: boolean } | undefined {
  const itemType = own(payload, "itemType");
  if (itemType !== "mcp_tool_call" && itemType !== "dynamic_tool_call") return undefined;
  const data = own(payload, "data");
  const item = own(data, "item");
  const rawInput = own(data, "rawInput");
  const rawServer = own(item, "server") ?? own(item, "namespace");
  const server = text(rawServer);
  const itemTool = text(own(item, "tool"));
  const acpMcp =
    rawServer === undefined && itemTool === undefined ? extractAcpMcpToolCall(data) : undefined;
  const name =
    text(own(data, "toolName")) ?? text(own(data, "tool")) ?? text(own(rawInput, "tool_name"));
  let resolved: CafeMcpTool | null = null;
  if (server && itemTool) {
    resolved = resolveCafeToolForServer(server, itemTool);
  } else if (acpMcp) {
    resolved = resolveCafeToolForServer(acpMcp.server, acpMcp.tool);
  } else if (rawServer === undefined && itemTool === undefined && name) {
    const match =
      encodedManagement.exec(name) ??
      encodedVisualization.exec(name) ??
      encodedScheduling.exec(name);
    if (match?.groups?.server && match.groups.tool) {
      resolved = resolveCafeToolForServer(match.groups.server, match.groups.tool);
    }
  }
  if (
    server === undefined &&
    itemTool === undefined &&
    acpMcp === undefined &&
    name === undefined
  ) {
    return undefined;
  }
  const preview =
    resolved === "publish_visualization"
      ? readVisualizationTitlePreview(item, data, rawInput)
      : undefined;
  return {
    tool: resolved,
    ...(preview ? { preview } : {}),
    failed: isMcpToolPayloadFailed(payload, item, server ?? acpMcp?.server),
  };
}

/** Fixed authored messages keep translation and action wording independent of
 * provider/user prose. Mutation completion describes the MCP action's receipt;
 * callbacks, interrupts and restarts keep their asynchronous request semantics. */
export function cafeMcpHistoryTitle({ tool, state }: CafeMcpHistoryAction): string {
  switch (ACTIONS[tool]) {
    case "projects":
      return uiText(
        "{state, select, running {Viewing Cafe Code projects} completed {Viewed Cafe Code projects} other {Cafe Code · Project list}}",
        { state },
      );
    case "project":
      return uiText(
        "{state, select, running {Viewing Cafe Code project} completed {Viewed Cafe Code project} other {Cafe Code · Project lookup}}",
        { state },
      );
    case "threads":
      return uiText(
        "{state, select, running {Viewing Cafe Code threads} completed {Viewed Cafe Code threads} other {Cafe Code · Chat list}}",
        { state },
      );
    case "thread":
      return uiText(
        "{state, select, running {Viewing Cafe Code thread} completed {Viewed Cafe Code thread} other {Cafe Code · Chat lookup}}",
        { state },
      );
    case "context":
      return uiText(
        "{state, select, running {Viewing Cafe Code chat context} completed {Viewed Cafe Code chat context} other {Cafe Code · Chat context lookup}}",
        { state },
      );
    case "status":
      return uiText(
        "{state, select, running {Checking Cafe Code thread status} completed {Checked Cafe Code thread status} other {Cafe Code · Chat status check}}",
        { state },
      );
    case "wait":
      return uiText(
        "{state, select, running {Waiting for Cafe Code thread changes} completed {Waited for Cafe Code thread changes} other {Cafe Code · Wait for chat changes}}",
        { state },
      );
    case "usage":
      return uiText(
        "{state, select, running {Checking Cafe Code context and quota} completed {Checked Cafe Code context and quota} other {Cafe Code · Context and quota check}}",
        { state },
      );
    case "providerUsage":
      return uiText(
        "{state, select, running {Checking Cafe Code provider usage limits} completed {Checked Cafe Code provider usage limits} other {Cafe Code · Provider usage check}}",
        { state },
      );
    case "providers":
      return uiText(
        "{state, select, running {Viewing Cafe Code providers} completed {Viewed Cafe Code providers} other {Cafe Code · Provider list}}",
        { state },
      );
    case "models":
      return uiText(
        "{state, select, running {Viewing Cafe Code provider models} completed {Viewed Cafe Code provider models} other {Cafe Code · Provider model list}}",
        { state },
      );
    case "settings":
      return uiText(
        "{state, select, running {Viewing Cafe Code provider settings} completed {Viewed Cafe Code provider settings} other {Cafe Code · Provider settings lookup}}",
        { state },
      );
    case "receipt":
      return uiText(
        "{state, select, running {Checking Cafe Code action receipt} completed {Checked Cafe Code action receipt} other {Cafe Code · Action receipt lookup}}",
        { state },
      );
    case "questions":
      return uiText(
        "{state, select, running {Viewing Cafe Code questions} completed {Viewed Cafe Code questions} other {Cafe Code · Question list}}",
        { state },
      );
    case "question":
      return uiText(
        "{state, select, running {Viewing Cafe Code question} completed {Viewed Cafe Code question} other {Cafe Code · Question lookup}}",
        { state },
      );
    case "createProject":
      return uiText(
        "{state, select, running {Creating Cafe Code project} completed {Created Cafe Code project} other {Cafe Code · Project creation request}}",
        { state },
      );
    case "updateProject":
      return uiText(
        "{state, select, running {Updating Cafe Code project} completed {Updated Cafe Code project} other {Cafe Code · Project update request}}",
        { state },
      );
    case "deleteProject":
      return uiText(
        "{state, select, running {Deleting Cafe Code project} completed {Deleted Cafe Code project} other {Cafe Code · Project deletion request}}",
        { state },
      );
    case "createThread":
      return uiText(
        "{state, select, running {Creating Cafe Code thread} completed {Created Cafe Code thread} other {Cafe Code · Chat creation request}}",
        { state },
      );
    case "updateThread":
      return uiText(
        "{state, select, running {Updating Cafe Code thread} completed {Updated Cafe Code thread} other {Cafe Code · Chat update request}}",
        { state },
      );
    case "archiveThread":
      return uiText(
        "{state, select, running {Archiving Cafe Code thread} completed {Archived Cafe Code thread} other {Cafe Code · Chat archive request}}",
        { state },
      );
    case "unarchiveThread":
      return uiText(
        "{state, select, running {Unarchiving Cafe Code thread} completed {Unarchived Cafe Code thread} other {Cafe Code · Chat unarchive request}}",
        { state },
      );
    case "deleteThread":
      return uiText(
        "{state, select, running {Deleting Cafe Code thread} completed {Deleted Cafe Code thread} other {Cafe Code · Chat deletion request}}",
        { state },
      );
    case "restoreThread":
      return uiText(
        "{state, select, running {Restoring Cafe Code thread} completed {Restored Cafe Code thread} other {Cafe Code · Chat restore request}}",
        { state },
      );
    case "createGroup":
      return uiText(
        "{state, select, running {Creating Cafe Code thread group} completed {Created Cafe Code thread group} other {Cafe Code · Chat group creation request}}",
        { state },
      );
    case "groups":
      return uiText(
        "{state, select, running {Viewing Cafe Code thread groups} completed {Viewed Cafe Code thread groups} other {Cafe Code · Chat group list}}",
        { state },
      );
    case "deleteGroup":
      return uiText(
        "{state, select, running {Deleting Cafe Code thread group} completed {Deleted Cafe Code thread group} other {Cafe Code · Chat group deletion request}}",
        { state },
      );
    case "restoreGroup":
      return uiText(
        "{state, select, running {Restoring Cafe Code thread group} completed {Restored Cafe Code thread group} other {Cafe Code · Chat group restore request}}",
        { state },
      );
    case "message":
      return uiText(
        "{state, select, running {Submitting Cafe Code message} completed {Submitted Cafe Code message} other {Cafe Code · Message submission}}",
        { state },
      );
    case "interrupt":
      return uiText(
        "{state, select, running {Requesting Cafe Code thread interruption} completed {Requested Cafe Code thread interruption} other {Cafe Code · Chat interruption request}}",
        { state },
      );
    case "updateSettings":
      return uiText(
        "{state, select, running {Updating Cafe Code provider settings} completed {Updated Cafe Code provider settings} other {Cafe Code · Provider settings update request}}",
        { state },
      );
    case "plugins":
      return uiText(
        "{state, select, running {Viewing Cafe Code plugins} completed {Viewed Cafe Code plugins} other {Cafe Code · Plugin list}}",
        { state },
      );
    case "installPlugin":
      return uiText(
        "{state, select, running {Installing a Cafe Code plugin} completed {Installed a Cafe Code plugin} other {Cafe Code · Plugin installation request}}",
        { state },
      );
    case "togglePlugin":
      return uiText(
        "{state, select, running {Updating a Cafe Code plugin’s enabled state} completed {Updated a Cafe Code plugin’s enabled state} other {Cafe Code · Plugin settings update request}}",
        { state },
      );
    case "removePlugin":
      return uiText(
        "{state, select, running {Removing a Cafe Code plugin} completed {Removed a Cafe Code plugin} other {Cafe Code · Plugin removal request}}",
        { state },
      );
    case "restartDesktop":
      return uiText(
        "{state, select, running {Requesting Cafe Code desktop restart} completed {Requested Cafe Code desktop restart} other {Cafe Code · Desktop restart request}}",
        { state },
      );
    case "restart":
      return uiText(
        "{state, select, running {Requesting Cafe Code provider restart} completed {Requested Cafe Code provider restart} other {Cafe Code · Provider restart request}}",
        { state },
      );
    case "restartResume":
      return uiText(
        "{state, select, running {Requesting Cafe Code provider restart and resume} completed {Requested Cafe Code provider restart and resume} other {Cafe Code · Provider restart and resume request}}",
        { state },
      );
    case "answer":
      return uiText(
        "{state, select, running {Submitting Cafe Code answer} completed {Submitted Cafe Code answer} other {Cafe Code · Answer submission}}",
        { state },
      );
    case "skip":
      return uiText(
        "{state, select, running {Requesting Cafe Code question skip} completed {Requested Cafe Code question skip} other {Cafe Code · Question skip request}}",
        { state },
      );
    case "dismiss":
      return uiText(
        "{state, select, running {Requesting Cafe Code question dismissal} completed {Requested Cafe Code question dismissal} other {Cafe Code · Question dismissal request}}",
        { state },
      );
    case "schedules":
      return uiText(
        "{state, select, running {Viewing Cafe Code scheduled follow-ups} completed {Viewed Cafe Code scheduled follow-ups} other {Cafe Code · Scheduled follow-ups}}",
        { state },
      );
    case "schedule":
      return uiText(
        "{state, select, running {Proposing Cafe Code follow-up} completed {Proposed Cafe Code follow-up} other {Cafe Code · Follow-up proposal}}",
        { state },
      );
    case "pauseSchedule":
      return uiText(
        "{state, select, running {Pausing Cafe Code scheduled follow-up} completed {Paused Cafe Code scheduled follow-up} other {Cafe Code · Scheduled follow-up pause request}}",
        { state },
      );
    case "publishVisualization":
      return uiText(
        "{state, select, running {Publishing visualization} completed {Published visualization} other {Cafe Code · Visualization publishing request}}",
        { state },
      );
  }
}
