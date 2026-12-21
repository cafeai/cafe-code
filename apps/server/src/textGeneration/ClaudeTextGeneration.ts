/**
 * ClaudeTextGeneration – Text generation layer using the Claude CLI.
 *
 * Implements the same TextGenerationShape contract as CodexTextGeneration but
 * delegates to the `claude` CLI (`claude -p`) with structured JSON output
 * instead of the `codex exec` CLI.
 *
 * @module ClaudeTextGeneration
 */
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import { ProviderDriverKind, type ClaudeSettings, type ModelSelection } from "@cafecode/contracts";

import { TextGenerationError } from "@cafecode/contracts";
import { type TextGenerationShape } from "./TextGeneration.ts";
import { buildThreadTitlePrompt } from "./TextGenerationPrompts.ts";
import {
  normalizeCliError,
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "./TextGenerationUtils.ts";
import {
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@cafecode/shared/model";
import {
  getClaudeModelCapabilities,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
  resolveClaudeEffort,
} from "../provider/Layers/ClaudeProvider.ts";
import { makeClaudeNonChatEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { makeWindowsSafeCommand } from "../provider/windowsCommand.ts";
import { AuxiliaryUsage } from "../usageStats/Services/AuxiliaryUsage.ts";
import { readClaudeAuxiliaryUsage } from "./auxiliaryUsage.ts";

const CLAUDE_TIMEOUT_MS = 180_000;

/**
 * Schema for the wrapper JSON returned by `claude -p --output-format json`.
 * We only care about `structured_output`.
 */
const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutputEnvelope = Schema.decodeEffect(Schema.fromJsonString(ClaudeOutputEnvelope));

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  resolveEnvironment?: Effect.Effect<NodeJS.ProcessEnv>,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const auxiliaryUsage = yield* Effect.serviceOption(AuxiliaryUsage);
  // The interactive account's response budget must not silently inflate title,
  // branch or metadata generation. Preserve inherited environment policy, but
  // omit the typed chat-only cap both here and in the shared login resolver.
  const claudeEnvironment = yield* makeClaudeNonChatEnvironment(claudeSettings, environment);

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation: "generateThreadTitle",
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  /**
   * Spawn the Claude CLI with structured JSON output and return the parsed,
   * schema-validated result.
   */
  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchemaJson,
    modelSelection,
  }: {
    operation: "generateThreadTitle";
    cwd: string;
    prompt: string;
    outputSchemaJson: S;
    modelSelection: ModelSelection;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeModelCapabilities(modelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: modelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(modelSelection, "effort");
    const resolvedEffort = resolveClaudeEffort(caps, rawEffortSelection);
    const cliEffort = normalizeClaudeCliEffort(resolvedEffort);
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    const thinking =
      thinkingDescriptor?.type === "boolean" ? thinkingDescriptor.currentValue : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const settings = {
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      // --settings overrides named keys, but omitted keys inherit settings.json.
      // Preserve an explicit Off so background helpers cannot silently inherit
      // premium Fast routing. Unsupported models still omit this setting.
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    };
    const settingsJson =
      Object.keys(settings).length > 0
        ? yield* encodeJsonForOperation(
            operation,
            settings,
            "Failed to encode Claude CLI settings.",
          )
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* () {
      const commandEnvironment = resolveEnvironment ? yield* resolveEnvironment : claudeEnvironment;
      const command = yield* Effect.try({
        try: () =>
          makeWindowsSafeCommand(
            claudeSettings.binaryPath || "claude",
            [
              "-p",
              "--output-format",
              "json",
              "--json-schema",
              jsonSchemaStr,
              "--model",
              resolveClaudeApiModelId(modelSelection),
              ...(cliEffort ? ["--effort", cliEffort] : []),
              ...(settingsJson ? ["--settings", settingsJson] : []),
              // These bounded prompts already contain all source material. They
              // must not turn attachment names, commit patches or user prose into
              // unattended tool work. The documented --tools flag affects only
              // built-ins, so MCP tools must also be denied explicitly. Keep the
              // normal auth/settings path (unlike --bare, which skips OAuth), and
              // retain --json-schema's provider-owned structured-output machinery.
              // Use the attached empty value so the existing Windows command shim
              // cannot discard a standalone empty argv entry. Commander accepts
              // --option=value; native POSIX children receive the same empty list.
              // Reference: https://code.claude.com/docs/en/cli-reference
              "--tools=",
              "--disallowedTools",
              "mcp__*",
              "--permission-mode",
              "default",
            ],
            {
              env: commandEnvironment,
              cwd,
              stdin: {
                stream: Stream.encodeText(Stream.make(prompt)),
              },
            },
          ),
        catch: (cause) =>
          normalizeCliError("claude", operation, cause, "Failed to prepare Claude CLI command"),
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, , exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      return { stdout, exitCode, observedAtMs: yield* Clock.currentTimeMillis };
    });

    const {
      stdout: rawStdout,
      exitCode,
      observedAtMs,
    } = yield* runClaudeCommand().pipe(
      Effect.scoped,
      Effect.timeoutOption(CLAUDE_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    if (Option.isSome(auxiliaryUsage)) {
      const snapshot = readClaudeAuxiliaryUsage(rawStdout, randomUUID());
      if (snapshot) {
        // Record before exit/output validation, but outside the provider timeout
        // and child scope: a slow ledger cannot make an already-finished paid
        // request time out and trigger the caller's generation fallback/retry.
        yield* auxiliaryUsage.value.record(
          ProviderDriverKind.make("claudeAgent"),
          snapshot,
          observedAtMs,
        );
      }
    }

    if (exitCode !== 0) {
      // Either stream may repeat the private prompt, model output, native
      // session identities or credentials. The numeric process outcome is
      // enough to diagnose this failed one-shot operation without retaining
      // provider-authored output in an error or retrying a paid generation.
      return yield* new TextGenerationError({
        operation,
        detail: `Claude CLI command failed with code ${exitCode}.`,
      });
    }

    const envelope = yield* decodeClaudeOutputEnvelope(rawStdout).pipe(
      Effect.catchTag("SchemaError", () =>
        Effect.fail(
          new TextGenerationError({
            operation,
            detail: "Claude CLI returned unexpected output format.",
          }),
        ),
      ),
    );

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope.structured_output).pipe(
      Effect.catchTag("SchemaError", () =>
        Effect.fail(
          new TextGenerationError({
            operation,
            detail: "Claude returned invalid structured output.",
          }),
        ),
      ),
    );
  });

  // ---------------------------------------------------------------------------
  // TextGenerationShape methods
  // ---------------------------------------------------------------------------

  const generateThreadTitle: TextGenerationShape["generateThreadTitle"] = Effect.fn(
    "ClaudeTextGeneration.generateThreadTitle",
  )(function* (input) {
    const { prompt, outputSchema } = buildThreadTitlePrompt({
      message: input.message,
      attachments: input.attachments,
    });

    const generated = yield* runClaudeJson({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      prompt,
      outputSchemaJson: outputSchema,
      modelSelection: input.modelSelection,
    });

    return {
      title: sanitizeThreadTitle(generated.title),
    };
  });

  return {
    generateThreadTitle,
  } satisfies TextGenerationShape;
});
