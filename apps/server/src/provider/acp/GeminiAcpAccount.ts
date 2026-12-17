import { compareSemverVersions } from "@cafecode/shared/semver";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { ChildProcess, type ChildProcessSpawner } from "effect/unstable/process";
// Native command boundary: the CLI requires a host filesystem path.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

import { collectUint8StreamText } from "../../stream/collectUint8StreamText.ts";
import { terminateProbeChild } from "../providerSnapshot.ts";
import { geminiCliEnvironment, geminiPrivateHomeArgs } from "./GeminiAcpRuntime.ts";

export const MINIMUM_GEMINI_LOGIN_STATUS_VERSION = "1.5.28";

const OUTPUT_LIMIT_BYTES = 4 * 1024;
const ACCOUNT_STATUS_TIMEOUT = "10 seconds";
const MAX_OUTPUT_CHARS = 1_024;
const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_PART_LENGTH = 64;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const EMAIL_PART = /^[^\s@<>()[\]\\,;:"']+$/u;

export function parseGeminiLoginStatusEmail(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed.length > MAX_OUTPUT_CHARS || /[\r\n]/u.test(trimmed)) return undefined;
  if (CONTROL_CHARACTERS.test(trimmed)) return undefined;

  const match = /^Signed in as (\S+?)(?:\s+\([^()\r\n]+\))?\.?$/u.exec(trimmed);
  const candidate = match?.[1];
  if (!candidate || candidate.length > MAX_EMAIL_LENGTH) return undefined;

  const parts = candidate.split("@");
  if (parts.length !== 2) return undefined;
  const [local, domain] = parts;
  if (
    !local ||
    !domain ||
    local.length > MAX_LOCAL_PART_LENGTH ||
    domain.length < 3 ||
    domain.length > 253
  ) {
    return undefined;
  }
  if (!EMAIL_PART.test(local) || !EMAIL_PART.test(domain)) return undefined;

  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) => label.length === 0)) return undefined;

  return candidate;
}

export function readGeminiAccountEmail(input: {
  readonly binaryPath: string;
  readonly version: string;
  readonly nativeHome?: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fs: FileSystem.FileSystem;
}): Effect.Effect<string | undefined> {
  if (compareSemverVersions(input.version, MINIMUM_GEMINI_LOGIN_STATUS_VERSION) < 0) {
    return Effect.annotateCurrentSpan("outcome", "unsupported").pipe(
      Effect.as(undefined),
      Effect.withSpan("gemini.readAccountEmail"),
    );
  }

  return Effect.gen(function* () {
    const cwd = yield* input.fs.makeTempDirectoryScoped({ prefix: "cafecode-gemini-account-" });
    const child = yield* input.spawner.spawn(
      ChildProcess.make(
        input.binaryPath,
        [
          ...geminiPrivateHomeArgs(input.nativeHome),
          "--log-file",
          join(cwd, "login-status.log"),
          "login",
          "--status",
        ],
        {
          cwd,
          env: geminiCliEnvironment(input.environment, input.nativeHome),
          extendEnv: false,
          stdin: "ignore",
        },
      ),
    );
    const { stdout, stderr, exitCode } = yield* Effect.all(
      {
        stdout: collectUint8StreamText({ stream: child.stdout, maxBytes: OUTPUT_LIMIT_BYTES }),
        stderr: collectUint8StreamText({ stream: child.stderr, maxBytes: OUTPUT_LIMIT_BYTES }),
        exitCode: child.exitCode,
      },
      { concurrency: "unbounded" },
    ).pipe(Effect.ensuring(terminateProbeChild(child, "250 millis")));
    void stderr;
    if (Number(exitCode) !== 0 || stdout.truncated) return undefined;
    return parseGeminiLoginStatusEmail(stdout.text);
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(ACCOUNT_STATUS_TIMEOUT),
    // Record only the outcome. CLI stdout, stderr and errors can include
    // account email addresses or credential diagnostics.
    Effect.tap((result) =>
      Effect.annotateCurrentSpan(
        "outcome",
        Option.isNone(result) ? "timeout" : result.value ? "reported" : "unavailable",
      ),
    ),
    Effect.map((result) => (Option.isSome(result) ? result.value : undefined)),
    Effect.catch(() => Effect.annotateCurrentSpan("outcome", "failed").pipe(Effect.as(undefined))),
    Effect.withSpan("gemini.readAccountEmail"),
  );
}
