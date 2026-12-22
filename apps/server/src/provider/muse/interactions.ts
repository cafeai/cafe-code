import {
  NonNegativeInt,
  RuntimeRequestId,
  type ApprovalRequestId,
  type CanonicalRequestType,
  type ProviderApprovalDecision,
  type ProviderRuntimeEvent,
  type ProviderUserInputAnswers,
  type ProviderUserInputUnanswered,
} from "@cafecode/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MuseId, type MuseEventScope } from "./eventSchemas.ts";
import { preview } from "./items.ts";

const Requirement = Schema.Struct({
  approvalId: MuseId,
  sourceIndex: NonNegativeInt.check(Schema.isLessThan(Number.MAX_SAFE_INTEGER)),
});
const decodeApprovalId = Schema.decodeUnknownOption(Schema.Struct({ approvalId: MuseId }));
const Approval = Schema.Struct({
  approvalId: MuseId,
  currentRequirementId: Requirement,
  availableChoices: Schema.Array(
    Schema.Struct({
      choiceId: MuseId,
      decision: MuseId,
      scope: MuseId,
      rulePreview: Schema.optionalKey(Schema.String),
    }),
  ).check(Schema.isMaxLength(32)),
  subject: Schema.Struct({
    kind: MuseId,
    command: Schema.optionalKey(Schema.String),
    access: Schema.optionalKey(MuseId),
    path: Schema.optionalKey(Schema.String),
    host: Schema.optionalKey(MuseId),
    port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    protocol: Schema.optionalKey(MuseId),
  }),
  subagentOrigin: Schema.optionalKey(Schema.Never),
  cuaCardFacts: Schema.optionalKey(Schema.Never),
});
type Approval = typeof Approval.Type;
const request = { turnId: MuseId, itemId: MuseId };
const decodeApproval = Schema.decodeUnknownOption(
  Schema.Struct({ ...request, ...Approval.fields }),
);
const decodeUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Approval.fields,
    change: Schema.Struct({ kind: MuseId, requirementId: Schema.optionalKey(Requirement) }),
  }),
);
const decodeResolved = Schema.decodeUnknownOption(
  Schema.Struct({
    ...request,
    approvalId: MuseId,
    decision: MuseId,
    subagentOrigin: Schema.optionalKey(Schema.Never),
  }),
);

function approvalDetail({ subject, currentRequirementId }: Approval):
  | {
      requestType: CanonicalRequestType;
      detail: string;
    }
  | undefined {
  const index = currentRequirementId.sourceIndex;
  if (subject.kind === "shell" && subject.command) {
    return {
      requestType: "command_execution_approval",
      detail: `Stage ${index + 1} · ${subject.command}`,
    };
  }
  if (index !== 0) return;
  if (
    subject.kind === "fileAccess" &&
    subject.path &&
    (subject.access === "read" || subject.access === "write")
  ) {
    return {
      requestType: subject.access === "read" ? "file_read_approval" : "file_change_approval",
      detail: subject.path,
    };
  }
  if (subject.kind === "network" && subject.host) {
    const host = subject.port ? `${subject.host}:${subject.port}` : subject.host;
    return {
      requestType: "command_execution_approval",
      detail: `Network access · ${subject.protocol ? subject.protocol + "://" : ""}${host}`,
    };
  }
  return;
}

function approvalStage(approval: Approval) {
  const detail = approvalDetail(approval);
  const { approvalId, availableChoices: choices, currentRequirementId: requirementId } = approval;
  // Cafe's approval activity shows 180 characters. Never ask users to
  // authorize a truncated command, redacted target or persistent rule.
  if (
    !detail ||
    preview(detail.detail) !== detail.detail ||
    requirementId.approvalId !== approvalId ||
    new Set(choices.map((choice) => choice.choiceId)).size !== choices.length
  )
    return;
  const once = choices.filter(
    (choice) => choice.scope === "once" && choice.rulePreview === undefined,
  );
  const approve = once.filter((choice) => choice.decision === "approved");
  const deny = once.filter((choice) => choice.decision === "denied");
  if (approve.length !== 1 || deny.length !== 1 || !approve[0] || !deny[0]) return;
  return { ...detail, requirementId, accept: approve[0].choiceId, decline: deny[0].choiceId };
}

const Question = Schema.Struct({
  id: MuseId,
  header: MuseId,
  question: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(8192)),
  options: Schema.Array(
    Schema.Struct({
      label: MuseId,
      description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  selection: Schema.Struct({
    mode: Schema.Literals(["single", "multiple"]),
    minSelections: Schema.optionalKey(NonNegativeInt),
    maxSelections: Schema.optionalKey(NonNegativeInt),
  }),
}).check(
  Schema.makeFilter(({ options, selection }) => {
    const min = selection.minSelections ?? 1,
      max = selection.maxSelections ?? options.length;
    return (
      new Set(options.map((option) => option.label)).size === options.length &&
      min >= 1 &&
      min <= max &&
      max <= options.length &&
      (selection.mode === "multiple" ||
        (selection.minSelections === undefined && selection.maxSelections === undefined))
    );
  }),
);
type Question = typeof Question.Type;

function questionText({ question, options, selection }: Question) {
  const min = selection.minSelections ?? 1;
  const max = selection.maxSelections ?? options.length;
  if (selection.mode === "single" || (min === 1 && max === options.length)) return question;
  const count = min === max ? String(min) : `${min}–${max}`;
  return `${question}\nSelect ${count} options or enter a custom answer.`;
}
const decodeInput = Schema.decodeUnknownOption(
  Schema.Struct({
    ...request,
    userInputId: MuseId,
    questions: Schema.Array(Question).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(3),
      Schema.makeFilter(
        (questions) => new Set(questions.map((q) => q.id)).size === questions.length,
      ),
    ),
  }),
);
const decodeSettled = Schema.decodeUnknownOption(
  Schema.Struct({
    userInputId: MuseId,
    outcome: MuseId,
    answers: Schema.Array(
      Schema.Struct({
        questionId: MuseId,
        selectedLabel: Schema.optionalKey(MuseId),
        selectedLabels: Schema.optionalKey(Schema.Array(MuseId).check(Schema.isMaxLength(3))),
        freeText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
      }),
    ).check(Schema.isMaxLength(3)),
  }),
);
const selection = Schema.is(Schema.Array(MuseId).check(Schema.isMaxLength(3), Schema.isUnique()));

function nativeAnswer(question: Question, value: unknown) {
  const {
    id: questionId,
    options,
    selection: { mode, minSelections, maxSelections },
  } = question;
  const hasLabel = (label: string) => options.some((option) => option.label === label);
  if (typeof value === "string") {
    if (mode === "single" && hasLabel(value)) return { questionId, selectedLabel: value };
    if (value.length <= 1000 && value.trim() && [...value].length <= 500)
      return { questionId, freeText: value };
  } else if (
    mode === "multiple" &&
    selection(value) &&
    value.length >= (minSelections ?? 1) &&
    value.length <= (maxSelections ?? options.length) &&
    value.every(hasLabel)
  ) {
    return { questionId, selectedLabels: value };
  }
  return;
}

type Stage = NonNullable<ReturnType<typeof approvalStage>>;
interface Pending {
  readonly requestId: RuntimeRequestId;
  readonly itemId: string;
  sent: boolean;
}
interface PendingApproval extends Pending {
  readonly stage: Stage;
}
interface PendingInput extends Pending {
  readonly questions: readonly Question[];
}

// A presentation ACK is never a decision. Each live stage gets a fresh Cafe
// request ID, and only a native terminal (or joined owner retirement) clears
// the callback. An uncertain send consumes that stage's send permission.
export function makeMuseInteractions(scope: MuseEventScope) {
  const approvals = new Map<string, PendingApproval>();
  const inputs = new Map<string, PendingInput>();
  const settled = new Set<string>();
  let interrupted = false;

  function refuse(
    message = "Muse Code requested an action that Cafe cannot safely present. The turn must stop.",
  ): ProviderRuntimeEvent[] {
    if (interrupted) return [];
    interrupted = true;
    return [{ ...scope.base(), type: "runtime.warning", payload: { message } }];
  }

  function resolveApproval(pending: PendingApproval, decision?: string): ProviderRuntimeEvent {
    return {
      ...scope.base(),
      type: "request.resolved",
      requestId: pending.requestId,
      payload: { requestType: pending.stage.requestType, ...(decision ? { decision } : {}) },
    };
  }

  function openStage(itemId: string, approval: Approval): ProviderRuntimeEvent[] {
    const { approvalId } = approval;
    const previous = approvals.get(approvalId);
    if (settled.has("approval/" + approvalId)) return [];
    if (!previous && (approvals.size >= 64 || settled.size >= 4096)) return refuse();
    if (
      previous &&
      approval.currentRequirementId.sourceIndex < previous.stage.requirementId.sourceIndex
    )
      return [];
    const stage = approvalStage(approval);
    if (!stage || (previous && itemId !== previous.itemId)) return refuse();
    if (previous && stage.requirementId.sourceIndex === previous.stage.requirementId.sourceIndex) {
      return Equal.equals(previous.stage, stage) ? [] : refuse();
    }
    const events: ProviderRuntimeEvent[] = [];
    if (previous) events.push(resolveApproval(previous));
    const base = scope.base();
    const requestId = RuntimeRequestId.make(base.eventId);
    approvals.set(approvalId, { requestId, itemId, stage, sent: false });
    events.push({
      ...base,
      type: "request.opened",
      requestId,
      payload: {
        requestType: stage.requestType,
        detail: stage.detail,
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
      },
    });
    return events;
  }

  function project(method: string, params: unknown): ProviderRuntimeEvent[] {
    switch (method) {
      case "approval/request":
      case "approval/requested": {
        const approval = Option.getOrUndefined(decodeApproval(params));
        if (!approval || interrupted) return refuse();
        return openStage(approval.itemId, approval);
      }
      case "approval/updated": {
        const identity = Option.getOrUndefined(decodeApprovalId(params));
        if (!identity || interrupted) return [];
        const pending = approvals.get(identity.approvalId);
        // Review activity on its own cannot open a human prompt.
        if (!pending) return [];
        const update = Option.getOrUndefined(decodeUpdate(params));
        if (!update) return refuse();
        if (
          update.currentRequirementId.sourceIndex > pending.stage.requirementId.sourceIndex &&
          (update.change.kind !== "stageResolved" ||
            update.change.requirementId?.approvalId !== update.approvalId ||
            update.change.requirementId.sourceIndex !== pending.stage.requirementId.sourceIndex)
        )
          return refuse();
        return openStage(pending.itemId, update);
      }
      case "approval/resolved": {
        const result = Option.getOrUndefined(decodeResolved(params));
        if (!result) return [];
        const pending = approvals.get(result.approvalId);
        if (pending && result.itemId !== pending.itemId) return [];
        if (settled.size >= 4096 && !pending) return refuse();
        settled.add("approval/" + result.approvalId);
        approvals.delete(result.approvalId);
        if (!pending) return [];
        const decision =
          result.decision === "approved"
            ? "accept"
            : result.decision === "denied"
              ? "decline"
              : undefined;
        return [resolveApproval(pending, decision)];
      }
      case "userInput/request":
      case "userInput/requested": {
        const input = Option.getOrUndefined(decodeInput(params));
        if (!input || interrupted) return refuse();
        if (settled.has("input/" + input.userInputId)) return [];
        const previous = inputs.get(input.userInputId);
        if (previous)
          return previous.itemId === input.itemId &&
            Equal.equals(previous.questions, input.questions)
            ? []
            : refuse();
        if (inputs.size >= 64 || settled.size >= 4096) return refuse();
        const base = scope.base();
        const requestId = RuntimeRequestId.make(base.eventId);
        inputs.set(input.userInputId, {
          requestId,
          itemId: input.itemId,
          questions: input.questions,
          sent: false,
        });
        const questions = input.questions.map((q) => ({
          id: q.id,
          header: q.header,
          question: questionText(q),
          multiSelect: q.selection.mode === "multiple",
          options: q.options.map(({ label, description }) => ({
            label,
            description: description?.trim() || label,
          })),
        }));
        return [
          {
            ...base,
            type: "user-input.requested",
            requestId,
            payload: { questions, isBlocking: true },
          },
        ];
      }
      case "userInput/settled": {
        const result = Option.getOrUndefined(decodeSettled(params));
        if (!result) return [];
        const pending = inputs.get(result.userInputId);
        if (settled.size >= 4096 && !pending) return refuse();
        settled.add("input/" + result.userInputId);
        inputs.delete(result.userInputId);
        if (!pending) return [];
        const answers: [string, unknown][] = [];
        for (const answer of result.answers) {
          const question = pending.questions.find((q) => q.id === answer.questionId);
          const value = answer.selectedLabel ?? answer.selectedLabels ?? answer.freeText;
          if (question && Equal.equals(nativeAnswer(question, value), answer))
            answers.push([question.id, value]);
        }
        return [
          {
            ...scope.base(),
            type: "user-input.resolved",
            requestId: pending.requestId,
            payload: {
              answers: Object.fromEntries(answers),
              ...(result.outcome === "timedOut"
                ? { autoResolved: true }
                : result.outcome === "answered"
                  ? {}
                  : { cancelled: true }),
            },
          },
        ];
      }
      default:
        return [];
    }
  }

  function canPresent(method: string, params: unknown): boolean {
    if (interrupted) return false;
    if (method === "approval/request") {
      const input = Option.getOrUndefined(decodeApproval(params));
      const pending = input && approvals.get(input.approvalId);
      return (
        !!pending &&
        pending.itemId === input.itemId &&
        Equal.equals(pending.stage, approvalStage(input))
      );
    }
    if (method === "userInput/request") {
      const input = Option.getOrUndefined(decodeInput(params));
      const pending = input && inputs.get(input.userInputId);
      return (
        !!pending &&
        pending.itemId === input.itemId &&
        Equal.equals(pending.questions, input.questions)
      );
    }
    return false;
  }

  function decide(requestId: ApprovalRequestId, decision: ProviderApprovalDecision) {
    if (interrupted || (decision !== "accept" && decision !== "decline")) return;
    for (const [approvalId, pending] of approvals) {
      if (pending.sent || String(pending.requestId) !== requestId) continue;
      pending.sent = true;
      return {
        method: "approval/decide" as const,
        params: {
          sessionId: scope.sessionId,
          approvalId,
          requirementId: pending.stage.requirementId,
          choiceId: pending.stage[decision],
        },
      };
    }
    return;
  }

  function cancelApproval(requestId: ApprovalRequestId): boolean {
    if (interrupted) return false;
    for (const pending of approvals.values()) {
      if (pending.sent || String(pending.requestId) !== requestId) continue;
      pending.sent = true;
      return true;
    }
    return false;
  }

  function answer(
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
    unanswered?: ProviderUserInputUnanswered,
  ) {
    if (interrupted || (unanswered && Object.keys(unanswered).length > 0)) return;
    for (const [userInputId, pending] of inputs) {
      if (pending.sent || String(pending.requestId) !== requestId) continue;
      if (Object.keys(answers).length !== pending.questions.length) return;
      const values = [];
      for (const question of pending.questions) {
        if (!Object.hasOwn(answers, question.id)) return;
        const value = nativeAnswer(question, answers[question.id]);
        if (!value) return;
        values.push(value);
      }
      pending.sent = true;
      return {
        method: "userInput/answer" as const,
        params: { sessionId: scope.sessionId, userInputId, answers: values },
      };
    }
    return;
  }

  function retire(): ProviderRuntimeEvent[] {
    const events: ProviderRuntimeEvent[] = [];
    for (const pending of approvals.values()) events.push(resolveApproval(pending));
    for (const pending of inputs.values()) {
      events.push({
        ...scope.base(),
        type: "user-input.resolved",
        requestId: pending.requestId,
        payload: { answers: {}, cancelled: true },
      });
    }
    approvals.clear();
    inputs.clear();
    settled.clear();
    return events;
  }

  return {
    project,
    canPresent,
    decide,
    answer,
    cancelApproval,
    retire,
    refuse,
    hasPending: () => approvals.size + inputs.size > 0,
    needsInterruption: () => interrupted,
  };
}
