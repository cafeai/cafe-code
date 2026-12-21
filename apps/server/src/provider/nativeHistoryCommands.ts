import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, type ChildProcessSpawner } from "effect/unstable/process";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { geminiPrivateHomeArgs, geminiCliEnvironment } from "./acp/GeminiAcpRuntime.ts";
import type { NativeRemoval } from "./nativeHistory.ts";

// Keep deletion out of shell parsing and project configuration. No native
// output (which can include private names and credentials) is logged, sent
// over the wire, or used to construct a second command.
export function historyCommand(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  binary: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(binary, args, {
            cwd,
            env,
            extendEnv: false,
            shell: false,
            stdin: "ignore",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 32768 }),
            child.exitCode.pipe(Effect.map(Number)),
            Stream.runDrain(child.stderr),
          ],
          { concurrency: 3 },
        );
        return exitCode === 0 && !output.truncated ? output.text : undefined;
      }),
    );
}

export function removeGrokHistory(id: string, run: ReturnType<typeof historyCommand>) {
  // The CLI returns zero even for some misses. Require its per-session receipt.
  return run(["--no-auto-update", "sessions", "delete", id]).pipe(
    Effect.map((text): NativeRemoval =>
      text?.trim() === "Deleted session " + id ? "removed" : "unconfirmed",
    ),
  );
}

export const removeGeminiHistory = <ReadError>(input: {
  readonly id: string;
  readonly binary: string;
  readonly cwd: string;
  readonly nativeHome: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly exists: Effect.Effect<boolean, ReadError>;
}) =>
  Effect.gen(function* () {
    // Never invoke a filter or prefix-based bulk clean. A full identifier and
    // an observed database on both sides distinguish a skipped busy conversation.
    const run = historyCommand(
      input.spawner,
      input.binary,
      input.cwd,
      geminiCliEnvironment(input.environment, input.nativeHome),
    );
    const args = [...geminiPrivateHomeArgs(input.nativeHome), "conversations", "clean"];
    if (!(yield* input.exists)) return "unavailable" as const;
    const preview = yield* run([...args, "--dry-run", input.id]);
    if (preview === undefined || !preview.includes(input.id)) return "unavailable" as const;
    const result = yield* run([...args, "--yes", input.id]);
    if (result === undefined) return "unconfirmed" as const;
    return (yield* input.exists) ? ("busy" as const) : ("removed" as const);
  });
