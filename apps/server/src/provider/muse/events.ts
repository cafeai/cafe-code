import {
  NonNegativeInt,
  PositiveInt,
  UsageAccountingSnapshot,
  type ProviderRuntimeEvent,
  type UsageAccountingModel,
} from "@cafecode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { randomUUID } from "node:crypto";
import { MuseId, type MuseEventScope } from "./eventSchemas.ts";
import { makeMuseInteractions } from "./interactions.ts";
import { makeMuseItems } from "./items.ts";

const decodeOwner = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: MuseId,
    turnId: Schema.optionalKey(MuseId),
    viewCursor: Schema.optionalKey(MuseId),
  }),
);
const decodeContext = Schema.decodeUnknownOption(
  Schema.Struct({
    usedTokens: NonNegativeInt,
    windowTokens: Schema.optionalKey(PositiveInt),
  }),
);
const Cumulative = Schema.Struct({
  promptTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  totalTokens: NonNegativeInt,
});
const decodeTokens = Schema.decodeUnknownOption(
  Schema.Struct({
    turnId: MuseId,
    modelId: Schema.NullOr(MuseId),
    promptTokens: NonNegativeInt,
    totalTokens: NonNegativeInt,
    usage: Schema.Struct({
      cachedTokens: NonNegativeInt,
      cacheReadTokens: Schema.optionalKey(NonNegativeInt),
      cacheWriteTokens: Schema.optionalKey(NonNegativeInt),
      outputTokens: NonNegativeInt,
      reasoningTokens: NonNegativeInt,
    }),
    cumulative: Cumulative,
  }),
);
const isSnapshot = Schema.is(UsageAccountingSnapshot);

// Count completed calls under this turn's private epoch only. The cumulative
// block includes older turns and is a watermark, never an increment. MSP's
// promptTokens already counts cache tokens exactly once.
function makeUsage(scope: MuseEventScope) {
  const scopeId = randomUUID();
  const models = new Map<string, UsageAccountingModel>();
  let last: typeof Cumulative.Type | undefined;
  let revision = 0;
  let partial = false;
  return (params: unknown): ProviderRuntimeEvent[] => {
    const row = Option.getOrUndefined(decodeTokens(params));
    if (!row || row.turnId !== scope.turnId || row.totalTokens === 0) return [];
    const { modelId, promptTokens, totalTokens, usage, cumulative } = row;
    if (last && cumulative.totalTokens <= last.totalTokens) return [];
    if (last && cumulative.totalTokens - last.totalTokens !== totalTokens) partial = true;
    if (
      !modelId ||
      promptTokens + usage.outputTokens !== totalTokens ||
      cumulative.totalTokens !== cumulative.promptTokens + cumulative.outputTokens ||
      cumulative.promptTokens - (last?.promptTokens ?? 0) < promptTokens ||
      cumulative.outputTokens - (last?.outputTokens ?? 0) < usage.outputTokens ||
      (usage.cacheReadTokens ?? usage.cachedTokens) >
        promptTokens - (usage.cacheWriteTokens ?? 0) ||
      usage.reasoningTokens > usage.outputTokens
    ) {
      partial = true;
      return [];
    }
    const old = models.get(modelId);
    const next: UsageAccountingModel = {
      model: modelId,
      inputTokens: (old?.inputTokens ?? 0) + promptTokens,
      cachedInputTokens:
        (old?.cachedInputTokens ?? 0) + (usage.cacheReadTokens ?? usage.cachedTokens),
      cacheWriteInputTokens: (old?.cacheWriteInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      outputTokens: (old?.outputTokens ?? 0) + usage.outputTokens,
      reasoningOutputTokens: (old?.reasoningOutputTokens ?? 0) + usage.reasoningTokens,
    };
    const payload: UsageAccountingSnapshot = {
      scopeId,
      revision: revision + 1,
      models: [...models.values()].filter((entry) => entry.model !== modelId).concat(next),
      completeness: partial ? "partial" : "complete",
    };
    if (!isSnapshot(payload)) {
      partial = true;
      return [];
    }
    models.set(modelId, next);
    last = cumulative;
    revision = payload.revision;
    return [{ ...scope.base(), type: "thread.usage-accounting.updated", payload }];
  };
}

/** One ordered MSP stream, bound to a single admitted native turn. The
 * adapter owns turn start, completion, transport and exact host retirement. */
export function makeMuseTurnProjection(input: MuseEventScope, cafeTurnId = input.turnId) {
  const scope = { ...input, base: () => ({ ...input.base(), turnId: cafeTurnId }) };
  const items = makeMuseItems(scope);
  const callbacks = makeMuseInteractions(scope);
  const usage = makeUsage(scope);
  let retired = false;
  let finished = false;
  function owns(params: unknown, gap = false): boolean {
    const owner = Option.getOrUndefined(decodeOwner(params));
    return (
      !retired &&
      owner?.sessionId === scope.sessionId &&
      (owner.turnId === undefined || owner.turnId === scope.turnId) &&
      (gap || owner.viewCursor !== undefined)
    );
  }

  function project(method: string, params: unknown): readonly ProviderRuntimeEvent[] {
    if (!owns(params, method === "view/gap")) return [];
    if (finished && (method.startsWith("item/") || method.startsWith("session/"))) return [];
    switch (method) {
      case "item/started":
      case "item/updated":
      case "item/completed":
        return items.snapshot(method, params);
      case "item/delta":
        return items.append(params);
      case "session/contextUsage": {
        const context = Option.getOrUndefined(decodeContext(params));
        if (!context) return [];
        return [
          {
            ...scope.base(),
            type: "thread.token-usage.updated",
            payload: {
              usage: {
                usedTokens: context.usedTokens,
                ...(context.windowTokens ? { maxTokens: context.windowTokens } : {}),
              },
            },
          },
        ];
      }
      case "session/tokenUsage":
        return usage(params);
      case "view/gap":
        return callbacks.refuse(
          "Muse Code missed session events. The reply and token counts may be incomplete. The turn must stop.",
        );
      default:
        return callbacks.project(method, params);
    }
  }

  return {
    project,
    hasPending: callbacks.hasPending,
    needsInterruption: () => !retired && callbacks.needsInterruption(),
    decide: callbacks.decide,
    answer: callbacks.answer,
    cancelApproval: callbacks.cancelApproval,
    // Native callbacks keep their own lifetime beyond a turn terminal.
    finishTurn: () => {
      finished = true;
      items.clear();
    },
    canPresent: (method: string, params: unknown) =>
      owns(params) && callbacks.canPresent(method, params),
    retire: () => {
      retired = true;
      items.clear();
      return callbacks.retire();
    },
  };
}

export type MuseTurnProjection = ReturnType<typeof makeMuseTurnProjection>;
