// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/unstable/process";
import { createModelSelection } from "@cafecode/shared/model";
import { expect } from "vitest";
import { GrokSettings, ProviderInstanceId } from "@cafecode/contracts";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeGrokTextGeneration } from "./GrokTextGeneration.ts";
import {
  provideGrokTestProcessSpawner,
  writeGrokAcpMockShim,
} from "../provider/testUtils/grokProcessFixture.ts";
const decodeGrokSettings = Schema.decodeSync(GrokSettings);

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");

const GrokTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "cafecode-grok-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function makeAcpGrokWrapper(dir: string, env: Record<string, string>): Promise<string> {
  const binDir = NodePath.join(dir, "bin");
  return writeGrokAcpMockShim({
    directory: binDir,
    mockAgentPath,
    environment: env,
    expectedArgs: [
      "--no-auto-update",
      "--sandbox",
      "read-only",
      "--permission-mode",
      "default",
      "agent",
      "--no-leader",
      "stdio",
    ],
  });
}

function withFakeAcpGrok<A, E, R>(
  env: Record<string, string>,
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
  settings: Pick<Partial<GrokSettings>, "allowUnsandboxedProbe"> = {},
) {
  return Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cafecode-grok-text-acp-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }),
    );
    const binaryPath = yield* Effect.promise(() => makeAcpGrokWrapper(tempDir, env));
    const config = decodeGrokSettings({ ...settings, binaryPath });
    const textGeneration = yield* provideGrokTestProcessSpawner(
      binaryPath,
      makeGrokTextGeneration(config),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

function readJsonRpcRequests(
  filePath: string,
): ReadonlyArray<{ readonly method?: string; readonly params?: Record<string, unknown> }> {
  return NodeFS.readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
}

it.layer(GrokTextGenerationTestLayer)("GrokTextGeneration", (it) => {
  it.effect("keeps disposable generation read-only after unsandboxed probe consent", () =>
    withFakeAcpGrok(
      {
        CAFE_CODE_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          title: "Protected helper",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // The fixture rejects any argv other than read-only/default. A
          // successful mock response therefore also verifies the OS policy
          // request; probe consent cannot relax an automatic helper process.
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Keep helpers protected",
            modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt"),
          });
          expect(generated).toEqual({ title: "Protected helper" });
        }),
      { allowUnsandboxedProbe: true },
    ),
  );

  it.effect("uses ACP with disabled tool capabilities and forwards the requested model id", () => {
    const requestLogDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "cafecode-grok-text-log-"),
    );
    const requestLogPath = NodePath.join(requestLogDir, "requests.ndjson");

    return withFakeAcpGrok(
      {
        CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
        CAFE_CODE_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          title: "Add Grok provider",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Wire up the ACP runtime and headless text generation path.",
            modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt"),
          });

          expect(generated.title).toBe("Add Grok provider");

          const requests = readJsonRpcRequests(requestLogPath);
          expect(
            requests.find((request) => request.method === "initialize")?.params?.clientCapabilities,
          ).toMatchObject({
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          });
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_model" &&
                request.params?.modelId === "grok-mock-alt",
            ),
          ).toBe(true);
        }),
    );
  });

  it.effect("surfaces ACP request failures as text generation errors", () =>
    withFakeAcpGrok(
      {
        CAFE_CODE_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({ title: "unreachable" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "wire up grok",
              modelSelection: createModelSelection(
                ProviderInstanceId.make("grok"),
                "missing-grok-model",
              ),
            }),
          );
          expect(error._tag).toBe("TextGenerationError");
          expect(error.detail).toContain("Grok ACP base model");
        }),
    ),
  );

  it.effect("expands ~/... homePath in the text-generation child environment and arguments", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempHome = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "cafecode-grok-tg-home-"),
        );
        const tempBin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cafecode-grok-tg-bin-"));
        // os.homedir reads USERPROFILE on Windows, even when HOME is present.
        const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
        const previousHome = process.env[homeKey];
        process.env[homeKey] = tempHome;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousHome === undefined) {
              delete process.env[homeKey];
            } else {
              process.env[homeKey] = previousHome;
            }
            NodeFS.rmSync(tempHome, { recursive: true, force: true });
            NodeFS.rmSync(tempBin, { recursive: true, force: true });
          }),
        );

        const binaryPath = yield* Effect.promise(() =>
          makeAcpGrokWrapper(tempBin, {
            CAFE_CODE_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
              title: "Expanded home title",
            }),
          }),
        );
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly grokHome: string | undefined;
        }> = [];
        const textGeneration = yield* provideGrokTestProcessSpawner(
          binaryPath,
          Effect.gen(function* () {
            const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const capturingSpawner = ChildProcessSpawner.make((command) => {
              if (command._tag === "StandardCommand") {
                spawned.push({
                  command: command.command,
                  args: command.args,
                  grokHome: command.options.env?.GROK_HOME,
                });
              }
              return baseSpawner.spawn(command);
            });
            return yield* makeGrokTextGeneration(
              decodeGrokSettings({ binaryPath, homePath: "~/grok-text" }),
              { PATH: process.env.PATH },
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
            );
          }),
        );

        const generated = yield* textGeneration.generateThreadTitle({
          cwd: tempHome,
          message: "Check expanded GROK_HOME",
          modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt"),
        });

        expect(generated).toEqual({ title: "Expanded home title" });
        expect(spawned).toHaveLength(1);
        expect(spawned[0]?.command).toBe(binaryPath);
        expect(spawned[0]?.args).toEqual([
          "--no-auto-update",
          "--sandbox",
          "read-only",
          "--permission-mode",
          "default",
          "agent",
          "--no-leader",
          "stdio",
        ]);
        expect(spawned[0]?.grokHome).toBe(NodePath.join(tempHome, "grok-text"));
      }),
    ),
  );
});
