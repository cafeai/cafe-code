import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { CodexAppServerClientShape } from "effect-codex-app-server/client";
import type {
  V2ConfigReadResponse,
  V2ConfigRequirementsReadResponse,
} from "effect-codex-app-server/schema";
import {
  computerUseOptedIn,
  computerUsePaths,
  inspectCodexComputerUse,
} from "./codexComputerUseInstallation.ts";
import { readCodexEffectiveConfig } from "./codexEffectiveConfig.ts";

type VerifiedRuntime = {
  readonly resources: string;
  readonly helper: string;
  readonly supportHome: string;
} & (
  | { readonly platform?: "darwin" }
  | { readonly platform: "win32"; readonly paths: ReturnType<typeof computerUsePaths> }
);

export function computerUseRegistration(input: VerifiedRuntime) {
  const paths = input.platform === "win32" ? input.paths : computerUsePaths(input.resources);
  // Match OpenAI's unified-computer-use/.mcp.json and the launcher contract
  // in @oai/cua-repl/README.md. The launcher installs its own trusted Sky
  // service and JS banner. Never replace the approval policy or enable audio.
  return {
    command: paths.node,
    args: [paths.launcher],
    // Do not put a project directory on the Windows DLL search path.
    ...(input.platform === "win32" ? { cwd: input.resources } : {}),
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
      // Sky's Windows app-scoped transport starts its own helper. The native
      // pipe belongs to OpenAI's desktop host and isn't available in Cafe.
      ...(input.platform === "win32"
        ? {
            OAI_SKY_WINDOWS_BIN: input.helper,
            OAI_SKY_WINDOWS_API: "windows",
            SKY_CUA_NATIVE_PIPE: "0",
          }
        : { SKY_CUA_SERVICE_PATH: input.helper }),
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
      (process.platform !== "darwin" && process.platform !== "win32") ||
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
      platform: process.platform === "win32" ? ("windows" as const) : ("macos" as const),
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
  platform: "macos" | "windows" = "macos",
) {
  const restrictions = config.computer_use;
  const denied =
    platform === "windows"
      ? Object.values(restrictions?.windows?.aumids ?? {}).includes("deny") ||
        restrictions?.windows?.exes?.some((rule) => rule.access === "deny")
      : Object.values(restrictions?.macos?.bundle_ids ?? {}).includes("deny");
  if (
    requirements?.allowBrowserAndComputerUse === false ||
    requirements?.featureRequirements?.computer_use === false ||
    // The desktop app interprets app-specific restrictions. A direct MCP
    // registration has no documented way to carry those denials or managed
    // approval lifetimes into the standalone service. Defer to OpenAI.
    requirements?.computerUse != null ||
    restrictions?.default_app_access === "deny" ||
    denied ||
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

export type PreparedComputerUse = NonNullable<
  Effect.Success<ReturnType<typeof prepareComputerUse>>
>;
export const resolveComputerUse = (input: {
  readonly client: Pick<CodexAppServerClientShape, "request">;
  readonly prepared: PreparedComputerUse;
  readonly platformOs: string;
  readonly cwd: string;
}) =>
  Effect.gen(function* () {
    // In particular, a WSL app-server cannot run a native Windows registration.
    if (input.platformOs !== input.prepared.platform) return;
    const { requirements } = yield* input.client.request("configRequirements/read", undefined);
    const config = yield* readCodexEffectiveConfig(input.client, input.cwd);
    if (!allowsComputerUseRegistration(config, requirements, input.prepared.platform)) return;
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
