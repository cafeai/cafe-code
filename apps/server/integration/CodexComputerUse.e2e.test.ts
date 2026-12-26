import { homedir } from "node:os";
import { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { prepareComputerUse } from "../src/provider/codexComputerUse.ts";
import {
  CodexResumeCursorSchema,
  makeCodexSessionRuntime,
} from "../src/provider/Layers/CodexSessionRuntime.ts";

const decodeCursor = Schema.decodeUnknownSync(CodexResumeCursorSchema);

// Opt-in. No account, model turn, inventory, permission request, screenshot or
// input. Exercise Cafe's actual native handshake and official REPL bootstrap.
it.skipIf(!["darwin", "win32"].includes(process.platform) || process.env.CAFE_CODE_CUA_E2E !== "1")(
  "registers the installed OpenAI computer surface for a disposable Codex session",
  async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-cua-test-" });
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "codex-test-" });
        const settingsPath = `${cwd}/settings.json`;
        yield* fileSystem.writeFileString(settingsPath, '{"codexComputerUseEnabled":true}');
        const config = "[features]\nplugins = false\n";
        yield* fileSystem.writeFileString(`${homePath}/config.toml`, config);
        const computerUse = yield* prepareComputerUse({ settingsPath, fileSystem });
        if (!computerUse) throw new Error("The signed Computer Use installation is unavailable.");
        const runtime = yield* makeCodexSessionRuntime({
          threadId: ThreadId.make("computer-use-test"),
          binaryPath: "codex",
          environment: {
            HOME: homedir(),
            PATH: process.env.PATH,
            ...(process.platform === "win32"
              ? {
                  USERPROFILE: homedir(),
                  SystemRoot: process.env.SystemRoot,
                  TEMP: process.env.TEMP,
                  TMP: process.env.TMP,
                }
              : {}),
          },
          homePath,
          appServerCwd: cwd,
          cwd,
          computerUse,
          runtimeMode: "full-access",
        });
        const session = yield* runtime.start();
        if (!runtime.computerUse || !session.subagentRuntimeId)
          throw new Error("Missing live Computer Use control.");
        const observation = yield* runtime.computerUse({
          action: "read",
          threadId: session.threadId,
          instanceId: ProviderInstanceId.make("codex"),
          runtimeId: session.subagentRuntimeId,
        });
        expect(observation.report).toMatchObject({
          platform: computerUse.platform,
          state: "idle",
          canClear: false,
        });
        const { threadId } = decodeCursor(session.resumeCursor);
        if (!runtime.mcpApps) throw new Error("No native MCP transport.");
        const catalog = yield* runtime.mcpApps.catalog(threadId, "cua_repl");
        expect(catalog).toMatchObject({
          data: [{ name: "cua_repl", tools: { js: {}, js_reset: {}, turn_ended: {} } }],
        });
        const result = yield* runtime.mcpApps.tool(threadId, "cua_repl", "js", {
          code: "nodeRepl.write(typeof cua.getApp)",
          title: "Checking the Computer Use interface",
        });
        expect(result).toMatchObject({
          isError: false,
          content: expect.arrayContaining([{ type: "text", text: "function" }]),
        });
        // Exercise the real hook's argument contract with no live model turn
        // or active pointer. Acceptance cannot prove a cursor disappeared.
        const ended = yield* runtime.mcpApps.tool(threadId, "cua_repl", "turn_ended", {
          hook_event_name: "Stop",
          session_id: threadId,
          turn_id: "10000000-0000-4000-8000-000000000001",
        });
        expect(ended).toMatchObject({ isError: false });
        const reset = yield* runtime.mcpApps.tool(threadId, "cua_repl", "js_reset", {});
        expect(reset).toMatchObject({ isError: false });
        expect(yield* fileSystem.readFileString(`${homePath}/config.toml`)).toBe(config);
        yield* runtime.close;
      }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);
