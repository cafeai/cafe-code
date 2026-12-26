import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/unstable/process";
import type * as EffectAcpErrors from "effect-acp/errors";

import { ProviderDriverKind, type AxiomSettings, type ModelSelection } from "@cafecode/contracts";
import { extractJsonObject } from "@cafecode/shared/schemaJson";

import { TextGenerationError } from "@cafecode/contracts";
import * as TextGeneration from "./TextGeneration.ts";
import { buildThreadTitlePrompt } from "./TextGenerationPrompts.ts";
import { sanitizeThreadTitle } from "./TextGenerationUtils.ts";
import { AuxiliaryUsage } from "../usageStats/Services/AuxiliaryUsage.ts";
import { axiomUsageAccounting, axiomUsageTimestamp } from "../provider/axiomUsageAccounting.ts";
import {
  AxiomAccount,
  axiomAccountKey,
  decodeAxiom,
  type AxiomSessionIdentity,
} from "../provider/acp/AxiomAcpSupport.ts";
import { applyAxiomSelection, makeAxiomRuntime } from "../provider/acp/AxiomAcpSupport.ts";

const AXIOM_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);

export const makeAxiomTextGeneration = Effect.fn("makeAxiomTextGeneration")(function* (
  axiomSettings: AxiomSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options: { readonly makeRuntime?: typeof makeAxiomRuntime } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const auxiliaryUsage = yield* Effect.serviceOption(AuxiliaryUsage);

  const runAxiomJson = <S extends Schema.Top>({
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
  }): Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]> =>
    Effect.gen(function* () {
      const outputRef = yield* Ref.make("");
      let identity: AxiomSessionIdentity | undefined;
      let nativeId: string | undefined;
      let accountValid = true;
      const runtime = yield* (options.makeRuntime ?? makeAxiomRuntime)(
        axiomSettings,
        { cwd, frontend: "cli" },
        (value) => {
          identity = value;
        },
        environment,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      yield* runtime.handleUnknownExtNotification((method, value) =>
        Effect.gen(function* () {
          if (
            method !== "_axiom/event" ||
            !identity ||
            !nativeId ||
            !accountValid ||
            typeof value !== "object" ||
            value === null
          )
            return;
          const event = value as {
            runtimeInstanceId?: unknown;
            sessionId?: unknown;
            event?: { kind?: unknown; status?: unknown; usage?: unknown };
          };
          if (event.runtimeInstanceId !== identity.runtimeId) return;
          if (event.event?.kind === "account_changed") {
            const account = yield* decodeAxiom(AxiomAccount, { status: event.event.status }).pipe(
              Effect.option,
            );
            accountValid =
              Option.isSome(account) &&
              account.value.status.state === "valid" &&
              account.value.status.account !== undefined &&
              axiomAccountKey(account.value.status.account.id) === identity.accountKey;
            return;
          }
          if (
            event.sessionId !== nativeId ||
            event.event?.kind !== "request_usage_changed" ||
            Option.isNone(auxiliaryUsage)
          )
            return;
          const snapshot = axiomUsageAccounting(identity.accountKey, nativeId, event.event.usage);
          if (snapshot)
            yield* auxiliaryUsage.value.record(
              ProviderDriverKind.make("axiom"),
              snapshot,
              Date.parse(
                axiomUsageTimestamp(event.event.usage) ?? DateTime.formatIso(DateTime.nowUnsafe()),
              ),
            );
        }),
      );
      const overflow = yield* Ref.make(false);
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier")
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        if (
          event._tag !== "ContentDelta" ||
          event.streamKind !== "assistant_text" ||
          (event.nativeMessageId !== undefined && !event.nativeMessageId.startsWith("assistant:"))
        )
          return Effect.void;
        return Ref.get(outputRef).pipe(
          Effect.flatMap((current) =>
            current.length + event.text.length > 1024 * 1024
              ? Ref.set(overflow, true)
              : Ref.set(outputRef, current + event.text),
          ),
        );
      }).pipe(Effect.forkScoped);

      const promptResult = yield* Effect.gen(function* () {
        const started = yield* runtime.start();
        nativeId = started.sessionId;
        yield* applyAxiomSelection(runtime, modelSelection);
        // Axiom's None permission profile disables tools for metadata inference.
        // Never inherit a project's tool grants or let a helper alter files.
        yield* runtime.request("session/set_mode", {
          sessionId: started.sessionId,
          modeId: "none",
        });

        return yield* runtime.prompt({
          prompt: [{ type: "text", text: prompt }],
        });
      }).pipe(
        Effect.timeoutOption(AXIOM_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "AstreaAI ACP request timed out." }),
              ),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause: EffectAcpErrors.AcpError | TextGenerationError) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "AstreaAI ACP request failed.",
              }),
        ),
      );

      yield* runtime.finishPromptEvents;
      if (yield* Ref.get(overflow))
        return yield* new TextGenerationError({
          operation,
          detail: "AstreaAI metadata output exceeded its bounded size.",
        });
      const trimmed = (yield* Ref.get(outputRef)).trim();
      if (!trimmed) {
        return yield* new TextGenerationError({
          operation,
          detail:
            promptResult.stopReason === "cancelled"
              ? "AstreaAI ACP request was cancelled."
              : "AstreaAI Agent returned empty output.",
        });
      }

      const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));
      return yield* decodeOutput(extractJsonObject(trimmed)).pipe(
        Effect.catchTags({
          SchemaError: () =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "AstreaAI Agent returned invalid structured output.",
              }),
            ),
        }),
      );
    }).pipe(
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation,
              detail: "AstreaAI ACP text generation failed.",
            }),
      ),
      Effect.scoped,
    );

  const generateThreadTitle: TextGeneration.TextGeneration["Service"]["generateThreadTitle"] =
    Effect.fn("AxiomTextGeneration.generateThreadTitle")(function* (input) {
      const { prompt, outputSchema } = buildThreadTitlePrompt({
        message: input.message,
        attachments: input.attachments,
      });

      const generated = yield* runAxiomJson({
        operation: "generateThreadTitle",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizeThreadTitle(generated.title),
      } satisfies TextGeneration.ThreadTitleGenerationResult;
    });

  return {
    generateThreadTitle,
  } satisfies TextGeneration.TextGeneration["Service"];
});
