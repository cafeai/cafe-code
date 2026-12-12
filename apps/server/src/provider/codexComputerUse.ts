import { CODEX_MAX_CONCURRENT_SUBAGENTS } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { CodexAppServerClientShape } from "effect-codex-app-server/client";
import type { CodexAppServerError } from "effect-codex-app-server/errors";
import type {
  V2ConfigReadResponse,
  V2ConfigRequirementsReadResponse,
  V2McpServerToolCallParams,
} from "effect-codex-app-server/schema";
import {
  computerUseOptedIn,
  computerUsePaths,
  inspectCodexComputerUse,
} from "./codexComputerUseInstallation.ts";

export function computerUseRegistration(input: {
  readonly resources: string;
  readonly helper: string;
  readonly supportHome: string;
}) {
  const paths = computerUsePaths(input.resources);
  // Match OpenAI's unified-computer-use/.mcp.json and the launcher contract
  // in @oai/cua-repl/README.md. The launcher installs its own trusted Sky
  // service and JS banner. Never replace the approval policy or enable audio.
  return {
    command: paths.node,
    args: [paths.launcher],
    enabled: true,
    required: false,
    enabled_tools: ["js", "js_reset", "turn_ended"],
    omit_tools_from: ["code_mode", "deferred"],
    startup_timeout_sec: 120,
    tools: { js: { output_token_limit: 25_000 } },
    env: {
      CUA_REPL_NODE_REPL_PATH: paths.repl,
      CUA_REPL_ENABLED_SURFACES: "computer",
      NODE_REPL_NODE_PATH: paths.node,
      NODE_REPL_NODE_MODULE_DIRS: paths.modules,
      NODE_REPL_TRUSTED_CODE_PATHS: paths.modules,
      CODEX_CLI_PATH: paths.cli,
      SKY_CUA_SERVICE_PATH: input.helper,
      CODEX_HOME: input.supportHome,
      NODE_REPL_DISABLE_ANALYTICS: "1",
      OTEL_SDK_DISABLED: "true",
    },
  };
}
export type ComputerUseRegistration = ReturnType<typeof computerUseRegistration>;

export const prepareComputerUse = Effect.fn("Codex.prepareComputerUse")(
  function* (input: { readonly settingsPath: string; readonly fileSystem: FileSystem.FileSystem }) {
    if (
      process.platform !== "darwin" ||
      !(yield* Effect.promise(() => computerUseOptedIn(input.settingsPath)))
    )
      return;
    const installation = yield* Effect.promise(() => inspectCodexComputerUse());
    if (installation?.status !== "installed") {
      yield* Effect.logWarning("codex.computer-use.unavailable", { reason: installation?.status });
      return;
    }
    // Only the MCP child gets this disposable home. Its support CLI must not
    // discover a different account's auth, history or plugin registrations.
    const supportHome = yield* input.fileSystem.makeTempDirectoryScoped({ prefix: "cafe-cua-" });
    return {
      settingsPath: input.settingsPath,
      registration: computerUseRegistration({ ...installation, supportHome }),
    };
  },
  Effect.catch(() =>
    Effect.logWarning("codex.computer-use.preparation-failed").pipe(Effect.as(undefined)),
  ),
);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Codex 0.177.3 config_manager_service.rs returns the effective project
// config, including disabled entries. Never merge inherited command/env
// fields under the privileged, fixed server name. The global catalog also
// sees native plugin contributions (including the desktop's own server).
export function allowsComputerUseRegistration(
  config: V2ConfigReadResponse["config"],
  requirements: V2ConfigRequirementsReadResponse["requirements"],
) {
  if (
    requirements?.allowBrowserAndComputerUse === false ||
    requirements?.featureRequirements?.computer_use === false ||
    // The desktop app interprets app-specific restrictions. A direct MCP
    // registration has no documented way to carry those denials or managed
    // approval lifetimes into the standalone service. Defer to OpenAI.
    requirements?.computerUse != null ||
    config.computer_use?.default_app_access === "deny" ||
    Object.values(config.computer_use?.macos?.bundle_ids ?? {}).includes("deny") ||
    !record(config.mcp_servers) ||
    Object.hasOwn(config.mcp_servers, "cua_repl") ||
    !record(config.features) ||
    config.features.computer_use === false
  )
    return false;
  const plugin = record(config.plugins)
    ? config.plugins["unified-computer-use@openai-bundled"]
    : undefined;
  return !(record(plugin) && plugin.enabled === false);
}

export const resolveComputerUse = (input: {
  readonly client: Pick<CodexAppServerClientShape, "request">;
  readonly prepared: NonNullable<Effect.Success<ReturnType<typeof prepareComputerUse>>>;
  readonly cwd: string;
}) =>
  Effect.gen(function* () {
    const { requirements } = yield* input.client.request("configRequirements/read", undefined);
    const { config } = yield* input.client.request("config/read", { cwd: input.cwd });
    if (!allowsComputerUseRegistration(config, requirements)) return;
    const catalog = yield* input.client.request("mcpServerStatus/list", {
      serverName: "cua_repl",
      detail: "toolsAndAuthOnly",
      limit: 1,
    });
    if (catalog.data.length || catalog.nextCursor) return;
    if (yield* Effect.promise(() => computerUseOptedIn(input.prepared.settingsPath))) {
      return input.prepared.registration;
    }
  }).pipe(
    // Optional integration. A failed lookup cannot justify replacing a server
    // or blocking an otherwise usable chat. No native config enters diagnostics.
    Effect.timeout("3 seconds"),
    Effect.catch(() =>
      Effect.logWarning("codex.computer-use.preflight-failed").pipe(Effect.as(undefined)),
    ),
  );

type EndEvent = "Stop" | "Interrupt" | "SubagentStop";

// Standalone MCP registrations don't inherit trusted plugin hooks. Mirror
// OpenAI's unified-computer-use Stop, Interrupt and SubagentStop payloads
// only for admitted live calls on this runtime, never history or user MCPs.
export function makeComputerUseCleanup(
  call: (
    params: V2McpServerToolCallParams,
  ) => Effect.Effect<{ readonly isError?: boolean | null }, CodexAppServerError>,
) {
  const pending = new Map<string, string>();
  let closed = false;
  const finish = (threadId: string, turnId: string, event: EndEvent) =>
    Effect.suspend(() => {
      if (pending.get(threadId) !== turnId) return Effect.void;
      pending.delete(threadId);
      const warning = Effect.logWarning("codex.computer-use.cleanup-failed");
      return call({
        threadId,
        server: "cua_repl",
        tool: "turn_ended",
        arguments: { hook_event_name: event, session_id: threadId, turn_id: turnId },
      }).pipe(
        Effect.timeout("2 seconds"),
        Effect.flatMap((result) => (result.isError ? warning : Effect.void)),
        Effect.catch(() => warning),
      );
    });
  return {
    started(threadId: string, turnId: string, item: unknown) {
      if (
        !closed &&
        record(item) &&
        item.type === "mcpToolCall" &&
        item.server === "cua_repl" &&
        (item.tool === "js" || item.tool === "js_reset") &&
        (pending.has(threadId) || pending.size <= CODEX_MAX_CONCURRENT_SUBAGENTS)
      ) {
        pending.set(threadId, turnId);
      }
    },
    finish,
    close: Effect.suspend(() => {
      closed = true;
      return Effect.forEach([...pending], ([thread, turn]) => finish(thread, turn, "Interrupt"), {
        concurrency: 4,
        discard: true,
      }).pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid);
    }),
  };
}
